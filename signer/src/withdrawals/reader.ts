// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Withdrawal reader (SG-14, SG-15): takes `WithdrawalRequested` events once they are EVM_CONFIRMATIONS
 * deep, decides pay or refund for each (a decision that never changes), follows their on-chain status,
 * and signs `Refund` for requests that cannot be paid.
 *
 * Bridge v2: `Refund` and `WithdrawalsPaid` are signed over the hash of the request (requester, amount,
 * address, timestamp of its block). The hash is computed here from what this signer read and must equal
 * the hash the bridge stores; a request that differs is neither paid nor refunded.
 *
 * Refund and payout exclude each other for good: the store marks an id as "refund" before the first
 * `Refund` signature and as "payout" before the first payout set, and refuses the other kind afterwards.
 *
 * Restart safety: new requests and the block cursor are written in one transaction, and the request id
 * is the primary key, so a block range read twice adds nothing.
 */
import type { Address, Hex } from 'viem';
import { running, type Ctx, type Running } from '../context.js';
import { requestHash } from '../evm/eip712.js';
import type { WithdrawalRow } from '../store/store.js';
import { FailClosed } from '../util.js';
import { decideWithdrawal } from './plan.js';

const CURSOR = 'withdrawal_cursor';

/** The request hash of a withdrawal as this signer recorded it. */
export const requestHashOf = (w: WithdrawalRow): Hex =>
  requestHash({ requester: w.requester as Address, amount: w.amount, xmrAddress: w.xmrAddress, requestedAt: w.requestedAt });

export class WithdrawalReader {
  constructor(private readonly ctx: Ctx) {}

  async sync(): Promise<void> {
    const { ctx } = this;
    const r = running(ctx);
    if (!r) return;
    await this.readNew(r);
    await this.followStatus(r);
    await this.signRefunds(r);
  }

  private async readNew(r: Running): Promise<void> {
    const { store, cfg, log } = this.ctx;
    const confirmed = r.chain.block - BigInt(cfg.evmConfirmations);
    const cursor = BigInt(store.getMeta(CURSOR) ?? (cfg.bridgeDeployBlock - 1n).toString());
    if (confirmed <= cursor) return;
    const events = await r.evm.withdrawalRequests(cursor + 1n, confirmed);
    // The timestamp of the request is not in the event: it is read from the bridge at the same depth.
    const requestedAt = new Map<bigint, bigint>();
    for (const e of events) {
      const chain = await r.evm.withdrawal(e.id, confirmed);
      if (chain.requester.toLowerCase() !== e.requester.toLowerCase() || chain.amount !== e.amount || chain.xmrAddress !== e.xmrAddress) {
        throw new FailClosed(`withdrawal ${e.id}: the bridge holds other data than its event`);
      }
      requestedAt.set(e.id, chain.requestedAt);
    }
    store.tx(() => {
      for (const e of events) {
        const d = decideWithdrawal(e.xmrAddress, cfg.network, r.keys, e.amount, cfg.maxFeePerPayout);
        const added = store.insertWithdrawal({
          id: e.id, requester: e.requester, amount: e.amount, xmrAddress: e.xmrAddress, blockNumber: e.blockNumber,
          requestedAt: requestedAt.get(e.id) ?? 0n, decision: d.decision, reason: d.decision === 'refund' ? d.reason : null,
        });
        if (added) log.info('withdrawal request read', { id: e.id, amount: e.amount, decision: d.decision, reason: d.decision === 'refund' ? d.reason : undefined });
      }
      store.setMeta(CURSOR, confirmed.toString());
    });
  }

  private async followStatus(r: Running): Promise<void> {
    const { store, log } = this.ctx;
    for (const w of [...store.pendingWithdrawals('pay'), ...store.pendingWithdrawals('refund')]) {
      const chain = await r.evm.withdrawal(w.id);
      if (chain.status === 'paid' || chain.status === 'refunded') {
        store.setWithdrawalStatus(w.id, chain.status, chain.status === 'paid' ? chain.xmrTxid.slice(2) : null);
        log.info(`withdrawal ${chain.status}`, { id: w.id });
      }
    }
  }

  /**
   * The request as the chain has it right now. Throws unless it is Pending and identical to what was
   * read from the event, including the request hash the bridge stores. Returns that hash.
   */
  async pendingOnChain(r: Running, w: WithdrawalRow): Promise<Hex> {
    const chain = await r.evm.withdrawal(w.id);
    if (chain.status !== 'pending') throw new FailClosed(`withdrawal ${w.id} is ${chain.status} on chain`);
    const hash = requestHashOf(w);
    if (
      chain.requester.toLowerCase() !== w.requester.toLowerCase() || chain.amount !== w.amount || chain.xmrAddress !== w.xmrAddress ||
      chain.requestedAt !== w.requestedAt || chain.requestHash.toLowerCase() !== hash
    ) {
      throw new FailClosed(`withdrawal ${w.id}: chain data differs from the recorded event`);
    }
    return hash;
  }

  private async signRefunds(r: Running): Promise<void> {
    const { store, log } = this.ctx;
    for (const w of store.pendingWithdrawals('refund')) {
      if (store.refundSig(w.id, r.chain.epoch) !== null) continue;
      try {
        const hash = await this.pendingOnChain(r, w);
        // A request is either refunded or paid, never both: the mark is durable and comes before the signature.
        if (store.boundSet(w.id) !== null) throw new FailClosed(`withdrawal ${w.id} is bound to a payout set`);
        store.lockWithdrawal(w.id, 'refund');
        const signature: Hex = await r.evm.sign({ primaryType: 'Refund', message: { id: w.id, requestHash: hash, epoch: r.chain.epoch } });
        store.putRefundSig(w.id, r.chain.epoch, signature);
        log.info('refund signed', { id: w.id, reason: w.reason });
      } catch (e) {
        log.error('refund not signed', { id: w.id, err: e });
      }
    }
  }
}
