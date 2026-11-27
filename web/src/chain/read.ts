import { useQuery } from '@tanstack/react-query'
import { useConfig } from 'wagmi'
import type { Config } from 'wagmi'
import { getPublicClient, readContract } from 'wagmi/actions'
import type { Abi, Address } from 'viem'
import { POLL_MS } from '../constants'
import { contractAddress } from '../config/schema'
import { useAppConfig } from '../config/context'

/** Untyped contract read for the ABI modules in src/abi (callers state the result type). */
export function rd<T>(wagmi: Config, address: Address, abi: Abi | readonly unknown[], functionName: string, args: readonly unknown[] = []): Promise<T> {
  return readContract(wagmi, { address, abi, functionName, args } as never) as Promise<T>
}

/** All events of one kind from the start of the chain (the devnet is small; see README for public chains). */
export async function events<T>(wagmi: Config, address: Address, abi: Abi | readonly unknown[], eventName: string, args?: Record<string, unknown>): Promise<T[]> {
  const client = getPublicClient(wagmi)
  if (client === undefined) return []
  const logs = await client.getContractEvents({ address, abi: abi as Abi, eventName, args, fromBlock: 0n } as never)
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
