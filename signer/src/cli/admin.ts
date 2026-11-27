// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Operator commands: `node dist/cli.js admin <command>`, run next to the daemon with the same
 * environment (for example `docker compose exec signer1 node dist/cli.js admin status`).
 *
 * Bridge v2: an admin action is proposed with threshold signatures, waits `adminDelay`, and is then
 * executed by anyone; any single signer can cancel it in between (a recovery rotation only with threshold
 * signatures). Admin messages are signed here and by the daemon's `admin/sign` handler, never on their own.
 *
 *   status                       bridge state, pending proposals, approvals, open payout sets
 *   list                         pending admin actions with their execute times
 *   pause                        pause the bridge with this signer's key alone
 *   propose-unpause [--wait s]   sign Unpause, collect the other signers' signatures, submit the proposal
 *   execute <id>                 execute a proposal whose delay has passed
 *   cancel <id>                  cancel a pending proposal (one signer)
 *   cancel-recovery <id> [--wait s]   cancel a pending recovery rotation (threshold signatures)
 *   approve <id | 0xdigest>      id: keep this signer's watcher from cancelling that proposal;
 *                                digest: let this signer's daemon sign that message for a peer
 *   sign <kind> <json> [--deadline unix]   sign rotate-signers | recovery-rotation | set-vault-keys |
 *                                set-limits and print the signature (submitting them is done by hand)
 *   release-payout <id> [--force]   free the withdrawals of a payout set that can no longer be mined
 *   ledger                       the conservation ledger: totals and the newest entries
 *   ledger-fund <txid>           count a transfer to the vault's primary address, verified on this signer's node
 *   ledger-rebuild               a new store on a vault in use: rebuild the ledger from this signer's own chain data
 *
 * `Unpause` is signed only while `paused()` is true: both `propose-unpause` and the approval of an
 * Unpause digest refuse otherwise.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getAddress, isAddress, type Address, type Hex } from 'viem';
import { fundFromTx, rebuildLedger } from '../audit/ledger.js';
import { adminMessage, APPROVED_DIGEST, APPROVED_ID, REQUESTED_DIGEST, signedUnpauseKey, type PeerAdminKind } from '../audit/adminWatcher.js';
import { loadConfig, onlinePeers, type Config, type Env } from '../config.js';
import { sortSignatures, ViemEvm, type AdminAction, type ChainState } from '../evm/bridge.js';
import { limitsHash, signersHash, type BridgeMessage, type Limits } from '../evm/eip712.js';
import { PeerClient, PeerRefusal } from '../peer/transport.js';
import { Store } from '../store/store.js';
import { errMsg, sleep, toJson } from '../util.js';
import { getTx } from '../vault/backend.js';
import { createVault } from '../vault/create.js';

type Out = (line: string) => void;

/** The bridge address of the configuration: `BRIDGE_ADDRESS`, or the one in `DEPLOYMENTS_FILE`. */
export function bridgeOf(cfg: Config): Address {
  if (cfg.bridgeAddress) return cfg.bridgeAddress;
  if (!cfg.deploymentsFile || !existsSync(cfg.deploymentsFile)) throw new Error('the bridge address is not known yet (BRIDGE_ADDRESS or DEPLOYMENTS_FILE)');
  const json = JSON.parse(readFileSync(cfg.deploymentsFile, 'utf8')) as { bridge?: unknown };
  if (typeof json.bridge !== 'string' || !isAddress(json.bridge, { strict: false })) throw new Error('deployments file has no valid "bridge" address');
  return getAddress(json.bridge);
}

const stringify = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? x.toString() : x), 2);
const iso = (seconds: number): string => new Date(seconds * 1000).toISOString();
const flag = (rest: string[], name: string, fallback: number): number => {
  const i = rest.indexOf(name);
  const v = i >= 0 ? Number(rest[i + 1]) : fallback;
  if (!Number.isFinite(v) || v < 0) throw new Error(`${name} needs a number`);
  return v;
};

