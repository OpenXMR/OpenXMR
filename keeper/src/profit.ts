// SPDX-License-Identifier: GPL-3.0-or-later

export interface ProfitInput {
  /** Keeper fee converted to wei (native token). */
  feeValueWei: bigint;
  /** Estimated gas units for the transaction. */
  gasUnits: bigint;
  /** Gas price that will be paid at most, in wei. */
  gasPriceWei: bigint;
  /** The fee must be at least gasCost * marginBps / 10000. */
  marginBps: bigint;
  /** And fee - gasCost must be at least this much (wei). */
  minProfitWei: bigint;
}

/** Profitability rule for limit orders (see README). All amounts are integers in wei. */
export function isProfitable(i: ProfitInput): boolean {
  if (i.feeValueWei <= 0n) return false;
  const gasCost = i.gasUnits * i.gasPriceWei;
  if (i.feeValueWei * 10_000n < gasCost * i.marginBps) return false;
  return i.feeValueWei - gasCost >= i.minProfitWei;
}

/** Collateral (12 decimals) a liquidator receives for repaying `repay` OUSD, before capping at the position. */
export function seizedCollateral(repay: bigint, bonusBps: bigint, priceE18: bigint): bigint {
  // repay is USD e18, price is USD e18 per 1e12 units of collateral.
  return (repay * (10_000n + bonusBps) * 10n ** 12n) / (10_000n * priceE18);
}

/** Liquidation profit in OUSD (e18): value of collateral received minus OUSD repaid. May be negative. */
export function liquidationProfit(repay: bigint, collateral: bigint, bonusBps: bigint, priceE18: bigint): bigint {
  const seized = seizedCollateral(repay, bonusBps, priceE18);
  if (seized < collateral) return (seized * priceE18) / 10n ** 12n - repay;
  // Not enough collateral for the bonus price: the contract takes all of it and charges what it is worth.
  const value = (collateral * priceE18) / 10n ** 12n;
  const worth = (value * 10_000n + (10_000n + bonusBps) - 1n) / (10_000n + bonusBps);
  return value - (worth < repay ? worth : repay);
}
