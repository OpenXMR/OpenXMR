import { useQuery } from '@tanstack/react-query'
import { useConfig, useConnection } from 'wagmi'
import type { Address } from 'viem'
import { POLL_MS } from '../constants'
import { contractAddress } from '../config/schema'
import { useAppConfig } from '../config/context'
import { readPairAddress, readPool, readTokenBalance } from './reads'
import type { PoolInfo } from './reads'
import type { UiToken } from './tokens'

/** Factory and router addresses; the pages in this round exist only when both are configured. */
export function useAmmAddresses(): { factory: Address; router: Address } | null {
  const config = useAppConfig()
  const factory = contractAddress(config, 'factory')
  const router = contractAddress(config, 'router')
  return factory && router ? { factory, router } : null
}

/** Live state of the pool for two ERC-20 addresses; `null` data when the pool does not exist. */
export function usePool(a: Address | null, b: Address | null) {
  const wagmi = useConfig()
  const amm = useAmmAddresses()
  return useQuery<PoolInfo | null>({
    queryKey: ['pool', amm?.factory, a?.toLowerCase(), b?.toLowerCase()],
    queryFn: () => readPool(wagmi, (amm as { factory: Address }).factory, a as Address, b as Address),
    enabled: amm !== null && a !== null && b !== null,
    refetchInterval: POLL_MS,
  })
}

/** Balance of the connected account in a token (or the native coin). */
export function useTokenBalance(token: UiToken | null) {
  const wagmi = useConfig()
  const { address } = useConnection()
  return useQuery<bigint>({
    queryKey: ['balance', address, token?.key],
    queryFn: () => readTokenBalance(wagmi, address as Address, (token as UiToken).address),
    enabled: address !== undefined && token !== null,
    refetchInterval: POLL_MS,
  })
}

/** Balance of any ERC-20 (e.g. a pair's LP token) for the connected account. */
export function useLpBalance(pair: Address | null) {
  const wagmi = useConfig()
  const { address } = useConnection()
  return useQuery<bigint>({
    queryKey: ['lp-balance', address, pair?.toLowerCase()],
    queryFn: () => readTokenBalance(wagmi, address as Address, pair),
    enabled: address !== undefined && pair !== null,
    refetchInterval: POLL_MS,
  })
}

/** The configured tokens that have a pair with `base` in the (gated) factory; creating pairs is governance's job. */
export function useExistingPairs(base: UiToken, others: readonly UiToken[]) {
  const wagmi = useConfig()
  const amm = useAmmAddresses()
  return useQuery<string[]>({
    queryKey: ['pairs', amm?.factory, base.key, others.map((t) => t.key).join(',')],
    queryFn: async () => {
      const found = await Promise.all(
        others.map(async (t) => ((await readPairAddress(wagmi, (amm as { factory: Address }).factory, base.pathAddress, t.pathAddress)) === null ? null : t.key)),
      )
      return found.filter((k): k is string => k !== null)
    },
    enabled: amm !== null,
    refetchInterval: POLL_MS * 2,
  })
}
