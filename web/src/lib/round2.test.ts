import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { decodeFunctionData } from 'viem'
import { uniswapV2FactoryAbi } from '../abi/uniswapV2Factory'
import { parseDeposits, parseReserves, pendingAsDeposit, reservesNotReady, parseRouteStatus, parseWithdrawal, routeReady } from '../api/signer'
import { parseToolReply } from '../api/devtools'
import { ApiShapeError } from '../api/validate'
import { checkXmrAddress, depositAddress, depositOutcome, formatDuration, qrPath, supplyRoom } from './bridge'
import type { BridgeLimits } from './bridge'
import {
  BPS,
  MAX_BORROW_RATE_PER_YEAR,
  RAY,
  REPAY_ALL_WINDOW_SECONDS,
  collateralValue,
  feeUp,
  healthFactorE18,
  healthOf,
  interestUpperBound,
  isCollateralised,
  liquidationPrice,
  liquidationThresholdBps,
  ltvBps,
  maxLtvBps,
  previewBorrow,
  previewRepay,
  previewWithdraw,
  psmDaiToOusd,
  psmOusdToDai,
  requiredValue,
  toDebt,
  toNormalisedDown,
  toNormalisedUp,
} from './cdp'
import type { CdpParams } from './cdp'
import { poolProposal } from './governance'
import { filledBps, limitPrice, makerOutputAfterFee, minOutForPrice, priceBothWays } from './orders'

const vectors = JSON.parse(readFileSync(new URL('../../../packages/xmr-utils/test/vectors/monero-0.18.5.4.json', import.meta.url), 'utf8')) as {
  networks: { network: string; spendPub: string; viewPriv: string; standardAddress: string; subaddresses: { major: number; minor: number; address: string }[]; integrated: { address: string }[] }[]
}

const XMR = 10n ** 12n
const limits: BridgeLimits = { supplyCap: 10_000n * XMR, mintWindowCap: 5000n * XMR, mintWindow: 3600n, instantMintMax: 100n * XMR, largeMintDelay: 600n, minDeposit: XMR / 1000n, minWithdrawal: XMR / 100n }

describe('deposit capacity', () => {
  const state = { committedSupply: 1_000n * XMR, instantAvailable: 4_000n * XMR }
  it('classifies deposits like the contract', () => {
    expect(depositOutcome(XMR / 2000n, limits, state)).toEqual({ kind: 'below-minimum', minimum: limits.minDeposit })
    expect(depositOutcome(100n * XMR, limits, state)).toEqual({ kind: 'instant' })
    expect(depositOutcome(100n * XMR + 1n, limits, state)).toEqual({ kind: 'delayed', delaySeconds: 600n, reason: 'above-instant-limit' })
    expect(depositOutcome(50n * XMR, limits, { ...state, instantAvailable: 10n * XMR })).toEqual({ kind: 'delayed', delaySeconds: 600n, reason: 'window-budget' })
    expect(depositOutcome(9_001n * XMR, limits, state)).toEqual({ kind: 'exceeds-supply-cap', room: 9_000n * XMR })
    expect(supplyRoom(limits, { committedSupply: 20_000n * XMR, instantAvailable: 0n })).toBe(0n)
  })
  it('formats durations', () => {
    expect(formatDuration(45)).toBe('45 s')
    expect(formatDuration(600n)).toBe('10 min')
    expect(formatDuration(90_000)).toBe('1 d 1 h')
  })
})

describe('Monero addresses (known vectors from a real wallet)', () => {
  for (const [index, n] of vectors.networks.entries()) {
    const network = index // mainnet 0, testnet 1, stagenet 2
    it(`derives every ${n.network} subaddress`, () => {
      for (const s of n.subaddresses.filter((x) => x.major === 0)) expect(depositAddress(n.spendPub, n.viewPriv, s.minor, network)).toBe(s.address)
    })
    it(`validates ${n.network} addresses and refuses other networks`, () => {
      expect(checkXmrAddress(n.standardAddress, network)).toEqual({ ok: true, type: 'standard' })
      const sub = n.subaddresses[0]
      expect(checkXmrAddress(sub?.address ?? '', network)).toEqual({ ok: true, type: 'subaddress' })
      expect(checkXmrAddress(n.integrated[0]?.address ?? '', network)).toEqual({ ok: true, type: 'integrated' })
      const other = (network + 1) % 3
      expect(checkXmrAddress(n.standardAddress, other).ok).toBe(false)
    })
  }
  it('rejects bad checksums, empty and truncated text', () => {
    const good = vectors.networks[0]?.standardAddress as string
    expect(checkXmrAddress(`${good.slice(0, -1)}${good.endsWith('2') ? '3' : '2'}`, 0).ok).toBe(false)
    expect(checkXmrAddress('', 0).ok).toBe(false)
    expect(checkXmrAddress(good.slice(0, 90), 0).ok).toBe(false)
    expect(checkXmrAddress('0x1234', 0).ok).toBe(false)
  })
  it('draws a QR code locally', () => {
    const qr = qrPath(vectors.networks[0]?.standardAddress as string)
    expect(qr.size).toBeGreaterThan(20)
    expect(qr.path.startsWith('M')).toBe(true)
  })
})

