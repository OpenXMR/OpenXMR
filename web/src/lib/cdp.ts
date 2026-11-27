/**
 * Collateralised-debt-position maths, mirroring `contracts/stable` (`StableMath`, `InterestMath`, `CdpEngine`).
 * Collateral is OXMR (12 decimals); OUSD, DAI and prices are 18 decimals; ratios are basis points.
 * Debt grows with interest: a position stores normalised debt and owes `ceil(normalised * index / 1e27)`.
 */
import { mulDivDown, mulDivUp } from './units'

export const COLLATERAL_UNIT = 10n ** 12n
export const BPS = 10_000n
/** 27-decimal "one" of the interest index. */
export const RAY = 10n ** 27n
const WAD = 10n ** 18n
const SECONDS_PER_YEAR = 365n * 86_400n
/** The highest yearly rate the engine allows (20%), 18 decimals. */
export const MAX_BORROW_RATE_PER_YEAR = 2n * 10n ** 17n
/**
 * "Repay everything" pays the debt of the block the transaction lands in. The wallet must therefore
 * hold the debt shown plus the interest that can accrue until then: this many seconds at the highest
 * rate the engine allows. What is not needed stays in the wallet.
 */
export const REPAY_ALL_WINDOW_SECONDS = 3600n

/** OUSD owed for `normalised` at `index`; rounds up (`InterestMath.toDebt`). */
export function toDebt(normalised: bigint, index: bigint): bigint {
  return mulDivUp(normalised, index, RAY)
}

/** Normalised debt a borrow of `amount` adds; rounds up (`InterestMath.toNormalisedUp`). */
export function toNormalisedUp(amount: bigint, index: bigint): bigint {
  return mulDivUp(amount, RAY, index)
}

/** Normalised debt a repayment of `amount` removes; rounds down (`InterestMath.toNormalisedDown`). */
export function toNormalisedDown(amount: bigint, index: bigint): bigint {
  return mulDivDown(amount, RAY, index)
}

/**
 * Upper bound of the interest `debt` accrues in `seconds` at `ratePerYearE18` (compounded yearly rate,
 * 18 decimals). Linear in time, which is never below the compounded amount within a year; rounds up.
 */
export function interestUpperBound(debt: bigint, ratePerYearE18: bigint, seconds: bigint): bigint {
  return mulDivUp(debt * ratePerYearE18, seconds, WAD * SECONDS_PER_YEAR)
}

/** USD value (18 decimals) of `collateral` piconero at `priceE18`; rounds down. */
export function collateralValue(collateral: bigint, priceE18: bigint): bigint {
  return mulDivDown(collateral, priceE18, COLLATERAL_UNIT)
}

/** USD value that `debt` needs as backing at `ratioBps`; rounds up. */
export function requiredValue(debt: bigint, ratioBps: bigint): bigint {
  return mulDivUp(debt, ratioBps, BPS)
}

export function isCollateralised(collateral: bigint, debt: bigint, priceE18: bigint, ratioBps: bigint): boolean {
  return collateralValue(collateral, priceE18) >= requiredValue(debt, ratioBps)
}

/** Fee on `amount` at `feeBps`; rounds up. */
export function feeUp(amount: bigint, feeBps: bigint): bigint {
  return mulDivUp(amount, feeBps, BPS)
}

/** Highest loan to value for borrowing and withdrawing, basis points (`CdpEngine.maxLtvBps`): 200% -> 5000. */
export function maxLtvBps(borrowRatioBps: bigint): bigint {
  return (BPS * BPS) / borrowRatioBps
}

/**
 * Loan to value above which a position can be liquidated, basis points, rounded up
 * (`CdpEngine.liquidationThresholdBps`): 150% -> 6667. A label only; every decision uses the exact ratio.
 */
export function liquidationThresholdBps(liquidationRatioBps: bigint): bigint {
  return mulDivUp(BPS, BPS, liquidationRatioBps)
}

/**
 * Loan to value in use, basis points: debt / collateral value, rounded up so that it never looks lower
 * than it is. `null` without debt or without collateral value.
 */
export function ltvBps(collateral: bigint, debt: bigint, priceE18: bigint): bigint | null {
  const value = collateralValue(collateral, priceE18)
  if (debt === 0n || value === 0n) return null
  return mulDivUp(debt, BPS, value)
}

/**
 * Health factor with 18 decimals, exactly `CdpEngine.healthFactor`:
 * floor(collateral value * 10^4 * 10^18 / (debt * liquidationRatioBps)). Below 10^18 the position can
 * be liquidated, and only then. `null` without debt.
 */
export function healthFactorE18(collateral: bigint, debt: bigint, priceE18: bigint, liquidationRatio: bigint): bigint | null {
  if (debt === 0n) return null
  return mulDivDown(collateralValue(collateral, priceE18) * BPS, WAD, debt * liquidationRatio)
}

