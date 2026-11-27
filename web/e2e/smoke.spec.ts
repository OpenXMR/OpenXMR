import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { createPublicClient, http } from 'viem'
import type { Address } from 'viem'
import { cdpEngineAbi } from '../src/abi/cdpEngine'
import { erc20Abi } from '../src/abi/erc20'
import { limitOrdersAbi } from '../src/abi/limitOrders'
import { uniswapV2FactoryAbi } from '../src/abi/uniswapV2Factory'
import { uniswapV2PairAbi } from '../src/abi/uniswapV2Pair'
import { xmrBridgeAbi } from '../src/abi/xmrBridge'
import { getAmountOut, minimumReceived } from '../src/lib/amm'
import { depositAddress } from '../src/lib/bridge'
import { formatAmount, formatExact, formatPercent } from '../src/lib/units'

const RPC = process.env.E2E_RPC_URL as string
const TOOLS = process.env.E2E_TOOLS_URL as string
const chain = createPublicClient({ transport: http(RPC) })
const ME = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' as Address
const MAINNET_ADDRESS = '46jKXGyii5ULt3UNar8rd2QEy7wJhJZNF8Adxsap1vd7gSCsdZmURz673Agc5DY17jhNYg8y6vZ7WdbykJn91CGjBYdsDj2'

interface Cfg {
  contracts: Record<string, Address>
  tokens: { symbol: string; address: Address; decimals: number }[]
}

let cfg: Cfg
const addr = (symbol: string): Address => (cfg.tokens.find((t) => t.symbol === symbol) as Cfg['tokens'][number]).address

test.beforeAll(async ({ request }) => {
  cfg = (await (await request.get('/config.json')).json()) as Cfg
})

async function mock(request: Page['request'], path: string, body: unknown = {}): Promise<void> {
  const response = await request.post(`${TOOLS}${path}`, { data: body })
  expect(response.ok(), `${path}: ${await response.text()}`).toBe(true)
}

async function connect(page: Page, path: string): Promise<void> {
  await page.goto(path)
  await page.getByRole('button', { name: 'Connect wallet' }).first().click()
  await page.getByRole('button', { name: /Test wallet 1/ }).click()
  await expect(page.getByTestId('account')).toContainText('0xf39F')
}

async function reserves(a: string, b: string): Promise<{ pair: Address; ra: bigint; rb: bigint }> {
  const pair = await chain.readContract({ address: cfg.contracts.factory as Address, abi: uniswapV2FactoryAbi, functionName: 'getPair', args: [addr(a), addr(b)] })
  const [r0, r1] = await chain.readContract({ address: pair, abi: uniswapV2PairAbi, functionName: 'getReserves' })
  const token0 = await chain.readContract({ address: pair, abi: uniswapV2PairAbi, functionName: 'token0' })
  const aIs0 = token0.toLowerCase() === addr(a).toLowerCase()
  return { pair, ra: aIs0 ? r0 : r1, rb: aIs0 ? r1 : r0 }
}

const balanceOf = (symbolOrAddress: string, who: Address = ME): Promise<bigint> =>
  chain.readContract({ address: symbolOrAddress.startsWith('0x') ? (symbolOrAddress as Address) : addr(symbolOrAddress), abi: erc20Abi, functionName: 'balanceOf', args: [who] })

