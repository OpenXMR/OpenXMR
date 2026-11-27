import { describe, expect, it } from 'vitest'
import { parseConfig } from '../config/schema'
import type { AppConfig } from '../config/schema'
import { TestWalletUnavailableError, testWallet, testWalletAddress, testWalletConnectors } from './testWallet'
import { chainFromConfig, createWagmiConfig } from './wagmiConfig'

// The first well-known Anvil test key (public, development only) and its address.
const ANVIL_KEY_0 = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'
const ANVIL_ADDRESS_0 = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266'

function config(devnet: unknown): AppConfig {
  const a = (n: number): string => `0x${n.toString(16).padStart(40, '0')}`
  return parseConfig({
    chain: { id: 31337, name: 'Local', rpcUrl: 'http://127.0.0.1:8555', explorerUrl: null, nativeSymbol: 'ETH' },
    monero: { network: 1, confirmations: 10 },
    contracts: { factory: a(1), router: a(2) },
    tokens: [{ symbol: 'OXMR', name: 'Wrapped Monero', address: a(3), decimals: 12, freezable: false, role: 'oxmr' }],
    devnet,
  })
}

describe('local test wallet', () => {
  it('cannot be created when config.devnet is null', () => {
    const cfg = config(null)
    expect(() => testWallet(cfg, chainFromConfig(cfg), 0)).toThrow(TestWalletUnavailableError)
  })

  it('offers no connector and no address when config.devnet is null', () => {
    const cfg = config(null)
    expect(testWalletConnectors(cfg, chainFromConfig(cfg))).toEqual([])
    expect(testWalletAddress(cfg, 0)).toBeNull()
  })

  it('is absent from the wagmi connector list on a public network', () => {
    const wagmi = createWagmiConfig(config(null))
    expect(wagmi.connectors.some((c) => c.type === 'xmrdexTestWallet')).toBe(false)
  })

  it('refuses a key index that the config does not have', () => {
    const cfg = config({ toolsUrl: null, testKeys: [ANVIL_KEY_0] })
    expect(() => testWallet(cfg, chainFromConfig(cfg), 1)).toThrow(TestWalletUnavailableError)
  })

  it('exists, labelled as a test wallet, when config.devnet has keys', async () => {
    const cfg = config({ toolsUrl: null, testKeys: [ANVIL_KEY_0] })
    const wagmi = createWagmiConfig(cfg)
    const connector = wagmi.connectors.find((c) => c.type === 'xmrdexTestWallet')
    expect(connector).toBeDefined()
    expect(connector?.name.startsWith('Test wallet')).toBe(true)
    expect(testWalletAddress(cfg, 0)).toBe(ANVIL_ADDRESS_0)
    const provider = (await connector?.getProvider()) as { request: (a: { method: string }) => Promise<unknown> }
    expect(await provider.request({ method: 'eth_accounts' })).toEqual([ANVIL_ADDRESS_0])
  })
})
