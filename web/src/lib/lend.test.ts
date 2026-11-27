import { describe, expect, it } from 'vitest'
import type { Address } from 'viem'
import { findRoute, routeTokens } from '../chain/tokens'
import type { ExtraPool, UiToken } from '../chain/tokens'
import {
  ORACLE_PRICE_SCALE,
  WAD,
  collateralValue,
  debtLimit,
  healthFactor,
  liquidationIncentive,
  liquidationPriceE18,
  maxBorrow,
  maxWithdrawCollateral,
  oraclePriceFromE18,
  previewBorrow,
  previewRepay,
  priceE18FromOracle,
  repayAllAllowance,
  riskOf,
  supplyRate,
  usdE18,
  utilization,
  wadPercentText,
  withMargin,
} from './lend'
import { MAX_UINT256 } from './units'

const XMR = 10n ** 12n
const E18 = 10n ** 18n
const LLTV = 667n * 10n ** 15n
const BORROW_LTV = 5n * 10n ** 17n
/** 300 USD per XMR, as the market sees it for an 18-decimal and for a 6-decimal loan token. */
const PRICE_DAI = oraclePriceFromE18(300n * E18, 18, 12)
const PRICE_USDC = oraclePriceFromE18(300n * E18, 6, 12)
const limits = (oraclePrice: bigint, liquidity = 10n ** 30n) => ({ oraclePrice, lltv: LLTV, borrowLtv: BORROW_LTV, liquidity })

describe('rates and utilisation', () => {
  it('formats WAD rates as yearly percentages', () => {
    expect(wadPercentText(7n * 10n ** 16n)).toBe('7')
    expect(wadPercentText(10n ** 16n)).toBe('1')
    expect(wadPercentText(WAD)).toBe('100')
    expect(wadPercentText(0n)).toBe('0')
    // two decimals; what is earned rounds down, what is paid rounds up
    expect(wadPercentText(12_345n * 10n ** 12n)).toBe('1.23')
    expect(wadPercentText(12_345n * 10n ** 12n, 'up')).toBe('1.24')
    expect(wadPercentText(LLTV)).toBe('66.7')
  })

  it('utilisation is borrowed over supplied, between 0 and 100%', () => {
    expect(utilization(0n, 0n)).toBe(0n)
    expect(utilization(0n, 1000n)).toBe(0n)
    expect(utilization(800n, 1000n)).toBe(8n * 10n ** 17n)
    expect(utilization(1n, 3n)).toBe(333_333_333_333_333_333n) // rounds down
    expect(utilization(1000n, 1000n)).toBe(WAD)
    expect(utilization(1001n, 1000n)).toBe(WAD)
    expect(utilization(5n, 0n)).toBe(WAD)
  })

  it('the supply rate is the borrow rate on the lent part, less the fee', () => {
    // 7% at 80% utilisation, no fee: 5.6%
    expect(supplyRate(7n * 10n ** 16n, 8n * 10n ** 17n, 0n)).toBe(56n * 10n ** 15n)
    // a 25% fee leaves 4.2%
    expect(supplyRate(7n * 10n ** 16n, 8n * 10n ** 17n, 25n * 10n ** 16n)).toBe(42n * 10n ** 15n)
    expect(supplyRate(7n * 10n ** 16n, 0n, 0n)).toBe(0n)
  })
})

describe('prices and collateral value for 6-, 12- and 18-decimal tokens', () => {
  it('converts between USD per XMR and the market price', () => {
    expect(PRICE_DAI).toBe(300n * 10n ** 42n)
    expect(PRICE_USDC).toBe(300n * 10n ** 30n)
    expect(priceE18FromOracle(PRICE_DAI, 18, 12)).toBe(300n * E18)
    expect(priceE18FromOracle(PRICE_USDC, 6, 12)).toBe(300n * E18)
    expect(ORACLE_PRICE_SCALE).toBe(10n ** 36n)
  })

  it('values OXMR in the loan token, rounding down', () => {
    expect(collateralValue(10n * XMR, PRICE_DAI)).toBe(3000n * E18)
    expect(collateralValue(10n * XMR, PRICE_USDC)).toBe(3000n * 10n ** 6n)
    // one piconero is worth 0.0000000003 USDC: nothing in 6 decimals
    expect(collateralValue(1n, PRICE_USDC)).toBe(0n)
    expect(collateralValue(1n, PRICE_DAI)).toBe(300n * 10n ** 6n)
    expect(collateralValue(10n * XMR, 0n)).toBe(0n)
  })

  it('takes a loan token as one dollar', () => {
    expect(usdE18(1_500_000n, 6)).toBe(15n * 10n ** 17n)
    expect(usdE18(15n * 10n ** 17n, 18)).toBe(15n * 10n ** 17n)
    expect(usdE18(15n * 10n ** 11n, 12)).toBe(15n * 10n ** 17n)
  })
})

