/**
 * The list of pages. Adding a page is adding one entry here: the navigation, the routes and
 * the "hide when the contracts are not configured" rule all read this list.
 */
import type { ComponentType } from 'react'
import { contractAddress } from '../config/schema'
import type { AppConfig } from '../config/schema'
import { BorrowPage } from './BorrowPage'
import { BridgePage } from './BridgePage'
import { DevnetPage } from './DevnetPage'
import { LendPage } from './LendPage'
import { OrdersPage } from './OrdersPage'
import { PoolsPage } from './PoolsPage'
import { StatsPage } from './StatsPage'
import { SwapPage } from './SwapPage'
import { VotePage } from './VotePage'

export interface PageDef {
  path: string
  label: string
  component: ComponentType
  /** The page exists only when this returns true for the loaded configuration. */
  available: (config: AppConfig) => boolean
}

const hasAmm = (config: AppConfig): boolean => contractAddress(config, 'factory') !== null && contractAddress(config, 'router') !== null

const has = (config: AppConfig, ...keys: string[]): boolean => keys.every((k) => contractAddress(config, k) !== null)

export const PAGES: readonly PageDef[] = [
  { path: '/swap', label: 'Swap', component: SwapPage, available: hasAmm },
  { path: '/pools', label: 'Pools', component: PoolsPage, available: hasAmm },
  { path: '/bridge', label: 'Bridge', component: BridgePage, available: (c) => has(c, 'bridge', 'oxmr') },
  { path: '/orders', label: 'Orders', component: OrdersPage, available: (c) => hasAmm(c) && has(c, 'limitOrders') },
  { path: '/vote', label: 'Vote', component: VotePage, available: (c) => hasAmm(c) && has(c, 'lpVotes', 'governor', 'timelock') },
  { path: '/borrow', label: 'Borrow', component: BorrowPage, available: (c) => has(c, 'cdpEngine', 'psm', 'ousd') && c.tokens.some((t) => t.role === 'ousd') && c.tokens.some((t) => t.role === 'dai') },
  { path: '/lend', label: 'Lend', component: LendPage, available: (c) => has(c, 'morpho', 'lendRouter', 'lendLens', 'oxmr') && c.lend !== null && c.lend.markets.length > 0 },
  { path: '/stats', label: 'Stats', component: StatsPage, available: hasAmm },
  { path: '/devnet', label: 'Devnet', component: DevnetPage, available: (c) => c.devnet !== null },
]

export function availablePages(config: AppConfig): PageDef[] {
  return PAGES.filter((page) => page.available(config))
}
