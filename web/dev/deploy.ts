/**
 * Development only; never imported by the app.
 *
 * Deploys the project's real compiled contracts (`contracts/<project>/out`) to a local chain,
 * wires them the way the production deployment will (gated factory owned by the governance
 * timelock, bridge with the test signers, stablecoin on a TWAP oracle), seeds a few pools and
 * returns the `/config.json` contents. The real deployer lives in `contracts/deploy`; the web
 * app depends on nothing in here.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getContractAddress, parseUnits, zeroAddress } from 'viem'
import type { Address, Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { erc20Abi } from '../src/abi/erc20.ts'
import { timelockControllerAbi } from '../src/abi/timelockController.ts'
import { twapOracleAbi } from '../src/abi/twapOracle.ts'
import { uniswapV2FactoryAbi } from '../src/abi/uniswapV2Factory.ts'
import { uniswapV2Router02Abi } from '../src/abi/uniswapV2Router02.ts'
import { xmrBridgeAbi } from '../src/abi/xmrBridge.ts'
import { SIGNER_KEYS, mintToRoute } from './bridge-signing.ts'
import { anvilKey, deploy, foundryArtifact, increaseTime, makeClients, send } from './chain-tools.ts'
import type { Clients } from './chain-tools.ts'

const here = dirname(fileURLToPath(import.meta.url))

/** The public Anvil test keys of accounts 0 to 2 (users). Never use them with real funds. */
export const USER_KEYS: Hex[] = [anvilKey(0), anvilKey(1), anvilKey(2)]

export interface DevDeployment {
  config: Record<string, unknown>
  clients: Clients
  addresses: Record<string, Address>
}

export interface DeployOptions {
  rpcUrl: string
  signerApis?: string[]
  toolsUrl?: string | null
  /** Seed liquidity and mint test OXMR. Default true. */
  seed?: boolean
}

const DEV_LIMITS = {
  supplyCap: parseUnits('10000', 12),
  mintWindowCap: parseUnits('5000', 12),
  mintWindow: 3600n,
  instantMintMax: parseUnits('100', 12),
  largeMintDelay: 600n,
  minDeposit: parseUnits('0.001', 12),
  minWithdrawal: parseUnits('0.01', 12),
}

