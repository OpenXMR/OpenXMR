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
  amount: bigint;
  blockHeight: number;
  txid: string;
}
/**
 * Among outputs with the same one-time key exactly one is credited: the largest amount; ties by lowest
 * height, then lowest transaction id. True when `a` is to be credited rather than `b`.
 */
export function beats(a: Ranked, b: Ranked): boolean {
  if (a.amount !== b.amount) return a.amount > b.amount;
  if (a.blockHeight !== b.blockHeight) return a.blockHeight < b.blockHeight;
  return a.txid < b.txid;
}

/** Confirmations as the wallet counts them: the block that contains the transaction counts as 1. */
export const confirmationsOf = (daemonHeight: number, blockHeight: number): number => Math.max(0, daemonHeight - blockHeight);