test('pools and swap: add liquidity, swap through two pools, remove liquidity', async ({ page }) => {
  const origins = new Set<string>()
  const problems: string[] = []
  page.on('request', (request) => origins.add(new URL(request.url()).origin))
  page.on('pageerror', (error) => problems.push(error.message))
  page.on('console', (message) => message.type() === 'error' && problems.push(message.text()))

  const response = await page.goto('/')
  expect(response?.headers()['content-security-policy']).toContain("script-src 'self'")
  await expect(page.getByRole('heading', { name: 'Swap' })).toBeVisible()
  for (const name of ['Swap', 'Pools', 'Bridge', 'Orders', 'Vote', 'Borrow', 'Stats', 'Devnet']) await expect(page.getByRole('link', { name })).toBeVisible()

  await page.getByRole('button', { name: 'Connect wallet' }).first().click()
  await expect(page.getByText('Development network only')).toBeVisible()
  await page.getByRole('button', { name: /Test wallet 1/ }).click()
  await expect(page.getByTestId('account')).toContainText('0xf39F')

  await page.getByRole('link', { name: 'Pools' }).click()
  const usdc = await reserves('OXMR', 'USDC')
  await expect(page.getByTestId('reserves-USDC')).toHaveText(`${formatAmount(usdc.ra, 12)} OXMR + ${formatAmount(usdc.rb, 6)} USDC`)
  await expect(page.getByTestId('lp-risk')).toContainText('less than if they had simply held')
  await expect(page.getByTestId('pool-USDC').getByText('can be frozen by its issuer')).toBeVisible()
  await expect(page.getByTestId('pool-WBTC').getByText('can be frozen by its issuer')).toHaveCount(0)
  // The gated factory: a pool that does not exist is not offered.
  await expect(page.getByTestId('pool-WETH')).toHaveCount(0)

  // Add liquidity to the existing USDT pool (a token whose approve returns nothing).
  const before = await reserves('OXMR', 'USDT')
  await page.getByTestId('add-USDT').click()
  await page.getByTestId('add-x-amount').fill('5')
  await expect(page.getByTestId('add-y-amount')).not.toHaveValue('')
  await page.getByTestId('add-submit').click()
  await expect(page.getByTestId('tx-step-2')).toHaveText('Confirmed')
  const after = await reserves('OXMR', 'USDT')
  expect(after.ra - before.ra).toBe(5n * 10n ** 12n)
  await expect(page.getByTestId('reserves-USDT')).toHaveText(`${formatAmount(after.ra, 12)} OXMR + ${formatAmount(after.rb, 6)} USDT`)

  // Swap USDC for USDT through OXMR.
  await page.getByRole('link', { name: 'Swap' }).click()
  await page.getByTestId('swap-from-token').selectOption({ label: 'USDC' })
  await page.getByTestId('swap-to-token').selectOption({ label: 'USDT' })
  await page.getByTestId('swap-from-amount').fill('100')
  const first = await reserves('USDC', 'OXMR')
  const second = await reserves('OXMR', 'USDT')
  const expectedOut = getAmountOut(getAmountOut(100n * 10n ** 6n, first.ra, first.rb), second.ra, second.rb)
  await expect(page.getByTestId('swap-to-amount')).toHaveValue(formatAmount(expectedOut, 6, { maxFractionDigits: 8, group: false }))
  await expect(page.getByTestId('swap-details')).toContainText('USDC → OXMR → USDT')
  const usdcBefore = await balanceOf('USDC')
  const usdtBefore = await balanceOf('USDT')
  await page.getByTestId('swap-submit').click()
  await expect(page.getByTestId('confirm-pay')).toHaveText(`${formatExact(100n * 10n ** 6n, 6)} USDC`)
  await expect(page.getByTestId('confirm-receive')).toHaveText(`${formatExact(minimumReceived(expectedOut, 50), 6)} USDT`)
  await page.getByTestId('swap-confirm').click()
  await expect(page.getByTestId('tx-step-1')).toHaveText('Confirmed')
  expect(usdcBefore - (await balanceOf('USDC'))).toBe(100n * 10n ** 6n)
  expect((await balanceOf('USDT')) - usdtBefore).toBe(expectedOut)

  // Remove a quarter of the position in the USDT pool.
  await page.getByRole('link', { name: 'Pools' }).click()
  const lpBefore = await chain.readContract({ address: after.pair, abi: erc20Abi, functionName: 'balanceOf', args: [ME] })
  await page.getByTestId('remove-USDT').click()
  await page.getByTestId('pct-25').click()
  await page.getByTestId('remove-submit').click()
  await expect(page.getByTestId('tx-step-1')).toHaveText('Confirmed')
  const lpAfter = await chain.readContract({ address: after.pair, abi: erc20Abi, functionName: 'balanceOf', args: [ME] })
  expect(lpBefore - lpAfter).toBe((lpBefore * 25n) / 100n)
  const supply = await chain.readContract({ address: after.pair, abi: erc20Abi, functionName: 'totalSupply' })
  await expect(page.getByTestId('share-USDT')).toHaveText(formatPercent(lpAfter, supply, 4))

  const allowed = new Set([new URL(page.url()).origin, new URL(RPC).origin])
  expect([...origins].filter((o) => !allowed.has(o) && o !== 'null')).toEqual([])
  expect(problems).toEqual([])
})

