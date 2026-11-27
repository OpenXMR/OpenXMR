/**
 * Pool maths against a real Uniswap v2 router on a private Anvil.
 * Every expected number is computed by `amm.ts` / `swap.ts` / `liquidity.ts` from the pool
 * state read on chain, and compared with what the router and pairs actually do.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPublicClient, createWalletClient, defineChain, http, parseUnits } from 'viem'
import type { Account, Address, Chain, Hex, PublicClient, WalletClient } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { startAnvil } from '../../dev/anvil'
import type { AnvilHandle } from '../../dev/anvil'
import { gasLimitFor } from '../../dev/chain-tools'
import { ANVIL_TEST_KEYS, deployDevnet } from '../../dev/deploy-uniswap'
import type { DevDeployment } from '../../dev/deploy-uniswap'
import { erc20Abi } from '../abi/erc20'
import { uniswapV2FactoryAbi } from '../abi/uniswapV2Factory'
import { uniswapV2PairAbi } from '../abi/uniswapV2Pair'
import { uniswapV2Router02Abi } from '../abi/uniswapV2Router02'
import { AmmError, addLiquidityAmounts, getAmountIn, getAmountOut, liquidityMinted, liquidityValue, priceImpact, quote, effectiveTotalSupply } from './amm'
import type { HopReserves, PoolSupplyState } from './amm'
import { describeError } from '../chain/tx'
import { addLiquidityCall, removeLiquidityCall } from './liquidity'
import { planSwap, swapCall } from './swap'
import type { SwapMode } from './swap'

let RPC = ''
let chain: Chain
const DECIMALS = { OXMR: 12, USDC: 6, WBTC: 8, USDT: 6, DAI: 18, WETH: 18 } as const

let anvil: AnvilHandle
let dep: DevDeployment
let pub: PublicClient
let owner: WalletClient // account 0: factory fee setter
let trader: WalletClient // account 1

const deadline = (): bigint => BigInt(Math.floor(Date.now() / 1000) + 3600)
const tok = (s: keyof typeof DECIMALS): Address => dep.tokens[s] as Address

interface Pool extends PoolSupplyState {
  pair: Address
  token0: Address
}

async function readPool(a: Address, b: Address): Promise<Pool> {
  const pair = (await pub.readContract({ address: dep.factory, abi: uniswapV2FactoryAbi, functionName: 'getPair', args: [a, b] })) as Address
  const get = (functionName: string): Promise<unknown> => pub.readContract({ address: pair, abi: uniswapV2PairAbi, functionName } as never)
  const [reserves, token0, totalSupply, kLast, feeTo] = await Promise.all([
    get('getReserves'),
    get('token0'),
    get('totalSupply'),
    get('kLast'),
    pub.readContract({ address: dep.factory, abi: uniswapV2FactoryAbi, functionName: 'feeTo' }),
  ])
  const [reserve0, reserve1] = reserves as readonly [bigint, bigint]
  return { pair, token0: token0 as Address, reserve0, reserve1, totalSupply: totalSupply as bigint, kLast: kLast as bigint, feeOn: feeTo !== '0x0000000000000000000000000000000000000000' }
}

function hop(pool: Pool, tokenIn: Address): HopReserves {
  return pool.token0.toLowerCase() === tokenIn.toLowerCase() ? [pool.reserve0, pool.reserve1] : [pool.reserve1, pool.reserve0]
}

async function write(client: WalletClient, call: { address: Address; abi: readonly unknown[]; functionName: string; args?: readonly unknown[]; value?: bigint }) {
  // With headroom over the estimate: the pair costs more gas on the first trade of a new second (see gasLimitFor).
  const gas = await gasLimitFor(pub, { ...call, account: client.account as Account })
  const hash = await client.writeContract({ ...call, gas, chain, account: client.account } as never)
  const receipt = await pub.waitForTransactionReceipt({ hash })
  expect(receipt.status).toBe('success')
  return receipt
}

async function approve(client: WalletClient, token: Address, amount = 2n ** 255n): Promise<void> {
  await write(client, { address: token, abi: erc20Abi, functionName: 'approve', args: [dep.router, amount] })
}

const balance = (token: Address, who: Address): Promise<bigint> => pub.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [who] })

async function addLiquidity(client: WalletClient, a: keyof typeof DECIMALS, b: keyof typeof DECIMALS, amountA: string, amountB: string): Promise<void> {
  const call = addLiquidityCall({
    a: { address: tok(a), native: a === 'WETH' },
    b: { address: tok(b), native: b === 'WETH' },
    amountA: parseUnits(amountA, DECIMALS[a]),
    amountB: parseUnits(amountB, DECIMALS[b]),
    minA: 0n,
    minB: 0n,
    to: (client.account as { address: Address }).address,
    deadline: deadline(),
  })
  await write(client, { address: dep.router, abi: uniswapV2Router02Abi, ...call })
}

beforeAll(async () => {
  anvil = await startAnvil()
  RPC = anvil.rpcUrl
  chain = defineChain({ id: 31337, name: 'test', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } })
  dep = await deployDevnet({ rpcUrl: RPC, seed: false })
  pub = createPublicClient({ chain, transport: http(RPC) }) as PublicClient
  owner = createWalletClient({ account: privateKeyToAccount(ANVIL_TEST_KEYS[0] as Hex), chain, transport: http(RPC) })
  trader = createWalletClient({ account: privateKeyToAccount(ANVIL_TEST_KEYS[1] as Hex), chain, transport: http(RPC) })
  for (const symbol of ['OXMR', 'USDC', 'WBTC', 'USDT', 'DAI'] as const) await approve(trader, tok(symbol))
  await addLiquidity(trader, 'OXMR', 'USDC', '1234.567891234567', '98765.432101')
  await addLiquidity(trader, 'OXMR', 'WBTC', '500.123456789012', '2.5')
  await addLiquidity(trader, 'OXMR', 'WETH', '800.000000000001', '40.123456789012345678')
}, 120_000)

afterAll(() => anvil?.stop())

describe('quotes equal the router', () => {
  it('getAmountsOut for one and two hops', async () => {
    const usdcX = await readPool(tok('USDC'), tok('OXMR'))
    const xBtc = await readPool(tok('OXMR'), tok('WBTC'))
    const amounts = [1n, 7n, 999n, 10n ** 6n, 10n ** 9n, 123_456_789n, 10n ** 11n, 10n ** 12n]
    for (const amountIn of amounts) {
      const path = [tok('USDC'), tok('OXMR'), tok('WBTC')]
      const onChain = (await pub.readContract({ address: dep.router, abi: uniswapV2Router02Abi, functionName: 'getAmountsOut', args: [amountIn, path] })) as bigint[]
      const first = getAmountOut(amountIn, ...hop(usdcX, tok('USDC')))
      const second = getAmountOut(first, ...hop(xBtc, tok('OXMR')))
      expect(onChain).toEqual([amountIn, first, second])
    }
  })

  it('getAmountsIn, including amounts the pool cannot pay', async () => {
    const pool = await readPool(tok('OXMR'), tok('USDC'))
    const [rIn, rOut] = hop(pool, tok('OXMR'))
    const outs = [1n, 3n, 1_000_000n, 98_000_000_000n, rOut - 1n, rOut, rOut + 1n]
    for (const amountOut of outs) {
      const request = pub.readContract({ address: dep.router, abi: uniswapV2Router02Abi, functionName: 'getAmountsIn', args: [amountOut, [tok('OXMR'), tok('USDC')]] })
      let ours: bigint | AmmError
      try {
        ours = getAmountIn(amountOut, rIn, rOut)
      } catch (error) {
        if (!(error instanceof AmmError)) throw error
        ours = error
      }
      if (ours instanceof AmmError) await expect(request).rejects.toThrow()
      else expect(await request).toEqual([ours, amountOut])
    }
  })

  it('quote() equals router.quote()', async () => {
    const pool = await readPool(tok('OXMR'), tok('USDC'))
    const [a, b] = hop(pool, tok('OXMR'))
    for (const amount of [1n, 12345n, 10n ** 12n]) {
      expect(await pub.readContract({ address: dep.router, abi: uniswapV2Router02Abi, functionName: 'quote', args: [amount, a, b] })).toBe(quote(amount, a, b))
    }
  })

  it('price impact grows with trade size and is about the fee-free curve loss', async () => {
    const pool = await readPool(tok('OXMR'), tok('USDC'))
    const hops = [hop(pool, tok('OXMR'))]
    const impacts = [10n ** 10n, 10n ** 11n, 10n ** 12n, 10n ** 14n].map((amountIn) => {
      const out = getAmountOut(amountIn, ...(hops[0] as HopReserves))
      const { numerator, denominator } = priceImpact(amountIn, out, hops)
      return Number((numerator * 1_000_000n) / denominator) / 1_000_000
    })
    expect(impacts).toEqual([...impacts].sort((x, y) => x - y))
    expect(impacts[0]).toBeLessThan(0.001)
    // Selling 10% of the input reserve: impact = 0.997*in / (reserve + 0.997*in) = 9.07%.
    const reserveIn = (hops[0] as HopReserves)[0]
    const amountIn = reserveIn / 10n
    const { numerator, denominator } = priceImpact(amountIn, getAmountOut(amountIn, ...(hops[0] as HopReserves)), hops)
    expect(Number((numerator * 10_000n) / denominator)).toBeGreaterThan(900)
    expect(Number((numerator * 10_000n) / denominator)).toBeLessThan(912)
  })
})

describe('executed swaps equal quotes', () => {
  const account = (): Address => (trader.account as { address: Address }).address

  async function run(mode: SwapMode, amount: bigint, symbols: (keyof typeof DECIMALS)[], nativeIn: boolean, nativeOut: boolean) {
    const path = symbols.map((s) => tok(s))
    const pools = await Promise.all(path.slice(0, -1).map((token, i) => readPool(token, path[i + 1] as Address)))
    const hops = pools.map((p, i) => hop(p, path[i] as Address))
    const q = planSwap(mode, amount, hops, 50)
    const first = symbols[0] as keyof typeof DECIMALS
    const last = symbols[symbols.length - 1] as keyof typeof DECIMALS
    const before = {
      in: nativeIn ? await pub.getBalance({ address: account() }) : await balance(tok(first), account()),
      out: nativeOut ? await pub.getBalance({ address: account() }) : await balance(tok(last), account()),
    }
    const call = swapCall({ quote: q, path, nativeIn, nativeOut, to: account(), deadline: deadline() })
    const receipt = await write(trader, { address: dep.router, abi: uniswapV2Router02Abi, ...call })
    const gas = receipt.gasUsed * receipt.effectiveGasPrice
    const after = {
      in: nativeIn ? await pub.getBalance({ address: account() }) : await balance(tok(first), account()),
      out: nativeOut ? await pub.getBalance({ address: account() }) : await balance(tok(last), account()),
    }
    const spent = before.in - after.in - (nativeIn ? gas : 0n)
    const received = after.out - before.out + (nativeOut ? gas : 0n)
    expect(spent).toBe(q.amountIn)
    expect(received).toBe(q.amountOut)
    return q
  }

  it('swapExactTokensForTokens', () => run('exactIn', 5_000_000n, ['USDC', 'OXMR'], false, false))
  it('swapTokensForExactTokens', () => run('exactOut', 3_000_000_000n, ['OXMR', 'USDC'], false, false))
  it('multi-hop exact in through OXMR', () => run('exactIn', 7_654_321n, ['USDC', 'OXMR', 'WBTC'], false, false))
  it('multi-hop exact out through OXMR', () => run('exactOut', 1_234_567n, ['WBTC', 'OXMR', 'USDC'], false, false))
  it('swapExactETHForTokens', () => run('exactIn', 10n ** 17n, ['WETH', 'OXMR'], true, false))
  it('swapETHForExactTokens (the excess value is refunded)', () => run('exactOut', 2_000_000_000_000n, ['WETH', 'OXMR'], true, false))
  it('swapExactTokensForETH', () => run('exactIn', 3_000_000_000_000n, ['OXMR', 'WETH'], false, true))
  it('swapTokensForExactETH', () => run('exactOut', 10n ** 17n, ['OXMR', 'WETH'], false, true))
  it('ETH into a two-hop path', () => run('exactIn', 10n ** 16n, ['WETH', 'OXMR', 'USDC'], true, false))
})

describe('liquidity maths', () => {
  const account = (): Address => (trader.account as { address: Address }).address

  it('first deposit, later deposits, removal, with the protocol fee switched on', async () => {
    await write(owner, { address: dep.factory, abi: uniswapV2FactoryAbi, functionName: 'setFeeTo', args: [(owner.account as { address: Address }).address] })
    const x = tok('OXMR')
    const dai = tok('DAI')

    // First deposit sets the price and locks the minimum liquidity.
    const firstX = parseUnits('100.5', 12)
    const firstDai = parseUnits('16080.123456789', 18)
    await addLiquidity(trader, 'OXMR', 'DAI', '100.5', '16080.123456789')
    let pool = await readPool(x, dai)
    const lp1 = await balance(pool.pair, account())
    const empty: Pool = { ...pool, reserve0: 0n, reserve1: 0n, totalSupply: 0n, kLast: 0n }
    const [d0, d1] = pool.token0.toLowerCase() === x.toLowerCase() ? [firstX, firstDai] : [firstDai, firstX]
    expect(lp1).toBe(liquidityMinted(empty, d0, d1))

    // Trades generate fees, so kLast < k and the protocol share is pending.
    for (const [mode, amount, path] of [
      ['exactIn', 3_000_000_000_000n, ['OXMR', 'DAI']],
      ['exactIn', 400n * 10n ** 18n, ['DAI', 'OXMR']],
      ['exactIn', 1_000_000_000_000n, ['OXMR', 'DAI']],
    ] as const) {
      const hops = [hop(await readPool(x, dai), tok(path[0]))]
      const q = planSwap(mode, amount, hops, 50)
      const call = swapCall({ quote: q, path: path.map((s) => tok(s)), nativeIn: false, nativeOut: false, to: account(), deadline: deadline() })
      await write(trader, { address: dep.router, abi: uniswapV2Router02Abi, ...call })
    }
    pool = await readPool(x, dai)
    expect(pool.feeOn).toBe(true)
    expect(pool.kLast).toBeGreaterThan(0n)

    // A second deposit at an off-ratio proposal.
    const wantX = parseUnits('10', 12)
    const wantDai = parseUnits('5000', 18)
    const reserveX = pool.token0.toLowerCase() === x.toLowerCase() ? pool.reserve0 : pool.reserve1
    const reserveDai = pool.token0.toLowerCase() === x.toLowerCase() ? pool.reserve1 : pool.reserve0
    const [useX, useDai] = addLiquidityAmounts(wantX, wantDai, reserveX, reserveDai)
    const [m0, m1] = pool.token0.toLowerCase() === x.toLowerCase() ? [useX, useDai] : [useDai, useX]
    const expectedMint = liquidityMinted(pool, m0, m1)
    const beforeX = await balance(x, account())
    const beforeDai = await balance(dai, account())
    const lpBefore = await balance(pool.pair, account())
    await addLiquidity(trader, 'OXMR', 'DAI', '10', '5000')
    expect(beforeX - (await balance(x, account()))).toBe(useX)
    expect(beforeDai - (await balance(dai, account()))).toBe(useDai)
    expect((await balance(pool.pair, account())) - lpBefore).toBe(expectedMint)

    // Removal pays what liquidityValue says, measured against the supply including the pending protocol share.
    pool = await readPool(x, dai)
    const lp = await balance(pool.pair, account())
    const burn = lp / 3n
    const [v0, v1] = liquidityValue(pool, burn)
    const [vx, vdai] = pool.token0.toLowerCase() === x.toLowerCase() ? [v0, v1] : [v1, v0]
    expect(effectiveTotalSupply(pool)).toBeGreaterThanOrEqual(pool.totalSupply)
    await approve(trader, pool.pair)
    const x0 = await balance(x, account())
    const dai0 = await balance(dai, account())
    const call = removeLiquidityCall({ a: { address: x, native: false }, b: { address: dai, native: false }, liquidity: burn, minA: 0n, minB: 0n, to: account(), deadline: deadline() })
    await write(trader, { address: dep.router, abi: uniswapV2Router02Abi, ...call })
    expect((await balance(x, account())) - x0).toBe(vx)
    expect((await balance(dai, account())) - dai0).toBe(vdai)
  })

  it('ETH variants of add and remove', async () => {
    const before = await readPool(tok('OXMR'), tok('WETH'))
    const lp0 = await balance(before.pair, account())
    await addLiquidity(trader, 'OXMR', 'WETH', '20', '1')
    const after = await readPool(tok('OXMR'), tok('WETH'))
    const minted = (await balance(after.pair, account())) - lp0
    const [x0, x1] = after.token0.toLowerCase() === tok('OXMR').toLowerCase() ? [parseUnits('20', 12), parseUnits('1', 18)] : [parseUnits('1', 18), parseUnits('20', 12)]
    const [useA, useB] = addLiquidityAmounts(parseUnits('20', 12), parseUnits('1', 18), ...(hop(before, tok('OXMR')) as [bigint, bigint]))
    const [e0, e1] = before.token0.toLowerCase() === tok('OXMR').toLowerCase() ? [useA, useB] : [useB, useA]
    expect(minted).toBe(liquidityMinted(before, e0, e1))
    expect(x0 + x1).toBeGreaterThan(0n)

    const [r0, r1] = liquidityValue(after, minted)
    const [vx, veth] = after.token0.toLowerCase() === tok('OXMR').toLowerCase() ? [r0, r1] : [r1, r0]
    await approve(trader, after.pair)
    const xBefore = await balance(tok('OXMR'), account())
    const ethBefore = await pub.getBalance({ address: account() })
    const call = removeLiquidityCall({ a: { address: tok('OXMR'), native: false }, b: { address: tok('WETH'), native: true }, liquidity: minted, minA: 0n, minB: 0n, to: account(), deadline: deadline() })
    const receipt = await write(trader, { address: dep.router, abi: uniswapV2Router02Abi, ...call })
    expect((await balance(tok('OXMR'), account())) - xBefore).toBe(vx)
    expect((await pub.getBalance({ address: account() })) - ethBefore + receipt.gasUsed * receipt.effectiveGasPrice).toBe(veth)
  })
})

describe('tokens that return nothing (USDT style)', () => {
  it('approve simulates and works through the app ABI, and a second non-zero approval is refused', async () => {
    const account = (trader.account as { address: Address }).address
    const usdt = tok('USDT')
    await approve(trader, usdt, 0n) // the suite set up an allowance earlier
    const sim = await pub.simulateContract({ address: usdt, abi: erc20Abi, functionName: 'approve', args: [dep.router, 100n], account })
    expect(sim.result).toBeUndefined()
    await approve(trader, usdt, 100n)
    await expect(pub.simulateContract({ address: usdt, abi: erc20Abi, functionName: 'approve', args: [dep.router, 200n], account })).rejects.toThrow()
    await approve(trader, usdt, 0n)
    await approve(trader, usdt, 10n ** 30n)
  })

  it('the router adds liquidity and swaps with it', async () => {
    const account = (trader.account as { address: Address }).address
    await addLiquidity(trader, 'OXMR', 'USDT', '50', '8000')
    const pool = await readPool(tok('OXMR'), tok('USDT'))
    const q = planSwap('exactIn', 1_000_000n, [hop(pool, tok('USDT'))], 50)
    const before = await balance(tok('OXMR'), account)
    const call = swapCall({ quote: q, path: [tok('USDT'), tok('OXMR')], nativeIn: false, nativeOut: false, to: account, deadline: deadline() })
    await write(trader, { address: dep.router, abi: uniswapV2Router02Abi, ...call })
    expect((await balance(tok('OXMR'), account)) - before).toBe(q.amountOut)
  })
})

describe('revert reasons reach the user', () => {
  it('a swap that cannot meet its minimum says so in plain words', async () => {
    const account = (trader.account as { address: Address }).address
    const path = [tok('USDC'), tok('OXMR')]
    const attempt = pub.simulateContract({
      address: dep.router,
      abi: uniswapV2Router02Abi,
      functionName: 'swapExactTokensForTokens',
      args: [1_000_000n, 10n ** 30n, path, account, deadline()],
      account,
    })
    const message = await attempt.then(
      () => 'no error',
      (error: unknown) => describeError(error),
    )
    expect(message).toContain('slippage')
    expect(message).toContain('INSUFFICIENT_OUTPUT_AMOUNT')
  })

  it('an expired deadline is explained', async () => {
    const account = (trader.account as { address: Address }).address
    const message = await pub
      .simulateContract({ address: dep.router, abi: uniswapV2Router02Abi, functionName: 'swapExactTokensForTokens', args: [1_000_000n, 0n, [tok('USDC'), tok('OXMR')], account, 1n], account })
      .then(
        () => 'no error',
        (error: unknown) => describeError(error),
      )
    expect(message).toContain('deadline')
  })
})
