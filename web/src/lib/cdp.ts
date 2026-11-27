/**
 * Collateralised-debt-position maths, mirroring `contracts/stable` (`StableMath`, `CdpEngine`).
 * Collateral is OXMR (12 decimals); OUSD, DAI and prices are 18 decimals; ratios are basis points.
 */
import { mulDivDown, mulDivUp } from './units'

export const COLLATERAL_UNIT = 10n ** 12n
export const BPS = 10_000n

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

/** Collateral ratio in basis points (collateral value / debt), or `null` when there is no debt. */
export function ratioBps(collateral: bigint, debt: bigint, priceE18: bigint): bigint | null {
  if (debt === 0n) return null
  return (collateralValue(collateral, priceE18) * BPS) / debt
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
  borrowFeeBps: bigint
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
  debt: bigint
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
  fee: bigint
}

const after = (_p: CdpParams | null, pos: Position, refusals: Refusal[], fee = 0n): Preview => ({ position: pos, refusals, fee })

export function previewDeposit(pos: Position, amount: bigint): Preview {
  return after(null, { collateral: pos.collateral + amount, debt: pos.debt }, amount === 0n ? ['zero-amount'] : [])
}

export function previewWithdraw(p: CdpParams, pos: Position, amount: bigint): Preview {
  const refusals: Refusal[] = []
  if (amount === 0n) refusals.push('zero-amount')
  if (amount > pos.collateral) refusals.push('insufficient-collateral')
  const next = { collateral: pos.collateral >= amount ? pos.collateral - amount : 0n, debt: pos.debt }
  if (pos.debt > 0n) {
    if (!p.oracleValid) refusals.push('oracle-invalid')
    else if (!isCollateralised(next.collateral, next.debt, p.priceE18, p.borrowRatioBps)) refusals.push('below-borrow-ratio')
  }
  return after(p, next, refusals)
}

export function previewBorrow(p: CdpParams, pos: Position, amount: bigint): Preview {
  const refusals: Refusal[] = []
  const fee = feeUp(amount, p.borrowFeeBps)
  const next = { collateral: pos.collateral, debt: pos.debt + amount + fee }
  if (amount === 0n) refusals.push('zero-amount')
  if (p.borrowingPaused) refusals.push('borrowing-paused')
  if (!p.oracleValid) refusals.push('oracle-invalid')
  else if (!isCollateralised(next.collateral, next.debt, p.priceE18, p.borrowRatioBps)) refusals.push('below-borrow-ratio')
  if (next.debt < p.minDebt) refusals.push('below-min-debt')
  const outstanding = p.totalDebt + p.badDebt + amount + fee
  if (outstanding > p.hardDebtCeiling) refusals.push('hard-ceiling')
  if (outstanding > p.dynamicDebtCeiling) refusals.push('dynamic-ceiling')
  return after(p, next, refusals, fee)
}

export function previewRepay(p: CdpParams, pos: Position, amount: bigint, ousdBalance?: bigint): Preview {
  const refusals: Refusal[] = []
  if (pos.debt === 0n) refusals.push('nothing-to-repay')
  if (amount === 0n) refusals.push('zero-amount')
  const paid = amount > pos.debt ? pos.debt : amount
  const next = { collateral: pos.collateral, debt: pos.debt - paid }
  if (ousdBalance !== undefined && paid > ousdBalance) refusals.push('insufficient-balance')
  if (next.debt !== 0n && next.debt < p.minDebt) refusals.push('below-min-debt')
  return after(p, next, refusals)
}

export const REFUSAL_TEXT: Record<Refusal, string> = {
  'oracle-invalid': 'The price oracle is not valid right now, so borrowing and withdrawing are paused. Depositing and repaying still work.',
  'borrowing-paused': 'Borrowing is paused by the guardian.',
  'below-min-debt': 'The resulting debt would be below the minimum debt (a position must hold zero or at least the minimum).',
  'below-borrow-ratio': 'The resulting collateral ratio would be below the minimum ratio for borrowing or withdrawing.',
  'hard-ceiling': 'This would exceed the hard debt ceiling.',
  'dynamic-ceiling': 'This would exceed the dynamic debt ceiling, which follows the DAI reserve of the oracle pool.',
  'insufficient-collateral': 'You do not have that much collateral deposited.',
  'insufficient-balance': 'You do not hold enough OUSD for this repayment. The borrow fee was added to your debt but not paid out to you, so repaying everything needs a little OUSD from elsewhere (for example from the DAI swap below).',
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
   * Health factor in basis points: collateral value / value the debt needs at the liquidation
   * ratio. 10 000 is exactly the liquidation line; `null` without debt. Rounds down.
   */
  factorBps: bigint | null
  risk: Risk
}

/**
 * Safe: at or above the ratio needed to borrow or withdraw. At risk: below that but still above
 * the liquidation ratio, so no more borrowing or withdrawing. Liquidatable: below the
 * liquidation ratio (the same comparison as the contract, so it never shows safe too late).
 */
export function healthOf(pos: Position, p: Pick<CdpParams, 'priceE18' | 'borrowRatioBps' | 'liquidationRatioBps'>): Health {
  if (pos.debt === 0n) return { factorBps: null, risk: 'no-debt' }
  const needed = requiredValue(pos.debt, p.liquidationRatioBps)
  const factorBps = needed === 0n ? null : (collateralValue(pos.collateral, p.priceE18) * BPS) / needed
  if (!isCollateralised(pos.collateral, pos.debt, p.priceE18, p.liquidationRatioBps)) return { factorBps, risk: 'liquidatable' }
  if (!isCollateralised(pos.collateral, pos.debt, p.priceE18, p.borrowRatioBps)) return { factorBps, risk: 'at-risk' }
  return { factorBps, risk: 'safe' }
}