test('swapping without a pool is refused', async ({ page }) => {
  await connect(page, '/swap')
  await page.getByTestId('swap-to-token').selectOption({ label: 'ETH' })
  await page.getByTestId('swap-from-amount').fill('1')
  await expect(page.getByTestId('swap-submit')).toHaveText('No pool for this pair')
  await expect(page.getByTestId('swap-submit')).toBeDisabled()
})

test('bridge: register a route, address after readiness, deposit status, rescan, minted OXMR, withdrawal', async ({ page, request }) => {
  await connect(page, '/bridge')
  const nextBefore = Number(await chain.readContract({ address: cfg.contracts.bridge as Address, abi: xmrBridgeAbi, functionName: 'nextRouteIndex' }))
  await page.getByTestId('register-route').click()
  await expect(page.getByTestId('tx-step-0').first()).toHaveText('Confirmed')
  await expect(page.getByTestId('deposit-route')).toContainText(`Deposit route ${nextBefore}`)
  // The address is withheld until enough signers report the route ready.
  await expect(page.getByTestId('address-preparing')).toBeVisible()
  await expect(page.getByTestId('deposit-address')).toBeVisible({ timeout: 30_000 })
  await expect(page.getByTestId('address-preparing')).toHaveCount(0)
  const [spend, view] = await Promise.all([
    chain.readContract({ address: cfg.contracts.bridge as Address, abi: xmrBridgeAbi, functionName: 'vaultSpendPub' }),
    chain.readContract({ address: cfg.contracts.bridge as Address, abi: xmrBridgeAbi, functionName: 'vaultViewPriv' }),
  ])
  await expect(page.getByTestId('deposit-address')).toHaveText(depositAddress(spend, view, nextBefore, 0))
  await expect(page.getByLabel('QR code of the deposit address')).toBeVisible()
  await expect(page.getByTestId('min-deposit')).toHaveText('0.001 XMR')

  // Capacity: a large deposit is announced as delayed.
  await page.getByTestId('planned-input').fill('150')
  await expect(page.getByTestId('delayed-note')).toContainText('delayed by 10 min')
  await page.getByTestId('planned-input').fill('5')

  // Mocked deposit: confirming, attested, then really minted by the test signers.
  const oxmrBefore = await balanceOf('OXMR')
  await mock(request, '/_mock/deposit', { route: nextBefore, amount: String(5n * 10n ** 12n), confirmations: 3, state: 'confirming' })
  await expect(page.getByTestId('deposit-status').first()).toHaveText('Confirming 3/10', { timeout: 15_000 })
  await mock(request, '/_mock/state', { route: nextBefore, state: 'attested' })
  await expect(page.getByTestId('deposit-status').first()).toContainText('Attested')
  await mock(request, '/_mock/mint', { route: nextBefore })
  await expect(page.getByTestId('deposit-status').first()).toContainText('Minted (confirmed on chain)', { timeout: 15_000 })
  expect((await balanceOf('OXMR')) - oxmrBefore).toBe(5n * 10n ** 12n)
  await expect(page.getByTestId('route-minted')).toHaveText('5 OXMR')

  // A rejected deposit shows the reason.
  await mock(request, '/_mock/deposit', { route: nextBefore, amount: '1', confirmations: 12, state: 'rejected', reason: 'below the minimum deposit' })
  await expect(page.getByText('Rejected: below the minimum deposit')).toBeVisible({ timeout: 15_000 })

  // Rescan.
  await page.getByText('My deposit does not show').click()
  await page.getByTestId('rescan-input').fill('ab'.repeat(32))
  await page.getByTestId('rescan-submit').click()
  await expect(page.getByTestId('rescan-result')).toContainText('3 of 3 signers accepted')

  // Withdraw: the address is checked locally first.
  await page.getByTestId('tab-withdraw').click()
  await page.getByTestId('withdraw-amount').fill('1')
  await page.getByTestId('withdraw-address-input').fill(`${MAINNET_ADDRESS.slice(0, -1)}x`)
  await expect(page.getByTestId('address-error')).toBeVisible()
  await expect(page.getByTestId('withdraw-submit')).toBeDisabled()
  await page.getByTestId('withdraw-address-input').fill(MAINNET_ADDRESS)
  await expect(page.getByTestId('address-type')).toContainText('standard address')
  const idBefore = await chain.readContract({ address: cfg.contracts.bridge as Address, abi: xmrBridgeAbi, functionName: 'nextWithdrawalId' })
  await page.getByTestId('withdraw-submit').click()
  await expect(page.getByTestId('tx-step-0')).toHaveText('Confirmed')
  await expect(page.getByTestId('withdrawal-status').first()).toContainText('Pending')
  await mock(request, '/_mock/pay', { id: String(idBefore) })
  await expect(page.getByTestId('withdrawal-status').first()).toHaveText('Paid', { timeout: 15_000 })
  await expect(page.getByTestId('withdrawal-txid').first()).toHaveText(/^[0-9a-f]{64}$/)
})

