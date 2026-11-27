/**
 * Uniswap v2 pool mathematics in integer arithmetic, mirroring `UniswapV2Library`,
 * `UniswapV2Router02._addLiquidity` and `UniswapV2Pair.mint/burn/_mintFee`.
 *
 * The functions fail in the same situations in which the contracts revert, so a quote
 * shown in the app is a quote the chain would honour for the same pool state. The unit
 * tests replay values recorded from a real router and pair on a local chain.
 */
import { MAX_UINT256 } from './units'

export const FEE_NUMERATOR = 997n
export const FEE_DENOMINATOR = 1000n
/** Swap fee in basis points (0.30%). */
export const SWAP_FEE_BPS = 30
/** Pool tokens locked forever by the first deposit. */
export const MINIMUM_LIQUIDITY = 1000n
/** Reserves are stored as `uint112`. */
export const MAX_UINT112 = (1n << 112n) - 1n

export type AmmErrorCode =
  | 'INSUFFICIENT_INPUT_AMOUNT'
  | 'INSUFFICIENT_OUTPUT_AMOUNT'
  | 'INSUFFICIENT_AMOUNT'
  | 'INSUFFICIENT_LIQUIDITY'
  | 'INSUFFICIENT_LIQUIDITY_MINTED'
  | 'INSUFFICIENT_LIQUIDITY_BURNED'
  | 'OVERFLOW'

export class AmmError extends Error {
  readonly code: AmmErrorCode
  constructor(code: AmmErrorCode) {
    super(code)
    this.name = 'AmmError'
    this.code = code
  }
}

function assertUint(value: bigint, name: string): void {
  if (value < 0n) throw new RangeError(`${name} must not be negative`)
}

/** Multiplication that fails where SafeMath's `mul` reverts. */
function mul(a: bigint, b: bigint): bigint {
  const product = a * b
  if (product > MAX_UINT256) throw new AmmError('OVERFLOW')
  return product
}

/** Addition that fails where SafeMath's `add` reverts. */
function add(a: bigint, b: bigint): bigint {
  const sum = a + b
  if (sum > MAX_UINT256) throw new AmmError('OVERFLOW')
  return sum
}

/** `UniswapV2Library.quote`: the amount of B worth `amountA` at the pool's current ratio. */
export function quote(amountA: bigint, reserveA: bigint, reserveB: bigint): bigint {
  assertUint(amountA, 'amountA')
  assertUint(reserveA, 'reserveA')
  assertUint(reserveB, 'reserveB')
  if (amountA === 0n) throw new AmmError('INSUFFICIENT_AMOUNT')
  if (reserveA === 0n || reserveB === 0n) throw new AmmError('INSUFFICIENT_LIQUIDITY')
  return mul(amountA, reserveB) / reserveA
}

/** `UniswapV2Library.getAmountOut`: output of a swap after the 0.30% fee, rounded down. */
export function getAmountOut(amountIn: bigint, reserveIn: bigint, reserveOut: bigint): bigint {
  assertUint(amountIn, 'amountIn')
  assertUint(reserveIn, 'reserveIn')
  assertUint(reserveOut, 'reserveOut')
  if (amountIn === 0n) throw new AmmError('INSUFFICIENT_INPUT_AMOUNT')
  if (reserveIn === 0n || reserveOut === 0n) throw new AmmError('INSUFFICIENT_LIQUIDITY')
  const amountInWithFee = mul(amountIn, FEE_NUMERATOR)
  const numerator = mul(amountInWithFee, reserveOut)
  const denominator = add(mul(reserveIn, FEE_DENOMINATOR), amountInWithFee)
  return numerator / denominator
}

/** `UniswapV2Library.getAmountIn`: input needed for an exact output, rounded up. */
export function getAmountIn(amountOut: bigint, reserveIn: bigint, reserveOut: bigint): bigint {
  assertUint(amountOut, 'amountOut')
  assertUint(reserveIn, 'reserveIn')
  assertUint(reserveOut, 'reserveOut')
  if (amountOut === 0n) throw new AmmError('INSUFFICIENT_OUTPUT_AMOUNT')
  if (reserveIn === 0n || reserveOut === 0n) throw new AmmError('INSUFFICIENT_LIQUIDITY')
  // The contract underflows (amountOut > reserveOut) or divides by zero (equal) here.
  if (amountOut >= reserveOut) throw new AmmError('INSUFFICIENT_LIQUIDITY')
  const numerator = mul(mul(reserveIn, amountOut), FEE_DENOMINATOR)
  const denominator = mul(reserveOut - amountOut, FEE_NUMERATOR)
  return add(numerator / denominator, 1n)
}

