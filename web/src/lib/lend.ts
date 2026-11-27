/**
 * Lending-market maths, mirroring `contracts/lend` (`LendLens`, `LendRouter`, Morpho's `MathLib`).
 * Amounts are raw token units; ratios and rates are WAD (10^18 = 100%); the market's price is loan-token units
 * per collateral unit times 10^36. Everything rounds against the user: what they may take is rounded down, what
 * they owe and the price at which they are liquidated are rounded up.
 */
import { MAX_UINT256, formatAmount, mulDivDown, mulDivUp } from './units'

export const WAD = 10n ** 18n
export const ORACLE_PRICE_SCALE = 10n ** 36n
/** Morpho's liquidation cursor (0.3) and cap on the incentive (1.15). */
const LIQUIDATION_CURSOR = 3n * 10n ** 17n
const MAX_LIQUIDATION_INCENTIVE_FACTOR = 115n * 10n ** 16n

export const wMulDown = (a: bigint, b: bigint): bigint => mulDivDown(a, b, WAD)
export const wDivDown = (a: bigint, b: bigint): bigint => mulDivDown(a, WAD, b)
export const wDivUp = (a: bigint, b: bigint): bigint => mulDivUp(a, WAD, b)
const min = (a: bigint, b: bigint): bigint => (a < b ? a : b)
const floorSub = (a: bigint, b: bigint): bigint => (a > b ? a - b : 0n)

/** A WAD rate or ratio as a percentage with at most two decimals: 7 * 10^16 -> "7". */
export function wadPercentText(wad: bigint, rounding: 'down' | 'up' = 'down'): string {
  return formatAmount(wad, 16, { maxFractionDigits: 2, rounding })
}

/** Borrowed / supplied (WAD), as the lens computes it: 0 without debt, 100% when more is owed than supplied. */
export function utilization(totalBorrow: bigint, totalSupply: bigint): bigint {
  if (totalBorrow === 0n) return 0n
  if (totalBorrow >= totalSupply) return WAD
  return wDivDown(totalBorrow, totalSupply)
}

/** What suppliers earn a year (WAD): the borrow rate, on the part that is lent out, less the fee share. */
export function supplyRate(borrowRatePerYear: bigint, utilizationWad: bigint, feeWad: bigint): bigint {
  return wMulDown(wMulDown(borrowRatePerYear, utilizationWad), WAD - feeWad)
}

/** Loan tokens the collateral is worth at the market's price; rounds down. Zero when the price is invalid (0). */
export function collateralValue(collateral: bigint, oraclePrice: bigint): bigint {
  return mulDivDown(collateral, oraclePrice, ORACLE_PRICE_SCALE)
}

/**
 * The market's price (loan units per collateral unit, times 10^36) from whole loan tokens per whole collateral
 * token with 18 decimals; rounds down. The inverse of the lens' `collateralPriceE18`.
 */
export function oraclePriceFromE18(priceE18: bigint, loanDecimals: number, collateralDecimals: number): bigint {
  return mulDivDown(priceE18, 10n ** BigInt(18 + loanDecimals), 10n ** BigInt(collateralDecimals))
}

/** Whole loan tokens per whole collateral token, 18 decimals; rounds down (`LendLens.collateralPriceE18`). */
export function priceE18FromOracle(oraclePrice: bigint, loanDecimals: number, collateralDecimals: number): bigint {
  return mulDivDown(oraclePrice, 10n ** BigInt(collateralDecimals), 10n ** BigInt(18 + loanDecimals))
}

export interface LendPosition {
  collateral: bigint
  /** Loan tokens owed. */
  debt: bigint
}

/**
 * collateral value x LLTV / debt, WAD; below 10^18 the position can be liquidated. `null` without debt (nothing
 * can be liquidated: "infinite"). Zero when the price is invalid and there is debt, as the lens reports it.
 * Rounds down, so it never looks safer than it is.
 */
export function healthFactor(pos: LendPosition, oraclePrice: bigint, lltv: bigint): bigint | null {
  if (pos.debt === 0n) return null
  if (oraclePrice === 0n) return 0n
  return wDivDown(wMulDown(collateralValue(pos.collateral, oraclePrice), lltv), pos.debt)
}

