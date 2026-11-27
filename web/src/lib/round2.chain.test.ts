/**
 * App maths against the project's real contracts on a private Anvil: CDP previews and
 * liquidation price, PSM outputs, deposit capacity, limit-order price. Uses `dev/deploy.ts`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { parseUnits } from 'viem'
import type { Address, Hex } from 'viem'
import { startAnvil } from '../../dev/anvil'
import type { AnvilHandle } from '../../dev/anvil'
import { fakeId, mintToRoute, signMint } from '../../dev/bridge-signing'
import { increaseTime, send } from '../../dev/chain-tools'
import { USER_KEYS, deployDevnet } from '../../dev/deploy'
import type { DevDeployment } from '../../dev/deploy'
import { cdpEngineAbi } from '../abi/cdpEngine'
import { erc20Abi } from '../abi/erc20'
import { limitOrdersAbi } from '../abi/limitOrders'
import { pegStabilityModuleAbi } from '../abi/pegStabilityModule'
import { twapOracleAbi } from '../abi/twapOracle'
import { xmrBridgeAbi } from '../abi/xmrBridge'
import { depositOutcome } from './bridge'
import type { BridgeLimits } from './bridge'
import { MAX_BORROW_RATE_PER_YEAR, REPAY_ALL_WINDOW_SECONDS, healthFactorE18, interestUpperBound, liquidationPrice, liquidationThresholdBps, maxLtvBps, previewBorrow, previewRepay, previewWithdraw, psmDaiToOusd, psmOusdToDai } from './cdp'
import type { CdpParams, Position } from './cdp'
import { minOutForPrice } from './orders'

const XMR = 10n ** 12n
const E18 = 10n ** 18n
let anvil: AnvilHandle
let d: DevDeployment
let user: ReturnType<DevDeployment['clients']['wallet']>
let me: Address

const a = (k: string): Address => d.addresses[k] as Address

/**
 * Everything the page reads, at ONE block: the debt moves with every block's timestamp, so numbers read at
 * different blocks would not belong together.
 */
async function reads(): Promise<{ params: CdpParams; position: Position; blockNumber: bigint }> {
  const pub = d.clients.pub
  const blockNumber = await pub.getBlockNumber({ cacheTime: 0 }) // never a cached number: the test moves the clock
  const get = (fn: string, args: readonly unknown[] = []): Promise<unknown> => pub.readContract({ address: a('cdpEngine'), abi: cdpEngineAbi, functionName: fn, args, blockNumber } as never)
  const [price, borrowRatio, liq, rate, index, totalNormalised, minDebt, hard, dynamic, totalDebt, badDebt, paused, pos, normalised] = await Promise.all([
    pub.readContract({ address: a('oracle'), abi: twapOracleAbi, functionName: 'price', blockNumber }),
    get('borrowRatioBps'),
    get('liquidationRatioBps'),
    get('borrowRatePerYear'),
    get('borrowIndex'),
    get('totalNormalisedDebt'),
    get('minDebt'),
    get('hardDebtCeiling'),
    get('dynamicDebtCeiling'),
    get('totalDebt'),
    get('badDebt'),
    get('borrowingPaused'),
    get('position', [me]),
    get('normalisedDebtOf', [me]),
  ])
  const p = price as readonly [bigint, boolean]
  const position = pos as readonly [bigint, bigint]
  return {
    params: {
      borrowRatioBps: borrowRatio as bigint,
      liquidationRatioBps: liq as bigint,
      borrowRatePerYear: rate as bigint,
      borrowIndex: index as bigint,
      totalNormalisedDebt: totalNormalised as bigint,
      minDebt: minDebt as bigint,
      hardDebtCeiling: hard as bigint,
      dynamicDebtCeiling: dynamic as bigint,
      totalDebt: totalDebt as bigint,
      badDebt: badDebt as bigint,
      borrowingPaused: paused as boolean,
      oracleValid: p[1],
      priceE18: p[0],
    },
    position: { collateral: position[0], debt: position[1], normalisedDebt: normalised as bigint },
    blockNumber,
  }
}

/** True when the contract would accept the call, executed on top of `blockNumber` (the block the preview read). */
async function accepts(address: Address, abi: readonly unknown[], functionName: string, args: readonly unknown[], blockNumber?: bigint): Promise<boolean> {
  try {
    await d.clients.pub.simulateContract({ address, abi, functionName, args, account: me, ...(blockNumber === undefined ? {} : { blockNumber }) } as never)
    return true
  } catch {
    return false
  }
}