export async function deployDevnet(options: DeployOptions): Promise<DevDeployment> {
  const c = makeClients(options.rpcUrl)
  const deployer = c.wallet(USER_KEYS[0] as Hex)
  const me = (deployer.account as { address: Address }).address
  const user = (i: number): Address => privateKeyToAccount(USER_KEYS[i] as Hex).address
  const spendAndView = JSON.parse(readFileSync(join(here, '..', '..', 'packages', 'xmr-utils', 'test', 'vectors', 'monero-0.18.5.4.json'), 'utf8')).networks[0] as { network: string; spendPub: string; viewPriv: string }
  if (spendAndView.network !== 'mainnet') throw new Error('expected the mainnet test vector first')
  const signerAddresses = SIGNER_KEYS.map((k) => privateKeyToAccount(k).address)

  // Tokens (open mint) and AMM.
  const weth = await deploy(c, deployer, foundryArtifact('amm', 'WETH9'))
  const factoryArtifact = foundryArtifact('amm', 'UniswapV2Factory')
  const factory = await deploy(c, deployer, factoryArtifact, [me, me]) // pair creator: the deployer until governance exists
  const router = await deploy(c, deployer, foundryArtifact('amm', 'UniswapV2Router02'), [factory, weth])
  const mocks = {
    WBTC: await deploy(c, deployer, foundryArtifact('amm', 'MockWBTC')),
    USDT: await deploy(c, deployer, foundryArtifact('amm', 'MockUSDT')),
    USDC: await deploy(c, deployer, foundryArtifact('amm', 'MockUSDC')),
    DAI: await deploy(c, deployer, foundryArtifact('amm', 'MockDAI')),
  }
  const mockAbi = foundryArtifact('amm', 'MockDAI').abi
  const decimalsOf = async (token: Address): Promise<number> => Number(await c.pub.readContract({ address: token, abi: mockAbi, functionName: 'decimals' }))
  const decimals: Record<string, number> = { OXMR: 12, WETH: 18, OUSD: 18 }
  for (const [symbol, address] of Object.entries(mocks)) decimals[symbol] = await decimalsOf(address)

  // Bridge (deploys OXMR).
  const bridgeArtifact = foundryArtifact('bridge', 'XmrBridge')
  const bridge = await deploy(c, deployer, bridgeArtifact, [signerAddresses, 2, 0, `0x${spendAndView.spendPub.replace(/^0x/, '')}`, `0x${spendAndView.viewPriv.replace(/^0x/, '')}`, DEV_LIMITS, 600n, 1200n])
  const oxmr = (await c.pub.readContract({ address: bridge, abi: xmrBridgeAbi, functionName: 'oxmr' })) as Address

  // OXMR for the test users, minted the real way: a route, then a signed Mint.
  const mintFor = async (who: number, xmr: string, times: number): Promise<void> => {
    await send(c, c.wallet(USER_KEYS[who] as Hex), { address: bridge, abi: xmrBridgeAbi, functionName: 'registerRoute', args: [user(who)] })
    const route = Number(await c.pub.readContract({ address: bridge, abi: xmrBridgeAbi, functionName: 'nextRouteIndex' })) - 1
    for (let i = 0; i < times; i += 1) await mintToRoute(c, bridge, route, parseUnits(xmr, 12))
  }
  if (options.seed ?? true) {
    await mintFor(0, '100', 12)
    await mintFor(1, '100', 3)
    await mintFor(2, '50', 1)
  }
  const addrs: Record<string, Address> = { OXMR: oxmr, WETH: weth, ...mocks }
  const tokenAbi = erc20Abi
  const tokenMint = async (symbol: string, who: number, amount: string): Promise<void> => {
    await send(c, deployer, { address: addrs[symbol] as Address, abi: mockAbi, functionName: 'mint', args: [user(who), parseUnits(amount, decimals[symbol] as number)] })
  }
  for (let who = 0; who < 3; who += 1) for (const s of Object.keys(mocks)) await tokenMint(s, who, '10000000')

  // Launch pools (created by the deployer while it is still the pair creator), then handed to governance.
  const pairOf = async (a: Address, b: Address): Promise<Address> => (await c.pub.readContract({ address: factory, abi: uniswapV2FactoryAbi, functionName: 'getPair', args: [a, b] })) as Address
  const pools: [string, string, string][] = [
    ['WBTC', '200', '1'],
    ['USDT', '200', '32000'],
    ['USDC', '300', '48000'],
    ['DAI', '400', '64000'],
  ]
  const seed = options.seed ?? true
  for (const [other, , ] of pools) await send(c, deployer, { address: factory, abi: uniswapV2FactoryAbi, functionName: 'createPair', args: [oxmr, addrs[other]] })
  if (seed) {
    const block = await c.pub.getBlock()
    for (const [other, xmr, amount] of pools) {
      const xmrAmount = parseUnits(xmr, 12)
      const otherAmount = parseUnits(amount, decimals[other] as number)
      await send(c, deployer, { address: oxmr, abi: tokenAbi, functionName: 'approve', args: [router, xmrAmount] })
      await send(c, deployer, { address: addrs[other] as Address, abi: tokenAbi, functionName: 'approve', args: [router, otherAmount] })
      await send(c, deployer, { address: router, abi: uniswapV2Router02Abi, functionName: 'addLiquidity', args: [oxmr, addrs[other], xmrAmount, otherAmount, 0n, 0n, me, block.timestamp + 3600n] })
    }
  }
  const pairs: Record<string, Address> = {}
  for (const [other] of pools) pairs[other] = await pairOf(oxmr, addrs[other] as Address)

  // Governance: timelock, LP votes, governor; the timelock becomes the factory's pair creator.
  const timelock = await deploy(c, deployer, foundryArtifact('gov', 'TimelockController'), [60n, [], [zeroAddress], me])
  const lpVotes = await deploy(c, deployer, foundryArtifact('gov', 'LpVotes'), [timelock, Object.values(pairs), Object.values(pairs).map(() => 10n ** 18n)])
  const governor = await deploy(c, deployer, foundryArtifact('gov', 'PoolGovernor'), [lpVotes, timelock, 60, 300, 0n, 4n])
  const roleAbi = timelockControllerAbi
  for (const role of ['PROPOSER_ROLE', 'CANCELLER_ROLE'] as const) {
    const id = await c.pub.readContract({ address: timelock, abi: roleAbi, functionName: role })
    await send(c, deployer, { address: timelock, abi: roleAbi, functionName: 'grantRole', args: [id, governor] })
  }
  const admin = await c.pub.readContract({ address: timelock, abi: roleAbi, functionName: 'DEFAULT_ADMIN_ROLE' })
  await send(c, deployer, { address: timelock, abi: roleAbi, functionName: 'renounceRole', args: [admin, me] })
  await send(c, deployer, { address: factory, abi: uniswapV2FactoryAbi, functionName: 'setPairCreator', args: [timelock] })

  // Periphery.
  const limitOrders = await deploy(c, deployer, foundryArtifact('periphery', 'LimitOrders'), [router])
  const depositSwapper = await deploy(c, deployer, foundryArtifact('periphery', 'DepositSwapper'), [bridge, router])

  // Stablecoin: TWAP oracle on OXMR/DAI with a short period, then OUSD, engine and PSM in consecutive transactions.
  const period = 600n
  const oracle = await deploy(c, deployer, foundryArtifact('stable', 'TwapOracle'), [pairs.DAI, oxmr, period, 5000n, 86_400n])
  if (seed) {
    for (let i = 0; i < 4; i += 1) {
      await increaseTime(c, Number(period) + 1)
      await send(c, deployer, { address: pairs.DAI as Address, abi: foundryArtifact('amm', 'UniswapV2Pair').abi, functionName: 'sync' })
      await send(c, deployer, { address: oracle, abi: twapOracleAbi, functionName: 'update' })
    }
    const [, valid] = (await c.pub.readContract({ address: oracle, abi: twapOracleAbi, functionName: 'price' })) as [bigint, boolean]
    if (!valid) throw new Error('the TWAP oracle is not valid after bootstrapping')
  }
  const nonce = await c.pub.getTransactionCount({ address: me })
  const ousdAddress = getContractAddress({ from: me, nonce: BigInt(nonce) })
  const engineAddress = getContractAddress({ from: me, nonce: BigInt(nonce + 1) })
  const psmAddress = getContractAddress({ from: me, nonce: BigInt(nonce + 2) })
  const treasury = privateKeyToAccount(anvilKey(9)).address
  await deploy(c, deployer, foundryArtifact('stable', 'OUSD'), [[engineAddress, psmAddress]])
  await deploy(c, deployer, foundryArtifact('stable', 'CdpEngine'), [ousdAddress, oxmr, pairs.DAI, oracle, me, me, treasury, parseUnits('1000000', 18)])
  await deploy(c, deployer, foundryArtifact('stable', 'PegStabilityModule'), [ousdAddress, addrs.DAI, treasury, me, 10n, parseUnits('1000000', 18)])

  const token = (symbol: string, name: string, role: string | null, freezable: boolean): Record<string, unknown> => ({
    symbol,
    name,
    address: addrs[symbol] ?? (symbol === 'OUSD' ? ousdAddress : undefined),
    decimals: decimals[symbol],
    freezable,
    role,
  })
  const config = {
    chain: { id: c.chain.id, name: 'Local devnet', rpcUrl: options.rpcUrl, explorerUrl: null, nativeSymbol: 'ETH' },
    monero: { network: 0, confirmations: 10 },
    contracts: { bridge, oxmr, factory, router, weth, limitOrders, depositSwapper, lpVotes, governor, timelock, ousd: ousdAddress, cdpEngine: engineAddress, psm: psmAddress, oracle },
    tokens: [
      token('OXMR', 'Wrapped Monero', 'oxmr', false),
      token('WETH', 'Wrapped Ether', 'weth', false),
      token('WBTC', 'Wrapped Bitcoin (test)', null, false),
      token('USDT', 'Tether USD (test, no return values)', null, true),
      token('USDC', 'USD Coin (test)', null, true),
      token('DAI', 'Dai (test)', 'dai', false),
      token('OUSD', 'XMR-backed dollar (experimental)', 'ousd', false),
    ],
    signerApis: options.signerApis ?? [],
    // Public Anvil test keys: development only.
    devnet: { toolsUrl: options.toolsUrl ?? null, testKeys: USER_KEYS },
  }
  return { config, clients: c, addresses: { ...addrs, bridge, factory, router, limitOrders, depositSwapper, lpVotes, governor, timelock, ousd: ousdAddress, cdpEngine: engineAddress, psm: psmAddress, oracle, ...Object.fromEntries(Object.entries(pairs).map(([k, v]) => [`pair${k}`, v])) } }
}
