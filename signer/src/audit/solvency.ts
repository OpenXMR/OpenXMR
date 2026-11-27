// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Solvency auditor (SPEC 5.2, SG-21) and reserve reporting (SG-22).
 *
 * Check: vault balance + payouts in flight >= OXMR supply + pending withdrawals.
 *
 * - balance: the wallet's full balance of account 0 (locked change included). It is only used when
 *   `multisig_import_needed` is false and wallet and node heights agree; otherwise the audit is skipped,
 *   because a signer that missed an info exchange cannot see spends.
 * - payouts in flight: XMR that already left the wallet's balance for withdrawals the bridge still has
 *   as Pending. It is taken from the wallet's own books, not from messages of other signers: for every
 *   outgoing transaction of the vault wallet (in a block or still in the pool),
 *       what left the vault with it  -  amounts of the withdrawals the bridge has as Paid by that txid.
 *   This holds for a signer that took no part in a payout as well: its wallet sees the spend as soon as
 *   the transaction is in the pool. It relies on two rules enforced elsewhere: the fee is always paid by
 *   the payouts (the vault sends out exactly the burned amounts), and a withdrawal to one of the vault's
 *   own addresses is refunded, never paid (the wallet would not count it as outgoing).
 * - SPEC 5.2 subtracts "deposits attested but not yet minted" on the right-hand side. Those deposits are
 *   in the balance and not in the supply, so subtracting them only weakens the check; the figure is
 *   reported but not subtracted (README.md, "Decisions").
 *
 * On a violation that lasts AUDIT_GRACE_SECONDS the signer calls `pause()` and logs at error level.
 */
import { running, type Ctx, type ReserveOutput } from '../context.js';
import { sum } from '../util.js';
import type { OutgoingTransfer, VaultOutput } from '../vault/backend.js';
import { pauseBridge } from './queueWatcher.js';

export interface AuditResult {
  evaluated: boolean;
  why?: string;
  balance?: bigint;
  inFlight?: bigint;
  supply?: bigint;
  pending?: bigint;
  solvent?: boolean;
  paused?: boolean;
}

/** Outgoing transactions at or below this height are final and read from the store, not from the wallet. */
const CHECKPOINT = 'out_checkpoint_height';

export class SolvencyAuditor {
  private violationSince: number | null = null;

  constructor(private readonly ctx: Ctx) {}

  async audit(): Promise<AuditResult> {
    const { ctx } = this;
    const { vault, store, log, cfg } = ctx;
    const r = running(ctx);
    if (!r) return { evaluated: false, why: 'not running' };

    const view = await vault.exclusive(async () => {
      const list = await vault.listIncomingOutputs();
      const balance = await vault.getBalance();
      const checkpoint = Number(store.getMeta(CHECKPOINT) ?? '0');
      const outgoing = await vault.listOutgoing(checkpoint);
      await this.resolveSpends(list.outputs, outgoing);
      return { list, balance, pending: this.recordOutgoing(checkpoint, outgoing, list.heights.daemon) };
    });
    ctx.heights = view.list.heights;
    ctx.importNeeded = view.balance.importNeeded;

    // The bridge is read after the wallet. A payout marked paid in between only raises "in flight".
    const chain = await r.evm.state();
    const inFlight = this.inFlight(view.pending);
    const attested = sum(store.depositsInState('attested').map((d) => d.amount));
    const trusted = view.list.heights.synced && !view.balance.importNeeded;
    const solvent = view.balance.balance + inFlight >= chain.totalSupply + chain.pendingWithdrawals;

    const spends = store.spends();
    const outputs: ReserveOutput[] = view.list.outputs.map((o) => {
      const spend = o.spent && o.keyImage !== '' ? spends.get(o.keyImage) : undefined;
      return {
        outputKey: o.pubkey, amount: o.amount.toString(), height: o.blockHeight, txid: o.txid, route: o.minor, isSpent: o.spent,
        spent: spend ? { keyImage: o.keyImage, txid: spend.txid } : null,
      };
    });
    ctx.reserves = {
      height: view.list.heights.wallet,
      vaultBalance: view.balance.balance.toString(),
      unlockedBalance: view.balance.unlocked.toString(),
      supply: chain.totalSupply.toString(),
      pendingWithdrawals: chain.pendingWithdrawals.toString(),
      queuedMints: chain.queued.toString(),
      inFlight: inFlight.toString(),
      attestedNotMinted: attested.toString(),
      trusted,
      solvent: trusted ? solvent : null,
      updatedAt: ctx.now(),
      outputs,
    };

    if (!trusted) {
      return { evaluated: false, why: view.balance.importNeeded ? 'outputs await an info exchange' : 'wallet and node heights differ' };
    }
    const figures = { balance: view.balance.balance, inFlight, supply: chain.totalSupply, pending: chain.pendingWithdrawals };
    // From the first failed check on, this signer proposes and co-signs no payout (also inside the grace period).
    ctx.solvencyAlarm = !solvent;
    if (solvent) {
      this.violationSince = null;
      return { evaluated: true, solvent: true, ...figures };
    }
    this.violationSince ??= ctx.now();
    const lasted = ctx.now() - this.violationSince;
    const fields = { ...figures, attestedNotMinted: attested, shortfall: figures.supply + figures.pending - figures.balance - inFlight, lastedMs: lasted };
    if (lasted < cfg.auditGraceSeconds * 1000) {
      log.error('SOLVENCY: vault balance is below supply plus pending withdrawals; pausing if it persists', fields);
      return { evaluated: true, solvent: false, paused: false, ...figures };
    }
    log.error('SOLVENCY VIOLATION: vault balance is below supply plus pending withdrawals', fields);
    if (!chain.paused) await pauseBridge(ctx, r, 'solvency violation');
    return { evaluated: true, solvent: false, paused: true, ...figures };
  }