beforeAll(async () => {
  anvil = await startAnvil()
  d = await deployDevnet({ rpcUrl: anvil.rpcUrl })
  user = d.clients.wallet(USER_KEYS[1] as Hex)
  me = (user.account as { address: Address }).address
}, 120_000)

afterAll(() => anvil?.stop())

describe('collateralised debt positions', () => {
  it('previews agree with the contract, and the liquidation price is the real edge', async () => {
    const engine = a('cdpEngine')
    await send(d.clients, user, { address: a('OXMR'), abi: erc20Abi, functionName: 'approve', args: [engine, 10n * XMR] })
    await send(d.clients, user, { address: engine, abi: cdpEngineAbi, functionName: 'deposit', args: [10n * XMR] })
    let s = await reads()
    expect(s.params.oracleValid).toBe(true)
    expect(s.position).toEqual({ collateral: 10n * XMR, debt: 0n, normalisedDebt: 0n })
    // the lending-market reading of the two ratios is the engine's own
    const view = (fn: string, args: readonly unknown[] = []): Promise<unknown> => d.clients.pub.readContract({ address: engine, abi: cdpEngineAbi, functionName: fn, args, blockNumber: s.blockNumber } as never)
    expect(await view('maxLtvBps')).toBe(maxLtvBps(s.params.borrowRatioBps))
    expect(await view('liquidationThresholdBps')).toBe(liquidationThresholdBps(s.params.liquidationRatioBps))
    expect(s.params.borrowRatePerYear).toBe(3n * 10n ** 16n)

    // the largest borrow the engine accepts at this block, and one base unit more: the preview draws the same line
    const maxBorrow = (await view('maxBorrow', [me])) as bigint
    expect(maxBorrow).toBeGreaterThan(700n * E18)
    for (const amount of [10n * E18, 49n * E18, 50n * E18, 700n * E18, 780n * E18, maxBorrow, maxBorrow + 1n, 6_000n * E18]) {
      const preview = previewBorrow(s.params, s.position, amount)
      expect(await accepts(engine, cdpEngineAbi, 'borrow', [amount], s.blockNumber), `borrow ${amount}`).toBe(preview.refusals.length === 0)
    }
    await send(d.clients, user, { address: engine, abi: cdpEngineAbi, functionName: 'borrow', args: [700n * E18] })
    s = await reads()
    // no fee: the debt is what was borrowed (normalised debt rounds up, at most two base units)
    expect(s.position.debt).toBeGreaterThanOrEqual(700n * E18)
    expect(s.position.debt).toBeLessThanOrEqual(700n * E18 + 2n)
    expect(await view('healthFactor', [me])).toBe(healthFactorE18(s.position.collateral, s.position.debt, s.params.priceE18, s.params.liquidationRatioBps))

    for (const amount of [XMR / 2n, XMR, 2n * XMR, 5n * XMR, 10n * XMR]) {
      const preview = previewWithdraw(s.params, s.position, amount)
      expect(await accepts(engine, cdpEngineAbi, 'withdraw', [amount], s.blockNumber), `withdraw ${amount}`).toBe(preview.refusals.length === 0)
    }
    // interest: half a day later (the dev oracle stays valid for a day) the debt has grown by
    // 700 x (1.03^(0.5/365) - 1) = 0.0283 OUSD (tolerance 1e9 base units)
    const debtBefore = s.position.debt
    const timeBefore = (await d.clients.pub.getBlock({ blockNumber: s.blockNumber })).timestamp
    await increaseTime(d.clients, 43_200)
    s = await reads()
    const elapsed = Number((await d.clients.pub.getBlock({ blockNumber: s.blockNumber })).timestamp - timeBefore)
    const expectedGrowth = Number(debtBefore) * Math.expm1(Math.log1p(0.03) * (elapsed / (365 * 86_400)))
    expect(elapsed).toBeGreaterThanOrEqual(43_200)
    expect(expectedGrowth).toBeGreaterThan(2e16)
    expect(Math.abs(Number(s.position.debt - debtBefore) - expectedGrowth)).toBeLessThanOrEqual(1e9)

    // partial repayments: the preview and the engine agree at the block that was read
    const ousdBalance = (await d.clients.pub.readContract({ address: a('ousd'), abi: erc20Abi, functionName: 'balanceOf', args: [me] })) as bigint
    expect(ousdBalance).toBe(700n * E18)
    for (const amount of [E18, 400n * E18, s.position.debt - s.params.minDebt - E18, s.position.debt - s.params.minDebt + E18, s.position.debt - 1n]) {
      const preview = previewRepay(s.params, s.position, amount, ousdBalance)
      expect(preview.repayAll).toBe(false)
      expect(await accepts(engine, cdpEngineAbi, 'repay', [me, amount], s.blockNumber), `repay ${amount}`).toBe(preview.refusals.length === 0)
    }
    // repaying everything: with only the 700 that were borrowed the wallet cannot pay the interest, and both say so
    const max = 2n ** 256n - 1n
    for (const amount of [s.position.debt, 5_000n * E18]) {
      const preview = previewRepay(s.params, s.position, amount, ousdBalance)
      expect(preview.repayAll).toBe(true)
      expect(preview.refusals).toEqual(['insufficient-balance'])
    }
    expect(await accepts(engine, cdpEngineAbi, 'repay', [me, max])).toBe(false)
    // the PSM supplies the difference; the stale quote alone would now leave dust and be refused by the engine,
    // which is why the app sends "everything" instead of the amount it showed
    await send(d.clients, user, { address: a('DAI'), abi: erc20Abi, functionName: 'approve', args: [a('psm'), 10n * E18] })
    await send(d.clients, user, { address: a('psm'), abi: pegStabilityModuleAbi, functionName: 'swapDaiForOusd', args: [10n * E18, me] })
    const quoted = s.position.debt
    const funded = (await d.clients.pub.readContract({ address: a('ousd'), abi: erc20Abi, functionName: 'balanceOf', args: [me] })) as bigint
    expect(funded).toBeGreaterThanOrEqual(quoted + interestUpperBound(quoted, MAX_BORROW_RATE_PER_YEAR, REPAY_ALL_WINDOW_SECONDS))
    await increaseTime(d.clients, 600) // ten minutes pass between the quote and the transaction
    expect(await accepts(engine, cdpEngineAbi, 'repay', [me, quoted])).toBe(false)
    expect(previewRepay(s.params, s.position, quoted, funded)).toMatchObject({ refusals: [], repayAll: true })
    await send(d.clients, user, { address: engine, abi: cdpEngineAbi, functionName: 'repay', args: [me, max] })
    const paid = funded - ((await d.clients.pub.readContract({ address: a('ousd'), abi: erc20Abi, functionName: 'balanceOf', args: [me] })) as bigint)
    expect(paid).toBeGreaterThan(quoted) // the interest of those ten minutes was paid too
    expect(paid - quoted).toBeLessThanOrEqual(interestUpperBound(quoted, MAX_BORROW_RATE_PER_YEAR, REPAY_ALL_WINDOW_SECONDS))
    s = await reads()
    expect(s.position).toEqual({ collateral: 10n * XMR, debt: 0n, normalisedDebt: 0n }) // nothing left, no dust

    // borrow again for the checks below
    await send(d.clients, user, { address: engine, abi: cdpEngineAbi, functionName: 'borrow', args: [700n * E18] })
    s = await reads()
    // The position is not liquidatable at the oracle price, and the app's edge is above the 150% line only.
    const edge = liquidationPrice(s.position.collateral, s.position.debt, s.params.liquidationRatioBps) as bigint
    expect(edge).toBeLessThan(s.params.priceE18)
    expect(await d.clients.pub.readContract({ address: engine, abi: cdpEngineAbi, functionName: 'isLiquidatable', args: [me] })).toBe(false)
  })
})