/**
 * The position is liquidatable exactly when the oracle price is BELOW this value (USD per XMR, 18
 * decimals): floor(collateral * p / 1e12) >= ceil(debt * ratio / 1e4) holds iff p >= this value.
 * Returns `null` without debt or collateral.
 */
export function liquidationPrice(collateral: bigint, debt: bigint, liquidationRatioBps: bigint): bigint | null {
  if (debt === 0n || collateral === 0n) return null
  return mulDivUp(requiredValue(debt, liquidationRatioBps), COLLATERAL_UNIT, collateral)
}

export interface CdpParams {
  borrowRatioBps: bigint
  liquidationRatioBps: bigint
  /** Interest per year, compounded, 18 decimals (`borrowRatePerYear`): 3% is 3 * 10^16. */
  borrowRatePerYear: bigint
  /** Interest index at the block that was read, 27 decimals (`borrowIndex`). */
  borrowIndex: bigint
  /** Sum of all normalised debts (`totalNormalisedDebt`); `totalDebt` is this at the index, rounded up. */
  totalNormalisedDebt: bigint
  minDebt: bigint
  hardDebtCeiling: bigint
  dynamicDebtCeiling: bigint
  totalDebt: bigint
  badDebt: bigint
  borrowingPaused: boolean
  oracleValid: boolean
  priceE18: bigint
}

export interface Position {
  collateral: bigint
  /** Debt with the interest up to the block that was read. */
  debt: bigint
  /** The stored number behind the debt (`normalisedDebtOf`). */
  normalisedDebt: bigint
}

export type Refusal =
  | 'oracle-invalid'
  | 'borrowing-paused'
  | 'below-min-debt'
  | 'below-borrow-ratio'
  | 'hard-ceiling'
  | 'dynamic-ceiling'
  | 'insufficient-collateral'
  | 'insufficient-balance'
  | 'nothing-to-repay'
  | 'zero-amount'

export interface Preview {
  position: Position
  /** Reasons the contract would refuse (empty when it would accept). */
  refusals: Refusal[]
  /** Repay only: the whole debt is repaid, so the transaction must ask for "everything", not for an amount. */
  repayAll: boolean
}

const after = (pos: Position, refusals: Refusal[], repayAll = false): Preview => ({ position: pos, refusals, repayAll })

export function previewDeposit(pos: Position, amount: bigint): Preview {
  return after({ ...pos, collateral: pos.collateral + amount }, amount === 0n ? ['zero-amount'] : [])
}

export function previewWithdraw(p: CdpParams, pos: Position, amount: bigint): Preview {
  const refusals: Refusal[] = []
  if (amount === 0n) refusals.push('zero-amount')
  if (amount > pos.collateral) refusals.push('insufficient-collateral')
  const next = { ...pos, collateral: pos.collateral >= amount ? pos.collateral - amount : 0n }
  if (pos.debt > 0n) {
    if (!p.oracleValid) refusals.push('oracle-invalid')
    else if (!isCollateralised(next.collateral, next.debt, p.priceE18, p.borrowRatioBps)) refusals.push('below-borrow-ratio')
  }
  return after(next, refusals)
}

/** The same steps as `CdpEngine.borrow`: normalised debt is added rounded up, and the debt follows from it. */
export function previewBorrow(p: CdpParams, pos: Position, amount: bigint): Preview {
  const refusals: Refusal[] = []
  const added = toNormalisedUp(amount, p.borrowIndex)
  const normalisedDebt = pos.normalisedDebt + added
  const next = { collateral: pos.collateral, debt: toDebt(normalisedDebt, p.borrowIndex), normalisedDebt }
  if (amount === 0n) refusals.push('zero-amount')
  if (p.borrowingPaused) refusals.push('borrowing-paused')
  if (!p.oracleValid) refusals.push('oracle-invalid')
  else if (!isCollateralised(next.collateral, next.debt, p.priceE18, p.borrowRatioBps)) refusals.push('below-borrow-ratio')
  if (next.debt < p.minDebt) refusals.push('below-min-debt')
  const outstanding = toDebt(p.totalNormalisedDebt + added, p.borrowIndex) + p.badDebt
  if (outstanding > p.hardDebtCeiling) refusals.push('hard-ceiling')
  if (outstanding > p.dynamicDebtCeiling) refusals.push('dynamic-ceiling')
  return after(next, refusals)
}

/**
 * The same steps as `CdpEngine.repay`. An amount at or above the debt repays everything: the
 * transaction then asks the engine for the whole debt of the block it lands in (`repayAll`), so no dust
 * is left however much interest accrued since this preview. For that the wallet must hold the debt
 * plus `REPAY_ALL_WINDOW_SECONDS` of interest at the highest rate the engine allows.
 */
