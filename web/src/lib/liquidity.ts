/** Router calls for adding and removing liquidity, including the native-coin (ETH) variants. */
import type { Address } from 'viem'

export interface Side {
  /** ERC-20 address (WETH for the native coin). */
  address: Address
  /** True when the user pays or receives the native coin on this side. */
  native: boolean
}

export interface LiquidityCall {
  functionName: 'addLiquidity' | 'addLiquidityETH' | 'removeLiquidity' | 'removeLiquidityETH'
  args: readonly unknown[]
  value: bigint
}

export interface AddParams {
  a: Side
  b: Side
  amountA: bigint
  amountB: bigint
  minA: bigint
  minB: bigint
  to: Address
  deadline: bigint
}

export function addLiquidityCall(p: AddParams): LiquidityCall {
  if (p.a.native && p.b.native) throw new Error('both sides are the native coin')
  if (p.a.native) {
    return { functionName: 'addLiquidityETH', args: [p.b.address, p.amountB, p.minB, p.minA, p.to, p.deadline], value: p.amountA }
  }
  if (p.b.native) {
    return { functionName: 'addLiquidityETH', args: [p.a.address, p.amountA, p.minA, p.minB, p.to, p.deadline], value: p.amountB }
  }
  return {
    functionName: 'addLiquidity',
    args: [p.a.address, p.b.address, p.amountA, p.amountB, p.minA, p.minB, p.to, p.deadline],
    value: 0n,
  }
}

export interface RemoveParams {
  a: Side
  b: Side
  liquidity: bigint
  minA: bigint
  minB: bigint
  to: Address
  deadline: bigint
}

export function removeLiquidityCall(p: RemoveParams): LiquidityCall {
  if (p.a.native && p.b.native) throw new Error('both sides are the native coin')
  if (p.a.native) return { functionName: 'removeLiquidityETH', args: [p.b.address, p.liquidity, p.minB, p.minA, p.to, p.deadline], value: 0n }
  if (p.b.native) return { functionName: 'removeLiquidityETH', args: [p.a.address, p.liquidity, p.minA, p.minB, p.to, p.deadline], value: 0n }
  return { functionName: 'removeLiquidity', args: [p.a.address, p.b.address, p.liquidity, p.minA, p.minB, p.to, p.deadline], value: 0n }
}
