/** Limit-order maths (SPEC 4.3). Prices are "tokenOut per tokenIn" unless stated otherwise. */
import { divRound, formatSignificant, parseUnits, pow10 } from './units'

export const MAX_KEEPER_FEE_BPS = 100
export const ORDER_STATUS = ['None', 'Open', 'Filled', 'Cancelled'] as const
export type OrderStatusName = (typeof ORDER_STATUS)[number]

/**
 * `minAmountOut` for selling `amountIn` at a limit price of `priceText` (tokenOut per tokenIn,
 * decimal text). Rounded up, so the order never accepts less than the price the user typed.
 * Returns `null` when the text is not a positive price or the amount is zero.
 */
export function minOutForPrice(amountIn: bigint, decimalsIn: number, decimalsOut: number, priceText: string): bigint | null {
  const price = parseUnitsLoose(priceText)
  if (price === null || price.value === 0n || amountIn === 0n) return null
  // minOut = amountIn / 10^dIn * price * 10^dOut, with price = value / 10^scale.
  return divRound(amountIn * price.value * pow10(decimalsOut), pow10(decimalsIn + price.scale), 'up')
}

/** Parses a decimal price of any number of fraction digits (up to 30) into an exact integer ratio. */
function parseUnitsLoose(text: string): { value: bigint; scale: number } | null {
  const dot = text.indexOf('.')
  const scale = dot === -1 ? 0 : text.length - dot - 1
  if (scale > 30) return null
  const parsed = parseUnits(text, scale)
  return parsed.ok ? { value: parsed.value, scale } : null
}

/** The limit price of an order as a ratio: tokenOut base units per tokenIn base unit, scaled to whole tokens. */
export function limitPrice(amountIn: bigint, minOut: bigint, decimalsIn: number, decimalsOut: number): { numerator: bigint; denominator: bigint } {
  return { numerator: minOut * pow10(decimalsIn), denominator: amountIn * pow10(decimalsOut) }
}

/** Price text both ways: "1 A = x B" and "1 B = y A". */
export function priceBothWays(amountIn: bigint, minOut: bigint, decimalsIn: number, decimalsOut: number, symbolIn: string, symbolOut: string): [string, string] | null {
  if (amountIn === 0n || minOut === 0n) return null
  const p = limitPrice(amountIn, minOut, decimalsIn, decimalsOut)
  return [`1 ${symbolIn} = ${formatSignificant(p.numerator, p.denominator)} ${symbolOut}`, `1 ${symbolOut} = ${formatSignificant(p.denominator, p.numerator)} ${symbolIn}`]
}

/** What the maker receives from a keeper execution at pool output `poolOut`: output minus the keeper fee (rounded down). */
export function makerOutputAfterFee(poolOut: bigint, keeperFeeBps: number): { maker: bigint; keeper: bigint } {
  const keeper = (poolOut * BigInt(keeperFeeBps)) / 10_000n
  return { maker: poolOut - keeper, keeper }
}

/** Share of an order that has been filled, in basis points (0 to 10000). */
export function filledBps(amountIn: bigint, remaining: bigint): number {
  if (amountIn === 0n) return 0
  return Number(((amountIn - remaining) * 10_000n) / amountIn)
}
