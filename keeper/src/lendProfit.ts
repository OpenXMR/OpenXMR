// SPDX-License-Identifier: GPL-3.0-or-later
// Amounts of a lending-market liquidation (Morpho Blue, contracts/lend). Pure integer maths, mirrors
// `Morpho.liquidate`: with `seizedAssets` given the market charges
//   repaid = ceil( ceil(seized * price / 1e36) * 1e18 / incentive )      (then rounded up once more in shares)
// and with `repaidShares` given it hands out
//   seized = floor( floor(repaid * incentive / 1e18) * 1e36 / price ).

export const WAD = 10n ** 18n;
export const ORACLE_PRICE_SCALE = 10n ** 36n;

const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

/** Loan tokens the market charges for seizing `seized` collateral units (before the share rounding). */
export function repayForSeized(seized: bigint, oraclePrice: bigint, incentiveFactor: bigint): bigint {
  return ceilDiv(ceilDiv(seized * oraclePrice, ORACLE_PRICE_SCALE) * WAD, incentiveFactor);
}

/** Collateral units the market hands out for repaying `repaid` loan tokens. */
export function seizedForRepay(repaid: bigint, oraclePrice: bigint, incentiveFactor: bigint): bigint {
  return (((repaid * incentiveFactor) / WAD) * ORACLE_PRICE_SCALE) / oraclePrice;
}

export interface LendLiquidationInput {
  /** Collateral of the position (collateral token units). */
  collateral: bigint;
  /** Debt of the position in loan tokens, interest included (rounded up). */
  borrowAssets: bigint;
  borrowShares: bigint;
  /** Morpho's price: loan units per collateral unit, times 1e36. */
  oraclePrice: bigint;
  /** 1.11e18 = the liquidator receives 11% more collateral than it repays, at the oracle price. */
  incentiveFactor: bigint;
  /** Loan tokens the keeper holds. */
  balance: bigint;
  /** Part of the balance kept in hand for interest that accrues until the transaction is mined (1 = 0.01%). */
  marginBps: bigint;
}

export type LendLiquidationPlan =
  /** Repay the whole debt (by shares, so that interest accrued until mining is included). */
  | { mode: "shares"; repaidShares: bigint; seizedAssets: 0n; expectedRepay: bigint; expectedSeized: bigint; profit: bigint }
  /** Seize a fixed amount of collateral: all of it (a position under water) or what the keeper can afford. */
  | { mode: "seize"; repaidShares: 0n; seizedAssets: bigint; expectedRepay: bigint; expectedSeized: bigint; profit: bigint; closesPosition: boolean }
  | { mode: "none"; reason: string };

/**
 * What to send for a liquidatable position.
 * - The collateral is worth more than the debt costs to clear: repay the whole debt.
 * - The position is under water (all collateral costs less than the debt): seize all collateral; the market
 *   books what is left of the debt as bad debt, shared by the suppliers.
 * - The keeper cannot afford either: seize as much as its balance (minus the margin) pays for.
 * `profit` is in loan tokens at the oracle price and ignores gas.
 */
export function planLendLiquidation(i: LendLiquidationInput): LendLiquidationPlan {
  if (i.borrowAssets === 0n || i.borrowShares === 0n) return { mode: "none", reason: "no debt" };
  if (i.oraclePrice === 0n || i.incentiveFactor < WAD) return { mode: "none", reason: "no price" };
  if (i.collateral === 0n) return { mode: "none", reason: "no collateral to seize" };
  const value = (seized: bigint): bigint => (seized * i.oraclePrice) / ORACLE_PRICE_SCALE;
  const budget = (i.balance * 10_000n) / (10_000n + i.marginBps);
  const repayAll = repayForSeized(i.collateral, i.oraclePrice, i.incentiveFactor);

  if (repayAll <= i.borrowAssets) {
    // Under water (or exactly at the edge): all collateral goes, the rest of the debt is written off.
    if (repayAll <= budget) {
      return { mode: "seize", repaidShares: 0n, seizedAssets: i.collateral, expectedRepay: repayAll, expectedSeized: i.collateral, profit: value(i.collateral) - repayAll, closesPosition: true };
    }
  } else {
    const needed = i.borrowAssets + (i.borrowAssets * i.marginBps) / 10_000n + 1n;
    if (i.balance >= needed) {
      const seized = seizedForRepay(i.borrowAssets, i.oraclePrice, i.incentiveFactor);
      if (seized === 0n) return { mode: "none", reason: "the debt is too small to seize anything" };
      return { mode: "shares", repaidShares: i.borrowShares, seizedAssets: 0n, expectedRepay: i.borrowAssets, expectedSeized: seized, profit: value(seized) - i.borrowAssets };
    }
  }
  // The affordable part.
  let seized = seizedForRepay(budget, i.oraclePrice, i.incentiveFactor);
  if (seized > i.collateral) seized = i.collateral;
  // rounding up on the way back must not ask for more than the budget
  while (seized > 0n && repayForSeized(seized, i.oraclePrice, i.incentiveFactor) > budget) seized -= 1n;
  if (seized === 0n) return { mode: "none", reason: `keeper holds ${i.balance} loan tokens: not enough to seize one unit` };
  const repay = repayForSeized(seized, i.oraclePrice, i.incentiveFactor);
  if (repay >= i.borrowAssets) return { mode: "none", reason: "partial amount would exceed the debt" };
  return { mode: "seize", repaidShares: 0n, seizedAssets: seized, expectedRepay: repay, expectedSeized: seized, profit: value(seized) - repay, closesPosition: seized === i.collateral };
}

/** True when `profit` is positive and at least `minBps` of what is repaid. */
export function lendProfitEnough(profit: bigint, repay: bigint, minBps: bigint): boolean {
  return profit > 0n && profit * 10_000n >= repay * minBps;
}