describe('health factor', () => {
  it('is collateral value x LLTV / debt', () => {
    expect(healthFactor({ collateral: 10n * XMR, debt: 1000n * E18 }, PRICE_DAI, LLTV)).toBe(2_001n * 10n ** 15n)
    expect(healthFactor({ collateral: 10n * XMR, debt: 1000n * 10n ** 6n }, PRICE_USDC, LLTV)).toBe(2_001n * 10n ** 15n)
    // exactly on the line: 2001 owed against 3000 x 0.667
    expect(healthFactor({ collateral: 10n * XMR, debt: 2001n * E18 }, PRICE_DAI, LLTV)).toBe(WAD)
    expect(healthFactor({ collateral: 10n * XMR, debt: 2001n * E18 + 1n }, PRICE_DAI, LLTV)).toBe(WAD - 1n) // rounds down
  })

  it('is infinite (null) without debt and zero with debt and no valid price', () => {
    expect(healthFactor({ collateral: 10n * XMR, debt: 0n }, PRICE_DAI, LLTV)).toBeNull()
    expect(healthFactor({ collateral: 0n, debt: 0n }, 0n, LLTV)).toBeNull()
    expect(healthFactor({ collateral: 10n * XMR, debt: 1n }, 0n, LLTV)).toBe(0n)
    expect(healthFactor({ collateral: 0n, debt: 1n }, PRICE_DAI, LLTV)).toBe(0n)
  })
})

describe('liquidation price', () => {
  it('is the price at which debt equals collateral value x LLTV, rounded up', () => {
    const pos = { collateral: 10n * XMR, debt: 1000n * E18 }
    const price = liquidationPriceE18(pos, LLTV, 18, 12) as bigint
    // 1000 / (10 x 0.667) = 149.925037...
    expect(price).toBe(149_925_037_481_259_370_315n)
    // at that price the position is not liquidatable; one unit below, it is
    const at = (p: bigint): bigint => (collateralValue(pos.collateral, oraclePriceFromE18(p, 18, 12)) * LLTV) / WAD
    expect(at(price)).toBeGreaterThanOrEqual(pos.debt)
    expect(at(price - 1n)).toBeLessThan(pos.debt)
    // the same position in a 6-decimal token: the same price to the token's precision, never lower (the debt
    // over the limit is rounded up in 6 decimals first, exactly as the lens does it)
    const price6 = liquidationPriceE18({ collateral: 10n * XMR, debt: 1000n * 10n ** 6n }, LLTV, 6, 12) as bigint
    expect(price6).toBe(149_925_037_500_000_000_000n)
    expect(price6).toBeGreaterThanOrEqual(price)
    expect(price6 - price).toBeLessThan(10n ** 12n)
  })

  it('does not exist without debt, and is unreachable when debt has no collateral', () => {
    expect(liquidationPriceE18({ collateral: 10n * XMR, debt: 0n }, LLTV, 18, 12)).toBeNull()
    expect(liquidationPriceE18({ collateral: 0n, debt: 0n }, LLTV, 18, 12)).toBeNull()
    expect(liquidationPriceE18({ collateral: 0n, debt: 5n }, LLTV, 18, 12)).toBe(MAX_UINT256)
    expect(liquidationPriceE18({ collateral: XMR, debt: 5n }, 0n, 18, 12)).toBe(MAX_UINT256)
  })
})

