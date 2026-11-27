// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Admin watcher (bridge v2). Admin actions are proposed with threshold signatures, wait `adminDelay`, and
 * are then executed by anyone. The delay only means something if every signer looks at what is pending:
 *
 * - A proposal this signer's operator has not approved (`admin approve <id>`; an Unpause this signer
 *   signed itself counts as approved; `AUTO_APPROVE_ADMIN` approves everything on the devnet) is cancelled
 *   by this signer with `cancelAdmin` once ADMIN_VETO_AFTER of the delay has passed, and logged at error
 *   level. Any single signer can do that.
 * - A recovery rotation cannot be cancelled by one signer. One that is not approved is logged at error
 *   level on every pass and shown in `GET /v1/status`; stopping it needs threshold signatures
 *   (`admin cancel-recovery`), which this module signs for a peer only after the operator approved.
 *
 * Admin messages are signed in two places only: the operator's own command (src/cli/admin.ts) and the
 * `admin/sign` handler below, which signs `Unpause` (only while the bridge is paused) and `CancelRecovery`
 * for exactly the digest the operator approved, with a short deadline.
 */
import type { Address } from 'viem';
import { running, type Ctx, type PendingAdmin } from '../context.js';
import type { AdminAction, ChainState } from '../evm/bridge.js';
import type { BridgeMessage } from '../evm/eip712.js';
import { PeerRefusal, type PeerServer } from '../peer/transport.js';
import { asObject, asString, decToBig, errMsg } from '../util.js';

export const APPROVED_ID = 'admin_approved_id:';
export const APPROVED_DIGEST = 'admin_approved:';
export const REQUESTED_DIGEST = 'admin_requested:';
const CURSOR = 'admin_cursor';
export const signedUnpauseKey = (pauseCount: bigint, epoch: bigint): string => `admin_signed_unpause:${pauseCount}:${epoch}`;

export type PeerAdminKind = 'unpause' | 'cancel-recovery';

/** The admin message of `kind` for the bridge as it is now. Throws `PeerRefusal` when it makes no sense now. */
export function adminMessage(kind: string, state: ChainState, deadline: bigint): BridgeMessage {
  const admin = { nonce: state.adminNonce, deadline, epoch: state.epoch };
  if (kind === 'unpause') {
    // Not tied to more than the pause count: never sign it unless the bridge is paused right now.
    if (!state.paused) throw new PeerRefusal('not-paused', 'the bridge is not paused');
    return { primaryType: 'Unpause', message: { pauseCount: state.pauseCount, ...admin } };
  }
  if (kind === 'cancel-recovery') {
    if (state.pendingRecoveryId === 0n) throw new PeerRefusal('no-recovery', 'no recovery rotation is pending');
    return { primaryType: 'CancelRecovery', message: { id: state.pendingRecoveryId, ...admin } };
  }
  throw new PeerRefusal('kind', 'only unpause and cancel-recovery are signed for a peer');
}