describe('limit orders', () => {
  it('turns a typed price into minAmountOut rounded up, in both directions', () => {
    // Sell 2 OXMR (12 decimals) for USDC (6 decimals) at 160.5 USDC per OXMR.
    expect(minOutForPrice(2n * XMR, 12, 6, '160.5')).toBe(321_000_000n)
    // The inverse direction: sell 321 USDC at 0.0062305 OXMR per USDC.
    expect(minOutForPrice(321_000_000n, 6, 12, '0.0062305')).toBe(1_999_990_500_000n)
    // Rounds up: 1 base unit at 0.5 per unit still needs 1.
    expect(minOutForPrice(1n, 6, 6, '0.5')).toBe(1n)
    expect(minOutForPrice(0n, 6, 6, '1')).toBeNull()
    expect(minOutForPrice(5n, 6, 6, '0')).toBeNull()
    expect(minOutForPrice(5n, 6, 6, 'abc')).toBeNull()
  })
  it('shows the price both ways and is consistent', () => {
    const min = minOutForPrice(2n * XMR, 12, 6, '160')
    expect(min).toBe(320_000_000n)
    const both = priceBothWays(2n * XMR, min as bigint, 12, 6, 'OXMR', 'USDC')
    expect(both).toEqual(['1 OXMR = 160 USDC', '1 USDC = 0.00625 OXMR'])
    expect(limitPrice(2n * XMR, 320_000_000n, 12, 6)).toEqual({ numerator: 320_000_000n * XMR, denominator: 2n * XMR * 10n ** 6n })
    expect(priceBothWays(0n, 1n, 6, 6, 'a', 'b')).toBeNull()
  })
  it('keeper fee and progress', () => {
    expect(makerOutputAfterFee(1_000_001n, 10)).toEqual({ maker: 1_000_001n - 1_000n, keeper: 1_000n })
    expect(filledBps(1000n, 250n)).toBe(7500)
    expect(filledBps(0n, 0n)).toBe(0)
  })
})

