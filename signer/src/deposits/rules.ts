// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * The deposit rules of SPEC 5.2 as pure functions. An output that fails one is recorded with the
 * reason and never signed.
 */
import type { VaultOutput } from '../vault/backend.js';

export type Verdict = { ok: true } | { ok: false; reason: string } | { ok: 'retry'; reason: string };

export const REASONS = {
  account: 'not sent to account 0',
  index0: 'sent to the vault primary address (subaddress index 0), which is not a route',
  coinbase: 'not a plain incoming transfer',
  locked: 'output has a non-zero unlock time',
  zero: 'zero amount',
  duplicate: 'duplicate output key',
  unspendable: 'the vault cannot spend this output (repeated one-time key)',
  predatesRoute: 'deposit predates route',
  changed: 'the wallet reports different data for this output than when it was first seen',
  belowMin: 'amount is below the minimum deposit',
  noRoute: 'route is not registered on the bridge',
} as const;

/** Checks on facts that never change for an output; run when it is first seen. */
export function firstSightChecks(o: VaultOutput): Verdict {
  if (o.major !== 0) return { ok: false, reason: REASONS.account };
  if (o.minor === 0) return { ok: false, reason: REASONS.index0 };
  // Time locks are only visible in the per-transaction view; without it nothing is decided.
  if (o.unlockTime === null || o.transferType === null || o.doubleSpendSeen === null) return { ok: 'retry', reason: 'no transfer details for this output yet' };
  if (o.transferType !== 'in') return { ok: false, reason: `${REASONS.coinbase} (type ${o.transferType})` };
  if (o.unlockTime !== 0n) return { ok: false, reason: `${REASONS.locked} (${o.unlockTime})` };
  if (o.amount === 0n) return { ok: false, reason: REASONS.zero };
  // Never credit what the vault itself reports as not spendable: the bridge must not owe more than the vault can pay.
  if (o.frozen) return { ok: false, reason: REASONS.unspendable };
  if (o.doubleSpendSeen) return { ok: 'retry', reason: 'double spend seen' };
  return { ok: true };
}

/** Checks that depend on the bridge; run when the output has enough confirmations. */
export function attestChecks(i: { amount: bigint; minDeposit: bigint; blockHeight: number; route: { firstSeenHeight: number } | null }): Verdict {
  if (i.amount < i.minDeposit) return { ok: false, reason: REASONS.belowMin };
  if (i.route === null) return { ok: false, reason: REASONS.noRoute };
  // The sender cannot have known the route's address from the bridge before the route existed.
  if (i.blockHeight < i.route.firstSeenHeight) return { ok: false, reason: REASONS.predatesRoute };
  return { ok: true };
}

/** First word of the note of a deposit that was vetoed MAX_MINT_ATTEMPTS times in one epoch. */
export const PARKED = 'parked';

/** Reasons that only reflect when this signer looked, not what the deposit is. They never justify a veto. */
export const LOCAL_ONLY_REASONS: string[] = [REASONS.predatesRoute, REASONS.noRoute];

interface Ranked {
  blockHeight: number;
  globalIndex: number;
}
/**
 * Among outputs with the same one-time key only one can ever be spent, and exactly that one is credited:
 * the FIRST on the chain (lowest height, then lowest global output index). This is the rule of the
 * vault daemon (`mark_duplicates` in vault/src/vault.rs), which never spends a later one. The amount
 * plays no part: crediting a larger, later output would mint what the vault cannot pay out. True when
 * `a` is to be credited rather than `b`.
 */
export function beats(a: Ranked, b: Ranked): boolean {
  if (a.blockHeight !== b.blockHeight) return a.blockHeight < b.blockHeight;
  return a.globalIndex < b.globalIndex;
}

/** Confirmations as the wallet counts them: the block that contains the transaction counts as 1. */
export const confirmationsOf = (daemonHeight: number, blockHeight: number): number => Math.max(0, daemonHeight - blockHeight);

/**
 * Confirmation lanes (owner decision of 2026-11-27).
 *
 * The amount that decides the lane is not the deposit's own: it is the SUM of everything the vault
 * received on route addresses (account 0, subaddress index >= 1, every route, credited or not) in a
 * window of `windowBlocks` consecutive blocks. A deposit in block h takes the slow lane when ANY window
 * of `windowBlocks` consecutive blocks that contains h holds `largeAmount` or more; that is, when for some
 * s in [h - windowBlocks + 1, h] the blocks s .. s + windowBlocks - 1 together hold that much. Splitting
 * a large deposit into many transactions, routes or neighbouring blocks therefore changes nothing: all
 * parts inside one window are slow.
 *
 * Outputs to the vault's primary address (index 0) are left out: that is where the vault's own change
 * returns, it is not a route, and nothing sent there is ever credited.
 *
 * The answer is a function of the chain alone. The configuration refuses a window longer than the fast
 * lane (`DEPOSIT_WINDOW_BLOCKS <= DEPOSIT_CONFIRMATIONS`), so the last block of the last window around h
 * (h + windowBlocks - 1) exists before a deposit in h can have the fast lane's confirmations: when a
 * signer decides, every block that can influence the decision is on its chain already, and a deposit in a
 * later block can never push an attested deposit into the slow lane.
 */
export interface LaneSettings {
  fastConfirmations: number;
  slowConfirmations: number;
  largeAmount: bigint;
  windowBlocks: number;
}
export type Lane = 'fast' | 'slow';
export interface LaneVerdict {
  lane: Lane;
  required: number;
  /** The largest sum of a window that contains the deposit's block. */
  windowAmount: bigint;
}

export const laneSettings = (cfg: { depositConfirmations: number; depositConfirmationsLarge: number; depositLargeAmount: bigint; depositWindowBlocks: number }): LaneSettings => ({
  fastConfirmations: cfg.depositConfirmations, slowConfirmations: cfg.depositConfirmationsLarge, largeAmount: cfg.depositLargeAmount, windowBlocks: cfg.depositWindowBlocks,
});

/** Piconero received on route addresses, per block height. Every output counts, whatever happens to it later. */
export function routeAmountsByBlock(outputs: readonly Pick<VaultOutput, 'major' | 'minor' | 'amount' | 'blockHeight'>[]): Map<number, bigint> {
  const byBlock = new Map<number, bigint>();
  for (const o of outputs) {
    if (o.major !== 0 || o.minor === 0) continue;
    byBlock.set(o.blockHeight, (byBlock.get(o.blockHeight) ?? 0n) + o.amount);
  }
  return byBlock;
}

/** The lane of a deposit in block `blockHeight`, from the per-block amounts of the signer's own chain view. */
export function laneOf(blockHeight: number, byBlock: ReadonlyMap<number, bigint>, s: LaneSettings): LaneVerdict {
  let windowAmount = 0n;
  for (let start = blockHeight - s.windowBlocks + 1; start <= blockHeight; start++) {
    let total = 0n;
    for (let h = start; h < start + s.windowBlocks; h++) total += byBlock.get(h) ?? 0n;
    if (total > windowAmount) windowAmount = total;
  }
  const slow = windowAmount >= s.largeAmount;
  return { lane: slow ? 'slow' : 'fast', required: slow ? s.slowConfirmations : s.fastConfirmations, windowAmount };
}