/** Serves `admin/sign`: this signer's signature for an admin message its own operator approved. */
export function registerAdminHandler(ctx: Ctx, server: PeerServer): void {
  server.register('admin/sign', async (body, from: Address) => {
    const r = running(ctx);
    if (!r) throw new PeerRefusal('not-ready', 'this signer is not running');
    const b = asObject(body, 'request');
    const kind = asString(b.kind, 'kind');
    const deadline = decToBig(b.deadline, 'deadline');
    const wanted = asString(b.digest, 'digest').toLowerCase();
    const state = await r.evm.state();
    const now = BigInt(state.blockTime);
    if (deadline <= now || deadline > now + BigInt(ctx.cfg.adminSignatureSeconds)) {
      throw new PeerRefusal('deadline', `the deadline must be within ${ctx.cfg.adminSignatureSeconds} s from now`);
    }
    const message = adminMessage(kind, state, deadline);
    const digest = r.evm.digest(message).toLowerCase();
    if (digest !== wanted) throw new PeerRefusal('digest', 'the digest is not that message for the current nonce, epoch and deadline', { digest });
    if (!ctx.cfg.autoApproveAdmin && ctx.store.getMeta(`${APPROVED_DIGEST}${digest}`) === null) {
      ctx.store.setMeta(`${REQUESTED_DIGEST}${digest}`, `${kind} asked by ${from}`);
      ctx.log.warn('a peer asks for an admin signature; run "admin approve <digest>" to allow it', { from, kind, digest });
      throw new PeerRefusal('not-approved', 'the operator of this signer has not approved this message', { digest });
    }
    if (message.primaryType === 'Unpause') ctx.store.setMeta(signedUnpauseKey(message.message.pauseCount, state.epoch), digest);
    ctx.log.warn('signing an admin message on operator approval', { from, kind, digest, nonce: state.adminNonce, epoch: state.epoch, deadline });
    return { signature: await r.evm.sign(message) };
  });
}

export class AdminWatcher {
  private readonly announced = new Set<string>();

  constructor(private readonly ctx: Ctx) {}

  private approved(a: AdminAction): boolean {
    const { cfg, store } = this.ctx;
    if (cfg.autoApproveAdmin || store.getMeta(`${APPROVED_ID}${a.id}`) !== null) return true;
    return a.kind === 'unpause' && store.getMeta(signedUnpauseKey(a.pauseCount, a.epoch)) !== null;
  }

  async run(): Promise<void> {
    const { ctx } = this;
    const { store, cfg, log } = ctx;
    const r = running(ctx);
    if (!r || !ctx.bridgeStatic) return;
    let cursor = BigInt(store.getMeta(CURSOR) ?? '1');
    let allDoneSoFar = true;
    const pending: PendingAdmin[] = [];
    let recoveryAlert: PendingAdmin | null = null;
    for (let id = cursor; id < r.chain.nextAdminActionId; id++) {
      const a = await r.evm.adminAction(id);
      if (a.kind === 'none') {
        if (allDoneSoFar) cursor = id + 1n;
        continue;
      }
      allDoneSoFar = false;
      const stale = a.epoch !== r.chain.epoch;
      const approved = this.approved(a);
      const recovery = a.kind === 'recovery-rotation';
      // The proposal was made adminDelay before it becomes executable; veto after the configured share of that.
      const vetoAt = recovery || stale || approved ? null : a.executableAt - Math.round(ctx.bridgeStatic.adminDelay * (1 - cfg.adminVetoAfter));
      const item: PendingAdmin = { id: id.toString(), kind: a.kind, executableAt: a.executableAt, approved, vetoAt, stale };
      pending.push(item);
      if (stale || approved) continue;
      const fields = { id, kind: a.kind, executableAt: a.executableAt, signers: a.signers, threshold: a.threshold, spendPub: a.spendPub, pauseCount: a.pauseCount };
      if (recovery) {
        recoveryAlert = item;
        log.error('RECOVERY ROTATION is pending and not approved by this operator. One signer cannot stop it: it needs "admin cancel-recovery" with threshold signatures before it executes (RUNBOOK.md)', fields);
      } else if (vetoAt !== null && r.chain.blockTime >= vetoAt) {
        log.error('admin proposal not approved by this operator: cancelling it', fields);
        try {
          log.error('admin proposal cancelled', { id, tx: await r.evm.cancelAdmin(id) });
        } catch (e) {
          log.error('cancelAdmin failed', { id, err: errMsg(e) });
        }
      } else if (!this.announced.has(item.id)) {
        this.announced.add(item.id);
        log.warn('admin proposal pending; it is cancelled unless the operator approves it ("admin approve <id>")', { ...fields, vetoAt });
      }
    }
    store.setMeta(CURSOR, cursor.toString());
    ctx.admin = { pending, recoveryAlert };
  }
}
