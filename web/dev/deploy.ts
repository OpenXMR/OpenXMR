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
import { encodeAbiParameters, getContractAddress, keccak256, parseUnits, zeroAddress } from 'viem'
import type { Address, Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { erc20Abi } from '../src/abi/erc20.ts'
import { morphoAbi } from '../src/abi/morpho.ts'
import { pegStabilityModuleAbi } from '../src/abi/pegStabilityModule.ts'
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
/** DEV ONLY (public Anvil test key, account 4): the keeper the app names in deposit-swap intents. */
export const DEV_KEEPER_KEY: Hex = anvilKey(4)
/** DEV ONLY (public Anvil test key, account 8): the cancel-only guardian of the governance timelock. */
export const DEV_GUARDIAN_KEY: Hex = anvilKey(8)
/** Seconds in which only the beneficiary and the named keeper may run a deposit swap on the dev chain. */
export const DEV_HEAD_START = 120
/** Dev governance: votes are pool-token units (every weight is 1). Small, non-zero, and reachable by the seeded account. */
export const DEV_PROPOSAL_THRESHOLD = 10n ** 12n
export const DEV_QUORUM_FLOOR = 10n ** 18n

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

  // Governance, in the order of contracts/gov/test/utils/GovDeployer.sol: timelock, LP votes (only pairs of the
  // factory can be listed), governor with a quorum floor and a proposal threshold, the bootstrap stake BEFORE the
  // governor has any role, then the roles (governor: proposer and canceller; guardian: canceller only).
  const timelock = await deploy(c, deployer, foundryArtifact('gov', 'TimelockController'), [60n, [], [zeroAddress], me])
  const lpVotesArtifact = foundryArtifact('gov', 'LpVotes')
  const lpVotes = await deploy(c, deployer, lpVotesArtifact, [timelock, factory, Object.values(pairs), Object.values(pairs).map(() => 10n ** 18n)])
  const governor = await deploy(c, deployer, foundryArtifact('gov', 'PoolGovernor'), [lpVotes, timelock, 60, 300, DEV_PROPOSAL_THRESHOLD, 4n, DEV_QUORUM_FLOOR])
  const guardian = privateKeyToAccount(DEV_GUARDIAN_KEY).address
  if (seed) {
    // Bootstrap stake: half of the seeding account's OXMR/DAI pool tokens, delegated to itself.
    const stake = ((await c.pub.readContract({ address: pairs.DAI as Address, abi: tokenAbi, functionName: 'balanceOf', args: [me] })) as bigint) / 2n
    if (stake < DEV_QUORUM_FLOOR) throw new Error('the dev bootstrap stake is below the quorum floor')
    await send(c, deployer, { address: pairs.DAI as Address, abi: tokenAbi, functionName: 'approve', args: [lpVotes, stake] })
    await send(c, deployer, { address: lpVotes, abi: lpVotesArtifact.abi, functionName: 'stake', args: [pairs.DAI, stake] })
    await send(c, deployer, { address: lpVotes, abi: lpVotesArtifact.abi, functionName: 'delegate', args: [me] })
    const units = (await c.pub.readContract({ address: lpVotes, abi: lpVotesArtifact.abi, functionName: 'totalVotingUnits' })) as bigint
    if (units === 0n) throw new Error('no voting units before the governor gets its roles')
  }
  const roleAbi = timelockControllerAbi
  for (const role of ['PROPOSER_ROLE', 'CANCELLER_ROLE'] as const) {
    const id = await c.pub.readContract({ address: timelock, abi: roleAbi, functionName: role })
    await send(c, deployer, { address: timelock, abi: roleAbi, functionName: 'grantRole', args: [id, governor] })
    if (role === 'CANCELLER_ROLE') await send(c, deployer, { address: timelock, abi: roleAbi, functionName: 'grantRole', args: [id, guardian] })
  }
  const admin = await c.pub.readContract({ address: timelock, abi: roleAbi, functionName: 'DEFAULT_ADMIN_ROLE' })
  await send(c, deployer, { address: timelock, abi: roleAbi, functionName: 'renounceRole', args: [admin, me] })
  // The factory's pair creator is handed to the timelock at the very end, after the OUSD/DAI pool exists.

  // Periphery.
  const limitOrders = await deploy(c, deployer, foundryArtifact('periphery', 'LimitOrders'), [router])
  const depositSwapper = await deploy(c, deployer, foundryArtifact('periphery', 'DepositSwapper'), [bridge, router, DEV_HEAD_START])
  const keeper = privateKeyToAccount(DEV_KEEPER_KEY).address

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

  // The OUSD/DAI pool: created while the deployer may still create pairs, seeded with OUSD that comes out of the
  // peg module (DAI -> OUSD), as on the devnet. Then the factory goes to the timelock.
  await send(c, deployer, { address: factory, abi: uniswapV2FactoryAbi, functionName: 'createPair', args: [ousdAddress, addrs.DAI] })
  const ousdDaiPair = await pairOf(ousdAddress, addrs.DAI as Address)
  if (seed) {
    const daiIn = parseUnits('60000', 18)
    const each = parseUnits('40000', 18)
    await send(c, deployer, { address: addrs.DAI as Address, abi: tokenAbi, functionName: 'approve', args: [psmAddress, daiIn] })
    await send(c, deployer, { address: psmAddress, abi: pegStabilityModuleAbi, functionName: 'swapDaiForOusd', args: [daiIn, me] })
    await send(c, deployer, { address: ousdAddress, abi: tokenAbi, functionName: 'approve', args: [router, each] })
    await send(c, deployer, { address: addrs.DAI as Address, abi: tokenAbi, functionName: 'approve', args: [router, each] })
    const block = await c.pub.getBlock()
    await send(c, deployer, { address: router, abi: uniswapV2Router02Abi, functionName: 'addLiquidity', args: [ousdAddress, addrs.DAI, each, each, 0n, 0n, me, block.timestamp + 3600n] })
    // The OUSD that is left over goes to the third test account: the first two start without OUSD.
    const rest = (await c.pub.readContract({ address: ousdAddress, abi: tokenAbi, functionName: 'balanceOf', args: [me] })) as bigint
    await send(c, deployer, { address: ousdAddress, abi: tokenAbi, functionName: 'transfer', args: [user(2), rest] })
  }
  await send(c, deployer, { address: factory, abi: uniswapV2FactoryAbi, functionName: 'setPairCreator', args: [timelock] })

  // Lending market, in the order of contracts/lend/README.md ("For the deployer"): the vendored Morpho from its
  // artifact, the rate model (1% a year at 0% use, 7% at the 80% kink, 100% at full use), LLTV 66.7%, one oracle
  // adapter and one market per loan token against OXMR, owner -> timelock, router and lens with the 50% limit.
  const E16 = 10n ** 16n
  const LLTV = 667n * 10n ** 15n
  const BORROW_LTV = 50n * E16
  const morpho = await deploy(c, deployer, foundryArtifact('lend', 'Morpho'), [me])
  const lendIrm = await deploy(c, deployer, foundryArtifact('lend', 'KinkIrm'), [80n * E16, 1n * E16, 7n * E16, 100n * E16])
  await send(c, deployer, { address: morpho, abi: morphoAbi, functionName: 'enableIrm', args: [lendIrm] })
  await send(c, deployer, { address: morpho, abi: morphoAbi, functionName: 'enableLltv', args: [LLTV] })
  const lendMarkets: { loanToken: string; id: Hex; oracle: Address }[] = []
  const marketParams: Record<string, { loanToken: Address; collateralToken: Address; oracle: Address; irm: Address; lltv: bigint }> = {}
  for (const symbol of ['DAI', 'USDC', 'USDT']) {
    const adapter = await deploy(c, deployer, foundryArtifact('lend', 'OracleAdapter'), [oracle, oxmr, addrs[symbol]])
    const params = { loanToken: addrs[symbol] as Address, collateralToken: oxmr, oracle: adapter, irm: lendIrm, lltv: LLTV }
    await send(c, deployer, { address: morpho, abi: morphoAbi, functionName: 'createMarket', args: [params] })
    const id = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'address' }, { type: 'address' }, { type: 'uint256' }], [params.loanToken, params.collateralToken, params.oracle, params.irm, params.lltv]))
    lendMarkets.push({ loanToken: symbol, id, oracle: adapter })
    marketParams[symbol] = params
  }
  await send(c, deployer, { address: morpho, abi: morphoAbi, functionName: 'setOwner', args: [timelock] })
  const lendRouter = await deploy(c, deployer, foundryArtifact('lend', 'LendRouter'), [morpho, BORROW_LTV])
  const lendLens = await deploy(c, deployer, foundryArtifact('lend', 'LendLens'), [morpho, BORROW_LTV])
  if (seed) {
    // Some supply in the DAI market from the third test account, so that the page has numbers from the start.
    const supplier = c.wallet(USER_KEYS[2] as Hex)
    const amount = parseUnits('20000', 18)
    await send(c, supplier, { address: addrs.DAI as Address, abi: tokenAbi, functionName: 'approve', args: [morpho, amount] })
    await send(c, supplier, { address: morpho, abi: morphoAbi, functionName: 'supply', args: [marketParams.DAI, amount, 0n, user(2), '0x'] })
  }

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
    contracts: { bridge, oxmr, factory, router, weth, limitOrders, depositSwapper, lpVotes, governor, timelock, timelockGuardian: guardian, ousd: ousdAddress, cdpEngine: engineAddress, psm: psmAddress, oracle, morpho, lendIrm, lendRouter, lendLens },
    tokens: [
      token('OXMR', 'Open Monero', 'oxmr', false),
      token('WETH', 'Wrapped Ether', 'weth', false),
      token('WBTC', 'Wrapped Bitcoin (test)', null, false),
      token('USDT', 'Tether USD (test, no return values)', null, true),
      token('USDC', 'USD Coin (test)', null, true),
      token('DAI', 'Dai (test)', 'dai', false),
      token('OUSD', 'Open USD', 'ousd', false),
    ],
    signerApis: options.signerApis ?? [],
    depositSwap: { keeper },
    pools: [{ tokenA: 'OUSD', tokenB: 'DAI', pair: ousdDaiPair }],
    lend: { markets: lendMarkets },
    // Public Anvil test keys: development only.
    devnet: { toolsUrl: options.toolsUrl ?? null, testKeys: USER_KEYS },
  }
  return { config, clients: c, addresses: { ...addrs, bridge, factory, router, limitOrders, depositSwapper, lpVotes, governor, timelock, timelockGuardian: guardian, depositSwapKeeper: keeper, ousd: ousdAddress, cdpEngine: engineAddress, psm: psmAddress, oracle, morpho, lendIrm, lendRouter, lendLens, pairOUSDDAI: ousdDaiPair, ...Object.fromEntries(Object.entries(pairs).map(([k, v]) => [`pair${k}`, v])) } }
}