/**
 * The price (whole loan tokens per whole collateral token, 18 decimals) below which the position can be
 * liquidated; rounds up. `null` without debt; the largest number when debt has no collateral behind it.
 * It does not depend on the oracle (`LendLens._liquidationPriceE18`).
 */
export function liquidationPriceE18(pos: LendPosition, lltv: bigint, loanDecimals: number, collateralDecimals: number): bigint | null {
  if (pos.debt === 0n) return null
  if (pos.collateral === 0n || lltv === 0n) return MAX_UINT256
  return mulDivUp(wDivUp(pos.debt, lltv), 10n ** BigInt(18 + collateralDecimals), pos.collateral * 10n ** BigInt(loanDecimals))
}

export interface LendLimits {
  oraclePrice: bigint
  /** Liquidation limit of the market. */
  lltv: bigint
  /** Borrow limit of the router. */
  borrowLtv: bigint
  /** Loan tokens that can be borrowed or withdrawn right now. */
  liquidity: bigint
}

/** The limit the router applies: its own, or the market's when that is lower. */
export function routerLtv(l: Pick<LendLimits, 'lltv' | 'borrowLtv'>): bigint {
  return min(l.borrowLtv, l.lltv)
}

/** Most debt the router accepts for `collateral`; rounds down (`LendRouter._requireWithinBorrowLtv`). */
export function debtLimit(collateral: bigint, l: Pick<LendLimits, 'oraclePrice' | 'lltv' | 'borrowLtv'>): bigint {
  return wMulDown(collateralValue(collateral, l.oraclePrice), routerLtv(l))
}

/** Extra loan tokens that can be borrowed through the router: the borrow limit and the liquidity applied. */
export function maxBorrow(pos: LendPosition, l: LendLimits): bigint {
  if (l.oraclePrice === 0n) return 0n
  return min(floorSub(debtLimit(pos.collateral, l), pos.debt), l.liquidity)
}

/** Collateral that can be taken out through the router keeping the borrow limit; what must stay is rounded up. */
export function maxWithdrawCollateral(pos: LendPosition, l: Pick<LendLimits, 'oraclePrice' | 'lltv' | 'borrowLtv'>): bigint {
  if (pos.debt === 0n) return pos.collateral
  const limit = routerLtv(l)
  if (l.oraclePrice === 0n || limit === 0n) return 0n
  return floorSub(pos.collateral, mulDivUp(wDivUp(pos.debt, limit), ORACLE_PRICE_SCALE, l.oraclePrice))
}

/**
 * Room to leave under a "maximum" that is exact for one block only: interest accrues every second and the
 * market rounds debt up. A thousandth, at least one unit.
 */
export function withMargin(amount: bigint): bigint {
  if (amount === 0n) return 0n
  const margin = amount / 1000n
  return amount - (margin === 0n ? 1n : margin)
}

/**
 * Allowance for repaying a whole debt: the debt shown plus a thousandth (at least one unit) for the interest
 * that accrues until the transaction confirms. The router takes exactly the debt; the rest is never pulled.
 */
export function repayAllAllowance(debt: bigint): bigint {
  if (debt === 0n) return 0n
  const margin = debt / 1000n
  return debt + (margin === 0n ? 1n : margin)
}

/** The collateral a liquidator gets per unit of debt repaid (WAD): 1 / (1 - 0.3 x (1 - LLTV)), at most 1.15. */
export function liquidationIncentive(lltv: bigint): bigint {
  return min(MAX_LIQUIDATION_INCENTIVE_FACTOR, wDivDown(WAD, WAD - wMulDown(LIQUIDATION_CURSOR, WAD - lltv)))
}

export type LendRisk = 'no-debt' | 'safe' | 'at-risk' | 'liquidatable' | 'unknown'

/**
 * Safe: within the router's borrow limit, so borrowing and unlocking are possible. At risk: above it but not
 * liquidatable. Liquidatable: debt above collateral value x LLTV (Morpho's own comparison). Unknown: there is
 * debt and no valid price.
 */
export function riskOf(pos: LendPosition, l: Pick<LendLimits, 'oraclePrice' | 'lltv' | 'borrowLtv'>): LendRisk {
  if (pos.debt === 0n) return 'no-debt'
  if (l.oraclePrice === 0n) return 'unknown'
  const value = collateralValue(pos.collateral, l.oraclePrice)
  if (wMulDown(value, l.lltv) < pos.debt) return 'liquidatable'
  if (wMulDown(value, routerLtv(l)) < pos.debt) return 'at-risk'
  return 'safe'
}

