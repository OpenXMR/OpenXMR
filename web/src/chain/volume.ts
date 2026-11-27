/** Swap volume of a pair from its `Swap` events (shared by the Pools and Stats pages). */
import { getBlock } from 'wagmi/actions'
import type { Config } from 'wagmi'
import type { Address } from 'viem'
import { uniswapV2PairAbi } from '../abi/uniswapV2Pair'
import { events } from './read'

interface SwapLog {
  blockNumber: bigint
  args: { amount0In: bigint; amount1In: bigint; amount0Out: bigint; amount1Out: bigint }
}

export const DAY = 86_400
/** The pools' swap fee, in basis points of the input. */
export const FEE_BPS = 30n

/** OXMR volume of the pair over the last 24 hours (or the chain's life, if shorter), from Swap events. */
export async function volume(w: Config, pair: Address, oxmrIsToken0: boolean): Promise<{ oxmrVolume: bigint; swaps: number; windowSeconds: number }> {
  const logs = await events<SwapLog>(w, pair, uniswapV2PairAbi, 'Swap')
  const latest = await getBlock(w)
  const first = await getBlock(w, { blockNumber: 1n }).catch(() => latest)
  const windowSeconds = Math.min(DAY, Number(latest.timestamp - first.timestamp))
  const since = latest.timestamp - BigInt(DAY)
  const blocks = [...new Set(logs.map((l) => l.blockNumber))].slice(-400)
  const stamps = new Map<bigint, bigint>()
  await Promise.all(blocks.map(async (b) => stamps.set(b, (await getBlock(w, { blockNumber: b })).timestamp)))
  let total = 0n
  let swaps = 0
  for (const l of logs) {
    const ts = stamps.get(l.blockNumber)
    if (ts === undefined || ts < since) continue
    swaps += 1
    total += oxmrIsToken0 ? l.args.amount0In + l.args.amount0Out : l.args.amount1In + l.args.amount1Out
  }
  return { oxmrVolume: total, swaps, windowSeconds }
}

