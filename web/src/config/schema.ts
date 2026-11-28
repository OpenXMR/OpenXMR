/**
 * Validation of `/config.json` (SPEC 5.5). Hand-written so the checks and messages stay
 * small and exact; every problem found is reported, not only the first.
 */
import { isAddress } from 'viem'
import type { Address, Hex } from 'viem'

export const TOKEN_ROLES = ['oxmr', 'weth', 'ousd', 'dai'] as const
export type TokenRole = (typeof TOKEN_ROLES)[number]

export interface ChainConfig {
  id: number
  name: string
  rpcUrl: string
  explorerUrl: string | null
  nativeSymbol: string
  /** First block of the event history (the deployment's first block). Optional in the file; default 0. */
  startBlock: number
  /** Most blocks per `eth_getLogs` request. Optional in the file; default {@link DEFAULT_LOG_CHUNK}. */
  logChunk: number
}

/** Blocks per `eth_getLogs` when config.json names no `chain.logChunk`. */
export const DEFAULT_LOG_CHUNK = 2000

export interface TokenConfig {
  symbol: string
  name: string
  address: Address
  decimals: number
  freezable: boolean
  role: TokenRole | null
}

export interface DevnetConfig {
  toolsUrl: string | null
  testKeys: Hex[]
}

/** A pool that does not contain OXMR (OXMR pools are found through the factory). */
export interface PoolConfig {
  /** Token symbols as in `tokens`. */
  tokenA: string
  tokenB: string
  pair: Address
}

/** One lending market the app may show. */
export interface LendMarketConfig {
  /** Symbol of the loan token, as in `tokens`. */
  loanToken: string
  /** The market id (32 bytes). */
  id: Hex
  oracle: Address
}

export interface AppConfig {
  chain: ChainConfig
  monero: { network: number; confirmations: number }
  /** Contract addresses by key; absent or null keys are `null` here. */
  contracts: Readonly<Record<string, Address | null>>
  tokens: TokenConfig[]
  signerApis: string[]
  devnet: DevnetConfig | null
  /** Deposit swaps ("XMR in"): the keeper the app names in new intents, or `null` for none. */
  depositSwap: { keeper: Address | null }
  /** Pools without OXMR; empty when there is none. */
  pools: PoolConfig[]
  /** The lending markets; `null` when the lending market is not deployed. The app shows these ids and no others. */
  lend: { markets: LendMarketConfig[] } | null
}

export class ConfigError extends Error {
  readonly problems: readonly string[]
  constructor(problems: readonly string[]) {
    super(`Invalid configuration: ${problems.join('; ')}`)
    this.name = 'ConfigError'
    this.problems = problems
  }
}

type Json = Record<string, unknown>

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isHttpUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

function isUint(value: unknown, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max
}

const PRIVATE_KEY = /^0x[0-9a-fA-F]{64}$/
const BYTES32 = /^0x[0-9a-fA-F]{64}$/

