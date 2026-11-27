import { describe, expect, it } from 'vitest'
import { ConfigError, contractAddress, parseConfig } from './schema'

const A = (n: number): string => `0x${n.toString(16).padStart(40, '0')}`
const KEY = `0x${'ab'.repeat(32)}`

function valid(): Record<string, unknown> {
  return {
    chain: { id: 31337, name: 'Local devnet', rpcUrl: 'http://localhost:8545', explorerUrl: null, nativeSymbol: 'ETH' },
    monero: { network: 1, confirmations: 10 },
    contracts: { factory: A(1), router: A(2), weth: A(3), bridge: null },
    tokens: [
      { symbol: 'OXMR', name: 'Wrapped Monero', address: A(10), decimals: 12, freezable: false, role: 'oxmr' },
      { symbol: 'WETH', name: 'Wrapped Ether', address: A(3), decimals: 18, freezable: false, role: 'weth' },
      { symbol: 'USDC', name: 'USD Coin', address: A(11), decimals: 6, freezable: true, role: null },
    ],
    signerApis: ['http://localhost:7101'],
    devnet: { toolsUrl: 'http://localhost:7200', testKeys: [KEY] },
  }
}

function problemsOf(mutate: (c: Record<string, any>) => void): readonly string[] {
  const config = valid()
  mutate(config)
  try {
    parseConfig(config)
  } catch (error) {
    if (error instanceof ConfigError) return error.problems
    throw error
  }
  return []
}

describe('parseConfig', () => {
  it('accepts a valid file', () => {
    const config = parseConfig(valid())
    expect(config.chain.id).toBe(31337)
    expect(config.tokens).toHaveLength(3)
    expect(contractAddress(config, 'factory')).toBe(A(1))
    expect(contractAddress(config, 'bridge')).toBeNull()
    expect(contractAddress(config, 'governor')).toBeNull()
    expect(config.devnet?.testKeys).toEqual([KEY])
  })

  it('accepts devnet null, a missing signerApis and unknown extra contract keys', () => {
    const input = valid()
    input.devnet = null
    delete input.signerApis
    ;(input.contracts as Record<string, unknown>).oracle = A(99)
    const config = parseConfig(input)
    expect(config.devnet).toBeNull()
    expect(config.signerApis).toEqual([])
    expect(contractAddress(config, 'oracle')).toBe(A(99))
  })

  it('rejects things that are not an object', () => {
    for (const bad of [null, 5, 'x', []]) expect(() => parseConfig(bad)).toThrow(ConfigError)
  })

  it.each([
    ['missing chain', (c: Record<string, any>) => delete c.chain, 'chain'],
    ['chain id zero', (c: Record<string, any>) => (c.chain.id = 0), 'chain.id'],
    ['chain id as string', (c: Record<string, any>) => (c.chain.id = '31337'), 'chain.id'],
    ['rpc url not http', (c: Record<string, any>) => (c.chain.rpcUrl = 'ftp://x'), 'chain.rpcUrl'],
    ['rpc url garbage', (c: Record<string, any>) => (c.chain.rpcUrl = 'nonsense'), 'chain.rpcUrl'],
    ['explorer url garbage', (c: Record<string, any>) => (c.chain.explorerUrl = 'nope'), 'chain.explorerUrl'],
    ['empty native symbol', (c: Record<string, any>) => (c.chain.nativeSymbol = ''), 'chain.nativeSymbol'],
    ['monero network out of range', (c: Record<string, any>) => (c.monero.network = 7), 'monero.network'],
    ['monero confirmations negative', (c: Record<string, any>) => (c.monero.confirmations = -1), 'monero.confirmations'],
    ['contract not an address', (c: Record<string, any>) => (c.contracts.router = '0x123'), 'contracts.router'],
    ['contracts missing', (c: Record<string, any>) => delete c.contracts, 'contracts'],
    ['tokens not an array', (c: Record<string, any>) => (c.tokens = {}), 'tokens'],
    ['token decimals too large', (c: Record<string, any>) => (c.tokens[2].decimals = 37), 'tokens[2].decimals'],
    ['token decimals fractional', (c: Record<string, any>) => (c.tokens[2].decimals = 6.5), 'tokens[2].decimals'],
    ['token address bad', (c: Record<string, any>) => (c.tokens[2].address = 'USDC'), 'tokens[2].address'],
    ['token freezable not boolean', (c: Record<string, any>) => (c.tokens[2].freezable = 'yes'), 'tokens[2].freezable'],
    ['token role unknown', (c: Record<string, any>) => (c.tokens[2].role = 'king'), 'tokens[2].role'],
    ['duplicate symbol', (c: Record<string, any>) => (c.tokens[2].symbol = 'WETH'), 'appears twice'],
    ['duplicate address', (c: Record<string, any>) => (c.tokens[2].address = A(10)), 'appears twice'],
    ['no oxmr token', (c: Record<string, any>) => (c.tokens[0].role = null), 'oxmr'],
    ['two weth tokens', (c: Record<string, any>) => (c.tokens[2].role = 'weth'), 'more than one'],
    ['weth address mismatch', (c: Record<string, any>) => (c.contracts.weth = A(55)), 'different addresses'],
    ['signer api not a url', (c: Record<string, any>) => (c.signerApis = ['x']), 'signerApis'],
    ['devnet key too short', (c: Record<string, any>) => (c.devnet.testKeys = ['0x12']), 'devnet.testKeys'],
    ['devnet keys missing', (c: Record<string, any>) => delete c.devnet.testKeys, 'devnet.testKeys'],
    ['devnet tools url bad', (c: Record<string, any>) => (c.devnet.toolsUrl = 'zzz'), 'devnet.toolsUrl'],
    ['devnet not an object', (c: Record<string, any>) => (c.devnet = 'on'), 'devnet'],
  ])('reports %s', (_name, mutate, fragment) => {
    const problems = problemsOf(mutate)
    expect(problems.length).toBeGreaterThan(0)
    expect(problems.some((p) => p.includes(fragment))).toBe(true)
  })

  it('reports every problem, not only the first', () => {
    const problems = problemsOf((c) => {
      c.chain.id = 0
      c.chain.rpcUrl = 'x'
      c.monero.network = 9
    })
    expect(problems.length).toBe(3)
  })
})
