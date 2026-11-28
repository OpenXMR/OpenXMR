// Phase 1, and nothing else: tokens (test chains only), bridge (deploys OXMR), factory, router, the five launch pairs.
// SPEC D25: mainnet phase 1 is strictly bridge, pools and proof of reserves. Periphery, governance, the stablecoin and
// the lending market are separate commands (periphery.ts, governance.ts, stable.ts, lend.ts).
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { zeroAddress, type Address } from 'viem';
import { erc20Abi } from '@xmrdex/abis';
import { artifactExists, type ContractName } from './artifacts.ts';
import { deployArtifact, read, send, type Ctx } from './chain.ts';
import { assertChainAllowsTestTokens, ConfigError, EXPECTED_DECIMALS, LAUNCH_ORDER, LOCAL_CHAIN_ID, TOKEN_SYMBOLS, type TokenSymbol } from './env.ts';
import { abiOf, type DeploymentFile } from './model.ts';

/** Fails with one clear message when a phase's build output is missing. */
export function requireArtifacts(ctx: Ctx, names: ContractName[]): void {
  const missing = names.filter((n) => !artifactExists(ctx.cfg.contractsDir, n));
  if (missing.length > 0) throw new Error(`missing build output for: ${missing.join(', ')} (run "forge build" in the project folders)`);
}

/**
 * Who creates pairs once phase 1 is over. Outside the local development chain this is an explicit decision
 * (PAIR_CREATOR): with no governance deployed there is no timelock to hand the right to, and the deployer does not
 * choose a holder by itself.
 */
export function resolvePairCreator(ctx: Ctx): Address {
  const { cfg } = ctx;
  if (cfg.pairCreator !== null) return cfg.pairCreator;
  if (ctx.chainId === LOCAL_CHAIN_ID) return cfg.deployer;
  throw new ConfigError([
    'PAIR_CREATOR: is required on this chain. Phase 1 deploys no governance, so the address that may create pairs afterwards ' +
      'must be named explicitly (the owner decides who that is; set it to the deployer address only if a later ' +
      '"deploy-governance" run will hand the right to the timelock)',
  ]);
}

/** Everything that can be checked before the first transaction. Throws and sends nothing. */
export async function preflight(ctx: Ctx, opts: { needsCore: boolean }): Promise<void> {
  const { cfg } = ctx;
  assertChainAllowsTestTokens(cfg, ctx.chainId);

  if (opts.needsCore) {
    const names: ContractName[] = ['XmrBridge', 'OXMR', 'UniswapV2Factory', 'UniswapV2Pair', 'UniswapV2Router02'];
    if (cfg.deployTestTokens) names.push('WETH9', 'MockWBTC', 'MockUSDT', 'MockUSDC', 'MockDAI');
    requireArtifacts(ctx, names);
    resolvePairCreator(ctx);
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
  const pairCreator = resolvePairCreator(ctx);
  // No event of the contracts below can be older than this block: readers of event history start here.
  const deployBlock = await ctx.pub.getBlockNumber({ cacheTime: 0 });
  ctx.log('start', { chainId: ctx.chainId, deployer, testTokens: cfg.deployTestTokens, pairCreator, deployBlock: deployBlock.toString() });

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

  // 5. Hand-over of the factory. Fee settings -> treasury; pair creation -> PAIR_CREATOR (when that is the deployer
  //    itself, the right stays here until "deploy-governance" gives it to the timelock).
  if (cfg.feeSwitch) await send(ctx, { address: factory, abi: factoryAbi, functionName: 'setFeeTo', args: [cfg.treasury] });
  await send(ctx, { address: factory, abi: factoryAbi, functionName: 'setFeeToSetter', args: [cfg.treasury] });
  if (pairCreator.toLowerCase() !== deployer.toLowerCase()) {
    await send(ctx, { address: factory, abi: factoryAbi, functionName: 'setPairCreator', args: [pairCreator] });
  } else {
    ctx.log('pair-creator-kept', { note: 'the deployer keeps pairCreator until deploy-governance hands it to the timelock', pairCreator });
  }

  const file: DeploymentFile = {
    chainId: ctx.chainId,
    adminDelay: Number(cfg.adminDelay),
    recoveryDelay: Number(cfg.recoveryDelay),
    deployBlock: Number(deployBlock),
    bridge,
    oxmr,
    factory,
    router,
    weth,
    limitOrders: null,
    depositSwapper: null,
    lpVotes: null,
    governor: null,
    timelock: null,
    timelockGuardian: null,
    depositSwapKeeper: null,
    ousd: null,
    cdpEngine: null,
    psm: null,
    oracle: null,
    morpho: null,
    lendIrm: null,
    lendRouter: null,
    lendLens: null,
    tokens: { WBTC: tokens.WBTC!, USDT: tokens.USDT!, USDC: tokens.USDC!, DAI: tokens.DAI! },
    pairs: pairs as DeploymentFile['pairs'],
    gov: null,
    lendMarkets: null,
  };
  const endBlock = await ctx.pub.getBlockNumber({ cacheTime: 0 });
  ctx.log('core-done', { endBlock: endBlock.toString() });
  return { file, endBlock };
}