describe('limits of the router', () => {
  it('lets a position borrow up to the borrow limit and not one unit more', () => {
    const pos = { collateral: 10n * XMR, debt: 0n }
    expect(debtLimit(pos.collateral, limits(PRICE_DAI))).toBe(1500n * E18)
    expect(maxBorrow(pos, limits(PRICE_DAI))).toBe(1500n * E18)
    expect(maxBorrow({ ...pos, debt: 400n * E18 }, limits(PRICE_DAI))).toBe(1100n * E18)
    expect(maxBorrow({ ...pos, debt: 1600n * E18 }, limits(PRICE_DAI))).toBe(0n)
    expect(maxBorrow(pos, limits(PRICE_USDC))).toBe(1500n * 10n ** 6n)
    // the liquidity of the market caps it
    expect(maxBorrow(pos, limits(PRICE_DAI, 200n * E18))).toBe(200n * E18)
    // no valid price: nothing
    expect(maxBorrow(pos, limits(0n))).toBe(0n)
    // a router limit above the market's own is cut to the market's
    expect(maxBorrow(pos, { ...limits(PRICE_DAI), borrowLtv: 9n * 10n ** 17n })).toBe(2001n * E18)
    // rounding: 1 piconero backs 300e6 x 0.5 = 150e6 units of an 18-decimal token, and nothing of a 6-decimal one
    expect(maxBorrow({ collateral: 1n, debt: 0n }, limits(PRICE_DAI))).toBe(150n * 10n ** 6n)
    expect(maxBorrow({ collateral: 1n, debt: 0n }, limits(PRICE_USDC))).toBe(0n)
  })

  it('keeps enough collateral locked for the debt, rounding what must stay up', () => {
    expect(maxWithdrawCollateral({ collateral: 10n * XMR, debt: 0n }, limits(PRICE_DAI))).toBe(10n * XMR)
    expect(maxWithdrawCollateral({ collateral: 10n * XMR, debt: 0n }, limits(0n))).toBe(10n * XMR)
    // 600 DAI needs 1200 DAI of collateral = 4 XMR; 6 can go
    expect(maxWithdrawCollateral({ collateral: 10n * XMR, debt: 600n * E18 }, limits(PRICE_DAI))).toBe(6n * XMR)
    // one unit of debt more and one more piconero has to stay
    expect(maxWithdrawCollateral({ collateral: 10n * XMR, debt: 600n * E18 + 1n }, limits(PRICE_DAI))).toBe(6n * XMR - 1n)
    expect(maxWithdrawCollateral({ collateral: 10n * XMR, debt: 1600n * E18 }, limits(PRICE_DAI))).toBe(0n)
    expect(maxWithdrawCollateral({ collateral: 10n * XMR, debt: 1n }, limits(0n))).toBe(0n)
    // what is left after taking the maximum is still within the limit
    const left = 10n * XMR - maxWithdrawCollateral({ collateral: 10n * XMR, debt: 777n * E18 + 13n }, limits(PRICE_DAI))
    expect(debtLimit(left, limits(PRICE_DAI))).toBeGreaterThanOrEqual(777n * E18 + 13n)
    expect(debtLimit(left - 1n, limits(PRICE_DAI))).toBeLessThan(777n * E18 + 13n)
  })

  it('leaves a margin under a maximum and over a full repayment', () => {
    expect(withMargin(0n)).toBe(0n)
    expect(withMargin(1n)).toBe(0n)
    expect(withMargin(999n)).toBe(998n)
    expect(withMargin(1500n * E18)).toBe(1500n * E18 - 15n * 10n ** 17n)
    expect(repayAllAllowance(0n)).toBe(0n)
    expect(repayAllAllowance(5n)).toBe(6n)
    expect(repayAllAllowance(1000n * E18)).toBe(1001n * E18)
  })

  it('knows the liquidation bonus of the market', () => {
    // 1 / (1 - 0.3 x 0.333) = 1.1109...
    expect(liquidationIncentive(LLTV)).toBe(1_110_987_668_036_884_790n)
    expect(liquidationIncentive(0n)).toBe(115n * 10n ** 16n) // capped at 15%
    expect(liquidationIncentive(WAD)).toBe(WAD)
  })
})

describe('risk', () => {
  const l = limits(PRICE_DAI)
  it('draws the same lines as the router and the market', () => {
    expect(riskOf({ collateral: 10n * XMR, debt: 0n }, l)).toBe('no-debt')
    expect(riskOf({ collateral: 10n * XMR, debt: 1500n * E18 }, l)).toBe('safe')
    expect(riskOf({ collateral: 10n * XMR, debt: 1500n * E18 + 1n }, l)).toBe('at-risk')
    expect(riskOf({ collateral: 10n * XMR, debt: 2001n * E18 }, l)).toBe('at-risk')
    expect(riskOf({ collateral: 10n * XMR, debt: 2001n * E18 + 1n }, l)).toBe('liquidatable')
    expect(riskOf({ collateral: 0n, debt: 1n }, l)).toBe('liquidatable')
    expect(riskOf({ collateral: 10n * XMR, debt: 1n }, limits(0n))).toBe('unknown')
    expect(riskOf({ collateral: 10n * XMR, debt: 0n }, limits(0n))).toBe('no-debt')
  })
})