test('orders: place an order, see it open, cancel it', async ({ page }) => {
  await connect(page, '/orders')
  const orders = cfg.contracts.limitOrders as Address
  const idsBefore = await chain.readContract({ address: orders, abi: limitOrdersAbi, functionName: 'ordersOf', args: [ME] })
  const oxmrBefore = await balanceOf('OXMR')
  await page.getByTestId('order-sell-token').selectOption({ label: 'OXMR' })
  await page.getByTestId('order-buy-token').selectOption({ label: 'USDC' })
  await page.getByTestId('order-amount').fill('1')
  await page.getByTestId('order-price-input').fill('200')
  await expect(page.getByTestId('price-a')).toHaveText('1 OXMR = 200 USDC')
  await expect(page.getByTestId('price-b')).toHaveText('1 USDC = 0.005 OXMR')
  await expect(page.getByTestId('order-min-out')).toHaveText('200 USDC')
  await page.getByTestId('order-submit').click()
  await expect(page.getByTestId('tx-step-1').first()).toHaveText('Confirmed')
  const ids = await chain.readContract({ address: orders, abi: limitOrdersAbi, functionName: 'ordersOf', args: [ME] })
  expect(ids.length).toBe(idsBefore.length + 1)
  expect(oxmrBefore - (await balanceOf('OXMR'))).toBe(10n ** 12n)
  const item = page.getByTestId('order-item').first()
  await expect(item.getByTestId('order-state')).toHaveText('Open, waiting for the price')
  const id = ids[ids.length - 1] as bigint
  await page.getByTestId(`order-cancel-${id}`).click()
  await expect(item.getByTestId('order-state')).toHaveText('Cancelled')
  expect(await balanceOf('OXMR')).toBe(oxmrBefore)
})