describe('CDP maths', () => {
  const price = 160n * 10n ** 18n
  const params: CdpParams = {
    borrowRatioBps: 20_000n,
    liquidationRatioBps: 15_000n,
    borrowRatePerYear: 3n * 10n ** 16n,
    borrowIndex: RAY,
    totalNormalisedDebt: 0n,
    minDebt: 50n * 10n ** 18n,
    hardDebtCeiling: 1_000_000n * 10n ** 18n,
    dynamicDebtCeiling: 6_400n * 10n ** 18n,
    totalDebt: 0n,
    badDebt: 0n,
    borrowingPaused: false,
    oracleValid: true,
    priceE18: price,
  }
  it('values collateral down and requirements up (README worked example)', () => {
    expect(collateralValue(10n * XMR, 150n * 10n ** 18n)).toBe(1500n * 10n ** 18n)
    expect(feeUp(1000n * 10n ** 18n, 10n)).toBe(10n ** 18n) // the PSM's 0.1%; borrowing has no fee
    // 700 OUSD against 1500 USD: loan to value 46.67% (rounded up) of a maximum of 50%; threshold 66.67%
    expect(ltvBps(10n * XMR, 700n * 10n ** 18n, 150n * 10n ** 18n)).toBe(4667n)
    expect(ltvBps(10n * XMR, 0n, 150n * 10n ** 18n)).toBeNull()
    expect(ltvBps(0n, 5n, 150n * 10n ** 18n)).toBeNull()
    expect(maxLtvBps(20_000n)).toBe(5000n)
    expect(liquidationThresholdBps(15_000n)).toBe(6667n)
    expect(healthFactorE18(10n * XMR, 700n * 10n ** 18n, 150n * 10n ** 18n, 15_000n)).toBe(1_428571428571428571n)
    expect(requiredValue(1n, 1n)).toBe(1n)
    expect(BPS).toBe(10_000n)
  })
  it('debt follows the interest index, rounded for the protocol (README worked example)', () => {
    const index = 1029999999999999999948254152n // one year at 3%
    expect(toDebt(700n * 10n ** 18n, index)).toBe(720_999999999999999964n)
    expect(toDebt(700n * 10n ** 18n, RAY)).toBe(700n * 10n ** 18n)
    // at an index of 1.5: borrowing 2 adds 2 normalised (up), repaying 2 removes 1 (down)
    expect(toNormalisedUp(2n, 15n * 10n ** 26n)).toBe(2n)
    expect(toNormalisedDown(2n, 15n * 10n ** 26n)).toBe(1n)
    const p = { ...params, borrowIndex: index, totalNormalisedDebt: 700n * 10n ** 18n }
    const pos = { collateral: 10n * XMR, debt: toDebt(700n * 10n ** 18n, index), normalisedDebt: 700n * 10n ** 18n }
    // borrowing 10 more: the debt rises by 10 and a base unit of rounding
    const borrowed = previewBorrow(p, pos, 10n * 10n ** 18n).position
    expect(borrowed.normalisedDebt).toBe(700n * 10n ** 18n + 9_708737864077669904n)
    expect(borrowed.debt).toBe(730_999999999999999965n)
    // repaying 300: the credit rounds down, so the remainder is never below debt - 300
    const repaid = previewRepay(p, pos, 300n * 10n ** 18n)
    expect(repaid.repayAll).toBe(false)
    expect(repaid.position.debt).toBe(420_999999999999999964n)
    expect(repaid.position.debt).toBeGreaterThanOrEqual(pos.debt - 300n * 10n ** 18n)
    // the ceilings count the total debt with its interest: 721 outstanding, a ceiling of 725 has no room for 10
    expect(previewBorrow({ ...p, hardDebtCeiling: 725n * 10n ** 18n }, pos, 10n * 10n ** 18n).refusals).toContain('hard-ceiling')
    expect(previewBorrow({ ...p, hardDebtCeiling: 731n * 10n ** 18n }, pos, 10n * 10n ** 18n).refusals).toEqual([])
  })
  it('repaying everything pays the debt of the confirming block and needs a margin for the interest until then', () => {
    const pos = { collateral: 10n * XMR, debt: 700n * 10n ** 18n, normalisedDebt: 700n * 10n ** 18n }
    // one hour at the highest rate the engine allows (20% a year) on 700 OUSD: 0.016 OUSD
    const margin = interestUpperBound(pos.debt, MAX_BORROW_RATE_PER_YEAR, REPAY_ALL_WINDOW_SECONDS)
    expect(margin).toBe(15981735159817352n)
    for (const amount of [pos.debt, pos.debt + 1n, 5000n * 10n ** 18n]) {
      const all = previewRepay(params, pos, amount, pos.debt + margin)
      expect(all).toEqual({ position: { collateral: 10n * XMR, debt: 0n, normalisedDebt: 0n }, refusals: [], repayAll: true })
    }
    // holding exactly the debt shown is not enough: it grows before the transaction confirms
    expect(previewRepay(params, pos, pos.debt, pos.debt).refusals).toEqual(['insufficient-balance'])
    expect(previewRepay(params, pos, pos.debt, pos.debt + margin - 1n).refusals).toEqual(['insufficient-balance'])
    // one base unit less than the debt is a partial repayment that would leave dust: refused, never sent
    const partial = previewRepay(params, pos, pos.debt - 1n, 5000n * 10n ** 18n)
    expect(partial.repayAll).toBe(false)
    expect(partial.refusals).toEqual(['below-min-debt'])
    // the linear bound is never below a year of compounding at the same rate
    expect(interestUpperBound(100n * 10n ** 18n, 3n * 10n ** 16n, 365n * 86_400n)).toBe(3n * 10n ** 18n)
    expect(previewRepay(params, { ...pos, debt: 0n, normalisedDebt: 0n }, 1n).refusals).toContain('nothing-to-repay')
  })
  it('liquidation price is the exact edge of isCollateralised', () => {
    for (const [c, d] of [[10n * XMR, 703n * 10n ** 18n], [3n * XMR + 7n, 123_456_789_012_345_678_901n], [1n, 1n]] as const) {
      const p = liquidationPrice(c, d, 15_000n) as bigint
      expect(isCollateralised(c, d, p, 15_000n)).toBe(true)
      expect(isCollateralised(c, d, p - 1n, 15_000n)).toBe(false)
    }
    expect(liquidationPrice(0n, 5n, 15_000n)).toBeNull()
    expect(liquidationPrice(5n, 0n, 15_000n)).toBeNull()
  })
  it('previews refusals', () => {
    const pos = { collateral: 10n * XMR, debt: 0n, normalisedDebt: 0n }
    expect(previewBorrow(params, pos, 700n * 10n ** 18n).refusals).toEqual([])
    expect(previewBorrow(params, pos, 700n * 10n ** 18n).position.debt).toBe(700n * 10n ** 18n) // no fee on top
    // 10 XMR at $160 carry exactly 800 OUSD (loan to value 50%), and not one base unit more
    expect(previewBorrow(params, pos, 800n * 10n ** 18n).refusals).toEqual([])
    expect(previewBorrow(params, pos, 800n * 10n ** 18n + 1n).refusals).toContain('below-borrow-ratio')
    expect(previewBorrow(params, pos, 801n * 10n ** 18n).refusals).toContain('below-borrow-ratio')
    expect(previewBorrow(params, pos, 10n * 10n ** 18n).refusals).toContain('below-min-debt')
    expect(previewBorrow({ ...params, oracleValid: false }, pos, 100n * 10n ** 18n).refusals).toContain('oracle-invalid')
    expect(previewBorrow({ ...params, dynamicDebtCeiling: 100n * 10n ** 18n }, pos, 200n * 10n ** 18n).refusals).toContain('dynamic-ceiling')
    expect(previewBorrow({ ...params, borrowingPaused: true }, pos, 100n * 10n ** 18n).refusals).toContain('borrowing-paused')
    const withDebt = { collateral: 10n * XMR, debt: 703n * 10n ** 18n, normalisedDebt: 703n * 10n ** 18n }
    expect(previewWithdraw(params, withDebt, 2n * XMR).refusals).toContain('below-borrow-ratio')
    expect(previewWithdraw(params, withDebt, XMR / 2n).refusals).toEqual([])
    expect(previewRepay(params, withDebt, 700n * 10n ** 18n).refusals).toContain('below-min-debt')
    expect(previewRepay(params, withDebt, 5000n * 10n ** 18n).refusals).toEqual([])
  })
  it('PSM amounts', () => {
    expect(psmDaiToOusd(1000n * 10n ** 18n, 1n, 10n)).toEqual({ out: 999n * 10n ** 18n, fee: 10n ** 18n })
    expect(psmDaiToOusd(1_000_000n, 10n ** 12n, 10n).out).toBe(10n ** 18n - 10n ** 15n)
    expect(psmOusdToDai(10n ** 18n, 10n ** 12n, 10n).out).toBe(999_000n)
  })
})