export async function admin(args: string[], env: Env, out: Out): Promise<number> {
  const [command, ...rest] = args;
  const cfg = loadConfig(env);
  const store = new Store(join(cfg.dataDir, 'signer.sqlite'));
  try {
    const evm = new ViemEvm({ rpcUrl: cfg.evmRpcUrl, chainId: cfg.chainId, bridge: bridgeOf(cfg), signerKey: cfg.signerKey, timeoutMs: cfg.rpcTimeoutMs });
    const info = await evm.init();
    const state = await evm.state();
    const deadlineFromNow = (): bigint => BigInt(state.blockTime + cfg.adminSignatureSeconds);

    const pendingActions = async (): Promise<AdminAction[]> => {
      const list: AdminAction[] = [];
      for (let id = 1n; id < state.nextAdminActionId; id++) {
        const a = await evm.adminAction(id);
        if (a.kind !== 'none') list.push(a);
      }
      return list;
    };
    const describe = (a: AdminAction) => ({
      id: a.id,
      kind: a.kind,
      executableAt: iso(a.executableAt),
      executable: a.epoch === state.epoch && state.blockTime >= a.executableAt,
      stale: a.epoch !== state.epoch,
      approvedHere: cfg.autoApproveAdmin || store.getMeta(`${APPROVED_ID}${a.id}`) !== null || (a.kind === 'unpause' && store.getMeta(signedUnpauseKey(a.pauseCount, a.epoch)) !== null),
      ...(a.kind === 'unpause' ? { pauseCount: a.pauseCount } : {}),
      ...(a.kind === 'rotate-signers' || a.kind === 'recovery-rotation' ? { signers: a.signers, threshold: a.threshold } : {}),
      ...(a.kind === 'set-vault-keys' ? { spendPub: a.spendPub, viewPriv: a.viewPriv } : {}),
    });

    /** This signer's signature plus the peers' (each signs only after its own operator approved the digest). */
    const collect = async (kind: PeerAdminKind, message: BridgeMessage, deadline: bigint, waitSeconds: number): Promise<Hex[] | null> => {
      const digest = evm.digest(message).toLowerCase();
      out(`${message.primaryType}: digest ${digest}, valid until ${iso(Number(deadline))}`);
      store.setMeta(`${APPROVED_DIGEST}${digest}`, new Date().toISOString());
      const sigs: { signer: Address; signature: Hex }[] = [{ signer: cfg.signerAddress, signature: await evm.sign(message) }];
      const peers = new PeerClient({ key: cfg.signerKey, address: cfg.signerAddress, peers: cfg.peers, timeoutMs: cfg.peerTimeoutMs, now: () => Date.now() });
      const until = Date.now() + waitSeconds * 1000;
      const waiting = new Map<Address, string>();
      for (;;) {
        for (const peer of onlinePeers(cfg)) {
          if (sigs.length >= state.threshold) break;
          if (sigs.some((s) => s.signer === peer.address)) continue;
          try {
            const res = await peers.call<{ signature?: unknown }>(peer.address, 'admin/sign', { kind, deadline: deadline.toString(), digest });
            if (typeof res.signature === 'string' && (await evm.recover(message, res.signature as Hex)).toLowerCase() === peer.address.toLowerCase()) {
              sigs.push({ signer: peer.address, signature: res.signature as Hex });
              waiting.delete(peer.address);
            } else {
              waiting.set(peer.address, 'returned an invalid signature');
            }
          } catch (e) {
            waiting.set(peer.address, e instanceof PeerRefusal ? e.message : errMsg(e));
          }
        }
        if (sigs.length >= state.threshold || Date.now() >= until) break;
        await sleep(3_000);
      }
      if (sigs.length >= state.threshold) return sortSignatures(sigs);
      out(`only ${sigs.length} of ${state.threshold} signatures. On each of these signers run: admin approve ${digest}`);
      for (const [peer, why] of waiting) out(`  ${peer}: ${why}`);
      return null;
    };

    switch (command) {
      case 'status': {
        out(
          stringify({
            signer: cfg.signerAddress,
            bridge: evm.bridge,
            paused: state.paused,
            pauseCount: state.pauseCount,
            epoch: state.epoch,
            adminNonce: state.adminNonce,
            adminDelaySeconds: info.adminDelay,
            recoveryDelaySeconds: info.recoveryDelay,
            threshold: state.threshold,
            signers: state.signers,
            pendingRecoveryId: state.pendingRecoveryId,
            pendingAdminActions: (await pendingActions()).map(describe),
            approvedDigests: store.metaWithPrefix(APPROVED_DIGEST).map((m) => m.key.slice(APPROVED_DIGEST.length)),
            requestedByPeers: store.metaWithPrefix(REQUESTED_DIGEST).map((m) => ({ digest: m.key.slice(REQUESTED_DIGEST.length), what: m.value })),
            autoApprove: cfg.autoApproveAdmin,
            openPayoutSets: store.setsInState('signing', 'signed', 'confirmed', 'conflicted').map((s) => ({
              setId: s.setId, state: s.state, role: s.role, withdrawals: s.plan.withdrawals.map((w) => w.id), txid: s.txid, conflictTxid: s.conflictTxid, note: s.note,
            })),
          }),
        );
        return 0;
      }
      case 'list': {
        out(stringify((await pendingActions()).map(describe)));
        return 0;
      }
      case 'pause': {
        if (state.paused) {
          out('the bridge is already paused');
          return 0;
        }
        out(`paused; transaction ${await evm.pause()}`);
        return 0;
      }
      case 'propose-unpause': {
        const deadline = deadlineFromNow();
        const message = adminMessage('unpause', state, deadline) as Extract<BridgeMessage, { primaryType: 'Unpause' }>;
        store.setMeta(signedUnpauseKey(message.message.pauseCount, state.epoch), 'proposed here');
        const sigs = await collect('unpause', message, deadline, flag(rest, '--wait', 120));
        if (sigs === null) return 2;
        const { txHash, id } = await evm.proposeUnpause(deadline, sigs);
        store.setMeta(`${APPROVED_ID}${id}`, new Date().toISOString());
        out(`proposed as admin action ${id}; transaction ${txHash}`);
        out(`executable from ${iso((await evm.adminAction(id)).executableAt)} (adminDelay ${info.adminDelay} s) with: admin execute ${id}`);
        out('every other signer cancels it at half the delay unless its operator runs: admin approve ' + String(id));
        return 0;
      }
      case 'cancel-recovery': {
        const id = BigInt(rest[0] ?? '0');
        if (id === 0n || id !== state.pendingRecoveryId) throw new Error(`the pending recovery rotation has id ${state.pendingRecoveryId} (0 = none)`);
        const deadline = deadlineFromNow();
        const sigs = await collect('cancel-recovery', adminMessage('cancel-recovery', state, deadline), deadline, flag(rest, '--wait', 120));
        if (sigs === null) return 2;
        out(`recovery rotation ${id} cancelled; transaction ${await evm.cancelRecovery(id, deadline, sigs)}`);
        return 0;
      }
      case 'execute':
      case 'cancel': {
        const id = BigInt(rest[0] ?? '0');
        const action = await evm.adminAction(id);
        if (action.kind === 'none') throw new Error(`no pending admin action ${id}`);
        out(stringify(describe(action)));
        const tx = command === 'execute' ? await evm.executeAdmin(id) : await evm.cancelAdmin(id);
        out(`${command === 'execute' ? 'executed' : 'cancelled'}; transaction ${tx}`);
        return 0;
      }
      case 'approve': {
        const what = rest[0] ?? '';
        if (/^\d+$/.test(what)) {
          const action = await evm.adminAction(BigInt(what));
          if (action.kind === 'none') throw new Error(`no pending admin action ${what}`);
          out(stringify(describe(action)));
          store.setMeta(`${APPROVED_ID}${what}`, new Date().toISOString());
          out(`approved: this signer will not cancel admin action ${what}`);
          return 0;
        }
        if (!/^0x[0-9a-fA-F]{64}$/.test(what)) throw new Error('approve needs the id of a pending admin action or the 0x digest of a message');
        store.setMeta(`${APPROVED_DIGEST}${what.toLowerCase()}`, new Date().toISOString());
        out('approved: this signer signs that message when a peer asks, if it is the Unpause (only while paused) or CancelRecovery message for the current nonce and epoch');
        return 0;
      }
      case 'sign': {
        const kind = rest[0];
        const input = JSON.parse(rest[1] ?? '{}') as Record<string, unknown>;
        const adminFields = { nonce: state.adminNonce, deadline: BigInt(flag(rest, '--deadline', Number(deadlineFromNow()))), epoch: state.epoch };
        let message: BridgeMessage;
        if (kind === 'rotate-signers' || kind === 'recovery-rotation') {
          const signers = (input.signers as string[]).map((a) => getAddress(a));
          message = { primaryType: kind === 'rotate-signers' ? 'RotateSigners' : 'RecoveryRotation', message: { signersHash: signersHash(signers), threshold: Number(input.threshold), ...adminFields } };
        } else if (kind === 'set-vault-keys') {
          message = { primaryType: 'SetVaultKeys', message: { spendPub: input.spendPub as Hex, viewPriv: input.viewPriv as Hex, ...adminFields } };
        } else if (kind === 'set-limits') {
          const l = Object.fromEntries(Object.entries(input).map(([k, v]) => [k, BigInt(v as string)])) as unknown as Limits;
          message = { primaryType: 'SetLimits', message: { limitsHash: limitsHash(l), ...adminFields } };
        } else {
          throw new Error('sign: kind must be rotate-signers, recovery-rotation, set-vault-keys or set-limits');
        }
        out(stringify({ ...message, digest: evm.digest(message), signer: cfg.signerAddress, signature: await evm.sign(message) }));
        return 0;
      }
      case 'release-payout': {
        const setId = rest[0] ?? '';
        const set = store.getSet(setId);
        if (!set) throw new Error('no such payout set');
        const force = rest.includes('--force');
        if (set.state === 'conflicted' && set.conflictTxid !== null) {
          const vault = createVault(cfg);
          const tx = await getTx(vault, set.conflictTxid);
          if (!tx || tx.inPool || tx.confirmations < cfg.depositConfirmationsLarge) {
            throw new Error(`the conflicting transaction has ${tx?.confirmations ?? 0} confirmations; ${cfg.depositConfirmationsLarge} are needed before the set is certainly dead`);
          }
        } else if (!force || !['signing', 'signed', 'conflicted'].includes(set.state)) {
          throw new Error(`the set is "${set.state}". Only a conflicted set is released without --force; read RUNBOOK.md, "A stuck payout", first`);
        }
        store.releaseSet(setId, 'released', `released by the operator at ${new Date().toISOString()}${force ? ' (--force)' : ''}`);
        out(`released: withdrawals ${toJson(set.plan.withdrawals.map((w) => w.id))} can be paid by a new payout set`);
        // The oxide vault daemon keeps the inputs of a proposal it gave a signature share for reserved.
        if (set.txset !== null && set.role !== 'observer') {
          try {
            if (await createVault(cfg).releaseTransfer(set.txset)) out('the vault backend no longer reserves the inputs of this set');
          } catch (e) {
            out(`warning: the vault backend did not lift its reservation (${errMsg(e)}); run the command again when it is reachable`);
          }
        }
        return 0;
      }
      case 'ledger': {
        const t = store.ledgerTotals();
        out(stringify({ verifiedIn: t.verifiedIn, signedOut: t.signedOut, available: t.verifiedIn - t.signedOut, newest: store.ledgerEntries().slice(-20) }));
        return 0;
      }
      case 'ledger-fund': {
        const txid = (rest[0] ?? '').replace(/^0x/, '').toLowerCase();
        const counted = await fundFromTx({ cfg, store, vault: createVault(cfg) }, txid);
        out(stringify(counted));
        out(counted.some((c) => c.counted) ? 'counted as verified in' : 'nothing new: these outputs are counted already');
        return 0;
      }
      case 'ledger-rebuild': {
        const result = await rebuildLedger({ cfg, store, vault: createVault(cfg), depositState: (key) => evm.depositState(key) });
        out(stringify(result));
        out('rebuilt. Transfers to the primary address are not part of it: run "admin ledger-fund <txid>" for each (RUNBOOK.md, "Lost or damaged state")');
        return 0;
      }
      default:
        out('usage: admin <status | list | pause | propose-unpause [--wait s] | execute <id> | cancel <id> | cancel-recovery <id> [--wait s] | approve <id|0xdigest> | sign <kind> <json> [--deadline unix] | release-payout <setId> [--force] | ledger | ledger-fund <txid> | ledger-rebuild>');
        return 1;
    }
  } finally {
    store.close();
  }
}

export type { ChainState };