test('borrow: deposit, borrow, PSM, repay', async ({ page }) => {
  await connect(page, '/borrow')
  await expect(page.getByTestId('experimental')).toContainText('Experimental')
  await expect(page.getByTestId('cdp-price')).toContainText('(valid)')
  await page.getByTestId('cdp-amount').fill('10')
  await page.getByTestId('cdp-submit').click()
  await expect(page.getByTestId('tx-step-1').first()).toHaveText('Confirmed')
  await expect(page.getByTestId('cdp-collateral')).toHaveText('10 OXMR')
  await page.getByTestId('tab-borrow').click()
  await page.getByTestId('cdp-amount').fill('900')
  await expect(page.getByTestId('refusal-below-borrow-ratio')).toBeVisible()
  await expect(page.getByTestId('cdp-submit')).toBeDisabled()
  // Lending-market terms: the interest rate, the maximum loan to value and the liquidation threshold.
  await expect(page.getByTestId('cdp-market-rate')).toHaveText('3% a year')
  await expect(page.getByTestId('cdp-max-ltv')).toHaveText('50%')
  await expect(page.getByTestId('cdp-liq-threshold')).toHaveText('66.67%')
  await page.getByTestId('cdp-amount').fill('700')
  // 700 OUSD against 10 OXMR at the oracle price (just under $160): loan to value, rounded up
  await expect(page.getByTestId('preview-ltv')).toHaveText('43.76% (maximum 50%)')
  await page.getByTestId('cdp-submit').click()
  await expect(page.getByTestId('tx-step-0').first()).toHaveText('Confirmed')
  // No fee: the debt is what was borrowed (normalised debt rounds up, so at most two base units more).
  const engine = cfg.contracts.cdpEngine as Address
  const position = await chain.readContract({ address: engine, abi: cdpEngineAbi, functionName: 'position', args: [ME] })
  expect(position[1]).toBeGreaterThanOrEqual(700_000_000_000_000_000_000n)
  expect(position[1]).toBeLessThanOrEqual(700_000_000_000_000_000_002n)
  await expect(page.getByTestId('cdp-debt')).toHaveText(`${formatExact(position[1], 18)} OUSD`)
  await expect(page.getByTestId('cdp-ltv')).toHaveText('43.76% of 50% maximum')
  await expect(page.getByTestId('cdp-rate')).toHaveText('3% a year')
  expect(await balanceOf(cfg.contracts.ousd as Address)).toBe(700_000_000_000_000_000_000n)
  // The debt grows: an hour later the page shows more than was borrowed (0.0024 OUSD of interest).
  await mock(page.request, '/_mock/time', { seconds: 3600 })
  const grown = await chain.readContract({ address: engine, abi: cdpEngineAbi, functionName: 'position', args: [ME] })
  expect(grown[1] - position[1]).toBeGreaterThan(2_000_000_000_000_000n)
  expect(grown[1] - position[1]).toBeLessThan(3_000_000_000_000_000n)
  await expect(page.getByTestId('cdp-debt')).toHaveText(`${formatExact(grown[1], 18)} OUSD`)
  // Repaying everything needs more OUSD than the 700 the user holds (the interest): refused with a reason.
  await page.getByTestId('tab-repay').click()
  await page.locator('section[aria-label="Your position"]').getByRole('button', { name: 'Max' }).click()
  await expect(page.getByTestId('preview-repay-all')).toBeVisible()
  await expect(page.getByTestId('refusal-insufficient-balance')).toBeVisible()
  await expect(page.getByTestId('cdp-submit')).toBeDisabled()
  // The PSM supplies the missing OUSD.
  await page.getByTestId('tab-in').click()
  await page.getByTestId('psm-amount').fill('100')
  await expect(page.getByTestId('psm-out')).toHaveText('99.9 OUSD')
  await page.getByTestId('psm-submit').click()
  await expect(page.getByTestId('tx-step-1').last()).toHaveText('Confirmed')
  await expect(page.getByTestId('refusal-insufficient-balance')).toHaveCount(0)
  // More time passes between the quote and the transaction: the amount in the field is now below the debt, and
  // "repay everything" still repays all of it, with nothing left over.
  await mock(page.request, '/_mock/time', { seconds: 600 })
  const owed = await chain.readContract({ address: engine, abi: cdpEngineAbi, functionName: 'position', args: [ME] })
  expect(owed[1]).toBeGreaterThan(grown[1])
  await expect(page.getByTestId('cdp-debt')).toHaveText(`${formatExact(owed[1], 18)} OUSD`)
  await expect(page.getByTestId('refusal-below-min-debt')).toHaveCount(0)
  const ousdBefore = await balanceOf(cfg.contracts.ousd as Address)
  await page.getByTestId('cdp-submit').click()
  await expect(page.getByTestId('tx-step-0').first()).toHaveText('Confirmed')
  await expect(page.getByTestId('cdp-debt')).toHaveText('0 OUSD')
  const closed = await chain.readContract({ address: engine, abi: cdpEngineAbi, functionName: 'position', args: [ME] })
  expect(closed[1]).toBe(0n)
  expect(await chain.readContract({ address: engine, abi: cdpEngineAbi, functionName: 'normalisedDebtOf', args: [ME] })).toBe(0n)
  // paid: at least the debt read before the click, and no more than a few seconds of interest above it
  const paid = ousdBefore - (await balanceOf(cfg.contracts.ousd as Address))
  expect(paid).toBeGreaterThanOrEqual(owed[1])
  expect(paid - owed[1]).toBeLessThan(1_000_000_000_000_000n)
})

