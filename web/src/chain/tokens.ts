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
  return { list, swapList, xmr, oxmr, weth, native, byKey: new Map([...swapList].map((t) => [t.key, t])) }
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
