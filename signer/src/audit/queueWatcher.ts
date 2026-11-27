// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Queue watcher (SPEC 5.2, SG-13): every `MintQueued` event is compared with this signer's own store.
 * A queued mint for a deposit this signer has not seen and accepted with the same output key, route,
 * amount and transaction id is vetoed: `cancelQueuedMint`, then `pause()`, logged at error level.
 * This is what makes the delay queue a defence against stolen signer keys.
 *
 * A veto raises the deposit's attempt number (bridge v2): signatures over the old number are dead, and the
 * signers that still hold the deposit as valid sign again for the new one. It is cast only when the
 * deposit is definitely not acceptable here:
 * - the store has the output with different data, or has rejected it; or
 * - the store does not have it, and the wallet is fully synchronised, the route is covered by the
 *   wallet's subaddress table, and either the signer's node does not know the transaction or a rescan
 *   of that transaction did not produce the output.
 * A deposit that is known but still gathering confirmations is neither vetoed nor approved.
 */
import { running, type Ctx, type Running } from '../context.js';
import { LOCAL_ONLY_REASONS } from '../deposits/rules.js';
import { EvmRevert } from '../evm/bridge.js';
import { toBytes32 } from '../evm/eip712.js';
import type { QueuedMintRow } from '../store/store.js';
import { errMsg } from '../util.js';
import { getTx } from '../vault/backend.js';

const CURSOR = 'queue_cursor';

export type QueueVerdict = { action: 'approve' } | { action: 'wait'; why: string } | { action: 'veto'; why: string };

export class QueueWatcher {
  constructor(
    private readonly ctx: Ctx,
    /** Runs a deposit scan now (after a rescan). */
    private readonly scanDeposits: () => Promise<void>,
  ) {}

  async run(): Promise<void> {
    const { ctx } = this;
    const r = running(ctx);
    if (!r) return;
    const { store, cfg } = ctx;
    const cursor = BigInt(store.getMeta(CURSOR) ?? (cfg.bridgeDeployBlock - 1n).toString());
    if (r.chain.block > cursor) {
      // Read at the chain head: a veto has to land before the delay runs out.
      const events = await r.evm.mintQueuedEvents(cursor + 1n, r.chain.block);
      store.tx(() => {
        for (const e of events) {
          store.insertQueuedMint({ outPubkey: e.outPubKey.slice(2), route: e.routeIndex, amount: e.amount, txid: e.txid.slice(2), executableAt: Number(e.executableAt) });
        }
        store.setMeta(CURSOR, r.chain.block.toString());
      });
    }
    for (const q of store.queuedMints('open', 'approved')) {
      try {
        await this.check(r, q);
      } catch (e) {
        ctx.log.error('queued mint could not be checked', { outPubKey: q.outPubkey, err: errMsg(e) });
      }
    }
  }

  private async check(r: Running, q: QueuedMintRow): Promise<void> {
    const { store, log } = this.ctx;
    const key = toBytes32(q.outPubkey);
    const state = await r.evm.depositState(key);
    if (state !== 'queued') {
      store.updateQueuedMint(q.outPubkey, { state: state === 'minted' ? 'executed' : 'cancelled' });
      return;
    }
    const verdict = await this.judge(r, q);
    if (verdict.action === 'approve') {
      if (q.state !== 'approved') store.updateQueuedMint(q.outPubkey, { state: 'approved', note: null });
      return;
    }
    if (verdict.action === 'wait') {
      if (q.note !== verdict.why) {
        store.updateQueuedMint(q.outPubkey, { state: 'open', note: verdict.why });
        log.warn('queued mint is neither approved nor vetoed yet', { outPubKey: q.outPubkey, why: verdict.why });
      }
      return;
    }
    log.error('VETO: queued mint does not match a deposit accepted by this signer; cancelling and pausing', {
      outPubKey: q.outPubkey, route: q.route, amount: q.amount, txid: q.txid, why: verdict.why,
    });
    try {
      const cancelTx = await r.evm.cancelQueuedMint(key);
      log.error('queued mint cancelled', { outPubKey: q.outPubkey, tx: cancelTx });
    } catch (e) {
      // Another signer may have cancelled it in the same moment. The pause follows in every case.
      if (!(e instanceof EvmRevert)) throw e;
      log.error('cancelQueuedMint was refused by the bridge', { outPubKey: q.outPubkey, error: e.errorName });
    }
    store.updateQueuedMint(q.outPubkey, { state: 'vetoed', note: verdict.why });
    await pauseBridge(this.ctx, r, `veto of queued mint ${q.outPubkey}: ${verdict.why}`);
  }

  /** Decides from this signer's own store and wallet. Public for unit tests. */
  async judge(r: Running, q: QueuedMintRow): Promise<QueueVerdict> {
    const { ctx } = this;
    const { store, vault } = ctx;
    const matches = () => {
      const d = store.liveDeposit(q.outPubkey);
      if (d === null) return null;
      const same = d.major === 0 && d.minor === q.route && d.amount === q.amount && d.txid === q.txid;
      if (!same) return { action: 'veto', why: 'this signer recorded the output with a different route, amount or transaction' } as const;
      if (d.state === 'rejected') {
        // "Predates route" and "route not registered" only say when this signer looked; they are no evidence against the deposit.
        if (LOCAL_ONLY_REASONS.includes(d.reason ?? '')) return { action: 'wait', why: `not accepted here (${d.reason}); no veto on that ground` } as const;
        return { action: 'veto', why: `this signer rejected the deposit: ${d.reason ?? 'no reason recorded'}` } as const;
      }
      if (d.state === 'confirming') return { action: 'wait', why: 'known here but not yet accepted (confirmations)' } as const;
      return { action: 'approve' } as const;
    };
    const known = matches();
    if (known) return known;

    // Not in the store. Rule out every way this signer could simply have missed a real deposit.
    const heights = await vault.exclusive(() => vault.getHeight());
    if (!heights.synced) return { action: 'wait', why: 'wallet is not synchronised with the node' };
    const covered = Number(store.getMeta('covered_index') ?? '0');
    if (q.route > covered) return { action: 'wait', why: 'route is not covered by the wallet yet' };
    const tx = await getTx(vault, q.txid);
    if (tx === null) return { action: 'veto', why: 'the transaction does not exist on this signer\'s node' };
    if (tx.inPool) return { action: 'veto', why: 'the transaction is not confirmed on this signer\'s node' };
    if (!q.rescanTried) {
      // The route may have been covered only after the wallet scanned that block: look at the transaction again.
      store.updateQueuedMint(q.outPubkey, { rescanTried: true });
      await vault.exclusive(() => vault.rescanTx(q.txid));
      await this.scanDeposits();
      return matches() ?? { action: 'wait', why: 'rescanned the transaction; deciding on the next pass' };
    }
    await this.scanDeposits();
    return matches() ?? { action: 'veto', why: 'the transaction exists but holds no such output for the vault' };
  }
}

/** `pause()` by this signer alone. Safe to call when already paused. */
export async function pauseBridge(ctx: Ctx, r: Running, why: string): Promise<void> {
  try {
    const state = await r.evm.state();
    if (state.paused) {
      ctx.log.error('bridge is already paused', { why });
      return;
    }
    const tx = await r.evm.pause();
    ctx.log.error('BRIDGE PAUSED by this signer', { why, tx });
  } catch (e) {
    if (e instanceof EvmRevert && e.errorName === 'AlreadyPaused') ctx.log.error('bridge was paused by another signer at the same time', { why });
    else ctx.log.error('pause() FAILED: the bridge is NOT paused by this signer', { why, err: errMsg(e) });
  }
}
