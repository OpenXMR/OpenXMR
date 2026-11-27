import { getBalance, readContract } from 'wagmi/actions'
import type { Config } from 'wagmi'
import { zeroAddress } from 'viem'
import type { Address } from 'viem'
import { erc20Abi } from '../abi/erc20'
import { uniswapV2FactoryAbi } from '../abi/uniswapV2Factory'
import { uniswapV2PairAbi } from '../abi/uniswapV2Pair'
import type { HopReserves, PoolSupplyState } from '../lib/amm'

export interface PoolInfo extends PoolSupplyState {
  pair: Address
  token0: Address
  token1: Address
}

export async function readFeeTo(config: Config, factory: Address): Promise<Address | null> {
  const feeTo = await readContract(config, { address: factory, abi: uniswapV2FactoryAbi, functionName: 'feeTo' })
  return feeTo === zeroAddress ? null : feeTo
}

export async function readPairAddress(config: Config, factory: Address, a: Address, b: Address): Promise<Address | null> {
  const pair = await readContract(config, { address: factory, abi: uniswapV2FactoryAbi, functionName: 'getPair', args: [a, b] })
  return pair === zeroAddress ? null : pair
}

/** Reads a pool; `null` when the pair does not exist. */
export async function readPool(config: Config, factory: Address, a: Address, b: Address): Promise<PoolInfo | null> {
  const pair = await readPairAddress(config, factory, a, b)
  if (pair === null) return null
  const read = <T extends 'getReserves' | 'token0' | 'token1' | 'totalSupply' | 'kLast'>(functionName: T) =>
    readContract(config, { address: pair, abi: uniswapV2PairAbi, functionName } as never) as Promise<unknown>
  const [reserves, token0, token1, totalSupply, kLast, feeTo] = await Promise.all([
    read('getReserves'),
    read('token0'),
    read('token1'),
    read('totalSupply'),
    read('kLast'),
    readFeeTo(config, factory),
  ])
  const [reserve0, reserve1] = reserves as readonly [bigint, bigint, number]
  return {
    pair,
    token0: token0 as Address,
    token1: token1 as Address,
    reserve0,
    reserve1,
    totalSupply: totalSupply as bigint,
    kLast: kLast as bigint,
    feeOn: feeTo !== null,
  }
}

/** Reserves of a pool ordered (token going in, token coming out). */
export function hopReserves(pool: PoolInfo, tokenIn: Address): HopReserves {
  const inIs0 = pool.token0.toLowerCase() === tokenIn.toLowerCase()
  return inIs0 ? [pool.reserve0, pool.reserve1] : [pool.reserve1, pool.reserve0]
}

/** Reserve of `token` in the pool. */
export function reserveOf(pool: PoolInfo, token: Address): bigint {
  return pool.token0.toLowerCase() === token.toLowerCase() ? pool.reserve0 : pool.reserve1
}

export async function readTokenBalance(config: Config, owner: Address, token: Address | null): Promise<bigint> {
  if (token === null) return (await getBalance(config, { address: owner })).value
  return readContract(config, { address: token, abi: erc20Abi, functionName: 'balanceOf', args: [owner] })
}

export async function readAllowance(config: Config, token: Address, owner: Address, spender: Address): Promise<bigint> {
  return readContract(config, { address: token, abi: erc20Abi, functionName: 'allowance', args: [owner, spender] })
}
