import type { Address } from 'viem'
import type { AppConfig, TokenConfig } from '../config/schema'

/** A token as the UI sees it. `address` is `null` for the chain's native coin. */
export interface UiToken {
  /** Stable key: the lower-cased address, or `native`. */
  key: string
  symbol: string
  name: string
  decimals: number
  address: Address | null
  /** The ERC-20 address used in router paths (WETH for the native coin). */
  pathAddress: Address
  freezable: boolean
  isNative: boolean
  /** Monero itself (not an ERC-20): its path address is OXMR; used for "XMR in" and "XMR out" on the Swap page. */
  isXmr?: boolean
  role: TokenConfig['role']
}

/** A pool that does not contain OXMR, with its two tokens resolved. */
export interface ExtraPool {
  a: UiToken
  b: UiToken
  pair: Address
}

export interface TokenSet {
  /** Every ERC-20 token plus the native coin: OXMR first, the native coin right after. */
  list: UiToken[]
  /** `list` plus XMR (second) when a bridge is configured: the token pickers of the Swap page. */
  swapList: UiToken[]
  xmr: UiToken | null
  oxmr: UiToken
  weth: UiToken | null
  native: UiToken | null
  byKey: ReadonlyMap<string, UiToken>
  /** The configured pools without OXMR (`config.pools`). */
  pools: ExtraPool[]
}

export const NATIVE_KEY = 'native'

export function buildTokenSet(config: AppConfig): TokenSet {
  const erc20: UiToken[] = config.tokens.map((t) => ({
    key: t.address.toLowerCase(),
    symbol: t.symbol,
    name: t.name,
    decimals: t.decimals,
    address: t.address,
    pathAddress: t.address,
    freezable: t.freezable,
    isNative: false,
    role: t.role,
  }))
  const oxmr = erc20.find((t) => t.role === 'oxmr')
  if (oxmr === undefined) throw new Error('the configuration has no OXMR token')
  const weth = erc20.find((t) => t.role === 'weth') ?? null
  const native: UiToken | null =
    weth === null
      ? null
      : {
          key: NATIVE_KEY,
          symbol: config.chain.nativeSymbol,
          name: `${config.chain.nativeSymbol} (native coin)`,
          decimals: 18,
          address: null,
          pathAddress: weth.pathAddress,
          freezable: false,
          isNative: true,
          role: null,
        }
  const list = [oxmr, ...(native ? [native] : []), ...erc20.filter((t) => t !== oxmr)]
  const xmr: UiToken | null = config.contracts.bridge
    ? { key: 'xmr', symbol: 'XMR', name: 'Monero (via the bridge)', decimals: 12, address: null, pathAddress: oxmr.pathAddress, freezable: false, isNative: false, isXmr: true, role: null }
    : null
  const swapList = xmr ? [oxmr, xmr, ...list.filter((t) => t !== oxmr)] : list
  const bySymbol = new Map(erc20.map((t) => [t.symbol, t]))
  const pools: ExtraPool[] = config.pools.flatMap((p) => {
    const a = bySymbol.get(p.tokenA)
    const b = bySymbol.get(p.tokenB)
    return a && b ? [{ a, b, pair: p.pair }] : []
  })
  return { list, swapList, xmr, oxmr, weth, native, byKey: new Map([...swapList].map((t) => [t.key, t])), pools }
}

export function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase()
}

/** Hops from `from` to `to`: direct when one side is OXMR, otherwise through OXMR. */
export function routeTokens(from: UiToken, to: UiToken, oxmr: UiToken): UiToken[] | null {
  if (sameAddress(from.pathAddress, to.pathAddress)) return null
  if (sameAddress(from.pathAddress, oxmr.pathAddress) || sameAddress(to.pathAddress, oxmr.pathAddress)) return [from, to]
  return [from, oxmr, to]
}

/** Most pools a swap may cross. */
export const MAX_HOPS = 3

/**
 * The tokens a swap from `from` to `to` passes, as the shortest path over the known pools: OXMR paired with each
 * token of `oxmrPairs` (the hub), plus the configured pools without OXMR (`extra`). At most {@link MAX_HOPS} pools.
 *
 * `oxmrPairs` holds the keys of the tokens that have a pool with OXMR; `null` means "not read yet", and every
 * token is then taken to have one. When the known pools give no path, the answer is the plain rule
 * ({@link routeTokens}: direct when one side is OXMR, otherwise through OXMR), so that the page can say which
 * pool is missing. Among paths of the same length the one found first wins, with OXMR tried first.
 * Returns `null` only when both sides are the same token.
 */
export function findRoute(from: UiToken, to: UiToken, oxmr: UiToken, tokens: readonly UiToken[], extra: readonly ExtraPool[], oxmrPairs: ReadonlySet<string> | null): UiToken[] | null {
  const id = (t: UiToken): string => t.pathAddress.toLowerCase()
  const start = id(from)
  const goal = id(to)
  if (start === goal) return null
  const hub = id(oxmr)
  // One node per ERC-20 address; the native coin and XMR travel as their path token (WETH, OXMR).
  const nodes = new Map<string, UiToken>()
  for (const t of tokens) if (!t.isNative && t.isXmr !== true && !nodes.has(id(t))) nodes.set(id(t), t)
  const edges = new Map<string, string[]>()
  const link = (a: string, b: string): void => {
    edges.set(a, [...(edges.get(a) ?? []), b])
    edges.set(b, [...(edges.get(b) ?? []), a])
  }
  for (const key of nodes.keys()) if (key !== hub && (oxmrPairs === null || oxmrPairs.has(key))) link(hub, key)
  for (const p of extra) if (id(p.a) !== id(p.b)) link(id(p.a), id(p.b))

  const previous = new Map<string, string | null>([[start, null]])
  let frontier = [start]
  for (let hops = 0; hops < MAX_HOPS && !previous.has(goal) && frontier.length > 0; hops += 1) {
    const next: string[] = []
    for (const at of frontier) {
      for (const neighbour of edges.get(at) ?? []) {
        if (previous.has(neighbour)) continue
        previous.set(neighbour, at)
        next.push(neighbour)
      }
    }
    frontier = next
  }
  if (!previous.has(goal)) return routeTokens(from, to, oxmr)
  const middle: UiToken[] = []
  for (let at = previous.get(goal) ?? null; at !== null && at !== start; at = previous.get(at) ?? null) {
    const token = nodes.get(at)
    if (token === undefined) return routeTokens(from, to, oxmr)
    middle.unshift(token)
  }
  return [from, ...middle, to]
}