describe('governance proposal', () => {
  it('builds createPair(OXMR, token) for the factory', () => {
    const factory = '0x00000000000000000000000000000000000000f1'
    const oxmr = '0x00000000000000000000000000000000000000a1'
    const token = '0x00000000000000000000000000000000000000b2'
    const proposer = '0x00000000000000000000000000000000000000c3'
    const p = poolProposal(factory, oxmr, token, 'WETH', proposer)
    expect(p.targets).toEqual([factory])
    expect(p.values).toEqual([0n])
    const decoded = decodeFunctionData({ abi: uniswapV2FactoryAbi, data: p.calldatas[0] as `0x${string}` })
    expect(decoded.functionName).toBe('createPair')
    expect(decoded.args?.map((a) => String(a).toLowerCase())).toEqual([oxmr, token])
    expect(p.description).toContain('WETH')
    expect(p.description.endsWith('#proposer=0x00000000000000000000000000000000000000C3')).toBe(true)
  })
})

describe('signer API validation: shapes are never trusted', () => {
  const key = 'ab'.repeat(32)
  it('accepts well-formed responses', () => {
    const d = parseDeposits({ route: 3, deposits: [{ outPubKey: key, txid: `0x${key}`, amount: '1500000000000', confirmations: 4, state: 'confirming' }] })
    expect(d.deposits[0]).toMatchObject({ amount: 1_500_000_000_000n, state: 'confirming', reason: null, txid: key })
    expect(parseRouteStatus({ route: 2, ready: true })).toEqual({ route: 2, ready: true })
    expect(parseWithdrawal({ id: 4, status: 'paid', xmrTxid: key })).toEqual({ id: 4, status: 'paid', xmrTxid: key })
    expect(parseReserves({ height: 5, vaultBalance: '10', supply: '9', pendingWithdrawals: '1', outputs: [{ outputKey: key, amount: '10', height: 3, spent: { keyImage: key, txid: key } }] }).outputs).toHaveLength(1)
    expect(parseToolReply({ ok: true, message: 'x' })).toEqual({ ok: true, message: 'x' })
  })
  it.each([
    ['not an object', () => parseDeposits('nope')],
    ['missing route', () => parseDeposits({ deposits: [] })],
    ['amount as number', () => parseDeposits({ route: 1, deposits: [{ outPubKey: key, txid: key, amount: 5, confirmations: 1, state: 'seen' }] })],
    ['negative amount text', () => parseDeposits({ route: 1, deposits: [{ outPubKey: key, txid: key, amount: '-5', confirmations: 1, state: 'seen' }] })],
    ['unknown state', () => parseDeposits({ route: 1, deposits: [{ outPubKey: key, txid: key, amount: '5', confirmations: 1, state: 'minted!' }] })],
    ['short key', () => parseDeposits({ route: 1, deposits: [{ outPubKey: 'abcd', txid: key, amount: '5', confirmations: 1, state: 'seen' }] })],
    ['ready as string', () => parseRouteStatus({ route: 1, ready: 'yes' })],
    ['fractional confirmations', () => parseDeposits({ route: 1, deposits: [{ outPubKey: key, txid: key, amount: '5', confirmations: 1.5, state: 'seen' }] })],
    ['bad withdrawal status', () => parseWithdrawal({ id: 1, status: 'done' })],
    ['reserves with huge number text', () => parseReserves({ height: 1, vaultBalance: '1'.repeat(60), supply: '1', pendingWithdrawals: '1', outputs: [] })],
    ['reply without ok', () => parseToolReply({ message: 'hi' })],
  ])('rejects %s', (_name, run) => {
    expect(run).toThrow(ApiShapeError)
  })
  it('route readiness needs the threshold of signers', () => {
    const yes = { ok: true as const, data: { route: 1, ready: true } }
    const no = { ok: true as const, data: { route: 1, ready: false } }
    const bad = { ok: false as const, error: 'down' }
    expect(routeReady([yes, no, bad], 2)).toBe(false)
    expect(routeReady([yes, yes, bad], 2)).toBe(true)
    expect(routeReady([], 1)).toBe(false)
  })
})