describe('peg stability module', () => {
  it('outputs equal the contract, in both directions', async () => {
    const psm = a('psm')
    const scale = (await d.clients.pub.readContract({ address: psm, abi: pegStabilityModuleAbi, functionName: 'daiScale' })) as bigint
    const feeBps = (await d.clients.pub.readContract({ address: psm, abi: pegStabilityModuleAbi, functionName: 'feeBps' })) as bigint
    const daiIn = parseUnits('1234.567891234567891', 18)
    await send(d.clients, user, { address: a('DAI'), abi: erc20Abi, functionName: 'approve', args: [psm, daiIn] })
    const before = (await d.clients.pub.readContract({ address: a('ousd'), abi: erc20Abi, functionName: 'balanceOf', args: [me] })) as bigint
    await send(d.clients, user, { address: psm, abi: pegStabilityModuleAbi, functionName: 'swapDaiForOusd', args: [daiIn, me] })
    const after = (await d.clients.pub.readContract({ address: a('ousd'), abi: erc20Abi, functionName: 'balanceOf', args: [me] })) as bigint
    expect(after - before).toBe(psmDaiToOusd(daiIn, scale, feeBps).out)
    const ousdIn = parseUnits('500.000000000000001', 18)
    const dai0 = (await d.clients.pub.readContract({ address: a('DAI'), abi: erc20Abi, functionName: 'balanceOf', args: [me] })) as bigint
    await send(d.clients, user, { address: psm, abi: pegStabilityModuleAbi, functionName: 'swapOusdForDai', args: [ousdIn, me] })
    const dai1 = (await d.clients.pub.readContract({ address: a('DAI'), abi: erc20Abi, functionName: 'balanceOf', args: [me] })) as bigint
    expect(dai1 - dai0).toBe(psmOusdToDai(ousdIn, scale, feeBps).out)
  })
})

