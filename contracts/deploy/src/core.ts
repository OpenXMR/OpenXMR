// Phase 1: tokens, bridge, AMM, pairs, periphery, governance, hand-over. The deployer holds nothing at the end.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { zeroAddress, type Address } from 'viem';
import { erc20Abi } from '@xmrdex/abis';
import { artifactExists, type ContractName } from './artifacts.ts';
import { deployArtifact, read, send, type Ctx } from './chain.ts';
import { assertChainAllowsTestTokens, ConfigError, EXPECTED_DECIMALS, LAUNCH_ORDER, TOKEN_SYMBOLS, type TokenSymbol } from './env.ts';
import { abiOf, type DeploymentFile } from './model.ts';

/** Everything that can be checked before the first transaction. Throws and sends nothing. */
export async function preflight(ctx: Ctx, opts: { needsCore: boolean }): Promise<void> {
  const { cfg } = ctx;
  assertChainAllowsTestTokens(cfg, ctx.chainId);

  const names: ContractName[] = ['XmrBridge', 'OXMR', 'UniswapV2Factory', 'UniswapV2Pair', 'UniswapV2Router02', 'LimitOrders', 'DepositSwapper', 'LpVotes', 'PoolGovernor', 'TimelockController'];
  if (cfg.deployTestTokens) names.push('WETH9', 'MockWBTC', 'MockUSDT', 'MockUSDC', 'MockDAI');
  const missing = names.filter((n) => !artifactExists(cfg.contractsDir, n));
  if (missing.length > 0) throw new Error(`missing build output for: ${missing.join(', ')} (run "forge build" in the project folders)`);

  if (opts.needsCore) {
    const file = join(cfg.outDir, 'deployments', `${ctx.chainId}.json`);
    if (existsSync(file) && !cfg.allowRedeploy) {
      throw new ConfigError([`${file} already exists; this chain was deployed before (ALLOW_REDEPLOY=1 to deploy again)`]);
    }
    const bal = await ctx.pub.getBalance({ address: cfg.deployer });
    if (bal === 0n) throw new ConfigError([`the deployer ${cfg.deployer} has no native balance on chain ${ctx.chainId}`]);
  }

  if (!cfg.deployTestTokens) {
    for (const s of TOKEN_SYMBOLS) {
      const a = cfg.tokens[s]!;
      const code = await ctx.pub.getCode({ address: a });
      if (code === undefined || code === '0x') throw new ConfigError([`TOKEN_${s}: no contract at ${a}`]);
      let dec: number;
      try {
        dec = Number(await read<number>(ctx, a, erc20Abi as never, 'decimals'));
      } catch {
        throw new ConfigError([`TOKEN_${s}: ${a} does not answer decimals()`]);
      }
      if (dec !== EXPECTED_DECIMALS[s]) throw new ConfigError([`TOKEN_${s}: ${a} has ${dec} decimals, expected ${EXPECTED_DECIMALS[s]}`]);
    }
  }
}

export interface CoreResult {
  file: DeploymentFile;
  /** Block number after the last transaction of the core phase. */
  endBlock: bigint;
}