export function previewRepay(p: CdpParams, pos: Position, amount: bigint, ousdBalance?: bigint): Preview {
  const refusals: Refusal[] = []
  if (pos.debt === 0n) refusals.push('nothing-to-repay')
  if (amount === 0n) refusals.push('zero-amount')
  const repayAll = pos.debt > 0n && amount >= pos.debt
  if (repayAll) {
    const needed = pos.debt + interestUpperBound(pos.debt, MAX_BORROW_RATE_PER_YEAR, REPAY_ALL_WINDOW_SECONDS)
    if (ousdBalance !== undefined && needed > ousdBalance) refusals.push('insufficient-balance')
    return after({ collateral: pos.collateral, debt: 0n, normalisedDebt: 0n }, refusals, true)
  }
  const removed = toNormalisedDown(amount, p.borrowIndex)
  const normalisedDebt = pos.normalisedDebt > removed ? pos.normalisedDebt - removed : 0n
  const next = { collateral: pos.collateral, debt: toDebt(normalisedDebt, p.borrowIndex), normalisedDebt }
  if (ousdBalance !== undefined && amount > ousdBalance) refusals.push('insufficient-balance')
  if (next.debt !== 0n && next.debt < p.minDebt) refusals.push('below-min-debt')
  return after(next, refusals)
}

export const REFUSAL_TEXT: Record<Refusal, string> = {
  'oracle-invalid': 'The price oracle is not valid right now, so borrowing and withdrawing are paused. Depositing and repaying still work.',
  'borrowing-paused': 'Borrowing is paused by the guardian.',
  'below-min-debt': 'The resulting debt would be below the minimum debt (a position must hold zero or at least the minimum).',
  'below-borrow-ratio': 'The resulting loan to value would be above the maximum for borrowing or withdrawing.',
  'hard-ceiling': 'This would exceed the hard debt ceiling.',
  'dynamic-ceiling': 'This would exceed the dynamic debt ceiling, which follows the DAI reserve of the oracle pool.',
  'insufficient-collateral': 'You do not have that much collateral deposited.',
  'insufficient-balance': 'You do not hold enough OUSD for this repayment. Interest is added to your debt, so repaying everything needs more OUSD than you borrowed, plus a small margin for the interest that accrues until the transaction confirms (what is not needed stays in your wallet). Get it from elsewhere, for example from the DAI swap below.',
  'nothing-to-repay': 'You have no debt.',
  'zero-amount': 'Enter an amount.',
}

/** PSM output: DAI in -> OUSD out. `scale` is 10^(18 - daiDecimals). */
export function psmDaiToOusd(daiIn: bigint, scale: bigint, feeBps: bigint): { out: bigint; fee: bigint } {
  const gross = daiIn * scale
  const fee = feeUp(gross, feeBps)
  return { out: gross - fee, fee }
}

/** PSM output: OUSD in -> DAI out (rounds down). */
export function psmOusdToDai(ousdIn: bigint, scale: bigint, feeBps: bigint): { out: bigint; fee: bigint } {
  const fee = feeUp(ousdIn, feeBps)
  return { out: (ousdIn - fee) / scale, fee }
}

/** How close a position is to liquidation, in plain words. */
export type Risk = 'no-debt' | 'safe' | 'at-risk' | 'liquidatable'

export interface Health {
  /**
   * Health factor with 18 decimals, the engine's own number (`healthFactorE18`): 10^18 is exactly the
   * liquidation line; `null` without debt. Rounds down.
   */
  factorE18: bigint | null
  risk: Risk
}

/**
 * Safe: within the maximum loan to value, so borrowing and withdrawing are possible. At risk: above
 * that but not yet liquidatable, so no more borrowing or withdrawing. Liquidatable: health factor below
 * one (the same comparison as the contract, so it never shows safe too late).
 */
export function healthOf(pos: Pick<Position, 'collateral' | 'debt'>, p: Pick<CdpParams, 'priceE18' | 'borrowRatioBps' | 'liquidationRatioBps'>): Health {
  if (pos.debt === 0n) return { factorE18: null, risk: 'no-debt' }
  const factorE18 = healthFactorE18(pos.collateral, pos.debt, p.priceE18, p.liquidationRatioBps)
  if (!isCollateralised(pos.collateral, pos.debt, p.priceE18, p.liquidationRatioBps)) return { factorE18, risk: 'liquidatable' }
  if (!isCollateralised(pos.collateral, pos.debt, p.priceE18, p.borrowRatioBps)) return { factorE18, risk: 'at-risk' }
  return { factorE18, risk: 'safe' }
}
