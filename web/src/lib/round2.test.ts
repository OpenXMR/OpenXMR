import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { decodeFunctionData } from 'viem'
import type { Address, Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { uniswapV2FactoryAbi } from '../abi/uniswapV2Factory'
import { SIGNED_ANSWER, answersOf, parseDeposits, parseReserves, parseSignedReserves, parseSignedRoute, pendingAsDeposit, readySigners, reservesNotReady, parseRouteStatus, parseWithdrawal, requiredFor, routeReady, strictestLanes, verifyAnswers } from '../api/signer'
import type { SignedAnswer } from '../api/signer'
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
  it('reads the confirmation lanes: the rule and what each deposit needs', () => {
    const lanes = { fast: { confirmations: 10 }, slow: { confirmations: 30 }, largeAmount: '50000000000000', windowBlocks: 10 }
    const d = parseDeposits({ route: 3, lanes, deposits: [
      { outPubKey: key, txid: key, amount: '60000000000000', confirmations: 12, lane: 'slow', requiredConfirmations: 30, state: 'confirming' },
      { outPubKey: key, txid: key, amount: '1', confirmations: 1, lane: null, requiredConfirmations: null, state: 'confirming' },
    ] })
    expect(d.lanes).toEqual({ fast: 10, slow: 30, largeAmount: 50_000_000_000_000n, windowBlocks: 10 })
    expect(d.deposits.map((x) => x.requiredConfirmations)).toEqual([30, null])
    expect(requiredFor(d.deposits[0]!, 10)).toBe(30)
    expect(requiredFor(d.deposits[1]!, 10)).toBe(10)
    // A signer that does not state the rule (older version) leaves it unknown; it is never guessed.
    expect(parseDeposits({ route: 3, deposits: [] }).lanes).toBeNull()
    expect(strictestLanes([])).toBeNull()
    expect(strictestLanes([d.lanes!, { fast: 12, slow: 20, largeAmount: 40n, windowBlocks: 8 }])).toEqual({ fast: 12, slow: 30, largeAmount: 40n, windowBlocks: 10 })
    expect(() => parseDeposits({ route: 3, lanes: { fast: 10 }, deposits: [] })).toThrow(ApiShapeError)
    expect(() => parseDeposits({ route: 3, deposits: [{ outPubKey: key, txid: key, amount: '5', confirmations: 1, requiredConfirmations: '30', state: 'confirming' }] })).toThrow(ApiShapeError)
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
})

describe('signed answers: readiness and reserves count verified signers, not reachable URLs', () => {
  // Public test keys of Anvil accounts 0 to 3 (known to everyone, never used for anything of value).
  type Account = ReturnType<typeof privateKeyToAccount>
  const [outsider, a, b, c] = (
    [
      '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
      '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
      '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a',
      '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6',
    ] as const
  ).map((k) => privateKeyToAccount(k)) as [Account, Account, Account, Account]
  const signers: Address[] = [a.address, b.address, c.address]
  const bridge: Address = '0x00000000000000000000000000000000000000B1'
  const now = 1_700_000_000
  const check = { kind: 'route' as const, route: 3, chainId: 31337, bridge, signers, now }
  const reservesCheck = { kind: 'reserves' as const, chainId: 31337, bridge, signers, now }
  const routeBody = { route: 3, registered: true, covered: true, ready: true }
  const reservesBody = { height: 120, vaultBalance: '5000000000000', unlockedBalance: '5000000000000', supply: '4000000000000', pendingWithdrawals: '1000000000000', queuedMints: '0', inFlight: '0', attestedNotMinted: '0', trusted: true, solvent: true, updatedAt: 1_700_000_000_000, ledger: { verifiedIn: '5000000000000', signedOut: '0', available: '5000000000000' } }

  const payloadOf = (over: Record<string, unknown> = {}): string => JSON.stringify({ v: 1, chainId: 31337, bridge, kind: 'route', issuedAt: now, body: routeBody, ...over })
  /** A real signature by `who` over `text` (default: the prefix and the payload, as a signer makes it). */
  const sign = async (who: Account, payload: string, text: string = SIGNED_ANSWER.prefix + payload): Promise<SignedAnswer> => ({ signer: who.address, payload, signature: await who.signMessage({ message: text }) })
  const answer = (who: Account, over: Record<string, unknown> = {}): Promise<SignedAnswer> => sign(who, payloadOf(over))
  const verify = (answers: SignedAnswer[]) => verifyAnswers(answers, check)

  it('accepts a correctly signed route answer of an on-chain signer', async () => {
    const verified = await verify([await answer(a)])
    expect([...verified.keys()]).toEqual([a.address.toLowerCase()])
    expect(verified.get(a.address.toLowerCase())).toEqual({ signer: a.address, issuedAt: now, body: routeBody })
    // The bridge address is compared without regard to letter case; the edges of the time window still count.
    expect((await verifyAnswers([await answer(a)], { ...check, bridge: bridge.toLowerCase() })).size).toBe(1)
    expect((await verify([await answer(a, { issuedAt: now - SIGNED_ANSWER.maxAgeSeconds })])).size).toBe(1)
    expect((await verify([await answer(a, { issuedAt: now + SIGNED_ANSWER.futureToleranceSeconds })])).size).toBe(1)
  })
  it('accepts signed reserves and reads the amounts', async () => {
    const reserves = await sign(b, payloadOf({ kind: 'reserves', body: reservesBody }))
    const verified = await verifyAnswers([reserves], reservesCheck)
    expect(verified.get(b.address.toLowerCase())?.body).toMatchObject({ height: 120, vaultBalance: 5_000_000_000_000n, supply: 4_000_000_000_000n, solvent: true, ledger: { signedOut: 0n } })
    const unknownSolvency = await sign(b, payloadOf({ kind: 'reserves', body: { ...reservesBody, solvent: null } }))
    expect((await verifyAnswers([unknownSolvency], reservesCheck)).get(b.address.toLowerCase())?.body.solvent).toBeNull()
    const noLedger = await sign(b, payloadOf({ kind: 'reserves', body: { ...reservesBody, ledger: undefined } }))
    const balanceAsNumber = await sign(b, payloadOf({ kind: 'reserves', body: { ...reservesBody, vaultBalance: 5 } }))
    expect((await verifyAnswers([noLedger, balanceAsNumber], reservesCheck)).size).toBe(0)
  })

  it('rejects a signature over the payload without the prefix, or with another prefix', async () => {
    const payload = payloadOf()
    expect((await verify([await sign(a, payload, payload)])).size).toBe(0)
    expect((await verify([await sign(a, payload, `xmrdex-signed-answer v2\n${payload}`)])).size).toBe(0)
  })
  it('rejects a payload changed after signing', async () => {
    const signed = await answer(a, { body: { ...routeBody, ready: false, covered: false } })
    expect((await verify([signed])).size).toBe(1)
    expect((await verify([{ ...signed, payload: payloadOf() }])).size).toBe(0)
  })
  it('rejects an answer whose signer field is not the address that signed', async () => {
    const byA = await answer(a)
    expect((await verify([{ ...byA, signer: b.address }])).size).toBe(0)
  })
  it('rejects a signer that is not in the on-chain set', async () => {
    expect((await verify([await answer(outsider)])).size).toBe(0)
    expect((await verifyAnswers([await answer(a)], { ...check, signers: [b.address, c.address] })).size).toBe(0)
  })
  it('rejects another chain id', async () => {
    expect((await verify([await answer(a, { chainId: 1 })])).size).toBe(0)
    expect((await verify([await answer(a, { chainId: '31337' })])).size).toBe(0)
  })
  it('rejects another bridge', async () => {
    expect((await verify([await answer(a, { bridge: '0x00000000000000000000000000000000000000b2' })])).size).toBe(0)
  })
  it('rejects another kind', async () => {
    expect((await verify([await answer(a, { kind: 'reserves' })])).size).toBe(0)
    expect((await verifyAnswers([await answer(a)], reservesCheck)).size).toBe(0)
    expect((await verify([await sign(a, payloadOf({ kind: 'reserves', body: reservesBody }))])).size).toBe(0)
  })
  it('rejects an answer about another route', async () => {
    expect((await verify([await answer(a, { body: { ...routeBody, route: 4 } })])).size).toBe(0)
  })
  it('rejects an answer that is too old', async () => {
    expect((await verify([await answer(a, { issuedAt: now - SIGNED_ANSWER.maxAgeSeconds - 1 })])).size).toBe(0)
  })
  it('rejects an answer dated too far in the future', async () => {
    expect((await verify([await answer(a, { issuedAt: now + SIGNED_ANSWER.futureToleranceSeconds + 1 })])).size).toBe(0)
  })
  it('rejects another payload version', async () => {
    expect((await verify([await answer(a, { v: 2 })])).size).toBe(0)
  })
  it('counts a signer once and keeps its newest valid answer', async () => {
    const older = await answer(a, { issuedAt: now - 20, body: { ...routeBody, ready: false, covered: false } })
    const newer = await answer(a, { issuedAt: now - 5 })
    const newestButInvalid = { ...(await answer(a, { issuedAt: now })), payload: payloadOf({ issuedAt: now, body: { ...routeBody, ready: false } }) }
    for (const order of [[older, newer, newestButInvalid], [newestButInvalid, newer, older]]) {
      const verified = await verify(order)
      expect(verified.size).toBe(1)
      expect(verified.get(a.address.toLowerCase())).toMatchObject({ issuedAt: now - 5, body: { ready: true } })
    }
  })
  it.each([
    ['payload that is not JSON', (): Promise<SignedAnswer> => sign(a, 'route 3 is ready')],
    ['payload that is not an object', (): Promise<SignedAnswer> => sign(a, '[1]')],
    ['missing body', (): Promise<SignedAnswer> => answer(a, { body: undefined })],
    ['ready that is not true or false', (): Promise<SignedAnswer> => answer(a, { body: { ...routeBody, ready: 'yes' } })],
    ['issuedAt as text', (): Promise<SignedAnswer> => answer(a, { issuedAt: String(now) })],
    ['a signature of the right length that is no signature', async (): Promise<SignedAnswer> => ({ ...(await answer(a)), signature: `0x${'00'.repeat(65)}` as Hex })],
  ])('ignores a correctly signed but malformed answer: %s', async (_name, make) => {
    const good = await answer(b)
    const verified = await verify([await make(), good])
    expect([...verified.keys()]).toEqual([b.address.toLowerCase()]) // ignored, and never fatal for the others
  })

  it('reads the response shapes strictly and drops entries that are not answers', async () => {
    const good = await answer(a)
    const parsed = parseSignedRoute({ route: 3, answers: [good, { ...good, signature: '0x12' }, { ...good, signer: 'nobody' }, { ...good, payload: 5 }, 'x', null] })
    expect(parsed).toEqual({ route: 3, answers: [good] })
    expect(parseSignedReserves({ answers: [] })).toEqual({ answers: [] })
    expect(() => parseSignedRoute({ answers: [good] })).toThrow(ApiShapeError)
    expect(() => parseSignedRoute({ route: 3, answers: 'none' })).toThrow(ApiShapeError)
    expect(() => parseSignedReserves({})).toThrow(ApiShapeError)
    expect(() => parseSignedReserves([good])).toThrow(ApiShapeError)
  })

  it('a route is ready with 2 of 3 signers while the third never answers', async () => {
    // One reachable API relays the second signer; another API is down.
    const api = { ok: true as const, data: { answers: [await answer(a), await answer(b)] } }
    const down = { ok: false as const, error: 'down' }
    const verified = await verify(answersOf([api, down]))
    expect(readySigners(verified)).toBe(2)
    expect(routeReady(verified, 2)).toBe(true)
    expect(routeReady(verified, 3)).toBe(false)
  })
  it('a route is not ready with 1 of 3, nor when the second signer says not ready', async () => {
    const one = await verify([await answer(a)])
    expect(routeReady(one, 2)).toBe(false)
    const notCovered = await verify([await answer(a), await answer(b, { body: { ...routeBody, covered: false, ready: false } })])
    expect(notCovered.size).toBe(2)
    expect(readySigners(notCovered)).toBe(1)
    expect(routeReady(notCovered, 2)).toBe(false)
    expect(routeReady(new Map(), 1)).toBe(false)
    expect(routeReady(one, 0)).toBe(false) // a threshold that was not read never makes a route ready
  })
  it('two answers of the same signer through two URLs are one signer', async () => {
    const first = { ok: true as const, data: { answers: [await answer(a, { issuedAt: now - 3 })] } }
    const second = { ok: true as const, data: { answers: [await answer(a, { issuedAt: now - 1 })] } }
    const verified = await verify(answersOf([first, second]))
    expect(readySigners(verified)).toBe(1)
    expect(routeReady(verified, 2)).toBe(false)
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