/** Reserves of one hop, ordered as (reserve of the token going in, reserve of the token coming out). */
export type HopReserves = readonly [reserveIn: bigint, reserveOut: bigint]

/** `UniswapV2Library.getAmountsOut` over a path of pools. Returns path.length + 1 amounts. */
export function getAmountsOut(amountIn: bigint, hops: readonly HopReserves[]): bigint[] {
  if (hops.length === 0) throw new RangeError('getAmountsOut: empty path')
  const amounts = [amountIn]
  let current = amountIn
  for (const [reserveIn, reserveOut] of hops) {
    current = getAmountOut(current, reserveIn, reserveOut)
    amounts.push(current)
  }
  return amounts
}

/** `UniswapV2Library.getAmountsIn` over a path of pools. Returns path.length + 1 amounts. */
export function getAmountsIn(amountOut: bigint, hops: readonly HopReserves[]): bigint[] {
  if (hops.length === 0) throw new RangeError('getAmountsIn: empty path')
  const amounts = [amountOut]
  let current = amountOut
  for (let i = hops.length - 1; i >= 0; i -= 1) {
    const hop = hops[i]
    if (hop === undefined) throw new RangeError('getAmountsIn: sparse path')
    current = getAmountIn(current, hop[0], hop[1])
    amounts.unshift(current)
  }
  return amounts
}

/**
 * Checks that the pair itself would accept a swap that brings `amountIn` in: the new
 * balance must still fit the `uint112` reserve slot.
 */
export function assertSwapFitsReserves(amountIn: bigint, reserveIn: bigint): void {
  if (reserveIn + amountIn > MAX_UINT112) throw new AmmError('OVERFLOW')
}

/** Integer square root, rounded down (same result as the pair's Babylonian `Math.sqrt`). */
export function sqrt(value: bigint): bigint {
  assertUint(value, 'value')
  if (value < 2n) return value
  // Newton iteration from an upper bound; converges to floor(sqrt(value)).
  let x = 1n << BigInt((value.toString(2).length + 1) >> 1)
  for (;;) {
    const y = (x + value / x) >> 1n
    if (y >= x) return x
    x = y
  }
}

export interface PoolSupplyState {
  reserve0: bigint
  reserve1: bigint
  /** `pair.totalSupply()` */
  totalSupply: bigint
  /** `pair.kLast()`; zero while the protocol fee is off */
  kLast: bigint
  /** whether `factory.feeTo()` is set */
  feeOn: boolean
}

/**
 * Pool tokens that `UniswapV2Pair._mintFee` will mint to the fee recipient at the next
 * deposit or withdrawal (one sixth of the growth of sqrt(k) since the last one).
 */
export function protocolFeeLiquidity(pool: PoolSupplyState): bigint {
  if (!pool.feeOn || pool.kLast === 0n) return 0n
  const rootK = sqrt(mul(pool.reserve0, pool.reserve1))
  const rootKLast = sqrt(pool.kLast)
  if (rootK <= rootKLast) return 0n
  const numerator = mul(pool.totalSupply, rootK - rootKLast)
  const denominator = add(mul(rootK, 5n), rootKLast)
  return numerator / denominator
}

/** Total supply that a deposit or withdrawal made now would be measured against. */
export function effectiveTotalSupply(pool: PoolSupplyState): bigint {
  return pool.totalSupply + protocolFeeLiquidity(pool)
}

/**
 * `UniswapV2Router02._addLiquidity`: the amounts the router actually takes for the
 * desired amounts. An empty pool takes both amounts as given.
 */
export function addLiquidityAmounts(
  amountADesired: bigint,
  amountBDesired: bigint,
  reserveA: bigint,
  reserveB: bigint,
): [amountA: bigint, amountB: bigint] {
  if (reserveA === 0n && reserveB === 0n) return [amountADesired, amountBDesired]
  const amountBOptimal = quote(amountADesired, reserveA, reserveB)
  if (amountBOptimal <= amountBDesired) return [amountADesired, amountBOptimal]
  const amountAOptimal = quote(amountBDesired, reserveB, reserveA)
  if (amountAOptimal > amountADesired) throw new AmmError('INSUFFICIENT_AMOUNT')
  return [amountAOptimal, amountBDesired]
}