describe('signer API gaps (pending transfers, reserves not ready)', () => {
  const txid = 'cd'.repeat(32)
  it('parses the pending list and shows it as a seen deposit', () => {
    const r = parseDeposits({ route: 2, deposits: [], pending: [{ txid, amount: '5', confirmations: 0, state: 'seen' }] })
    expect(r.pending).toHaveLength(1)
    const d = pendingAsDeposit(r.pending[0]!)
    expect(d.state).toBe('seen')
    expect(d.amount).toBe(5n)
    expect(parseDeposits({ route: 2, deposits: [] }).pending).toEqual([])
  })
  it('treats HTTP 503 from reserves as not available yet, other errors as failures', () => {
    expect(reservesNotReady('HTTP 503: reserves are not available yet')).toBe(true)
    expect(reservesNotReady('HTTP 500')).toBe(false)
    expect(reservesNotReady('unexpected response: height is not a non-negative integer')).toBe(false)
  })
})

describe('CDP health in plain words', () => {
  const price = 160n * 10n ** 18n
  const p = { priceE18: price, borrowRatioBps: 20_000n, liquidationRatioBps: 15_000n }
  it('has no factor without debt', () => {
    expect(healthOf({ collateral: 10n * XMR, debt: 0n }, p)).toEqual({ factorE18: null, risk: 'no-debt' })
  })
  it('is safe at or above the borrow ratio, with the factor against the liquidation ratio', () => {
    // 10 XMR at $160 = $1600; 800 debt needs $1200 at 150%: factor 1.3333 (the engine's 18 decimals)
    expect(healthOf({ collateral: 10n * XMR, debt: 800n * 10n ** 18n }, p)).toEqual({ factorE18: 1_333333333333333333n, risk: 'safe' })
  })
  it('is at risk between the liquidation and the borrow ratio', () => {
    expect(healthOf({ collateral: 10n * XMR, debt: 900n * 10n ** 18n }, p).risk).toBe('at-risk')
  })
  it('is liquidatable exactly when the contract comparison fails', () => {
    const debt = (1600n * 10n ** 18n * BPS) / 15_000n
    expect(healthOf({ collateral: 10n * XMR, debt }, p).risk).toBe('at-risk')
    expect(healthOf({ collateral: 10n * XMR, debt }, p).factorE18).toBe(10n ** 18n) // exactly one: not liquidatable
    expect(healthOf({ collateral: 10n * XMR, debt: debt + 1n }, p)).toEqual({ factorE18: 10n ** 18n - 1n, risk: 'liquidatable' })
  })
})