export type LendAction = 'supply' | 'withdraw' | 'borrow' | 'repay'

export interface LendChange {
  /** Collateral to lock (borrow) or to unlock (repay). */
  collateral: bigint
  /** Loan tokens to borrow or to repay. */
  loan: bigint
  /** Repay: the whole debt. Unlock: all collateral. */
  repayAll?: boolean
  unlockAll?: boolean
}

export type LendRefusal =
  | 'zero-amount'
  | 'insufficient-balance'
  | 'insufficient-collateral-balance'
  | 'above-borrow-limit'
  | 'insufficient-liquidity'
  | 'oracle-invalid'
  | 'more-than-supplied'
  | 'more-than-locked'
  | 'nothing-to-repay'

export const LEND_REFUSAL_TEXT: Record<LendRefusal, string> = {
  'zero-amount': 'Enter an amount',
  'insufficient-balance': 'Your wallet does not hold enough of the loan token.',
  'insufficient-collateral-balance': 'Your wallet does not hold enough OXMR.',
  'above-borrow-limit': 'This would put the debt above the borrow limit for the locked OXMR. Borrow less, repay more or leave more OXMR locked.',
  'insufficient-liquidity': 'The market does not have this much available right now: the rest is lent out. Try a smaller amount or wait for repayments.',
  'oracle-invalid': 'The market has no valid XMR price right now. Borrowing and unlocking OXMR behind a debt are paused until it has; supplying, withdrawing, repaying and locking OXMR still work.',
  'more-than-supplied': 'More than you have supplied.',
  'more-than-locked': 'More than you have locked.',
  'nothing-to-repay': 'There is no debt to repay.',
}

/** The position after locking `collateral` and borrowing `loan`, and why the router would refuse it. */
export function previewBorrow(pos: LendPosition, change: LendChange, l: LendLimits, oxmrBalance: bigint | undefined): { position: LendPosition; refusals: LendRefusal[] } {
  const position = { collateral: pos.collateral + change.collateral, debt: pos.debt + change.loan }
  const refusals: LendRefusal[] = []
  if (change.collateral === 0n && change.loan === 0n) refusals.push('zero-amount')
  if (oxmrBalance !== undefined && change.collateral > oxmrBalance) refusals.push('insufficient-collateral-balance')
  if (change.loan > 0n) {
    if (l.oraclePrice === 0n) refusals.push('oracle-invalid')
    else if (position.debt > debtLimit(position.collateral, l)) refusals.push('above-borrow-limit')
    if (change.loan > l.liquidity) refusals.push('insufficient-liquidity')
  }
  return { position, refusals }
}

/** The position after repaying `loan` and unlocking `collateral`, and why the router would refuse it. */
export function previewRepay(pos: LendPosition, change: LendChange, l: LendLimits, loanBalance: bigint | undefined): { position: LendPosition; repaid: bigint; unlocked: bigint; refusals: LendRefusal[] } {
  const repaid = change.repayAll || change.loan >= pos.debt ? pos.debt : change.loan
  const unlocked = change.unlockAll ? pos.collateral : change.collateral
  const refusals: LendRefusal[] = []
  if (change.loan === 0n && !change.repayAll && unlocked === 0n) refusals.push('zero-amount')
  if ((change.loan > 0n || change.repayAll) && pos.debt === 0n) refusals.push('nothing-to-repay')
  if (loanBalance !== undefined && repaid > loanBalance) refusals.push('insufficient-balance')
  if (unlocked > pos.collateral) refusals.push('more-than-locked')
  const position = { collateral: floorSub(pos.collateral, unlocked), debt: pos.debt - repaid }
  if (unlocked > 0n && unlocked <= pos.collateral && position.debt > 0n) {
    if (l.oraclePrice === 0n) refusals.push('oracle-invalid')
    else if (position.debt > debtLimit(position.collateral, l)) refusals.push('above-borrow-limit')
  }
  return { position, repaid, unlocked, refusals }
}

/** Loan tokens taken as one US dollar each: a raw amount as USD with 18 decimals. */
export function usdE18(amount: bigint, decimals: number): bigint {
  return decimals <= 18 ? amount * 10n ** BigInt(18 - decimals) : amount / 10n ** BigInt(decimals - 18)
}