/**
 * `UniswapV2Pair.mint`: pool tokens received for a deposit of `amount0` and `amount1`.
 * The first deposit receives sqrt(amount0 * amount1) minus the locked minimum.
 */
export function liquidityMinted(pool: PoolSupplyState, amount0: bigint, amount1: bigint): bigint {
  assertUint(amount0, 'amount0')
  assertUint(amount1, 'amount1')
  if (pool.reserve0 + amount0 > MAX_UINT112 || pool.reserve1 + amount1 > MAX_UINT112) {
    throw new AmmError('OVERFLOW')
  }
  const totalSupply = effectiveTotalSupply(pool)
  let liquidity: bigint
  if (totalSupply === 0n) {
    const root = sqrt(mul(amount0, amount1))
    if (root <= MINIMUM_LIQUIDITY) throw new AmmError('INSUFFICIENT_LIQUIDITY_MINTED')
    liquidity = root - MINIMUM_LIQUIDITY
  } else {
    if (pool.reserve0 === 0n || pool.reserve1 === 0n) throw new AmmError('INSUFFICIENT_LIQUIDITY')
    const by0 = mul(amount0, totalSupply) / pool.reserve0
    const by1 = mul(amount1, totalSupply) / pool.reserve1
    liquidity = by0 < by1 ? by0 : by1
  }
  if (liquidity === 0n) throw new AmmError('INSUFFICIENT_LIQUIDITY_MINTED')
  return liquidity
}

/**
 * `UniswapV2Pair.burn`: the two token amounts paid out for `liquidity` pool tokens,
 * rounded down. Also the value of a position when `liquidity` is a holder's balance.
 */
export function liquidityValue(pool: PoolSupplyState, liquidity: bigint): [amount0: bigint, amount1: bigint] {
  assertUint(liquidity, 'liquidity')
  const totalSupply = effectiveTotalSupply(pool)
  if (totalSupply === 0n || liquidity === 0n) return [0n, 0n]
  if (liquidity > totalSupply) throw new RangeError('liquidity exceeds the total supply')
  return [mul(liquidity, pool.reserve0) / totalSupply, mul(liquidity, pool.reserve1) / totalSupply]
}

/** A ratio of two non-negative integers. */
export interface Ratio {
  numerator: bigint
  denominator: bigint
}

/**
 * Price impact of a trade, not counting the swap fee: how much worse the trade is than
 * trading the same amount at the pools' current price and paying only the fee.
 *
 *   impact = 1 - amountOut / (amountIn * product(reserveOut / reserveIn) * 0.997^hops)
 */
export function priceImpact(amountIn: bigint, amountOut: bigint, hops: readonly HopReserves[]): Ratio {
  if (hops.length === 0) throw new RangeError('priceImpact: empty path')
  if (amountIn <= 0n) throw new RangeError('priceImpact: amountIn must be positive')
  let actual = amountOut
  let ideal = amountIn
  for (const [reserveIn, reserveOut] of hops) {
    if (reserveIn <= 0n || reserveOut <= 0n) throw new AmmError('INSUFFICIENT_LIQUIDITY')
    actual *= reserveIn * FEE_DENOMINATOR
    ideal *= reserveOut * FEE_NUMERATOR
  }
  const loss = ideal > actual ? ideal - actual : 0n
  return { numerator: loss, denominator: ideal }
}

/** Fee taken by one hop, in the hop's input token, rounded up. */
export function swapFee(amountIn: bigint): bigint {
  assertUint(amountIn, 'amountIn')
  const kept = (amountIn * FEE_NUMERATOR) / FEE_DENOMINATOR
  return amountIn - kept
}

/** Lowest acceptable output for a quoted output and a slippage tolerance in basis points. */
export function minimumReceived(amountOut: bigint, slippageBps: number): bigint {
  assertSlippage(slippageBps)
  return (amountOut * BigInt(10_000 - slippageBps)) / 10_000n
}

/** Highest acceptable input for a quoted input and a slippage tolerance in basis points. */
export function maximumSold(amountIn: bigint, slippageBps: number): bigint {
  assertSlippage(slippageBps)
  const product = amountIn * BigInt(10_000 + slippageBps)
  return product === 0n ? 0n : (product - 1n) / 10_000n + 1n
}

function assertSlippage(slippageBps: number): void {
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 5_000) {
    throw new RangeError(`slippage must be between 0 and 5000 basis points, got ${slippageBps}`)
  }
}