test('vote: stake, propose a pool, vote, queue, execute, and the pool appears', async ({ page, request }) => {
  await connect(page, '/vote')
  const card = page.getByTestId('stake-USDC')
  await card.getByRole('button', { name: 'Max' }).first().click()
  await page.getByTestId('stake-submit-USDC').click()
  await expect(page.getByTestId('tx-step-1').first()).toHaveText('Confirmed')
  await expect(page.getByTestId('my-votes')).not.toHaveText('0')
  await expect(page.getByTestId('propose-token')).toBeVisible()
  await expect(page.getByTestId('proposal-preview')).toContainText('Create the OXMR/WETH pool')
  await page.getByTestId('propose-submit').click()
  await expect(page.getByTestId('tx-step-0').last()).toHaveText('Confirmed')
  const state = page.getByTestId('proposal-state').first()
  await expect(state).toHaveText('Pending')
  await mock(request, '/_mock/time', { seconds: 61 })
  await expect(state).toHaveText('Active', { timeout: 15_000 })
  await page.getByTestId('vote-for').click()
  await expect(page.getByText('You have voted on this proposal.')).toBeVisible()
  await mock(request, '/_mock/time', { seconds: 301 })
  await expect(state).toHaveText('Succeeded', { timeout: 15_000 })
  await page.getByTestId('proposal-queue').click()
  await expect(state).toHaveText('Queued', { timeout: 15_000 })
  await mock(request, '/_mock/time', { seconds: 61 })
  await page.getByTestId('proposal-execute').click({ timeout: 30_000 })
  await expect(state).toHaveText('Executed', { timeout: 15_000 })
  await page.getByRole('link', { name: 'Pools' }).click()
  await expect(page.getByTestId('pool-WETH')).toBeVisible({ timeout: 15_000 })
  await expect(page.getByTestId('pool-WETH').getByTestId('reserves-WETH')).toHaveText('—')
  // First liquidity on the (empty) pair still sets the price, and says so.
  await page.getByTestId('add-WETH').click()
  await expect(page.getByTestId('first-deposit-note')).toContainText('first deposit sets the price')
})

test('swap: XMR in (deposit-swap intent) and XMR out (swap then withdraw)', async ({ page, request }) => {
  await connect(page, '/swap')
  await page.getByTestId('swap-from-token').selectOption({ label: 'XMR' })
  await page.getByTestId('swap-to-token').selectOption({ label: 'USDC' })
  await page.getByTestId('swap-from-amount').fill('2')
  await expect(page.getByTestId('swap-to-amount')).not.toHaveValue('')
  await page.getByTestId('swap-submit').click()
  await expect(page.getByTestId('intent-rate')).toContainText('USDC per 1 XMR')
  const usdcBefore = await balanceOf('USDC')
  await page.getByTestId('intent-confirm').click()
  const status = page.getByTestId('intent-status')
  await expect(status).toBeVisible({ timeout: 20_000 })
  await expect(status.getByTestId('deposit-address')).toBeVisible({ timeout: 30_000 })
  const heading = (await status.getByRole('heading', { level: 2 }).textContent()) ?? ''
  const route = Number(/route (\d+)/.exec(heading)?.[1])
  await expect(status.getByTestId('intent-outcome')).toHaveText('Waiting for your XMR deposit')
  await mock(request, '/_mock/deposit', { route, amount: String(2n * 10n ** 12n), confirmations: 10, state: 'attested' })
  await mock(request, '/_mock/mint', { route })
  await expect(status.getByTestId('intent-outcome')).toHaveText('OXMR arrived and waits to be swapped', { timeout: 15_000 })
  await page.getByTestId('intent-execute').click()
  await expect(status.getByTestId('intent-outcome')).toHaveText('Swapped', { timeout: 20_000 })
  expect((await balanceOf('USDC')) - usdcBefore).toBeGreaterThan(300n * 10n ** 6n)

  // XMR out.
  await page.goto('/swap')
  await page.getByRole('button', { name: 'Connect wallet' }).first().click()
  await page.getByRole('button', { name: /Test wallet 1/ }).click()
  await page.getByTestId('swap-from-token').selectOption({ label: 'USDC' })
  await page.getByTestId('swap-to-token').selectOption({ label: 'XMR' })
  await page.getByTestId('swap-from-amount').fill('1000')
  await expect(page.getByTestId('swap-submit')).toHaveText('Enter a valid Monero address')
  await page.getByTestId('swap-xmr-address-input').fill(MAINNET_ADDRESS)
  await expect(page.getByTestId('swap-xmr-type')).toContainText('standard')
  const idBefore = await chain.readContract({ address: cfg.contracts.bridge as Address, abi: xmrBridgeAbi, functionName: 'nextWithdrawalId' })
  await page.getByTestId('swap-submit').click()
  await expect(page.getByTestId('confirm-xmr-address')).toHaveText(MAINNET_ADDRESS)
  await page.getByTestId('swap-confirm').click()
  await expect(page.getByTestId('tx-step-2')).toHaveText('Confirmed', { timeout: 30_000 })
  const w = await chain.readContract({ address: cfg.contracts.bridge as Address, abi: xmrBridgeAbi, functionName: 'withdrawals', args: [idBefore] })
  expect(w[0]).toBe(ME)
  expect(w[3]).toBe(1)
  expect(w[5]).toBe(MAINNET_ADDRESS)
  expect(w[1]).toBeGreaterThan(5n * 10n ** 12n)
})