export async function deployCore(ctx: Ctx): Promise<CoreResult> {
  const { cfg } = ctx;
  const deployer = cfg.deployer;
  const vaultViewPriv = cfg.vaultViewPriv;
  if (vaultViewPriv === null) throw new Error('vault view key not resolved');
  ctx.log('start', { chainId: ctx.chainId, deployer, testTokens: cfg.deployTestTokens });

  // 1. Tokens.
  const tokens: Partial<Record<TokenSymbol, Address>> = { ...cfg.tokens };
  if (cfg.deployTestTokens) {
    tokens.WETH = await deployArtifact(ctx, 'WETH9');
    tokens.WBTC = await deployArtifact(ctx, 'MockWBTC');
    tokens.USDT = await deployArtifact(ctx, 'MockUSDT');
    tokens.USDC = await deployArtifact(ctx, 'MockUSDC');
    tokens.DAI = await deployArtifact(ctx, 'MockDAI');
  }
  const weth = tokens.WETH!;

  // 2. Bridge (deploys OXMR itself).
  const bridge = await deployArtifact(ctx, 'XmrBridge', [
    cfg.signers,
    cfg.threshold,
    cfg.moneroNetwork,
    cfg.vaultSpendPub,
    vaultViewPriv,
    cfg.limits,
    cfg.adminDelay,
    cfg.recoveryDelay,
  ]);
  const bridgeAbi = abiOf('XmrBridge');
  const oxmr = await read<Address>(ctx, bridge, bridgeAbi, 'oxmr');

  // 3. Factory with the deployer as temporary feeToSetter and pairCreator; router.
  const factory = await deployArtifact(ctx, 'UniswapV2Factory', [deployer, deployer]);
  const router = await deployArtifact(ctx, 'UniswapV2Router02', [factory, weth]);

  // 4. Launch pairs.
  const factoryAbi = abiOf('UniswapV2Factory');
  const pairs: Record<string, Address> = {};
  for (const sym of LAUNCH_ORDER) {
    await send(ctx, { address: factory, abi: factoryAbi, functionName: 'createPair', args: [oxmr, tokens[sym]!] });
    pairs[`OXMR/${sym}`] = await read<Address>(ctx, factory, factoryAbi, 'getPair', [oxmr, tokens[sym]!]);
    if (pairs[`OXMR/${sym}`] === zeroAddress) throw new Error(`pair OXMR/${sym} was not created`);
    ctx.log('pair', { pair: `OXMR/${sym}`, address: pairs[`OXMR/${sym}`] });
  }

  // 5. Periphery.
  const limitOrders = await deployArtifact(ctx, 'LimitOrders', [router]);
  const depositSwapper = await deployArtifact(ctx, 'DepositSwapper', [bridge, router]);

  // 6. Governance, in the order of GovDeployer: timelock (deployer is temporary admin), LpVotes, governor, roles, renounce.
  const timelock = await deployArtifact(ctx, 'TimelockController', [cfg.gov.timelockDelay, [], [zeroAddress], deployer]);
  const launchPairs = LAUNCH_ORDER.map((s) => pairs[`OXMR/${s}`]!);
  const lpVotes = await deployArtifact(ctx, 'LpVotes', [timelock, launchPairs, cfg.voteWeights]);
  const governor = await deployArtifact(ctx, 'PoolGovernor', [
    lpVotes,
    timelock,
    cfg.gov.votingDelay,
    cfg.gov.votingPeriod,
    cfg.gov.proposalThreshold,
    BigInt(cfg.gov.quorumPercent),
  ]);
  const tlAbi = abiOf('TimelockController');
  const proposer = await read<`0x${string}`>(ctx, timelock, tlAbi, 'PROPOSER_ROLE');
  const canceller = await read<`0x${string}`>(ctx, timelock, tlAbi, 'CANCELLER_ROLE');
  const admin = await read<`0x${string}`>(ctx, timelock, tlAbi, 'DEFAULT_ADMIN_ROLE');
  await send(ctx, { address: timelock, abi: tlAbi, functionName: 'grantRole', args: [proposer, governor] });
  await send(ctx, { address: timelock, abi: tlAbi, functionName: 'grantRole', args: [canceller, governor] });
  await send(ctx, { address: timelock, abi: tlAbi, functionName: 'renounceRole', args: [admin, deployer] });

  // 7. Hand-over of the factory. pairCreator -> timelock; fee settings -> treasury.
  await send(ctx, { address: factory, abi: factoryAbi, functionName: 'setPairCreator', args: [timelock] });
  if (cfg.feeSwitch) await send(ctx, { address: factory, abi: factoryAbi, functionName: 'setFeeTo', args: [cfg.treasury] });
  await send(ctx, { address: factory, abi: factoryAbi, functionName: 'setFeeToSetter', args: [cfg.treasury] });

  const file: DeploymentFile = {
    chainId: ctx.chainId,
    adminDelay: Number(cfg.adminDelay),
    recoveryDelay: Number(cfg.recoveryDelay),
    bridge,
    oxmr,
    factory,
    router,
    weth,
    limitOrders,
    depositSwapper,
    lpVotes,
    governor,
    timelock,
    ousd: null,
    cdpEngine: null,
    psm: null,
    oracle: null,
    tokens: { WBTC: tokens.WBTC!, USDT: tokens.USDT!, USDC: tokens.USDC!, DAI: tokens.DAI! },
    pairs: pairs as DeploymentFile['pairs'],
  };
  const endBlock = await ctx.pub.getBlockNumber({ cacheTime: 0 });
  ctx.log('core-done', { endBlock: endBlock.toString() });
  return { file, endBlock };
}
