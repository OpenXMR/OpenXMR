import { createConfig, injected } from 'wagmi'
import { defineChain, http } from 'viem'
import type { Chain } from 'viem'
import type { AppConfig } from '../config/schema'
import { testWalletConnectors } from './testWallet'

/** The viem chain object, built only from the runtime configuration. */
export function chainFromConfig(config: AppConfig): Chain {
  const { chain } = config
  return defineChain({
    id: chain.id,
    name: chain.name,
    nativeCurrency: { name: chain.nativeSymbol, symbol: chain.nativeSymbol, decimals: 18 },
    rpcUrls: { default: { http: [chain.rpcUrl] } },
    blockExplorers: chain.explorerUrl === null ? undefined : { default: { name: 'Explorer', url: chain.explorerUrl } },
  })
}

export function createWagmiConfig(config: AppConfig) {
  const chain = chainFromConfig(config)
  return createConfig({
    chains: [chain],
    connectors: [injected(), ...testWalletConnectors(config, chain)],
    transports: { [chain.id]: http(config.chain.rpcUrl, { batch: true }) },
    multiInjectedProviderDiscovery: true,
  })
}
