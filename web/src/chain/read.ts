import { useQuery } from '@tanstack/react-query'
import { useConfig } from 'wagmi'
import type { Config } from 'wagmi'
import { getPublicClient, readContract } from 'wagmi/actions'
import type { Abi, Address } from 'viem'
import { POLL_MS } from '../constants'
import { DEFAULT_LOG_CHUNK, contractAddress } from '../config/schema'
import type { ChainConfig } from '../config/schema'
import { useAppConfig } from '../config/context'
import { chunkedLogs } from '../lib/logs'

/** Untyped contract read for the ABI modules in src/abi (callers state the result type). */
export function rd<T>(wagmi: Config, address: Address, abi: Abi | readonly unknown[], functionName: string, args: readonly unknown[] = []): Promise<T> {
  return readContract(wagmi, { address, abi, functionName, args } as never) as Promise<T>
}

/** Where event history starts and how many blocks one log query may span (config.json `chain`; set once at start). */
let logRange = { startBlock: 0n, chunk: BigInt(DEFAULT_LOG_CHUNK) }

export function setLogRange(chain: Pick<ChainConfig, 'startBlock' | 'logChunk'>): void {
  logRange = { startBlock: BigInt(chain.startBlock), chunk: BigInt(chain.logChunk) }
}

/**
 * All events of one kind since the deployment (`chain.startBlock`), read in windows of `chain.logChunk` blocks
 * (smaller when the RPC refuses a window as too large): public RPCs refuse one query over the whole chain.
 */
export async function events<T>(wagmi: Config, address: Address, abi: Abi | readonly unknown[], eventName: string, args?: Record<string, unknown>): Promise<T[]> {
  const client = getPublicClient(wagmi)
  if (client === undefined) return []
  const latest = await client.getBlockNumber({ cacheTime: 0 })
  const logs = await chunkedLogs(
    (fromBlock, toBlock) => client.getContractEvents({ address, abi: abi as Abi, eventName, args, fromBlock, toBlock } as never) as Promise<unknown[]>,
    logRange.startBlock,
    latest,
    logRange.chunk,
  )
  return logs as unknown as T[]
}

export function useRead<T>(key: readonly unknown[], fn: (wagmi: Config) => Promise<T>, options: { enabled?: boolean; refetchMs?: number | false } = {}) {
  const wagmi = useConfig()
  return useQuery<T>({
    queryKey: key,
    queryFn: () => fn(wagmi),
    enabled: options.enabled ?? true,
    refetchInterval: options.refetchMs === undefined ? POLL_MS : options.refetchMs,
  })
}

/** Address of a configured contract, or `null`. */
export function useContract(key: string): Address | null {
  return contractAddress(useAppConfig(), key)
}
