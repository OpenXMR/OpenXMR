// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Relayer (optional per signer): collects M `Mint` signatures and submits `mint`, executes queued mints
 * that are due and that this signer approved, and registers routes on request.
 *
 * A relayer only moves signatures that already exist. Every signature is checked (recovered signer is
 * the peer that sent it) before it is submitted: the bridge rejects a call if one supplied signature is
 * invalid. Capacity is checked first, so a deposit that does not fit under the supply cap is reported as
 * waiting instead of being retried blindly.
 */
import type { Address, Hex } from 'viem';
import { recordPeer, running, type Ctx, type Running } from '../context.js';
import { EvmRevert, sortSignatures } from '../evm/bridge.js';
import { toBytes32, type BridgeMessage } from '../evm/eip712.js';
import { PeerRefusal } from '../peer/transport.js';
import type { DepositRow } from '../store/store.js';
import { errMsg } from '../util.js';
import { isLeaderNow } from '../withdrawals/leader.js';

export const NOTES = {
  paused: 'bridge is paused',
  capacity: 'waiting for capacity under the supply cap',
  queued: 'queued on the bridge (large deposit or full mint window)',
} as const;

export class Relayer {
  private readonly lastTry = new Map<string, number>();

  constructor(private readonly ctx: Ctx) {}

  /** Leader of the slot acts at once; everybody else only after two slots, as a fallback. */
  private myTurn(r: Running, since: number): boolean {
    const { cfg, now } = this.ctx;
    return isLeaderNow(r.signers, cfg.signerAddress, now(), cfg.slotSeconds) || now() - since > 2 * cfg.slotSeconds * 1000;
  }

  private cooledDown(key: string): boolean {
    const last = this.lastTry.get(key) ?? 0;
    if (this.ctx.now() - last < 3 * this.ctx.cfg.pollSeconds * 1000) return false;
    this.lastTry.set(key, this.ctx.now());
    return true;
  }

  async run(): Promise<void> {
    const { ctx } = this;
    const r = running(ctx);
    if (!r || !ctx.cfg.relayer) return;
    for (const d of ctx.store.depositsInState('attested')) {
      if (!this.myTurn(r, d.updated)) continue;
      try {
        await this.relayMint(r, d);
      } catch (e) {
        ctx.log.warn('mint relay failed', { outPubKey: d.outPubkey, err: errMsg(e) });
      }
    }
    for (const q of ctx.store.queuedMints('approved')) {
      // Bridge v2: a queued mint also waits largeMintDelay after the last unpause.
      const readyAt = Math.max(q.executableAt, r.chain.lastUnpausedAt + Number(r.chain.limits.largeMintDelay));
      if (r.chain.paused || r.chain.blockTime < readyAt || !this.cooledDown(`exec:${q.outPubkey}`)) continue;
      try {
        const key = toBytes32(q.outPubkey);
        if ((await r.evm.depositState(key)) !== 'queued') continue;
        const hash = await r.evm.executeQueuedMint(key);
        ctx.log.info('queued mint executed', { outPubKey: q.outPubkey, tx: hash });
      } catch (e) {
        ctx.log.warn('executing a queued mint failed', { outPubKey: q.outPubkey, err: errMsg(e) });
      }
    }
  }

  private note(d: DepositRow, note: string | null): void {
    if (d.note !== note) this.ctx.store.setDepositNote(d.id, note);
  }

  private async relayMint(r: Running, d: DepositRow): Promise<void> {
    const { ctx } = this;
    const key = toBytes32(d.outPubkey);
    if (r.chain.paused) return this.note(d, NOTES.paused);
    const state = await r.evm.depositState(key);
    if (state === 'queued') return this.note(d, NOTES.queued);
    if (state !== 'none') return;
    const committed = r.chain.totalSupply + r.chain.queued + r.chain.pendingWithdrawals;
    if (committed > r.chain.limits.supplyCap || d.amount > r.chain.limits.supplyCap - committed) return this.note(d, NOTES.capacity);

    // The signatures must be over the deposit's current attempt number (it rises with every veto).
    const attempt = await r.evm.mintAttempt(key);
    const mine = ctx.store.attestation(d.outPubkey, r.chain.epoch, attempt);
    if (mine === null || d.recipient === null || !this.cooledDown(`mint:${d.outPubkey}`)) return;
    const message: BridgeMessage = {
      primaryType: 'Mint',
      message: { outPubKey: key, txid: toBytes32(d.txid), routeIndex: d.minor, recipient: d.recipient as Address, amount: d.amount, attempt, epoch: r.chain.epoch },
    };
    const sigs = await collectSignatures(ctx, r, message, mine as Hex, 'sigs/mint', { outPubKey: d.outPubkey, epoch: r.chain.epoch.toString(), attempt });
    if (sigs.length < r.chain.threshold) return this.note(d, `waiting for signatures (${sigs.length} of ${r.chain.threshold})`);
    try {
      const hash = await r.evm.mint(key, toBytes32(d.txid), d.minor, d.amount, sortSignatures(sigs));
      this.note(d, null);
      ctx.log.info('mint submitted', { outPubKey: d.outPubkey, route: d.minor, amount: d.amount, tx: hash });
    } catch (e) {
      if (!(e instanceof EvmRevert)) throw e;
      this.note(d, e.errorName === 'SupplyCapExceeded' ? NOTES.capacity : `mint was refused by the bridge: ${e.errorName}`);
      ctx.log.warn('mint reverted', { outPubKey: d.outPubkey, error: e.errorName });
    }
  }

  /** `POST /v1/routes`: registers a route for `recipient` and pays the gas. */
  async registerRoute(recipient: Address): Promise<{ index: number; txHash: Hex }> {
    const r = running(this.ctx);
    if (!r || !this.ctx.cfg.relayer) throw new Error('relayer is not available');
    const out = await r.evm.registerRoute(recipient);
    this.ctx.log.info('route registered', { index: out.index, recipient });
    return out;
  }
}

/**
 * Own signature plus signatures of peers for one bridge message, exactly `threshold` of them when
 * available. A peer signature is used only if it recovers to that peer's address.
 */
export async function collectSignatures(
  ctx: Ctx,
  r: Running,
  message: BridgeMessage,
  mine: Hex,
  method: string,
  request: Record<string, unknown>,
  askAll = false,
): Promise<{ signer: Address; signature: Hex }[]> {
  const sigs: { signer: Address; signature: Hex }[] = [{ signer: ctx.cfg.signerAddress, signature: mine }];
  for (const peer of ctx.peers.peers) {
    if (!askAll && sigs.length >= r.chain.threshold) break;
    try {
      const res = await ctx.peers.call<{ signature?: unknown }>(peer.address, method, request);
      const signature = res.signature;
      if (typeof signature !== 'string' || !/^0x[0-9a-f]{130}$/.test(signature)) continue;
      if ((await r.evm.recover(message, signature as Hex)).toLowerCase() !== peer.address.toLowerCase()) {
        recordPeer(ctx, peer.address, 'failed', `${method}: signature does not recover to the peer`);
        continue;
      }
      sigs.push({ signer: peer.address, signature: signature as Hex });
      recordPeer(ctx, peer.address, 'ok');
    } catch (e) {
      recordPeer(ctx, peer.address, e instanceof PeerRefusal ? 'refused' : 'failed', `${method}: ${errMsg(e)}`);
    }
  }
  return sigs.slice(0, Math.max(r.chain.threshold, 1));
}
