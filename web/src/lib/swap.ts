/**
 * Pure planning of swaps and the router calls that carry them out.
 * Everything here is integer arithmetic on base units.
 */
import type { Address } from 'viem'
import { getAmountsIn, getAmountsOut, minimumReceived, maximumSold, priceImpact, swapFee } from './amm'
import type { HopReserves, Ratio } from './amm'

export type SwapMode = 'exactIn' | 'exactOut'

export interface SwapQuote {
  mode: SwapMode
  /** Amounts along the path: `amounts[0]` is the input, the last is the output. */
  amounts: bigint[]
  amountIn: bigint
  amountOut: bigint
  /** Lowest output the swap accepts (exact-in swaps; equals `amountOut` for exact-out). */
  minOut: bigint
  /** Highest input the swap accepts (exact-out swaps; equals `amountIn` for exact-in). */
  maxIn: bigint
  impact: Ratio
  /** Swap fee of the first hop, in the input token. */
  firstHopFee: bigint
}

/**
 * Quotes a swap along `hops` for a fixed input (`exactIn`) or a fixed output (`exactOut`).
 * Throws an {@link AmmError} where the router would revert.
 */
export function planSwap(mode: SwapMode, amount: bigint, hops: readonly HopReserves[], slippageBps: number): SwapQuote {
  const amounts = mode === 'exactIn' ? getAmountsOut(amount, hops) : getAmountsIn(amount, hops)
  const amountIn = amounts[0] as bigint
  const amountOut = amounts[amounts.length - 1] as bigint
  return {
    mode,
    amounts,
    amountIn,
    amountOut,
    minOut: mode === 'exactIn' ? minimumReceived(amountOut, slippageBps) : amountOut,
    maxIn: mode === 'exactOut' ? maximumSold(amountIn, slippageBps) : amountIn,
    impact: priceImpact(amountIn, amountOut, hops),
    firstHopFee: swapFee(amountIn),
  }
}

/** Price impact in basis points, rounded down. */
export function impactBps(impact: Ratio): number {
  if (impact.denominator === 0n) return 0
  return Number((impact.numerator * 10_000n) / impact.denominator)
}

export type SwapFunction =
  | 'swapExactTokensForTokens'
  | 'swapTokensForExactTokens'
  | 'swapExactETHForTokens'
  | 'swapETHForExactTokens'
  | 'swapExactTokensForETH'
  | 'swapTokensForExactETH'

export interface RouterCall {
  functionName: SwapFunction
  args: readonly unknown[]
  value: bigint
}

export interface SwapCallParams {
  quote: SwapQuote
  /** ERC-20 addresses along the path; the native coin is represented by WETH. */
  path: readonly Address[]
  nativeIn: boolean
  nativeOut: boolean
  to: Address
  deadline: bigint
}

/** The router function, arguments and value for a quote (ETH variants when a side is native). */
export function swapCall(p: SwapCallParams): RouterCall {
  const { quote, path, to, deadline } = p
  const path_ = [...path]
  if (quote.mode === 'exactIn') {
    if (p.nativeIn) return { functionName: 'swapExactETHForTokens', args: [quote.minOut, path_, to, deadline], value: quote.amountIn }
    if (p.nativeOut) return { functionName: 'swapExactTokensForETH', args: [quote.amountIn, quote.minOut, path_, to, deadline], value: 0n }
    return { functionName: 'swapExactTokensForTokens', args: [quote.amountIn, quote.minOut, path_, to, deadline], value: 0n }
  }
  if (p.nativeIn) return { functionName: 'swapETHForExactTokens', args: [quote.amountOut, path_, to, deadline], value: quote.maxIn }
  if (p.nativeOut) return { functionName: 'swapTokensForExactETH', args: [quote.amountOut, quote.maxIn, path_, to, deadline], value: 0n }
  return { functionName: 'swapTokensForExactTokens', args: [quote.amountOut, quote.maxIn, path_, to, deadline], value: 0n }
}