describe('previews', () => {
  const l = limits(PRICE_DAI, 5000n * E18)
  const empty = { collateral: 0n, debt: 0n }

  it('lock and borrow: accepted up to the limit, refused above it', () => {
    expect(previewBorrow(empty, { collateral: 10n * XMR, loan: 1500n * E18 }, l, 20n * XMR)).toEqual({ position: { collateral: 10n * XMR, debt: 1500n * E18 }, refusals: [] })
    expect(previewBorrow(empty, { collateral: 10n * XMR, loan: 1500n * E18 + 1n }, l, 20n * XMR).refusals).toEqual(['above-borrow-limit'])
    expect(previewBorrow(empty, { collateral: 0n, loan: 0n }, l, 20n * XMR).refusals).toEqual(['zero-amount'])
    expect(previewBorrow(empty, { collateral: 10n * XMR, loan: 0n }, l, 5n * XMR).refusals).toEqual(['insufficient-collateral-balance'])
    // locking alone needs no price; borrowing does
    expect(previewBorrow(empty, { collateral: 10n * XMR, loan: 0n }, limits(0n), 20n * XMR).refusals).toEqual([])
    expect(previewBorrow(empty, { collateral: 10n * XMR, loan: 1n }, limits(0n), 20n * XMR).refusals).toEqual(['oracle-invalid'])
    expect(previewBorrow(empty, { collateral: 100n * XMR, loan: 5000n * E18 + 1n }, l, 200n * XMR).refusals).toEqual(['insufficient-liquidity'])
  })

  it('repay and unlock: a repayment of the debt or more repays exactly the debt', () => {
    const pos = { collateral: 10n * XMR, debt: 1000n * E18 }
    expect(previewRepay(pos, { collateral: 0n, loan: 400n * E18 }, l, 5000n * E18)).toEqual({ position: { collateral: 10n * XMR, debt: 600n * E18 }, repaid: 400n * E18, unlocked: 0n, refusals: [] })
    expect(previewRepay(pos, { collateral: 0n, loan: 9999n * E18 }, l, 5000n * E18)).toMatchObject({ position: { collateral: 10n * XMR, debt: 0n }, repaid: 1000n * E18, refusals: [] })
    expect(previewRepay(pos, { collateral: 0n, loan: 0n, repayAll: true, unlockAll: true }, l, 5000n * E18)).toEqual({ position: { collateral: 0n, debt: 0n }, repaid: 1000n * E18, unlocked: 10n * XMR, refusals: [] })
    // 600 left needs 4 XMR locked
    expect(previewRepay(pos, { collateral: 6n * XMR, loan: 400n * E18 }, l, 5000n * E18).refusals).toEqual([])
    expect(previewRepay(pos, { collateral: 6n * XMR + 1n, loan: 400n * E18 }, l, 5000n * E18).refusals).toEqual(['above-borrow-limit'])
    expect(previewRepay(pos, { collateral: 11n * XMR, loan: 0n }, l, 0n).refusals).toEqual(['more-than-locked'])
    expect(previewRepay(pos, { collateral: 0n, loan: 0n }, l, 0n).refusals).toEqual(['zero-amount'])
    expect(previewRepay(pos, { collateral: 0n, loan: 400n * E18 }, l, 399n * E18).refusals).toEqual(['insufficient-balance'])
    expect(previewRepay({ collateral: XMR, debt: 0n }, { collateral: 0n, loan: 5n }, l, 10n).refusals).toEqual(['nothing-to-repay'])
    // a plain repayment never needs the price; unlocking behind a remaining debt does; unlocking everything after full repayment does not
    expect(previewRepay(pos, { collateral: 0n, loan: 400n * E18 }, limits(0n), 5000n * E18).refusals).toEqual([])
    expect(previewRepay(pos, { collateral: XMR, loan: 400n * E18 }, limits(0n), 5000n * E18).refusals).toEqual(['oracle-invalid'])
    expect(previewRepay(pos, { collateral: 0n, loan: 0n, repayAll: true, unlockAll: true }, limits(0n), 5000n * E18).refusals).toEqual([])
  })
})