describe('bridge deposit capacity', () => {
  it('predicts instant, delayed and refused mints', async () => {
    const bridge = a('bridge')
    const pub = d.clients.pub
    await send(d.clients, user, { address: bridge, abi: xmrBridgeAbi, functionName: 'registerRoute', args: [me] })
    const route = Number(await pub.readContract({ address: bridge, abi: xmrBridgeAbi, functionName: 'nextRouteIndex' })) - 1
    const l = (await pub.readContract({ address: bridge, abi: xmrBridgeAbi, functionName: 'limits' })) as readonly bigint[]
    const limits: BridgeLimits = { supplyCap: l[0] as bigint, mintWindowCap: l[1] as bigint, mintWindow: l[2] as bigint, instantMintMax: l[3] as bigint, largeMintDelay: l[4] as bigint, minDeposit: l[5] as bigint, minWithdrawal: l[6] as bigint }
    const state = async () => ({
      committedSupply: (await pub.readContract({ address: bridge, abi: xmrBridgeAbi, functionName: 'committedSupply' })) as bigint,
      instantAvailable: (await pub.readContract({ address: bridge, abi: xmrBridgeAbi, functionName: 'instantMintAvailable' })) as bigint,
    })

    expect(depositOutcome(5n * XMR, limits, await state())).toEqual({ kind: 'instant' })
    const before = (await pub.readContract({ address: a('OXMR'), abi: erc20Abi, functionName: 'balanceOf', args: [me] })) as bigint
    await mintToRoute(d.clients, bridge, route, 5n * XMR)
    expect(((await pub.readContract({ address: a('OXMR'), abi: erc20Abi, functionName: 'balanceOf', args: [me] })) as bigint) - before).toBe(5n * XMR)

    // Above the instant limit: queued for exactly largeMintDelay.
    const big = 150n * XMR
    expect(depositOutcome(big, limits, await state())).toEqual({ kind: 'delayed', delaySeconds: limits.largeMintDelay, reason: 'above-instant-limit' })
    const key = fakeId(9n)
    const { receipt } = await mintToRoute(d.clients, bridge, route, big, key)
    const queued = (await pub.readContract({ address: bridge, abi: xmrBridgeAbi, functionName: 'queuedMints', args: [key] })) as readonly [number, bigint, Hex, bigint, bigint]
    const block = await pub.getBlock({ blockNumber: receipt.blockNumber })
    expect(queued[3] - block.timestamp).toBe(limits.largeMintDelay)

    // Over the supply cap: the contract refuses, and so does the prediction.
    const huge = 20_000n * XMR
    expect(depositOutcome(huge, limits, await state()).kind).toBe('exceeds-supply-cap')
    const sigs = await signMint(d.clients, bridge, { outPubKey: fakeId(8n), txid: fakeId(7n), routeIndex: route, amount: huge })
    expect(await accepts(bridge, xmrBridgeAbi, 'mint', [fakeId(8n), fakeId(7n), route, huge, sigs])).toBe(false)
  })
})

describe('limit orders', () => {
  it('stores exactly the limit the app computed from the typed price', async () => {
    const orders = a('limitOrders')
    const amountIn = parseUnits('3.5', 12)
    const minOut = minOutForPrice(amountIn, 12, 6, '161.234567') as bigint
    expect(minOut).toBe(564_320_985n) // 3.5 * 161.234567 = 564.3209845 USDC, rounded up to 6 decimals
    await send(d.clients, user, { address: a('OXMR'), abi: erc20Abi, functionName: 'approve', args: [orders, amountIn] })
    const now = (await d.clients.pub.getBlock()).timestamp
    await send(d.clients, user, { address: orders, abi: limitOrdersAbi, functionName: 'placeOrder', args: [a('OXMR'), a('USDC'), amountIn, minOut, now + 3600n, 10] })
    const ids = (await d.clients.pub.readContract({ address: orders, abi: limitOrdersAbi, functionName: 'ordersOf', args: [me] })) as bigint[]
    const order = (await d.clients.pub.readContract({ address: orders, abi: limitOrdersAbi, functionName: 'orders', args: [ids[ids.length - 1] as bigint] })) as { minAmountOut: bigint; amountIn: bigint; status: number }
    expect(order).toMatchObject({ minAmountOut: minOut, amountIn, status: 1 })
  })
})