/** Parses and validates the decoded JSON; throws {@link ConfigError} listing every problem. */
export function parseConfig(input: unknown): AppConfig {
  const problems: string[] = []
  const bad = (message: string): void => {
    problems.push(message)
  }
  if (!isObject(input)) throw new ConfigError(['the file must contain a JSON object'])

  // chain
  const chainIn = input.chain
  let chain: ChainConfig = { id: 0, name: '', rpcUrl: '', explorerUrl: null, nativeSymbol: 'ETH', startBlock: 0, logChunk: DEFAULT_LOG_CHUNK }
  if (!isObject(chainIn)) bad('chain: missing or not an object')
  else {
    if (!isUint(chainIn.id) || chainIn.id === 0) bad('chain.id: must be a positive integer')
    if (!isNonEmptyString(chainIn.name)) bad('chain.name: must be a non-empty string')
    if (!isHttpUrl(chainIn.rpcUrl)) bad('chain.rpcUrl: must be an http(s) URL')
    if (chainIn.explorerUrl !== null && chainIn.explorerUrl !== undefined && !isHttpUrl(chainIn.explorerUrl)) {
      bad('chain.explorerUrl: must be an http(s) URL or null')
    }
    if (!isNonEmptyString(chainIn.nativeSymbol)) bad('chain.nativeSymbol: must be a non-empty string')
    if (chainIn.startBlock !== undefined && !isUint(chainIn.startBlock)) bad('chain.startBlock: must be a block number (an integer >= 0)')
    if (chainIn.logChunk !== undefined && (!isUint(chainIn.logChunk, 1_000_000) || chainIn.logChunk === 0)) bad('chain.logChunk: must be an integer from 1 to 1000000')
    chain = {
      id: Number(chainIn.id),
      name: String(chainIn.name),
      rpcUrl: String(chainIn.rpcUrl),
      explorerUrl: typeof chainIn.explorerUrl === 'string' ? chainIn.explorerUrl.replace(/\/+$/, '') : null,
      nativeSymbol: String(chainIn.nativeSymbol),
      startBlock: isUint(chainIn.startBlock) ? chainIn.startBlock : 0,
      logChunk: isUint(chainIn.logChunk, 1_000_000) && chainIn.logChunk > 0 ? chainIn.logChunk : DEFAULT_LOG_CHUNK,
    }
  }

  // monero
  const moneroIn = input.monero
  let monero = { network: 0, confirmations: 10 }
  if (!isObject(moneroIn)) bad('monero: missing or not an object')
  else {
    if (!isUint(moneroIn.network, 2)) bad('monero.network: must be 0 (mainnet), 1 (testnet) or 2 (stagenet)')
    if (!isUint(moneroIn.confirmations, 1000)) bad('monero.confirmations: must be an integer from 0 to 1000')
    monero = { network: Number(moneroIn.network), confirmations: Number(moneroIn.confirmations) }
  }

  // contracts
  const contracts: Record<string, Address | null> = {}
  const contractsIn = input.contracts
  if (!isObject(contractsIn)) bad('contracts: missing or not an object')
  else {
    for (const [key, value] of Object.entries(contractsIn)) {
      if (value === null || value === undefined) contracts[key] = null
      else if (typeof value === 'string' && isAddress(value, { strict: false })) contracts[key] = value
      else bad(`contracts.${key}: must be a 0x address or null`)
    }
  }

  // tokens
  const tokens: TokenConfig[] = []
  if (!Array.isArray(input.tokens)) bad('tokens: missing or not an array')
  else {
    const seenSymbols = new Set<string>()
    const seenAddresses = new Set<string>()
    input.tokens.forEach((entry: unknown, index: number) => {
      const where = `tokens[${index}]`
      if (!isObject(entry)) return bad(`${where}: not an object`)
      let ok = true
      const fail = (message: string): void => {
        ok = false
        bad(`${where}.${message}`)
      }
      if (!isNonEmptyString(entry.symbol)) fail('symbol: must be a non-empty string')
      if (!isNonEmptyString(entry.name)) fail('name: must be a non-empty string')
      if (typeof entry.address !== 'string' || !isAddress(entry.address, { strict: false })) fail('address: must be a 0x address')
      if (!isUint(entry.decimals, 36)) fail('decimals: must be an integer from 0 to 36')
      if (typeof entry.freezable !== 'boolean') fail('freezable: must be true or false')
      const role = entry.role ?? null
      if (role !== null && !TOKEN_ROLES.includes(role as TokenRole)) fail(`role: must be null or one of ${TOKEN_ROLES.join(', ')}`)
      if (!ok) return
      const symbol = String(entry.symbol)
      const address = String(entry.address).toLowerCase()
      if (seenSymbols.has(symbol)) bad(`${where}.symbol: "${symbol}" appears twice`)
      if (seenAddresses.has(address)) bad(`${where}.address: appears twice`)
      seenSymbols.add(symbol)
      seenAddresses.add(address)
      tokens.push({
        symbol,
        name: String(entry.name),
        address: String(entry.address) as Address,
        decimals: Number(entry.decimals),
        freezable: entry.freezable === true,
        role: role as TokenRole | null,
      })
    })
    for (const role of ['oxmr', 'weth'] as const) {
      if (tokens.filter((t) => t.role === role).length > 1) bad(`tokens: more than one token has role "${role}"`)
    }
    if (!tokens.some((t) => t.role === 'oxmr')) bad('tokens: exactly one token must have role "oxmr"')
    for (const [key, role] of [['oxmr', 'oxmr'], ['weth', 'weth']] as const) {
      const fromContracts = contracts[key]
      const fromTokens = tokens.find((t) => t.role === role)
      if (fromContracts && fromTokens && fromContracts.toLowerCase() !== fromTokens.address.toLowerCase()) {
        bad(`contracts.${key} and the token with role "${role}" have different addresses`)
      }
    }
  }

  // signer APIs
  let signerApis: string[] = []
  if (input.signerApis !== undefined) {
    if (!Array.isArray(input.signerApis) || !input.signerApis.every(isHttpUrl)) bad('signerApis: must be an array of http(s) URLs')
    else signerApis = [...(input.signerApis as string[])]
  }

  // devnet
  let devnet: DevnetConfig | null = null
  const devnetIn = input.devnet
  if (devnetIn !== null && devnetIn !== undefined) {
    if (!isObject(devnetIn)) bad('devnet: must be an object or null')
    else {
      if (devnetIn.toolsUrl !== null && devnetIn.toolsUrl !== undefined && !isHttpUrl(devnetIn.toolsUrl)) {
        bad('devnet.toolsUrl: must be an http(s) URL or null')
      }
      const keys = devnetIn.testKeys
      if (!Array.isArray(keys) || !keys.every((k) => typeof k === 'string' && PRIVATE_KEY.test(k))) {
        bad('devnet.testKeys: must be an array of 0x-prefixed 32-byte hex keys')
      } else {
        devnet = { toolsUrl: typeof devnetIn.toolsUrl === 'string' ? devnetIn.toolsUrl : null, testKeys: keys as Hex[] }
      }
    }
  }

  // deposit swaps
  const depositSwap: { keeper: Address | null } = { keeper: null }
  const swapIn = input.depositSwap
  if (swapIn !== null && swapIn !== undefined) {
    if (!isObject(swapIn)) bad('depositSwap: must be an object or null')
    else if (swapIn.keeper !== null && swapIn.keeper !== undefined) {
      if (typeof swapIn.keeper !== 'string' || !isAddress(swapIn.keeper, { strict: false })) bad('depositSwap.keeper: must be a 0x address or null')
      else if (/^0x0{40}$/.test(swapIn.keeper)) bad('depositSwap.keeper: must not be the zero address (use null for no keeper)')
      else depositSwap.keeper = swapIn.keeper
    }
  }

  // pools without OXMR
  const symbols = new Set(tokens.map((t) => t.symbol))
  const pools: PoolConfig[] = []
  const poolsIn = input.pools
  if (poolsIn !== null && poolsIn !== undefined) {
    if (!Array.isArray(poolsIn)) bad('pools: must be an array')
    else {
      const seen = new Set<string>()
      poolsIn.forEach((entry: unknown, index: number) => {
        const where = `pools[${index}]`
        if (!isObject(entry)) return bad(`${where}: not an object`)
        let ok = true
        for (const side of ['tokenA', 'tokenB'] as const) {
          const symbol = entry[side]
          if (!isNonEmptyString(symbol) || !symbols.has(symbol)) {
            ok = false
            bad(`${where}.${side}: must be the symbol of a token in tokens`)
          }
        }
        if (typeof entry.pair !== 'string' || !isAddress(entry.pair, { strict: false })) {
          ok = false
          bad(`${where}.pair: must be a 0x address`)
        }
        if (!ok) return
        const a = String(entry.tokenA)
        const b = String(entry.tokenB)
        if (a === b) return bad(`${where}: tokenA and tokenB are the same token`)
        const key = [a, b].sort().join('/')
        if (seen.has(key)) return bad(`${where}: the ${a}/${b} pool appears twice`)
        seen.add(key)
        pools.push({ tokenA: a, tokenB: b, pair: String(entry.pair) as Address })
      })
    }
  }

  // lending markets
  let lend: AppConfig['lend'] = null
  const lendIn = input.lend
  if (lendIn !== null && lendIn !== undefined) {
    if (!isObject(lendIn)) bad('lend: must be an object or null')
    else if (!Array.isArray(lendIn.markets)) bad('lend.markets: must be an array')
    else {
      const markets: LendMarketConfig[] = []
      const seenIds = new Set<string>()
      const seenTokens = new Set<string>()
      lendIn.markets.forEach((entry: unknown, index: number) => {
        const where = `lend.markets[${index}]`
        if (!isObject(entry)) return bad(`${where}: not an object`)
        let ok = true
        const fail = (message: string): void => {
          ok = false
          bad(`${where}.${message}`)
        }
        if (!isNonEmptyString(entry.loanToken) || !symbols.has(entry.loanToken)) fail('loanToken: must be the symbol of a token in tokens')
        if (typeof entry.id !== 'string' || !BYTES32.test(entry.id)) fail('id: must be 32 bytes of 0x-prefixed hex')
        if (typeof entry.oracle !== 'string' || !isAddress(entry.oracle, { strict: false })) fail('oracle: must be a 0x address')
        if (!ok) return
        const id = String(entry.id).toLowerCase()
        const loanToken = String(entry.loanToken)
        if (seenIds.has(id)) return bad(`${where}.id: appears twice`)
        if (seenTokens.has(loanToken)) return bad(`${where}.loanToken: "${loanToken}" has two markets`)
        seenIds.add(id)
        seenTokens.add(loanToken)
        markets.push({ loanToken, id: id as Hex, oracle: String(entry.oracle) as Address })
      })
      lend = { markets }
    }
  }

  if (problems.length > 0) throw new ConfigError(problems)
  return { chain, monero, contracts, tokens, signerApis, devnet, depositSwap, pools, lend }
}

/** Address for a contract key, or `null` when absent. Pages use this to decide whether they exist. */
export function contractAddress(config: AppConfig, key: string): Address | null {
  return config.contracts[key] ?? null
}