test('stats equal the chain, and disagreeing signers are flagged', async ({ page, request }) => {
  // A queued (large) mint to show up in the stats.
  const bridge = cfg.contracts.bridge as Address
  await connect(page, '/bridge')
  await page.getByTestId('register-route').click()
  await expect(page.getByTestId('tx-step-0').first()).toHaveText('Confirmed')
  const route = Number(await chain.readContract({ address: bridge, abi: xmrBridgeAbi, functionName: 'nextRouteIndex' })) - 1
  await mock(request, '/_mock/deposit', { route, amount: String(150n * 10n ** 12n), confirmations: 10, state: 'attested' })
  await mock(request, '/_mock/mint', { route })

  await page.getByRole('link', { name: 'Stats' }).click()
  const oxmrSupply = await balanceOfSupply()
  await expect(page.getByTestId('stat-supply')).toHaveText(`${formatExact(oxmrSupply, 12)} OXMR`)
  const usdc = await reserves('OXMR', 'USDC')
  await expect(page.getByTestId('stats-pool-USDC').getByTestId('stats-reserves')).toHaveText(`${formatAmount(usdc.ra, 12)} OXMR + ${formatAmount(usdc.rb, 6)} USDC`)
  await expect(page.getByTestId('stat-paused')).toHaveText('No')
  await expect(page.getByTestId('stat-bad-debt')).toHaveText('0 OUSD')
  await expect(page.getByTestId('queued-mints')).toContainText('150 OXMR')
  await expect(page.getByTestId('no-pending-admin')).toBeVisible()
  await mock(request, '/_mock/propose-limits')
  await expect(page.getByTestId('pending-admin')).toContainText('Change limits (supply cap)', { timeout: 15_000 })
  await expect(page.getByText('can be cancelled by any single signer')).toBeVisible()
  const rows = page.getByTestId('reserve-balance')
  await expect(rows).toHaveCount(3)
  await expect(page.getByTestId('reserve-disagreement')).toHaveCount(0)
  await mock(request, '/_mock/reserve-offset', { signer: 2, delta: '1' })
  await expect(page.getByTestId('reserve-disagreement')).toBeVisible({ timeout: 15_000 })
  await mock(request, '/_mock/reserve-offset', { signer: 2, delta: '0' })
})

test('devnet tools: faucet, mine, status', async ({ page }) => {
  await connect(page, '/devnet')
  await expect(page.getByTestId('tools-status')).toHaveText('running')
  await page.getByTestId('faucet-evm-submit').click()
  await expect(page.getByTestId('tools-log')).toContainText('EVM faucet: ok')
  await page.getByTestId('mine-submit').click()
  await expect(page.getByTestId('tools-log')).toContainText('Mine: ok')
})

async function balanceOfSupply(): Promise<bigint> {
  return chain.readContract({ address: cfg.contracts.oxmr as Address, abi: erc20Abi, functionName: 'totalSupply' })
}

test('accessibility in light and dark, and no horizontal scroll at 360 px', async ({ page }) => {
  const paths = ['/swap', '/pools', '/bridge', '/orders', '/vote', '/borrow', '/stats', '/devnet']
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme })
    for (const path of paths) {
      await page.setViewportSize({ width: scheme === 'light' ? 360 : 1280, height: 900 })
      await page.goto(path)
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
      await page.waitForTimeout(1500)
      if (scheme === 'light') expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${path} overflows at 360px`).toBe(true)
      const result = await new AxeBuilder({ page }).analyze()
      const serious = result.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')
      expect(serious.map((v) => `${scheme} ${path} ${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([])
    }
  }
})