describe('swap routing over the known pools', () => {
  const addr = (n: number): Address => `0x${n.toString(16).padStart(40, '0')}`
  const erc = (symbol: string, n: number, role: UiToken['role'] = null): UiToken => ({ key: addr(n), symbol, name: symbol, decimals: 18, address: addr(n), pathAddress: addr(n), freezable: false, isNative: false, role })
  const OXMR = erc('OXMR', 1, 'oxmr')
  const WETH = erc('WETH', 2, 'weth')
  const DAI = erc('DAI', 3, 'dai')
  const USDC = erc('USDC', 4)
  const OUSD = erc('OUSD', 5, 'ousd')
  const LONE = erc('LONE', 6)
  const FAR = erc('FAR', 7)
  const ETH: UiToken = { ...WETH, key: 'native', symbol: 'ETH', address: null, isNative: true, role: null }
  const XMRT: UiToken = { ...OXMR, key: 'xmr', symbol: 'XMR', address: null, isXmr: true, role: null }
  const all = [OXMR, ETH, WETH, DAI, USDC, OUSD, LONE, FAR]
  const extra: ExtraPool[] = [{ a: OUSD, b: DAI, pair: addr(100) }]
  const hub = new Set([WETH.key, DAI.key, USDC.key])
  const names = (r: UiToken[] | null): string | null => (r === null ? null : r.map((t) => t.symbol).join('>'))
  const route = (from: UiToken, to: UiToken, pools = extra, known: ReadonlySet<string> | null = hub): string | null => names(findRoute(from, to, OXMR, all, pools, known))

  it('keeps the old answers for every pair that only has OXMR pools', () => {
    for (const [from, to] of [[OXMR, DAI], [DAI, OXMR], [DAI, USDC], [USDC, WETH], [ETH, USDC], [DAI, ETH], [XMRT, DAI], [USDC, XMRT], [OXMR, ETH]] as const) {
      expect(route(from, to), `${from.symbol}>${to.symbol}`).toBe(names(routeTokens(from, to, OXMR)))
      expect(route(from, to, [], null), `${from.symbol}>${to.symbol} without extra pools`).toBe(names(routeTokens(from, to, OXMR)))
    }
    expect(route(DAI, USDC)).toBe('DAI>OXMR>USDC')
    expect(route(OXMR, DAI)).toBe('OXMR>DAI')
  })

  it('uses a pool without OXMR when it is the shortest way', () => {
    expect(route(OUSD, DAI)).toBe('OUSD>DAI')
    expect(route(DAI, OUSD)).toBe('DAI>OUSD')
    expect(route(OUSD, OXMR)).toBe('OUSD>DAI>OXMR')
    expect(route(OXMR, OUSD)).toBe('OXMR>DAI>OUSD')
    expect(route(OUSD, XMRT)).toBe('OUSD>DAI>XMR')
    expect(route(OUSD, USDC)).toBe('OUSD>DAI>OXMR>USDC')
    expect(route(ETH, OUSD)).toBe('ETH>OXMR>DAI>OUSD')
  })

  it('never crosses more than three pools', () => {
    const chain: ExtraPool[] = [...extra, { a: OUSD, b: LONE, pair: addr(101) }, { a: LONE, b: FAR, pair: addr(102) }]
    // USDC > OXMR > DAI > OUSD > LONE would be four pools: not taken, the plain rule answers instead
    expect(route(USDC, LONE, chain)).toBe('USDC>OXMR>LONE')
    expect(route(DAI, FAR, chain)).toBe('DAI>OUSD>LONE>FAR')
    expect(findRoute(DAI, FAR, OXMR, all, chain, hub)).toHaveLength(4)
  })

  it('falls back to the plain rule when the known pools give no way, so the missing pool can be named', () => {
    expect(route(OXMR, LONE)).toBe('OXMR>LONE')
    expect(route(DAI, LONE)).toBe('DAI>OXMR>LONE')
    expect(route(OUSD, LONE)).toBe('OUSD>OXMR>LONE')
    // while the OXMR pools are not read yet every token is taken to have one
    expect(route(OUSD, OXMR, extra, null)).toBe('OUSD>OXMR')
  })

  it('has no route between a token and itself', () => {
    expect(route(DAI, DAI)).toBeNull()
    expect(route(ETH, WETH)).toBeNull()
    expect(route(XMRT, OXMR)).toBeNull()
  })
})
