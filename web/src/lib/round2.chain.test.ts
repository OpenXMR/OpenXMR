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
import { send } from '../../dev/chain-tools'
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
import { liquidationPrice, previewBorrow, previewRepay, previewWithdraw, psmDaiToOusd, psmOusdToDai } from './cdp'
import type { CdpParams } from './cdp'
import { minOutForPrice } from './orders'

const XMR = 10n ** 12n
const E18 = 10n ** 18n
let anvil: AnvilHandle
let d: DevDeployment
let user: ReturnType<DevDeployment['clients']['wallet']>
let me: Address

const a = (k: string): Address => d.addresses[k] as Address

async function reads(): Promise<{ params: CdpParams; position: { collateral: bigint; debt: bigint } }> {
  const pub = d.clients.pub
  const get = (fn: string): Promise<unknown> => pub.readContract({ address: a('cdpEngine'), abi: cdpEngineAbi, functionName: fn } as never)
  const [price, borrowRatio, liq, fee, minDebt, hard, dynamic, totalDebt, badDebt, paused, pos] = await Promise.all([
    pub.readContract({ address: a('oracle'), abi: twapOracleAbi, functionName: 'price' }),
    get('borrowRatioBps'),
    get('liquidationRatioBps'),
    get('borrowFeeBps'),
    get('minDebt'),
    get('hardDebtCeiling'),
    get('dynamicDebtCeiling'),
    get('totalDebt'),
    get('badDebt'),
    get('borrowingPaused'),
    pub.readContract({ address: a('cdpEngine'), abi: cdpEngineAbi, functionName: 'position', args: [me] }),
  ])
  const p = price as readonly [bigint, boolean]
  const position = pos as readonly [bigint, bigint]
  return {
    params: { borrowRatioBps: borrowRatio as bigint, liquidationRatioBps: liq as bigint, borrowFeeBps: fee as bigint, minDebt: minDebt as bigint, hardDebtCeiling: hard as bigint, dynamicDebtCeiling: dynamic as bigint, totalDebt: totalDebt as bigint, badDebt: badDebt as bigint, borrowingPaused: paused as boolean, oracleValid: p[1], priceE18: p[0] },
    position: { collateral: position[0], debt: position[1] },
  }
}

/** True when the contract would accept the call. */
async function accepts(address: Address, abi: readonly unknown[], functionName: string, args: readonly unknown[]): Promise<boolean> {
  try {
    await d.clients.pub.simulateContract({ address, abi, functionName, args, account: me } as never)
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
    expect(s.position).toEqual({ collateral: 10n * XMR, debt: 0n })

    for (const amount of [10n * E18, 49n * E18, 50n * E18, 700n * E18, 780n * E18, 800n * E18, 6_000n * E18]) {
      const preview = previewBorrow(s.params, s.position, amount)
      expect(await accepts(engine, cdpEngineAbi, 'borrow', [amount]), `borrow ${amount / E18}`).toBe(preview.refusals.length === 0)
    }
    await send(d.clients, user, { address: engine, abi: cdpEngineAbi, functionName: 'borrow', args: [700n * E18] })
    s = await reads()
    expect(s.position.debt).toBe(previewBorrow(s.params, { collateral: 10n * XMR, debt: 0n }, 700n * E18).position.debt)

    for (const amount of [XMR / 2n, XMR, 2n * XMR, 5n * XMR, 10n * XMR]) {
      const preview = previewWithdraw(s.params, s.position, amount)
      expect(await accepts(engine, cdpEngineAbi, 'withdraw', [amount]), `withdraw ${amount}`).toBe(preview.refusals.length === 0)
    }
    for (const amount of [E18, 400n * E18, 653n * E18, 654n * E18, 704n * E18, 5_000n * E18]) {
      const ousdBalance = (await d.clients.pub.readContract({ address: a('ousd'), abi: erc20Abi, functionName: 'balanceOf', args: [me] })) as bigint
      const preview = previewRepay(s.params, s.position, amount, ousdBalance)
      const capped = amount > s.position.debt ? 2n ** 256n - 1n : amount
      expect(await accepts(engine, cdpEngineAbi, 'repay', [me, capped]), `repay ${amount / E18}`).toBe(preview.refusals.length === 0)
    }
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