  /** What left the vault with one outgoing transaction. */
  private leftVault(t: OutgoingTransfer): bigint {
    // The wallet that built a payout may report its self-payments as part of the outgoing amount while
    // its balance still counts them (observed, test/integration/vault.itest.ts). For a payout this
    // signer built, what left the vault is known exactly: the amounts of the withdrawals it pays.
    const own = this.ctx.store.leaderSetByTxid(t.txid);
    return own ? sum(own.plan.withdrawals.map((w) => BigInt(w.amount))) : t.amount + t.fee;
  }

  /**
   * Stores the confirmed outgoing transactions (those above the checkpoint are replaced on every audit,
   * because a reorganisation can still change them) and moves the checkpoint up. Returns the transactions
   * that are not in a block yet; they are never stored.
   */
  private recordOutgoing(checkpoint: number, outgoing: readonly OutgoingTransfer[], daemonHeight: number): { txid: string; left: bigint }[] {
    const { store, cfg } = this.ctx;
    const confirmed = outgoing.flatMap((t) => (t.height === null ? [] : [{ txid: t.txid, height: t.height, left: this.leftVault(t) }]));
    store.replaceOutgoingAbove(checkpoint, confirmed);
    const settledHeight = daemonHeight - Math.max(100, 3 * cfg.depositConfirmationsLarge);
    if (settledHeight > checkpoint) store.setMeta(CHECKPOINT, String(settledHeight));
    return outgoing.flatMap((t) => (t.height === null ? [{ txid: t.txid, left: this.leftVault(t) }] : []));
  }

  /** Sum over the vault's outgoing transactions of what they sent out and the bridge has not marked Paid. */
  private inFlight(pending: readonly { txid: string; left: bigint }[]): bigint {
    const { store } = this.ctx;
    let total = 0n;
    for (const t of store.unsettledOutgoing()) {
      const paid = store.paidBy(t.txid);
      if (paid >= t.left) store.settleOutgoing(t.txid);
      else total += t.left - paid;
    }
    for (const t of pending) {
      const paid = store.paidBy(t.txid);
      if (paid < t.left) total += t.left - paid;
    }
    return total;
  }

  /** Finds, for spent outputs, the transaction that spent them (for `GET /v1/reserves` and the payout tracker). */
  private async resolveSpends(outputs: readonly VaultOutput[], outgoing: readonly OutgoingTransfer[]): Promise<void> {
    const { store, vault } = this.ctx;
    const known = store.spends();
    if (!outputs.some((o) => o.spent && o.keyImage !== '' && !known.has(o.keyImage))) return;
    const seen = new Set([...known.values()].map((v) => v.txid));
    const txids = outgoing.filter((t) => t.height !== null && !seen.has(t.txid)).map((t) => t.txid);
    for (const tx of await vault.getTxs(txids)) {
      if (tx.inPool) continue;
      for (const k of tx.keyImages) store.putSpend(k, tx.txid, tx.blockHeight);
    }
  }
}
