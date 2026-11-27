// Stablecoin phase: oracle, OUSD, CdpEngine, PSM, and the OUSD/DAI pool.
//
// The engine and the PSM are owned by the governance timelock from their constructors. When "deploy-governance" has not
// run yet, this phase deploys the timelock itself (governance.ts, ensureTimelock): it has no proposer until the
// governance phase grants the governor its roles, so it can do nothing in between.
//
// The OUSD/DAI pool: `factory.createPair` is gated. While the deployer is still the factory's pairCreator (the
// stablecoin phase runs before "deploy-governance", as on the devnet) the pair is created here, the same way the five
// launch pairs were. Once the timelock is the pairCreator, the pool can only come from a passed proposal (the Vote
// page's "propose a pool"), and this phase says so and leaves it out.
//
// Why a separate phase: OXMR exists only against real vault deposits, and the engine's constructor refuses an oracle
// that has no valid price. The price needs liquidity in the OXMR/DAI pair and two TWAP windows. So this phase runs
// once the pool has been seeded, and can be re-run: it resumes where the deployments file says it stopped.
import { getContractAddress, zeroAddress, type Address } from 'viem';
import { erc20Abi } from '@xmrdex/abis';
import { deployArtifact, read, send, type Ctx } from './chain.ts';
import { abiOf, type DeploymentFile } from './model.ts';
import { assertChainAllowsTestTokens, ConfigError } from './env.ts';
import { artifactExists, type ContractName } from './artifacts.ts';
import { ensureTimelock } from './governance.ts';

export type StableStatus = 'done' | 'oracle-pending';

export interface StableResult {
  status: StableStatus;
  file: DeploymentFile;
  message: string;
}

const WHOLE_OUSD = 10n ** 18n;

/**
 * Creates the OUSD/DAI pair when the deployer may (see the header). Returns the pair, or null with a message when
 * pair creation already belongs to somebody else.
 */
export async function ensureOusdDaiPair(ctx: Ctx, file: DeploymentFile): Promise<{ pair: Address | null; note: string }> {
  if (file.ousd === null) throw new Error('OUSD is not deployed');
  const fAbi = abiOf('UniswapV2Factory');
  const existing = await read<Address>(ctx, file.factory, fAbi, 'getPair', [file.ousd, file.tokens.DAI]);
  if (existing !== zeroAddress) return { pair: existing, note: 'the OUSD/DAI pair already exists' };
  const holder = await read<Address>(ctx, file.factory, fAbi, 'pairCreator');
  if (holder.toLowerCase() !== ctx.cfg.deployer.toLowerCase()) {
    return {
      pair: null,
      note: `the OUSD/DAI pool was NOT created: the factory's pairCreator is ${holder}, not the deployer. It needs a pool proposal (or a call by that account): createPair(${file.ousd}, ${file.tokens.DAI})`,
    };
  }
  await send(ctx, { address: file.factory, abi: fAbi, functionName: 'createPair', args: [file.ousd, file.tokens.DAI] });
  const pair = await read<Address>(ctx, file.factory, fAbi, 'getPair', [file.ousd, file.tokens.DAI]);
  if (pair === zeroAddress) throw new Error('pair OUSD/DAI was not created');
  ctx.log('pair', { pair: 'OUSD/DAI', address: pair });
  return { pair, note: 'the OUSD/DAI pair was created by the deployer (which still holds pairCreator)' };
}

export async function twapAddressOf(ctx: Ctx, oracle: Address): Promise<Address> {
  if (ctx.cfg.stable.chainlinkFeed === null) return oracle;
  return read<Address>(ctx, oracle, abiOf('OracleRouter'), 'fallbackOracle');
}

async function oracleValid(ctx: Ctx, oracle: Address): Promise<boolean> {
  try {
    const [p, ok] = await read<readonly [bigint, boolean]>(ctx, oracle, abiOf('OracleRouter'), 'price');
    return ok && p > 0n;
  } catch {
    return false;
  }
}

/** Calls `pair.sync()` and `twap.update()` when they are allowed. Both are permissionless. */
async function tryRefreshTwap(ctx: Ctx, twap: Address, pair: Address): Promise<void> {
  const twapAbi = abiOf('TwapOracle');
  const attempt = async (): Promise<boolean> => {
    try {
      await ctx.pub.simulateContract({ address: twap, abi: twapAbi, functionName: 'update', account: ctx.cfg.deployer });
      return true;
    } catch {
      return false;
    }
  };
  if (!(await attempt())) {
    await send(ctx, { address: pair, abi: abiOf('UniswapV2Pair'), functionName: 'sync' });
    if (!(await attempt())) return;
  }
  await send(ctx, { address: twap, abi: twapAbi, functionName: 'update' });
}

export async function deployStable(
  ctx: Ctx,
  start: DeploymentFile,
  onProgress: (f: DeploymentFile) => void = () => {},
): Promise<StableResult> {
  const { cfg } = ctx;
  assertChainAllowsTestTokens(cfg, ctx.chainId);
  const needed: ContractName[] = ['OUSD', 'CdpEngine', 'PegStabilityModule', 'TwapOracle'];
  if (cfg.stable.chainlinkFeed !== null) needed.push('ChainlinkOracle', 'OracleRouter');
  const missing = needed.filter((n) => !artifactExists(cfg.contractsDir, n));
  if (missing.length > 0) throw new Error(`missing build output for: ${missing.join(', ')} (run "forge build" in contracts/stable)`);
  const file: DeploymentFile = { ...start, pairs: { ...start.pairs } };
  if (start.cdpEngine !== null || start.ousd !== null || start.psm !== null) {
    // A run that stopped between the PSM and the pool: finish the pool, change nothing else.
    if (start.ousd !== null && start.cdpEngine !== null && start.psm !== null && start.pairs['OUSD/DAI'] === undefined) {
      const { pair: created, note } = await ensureOusdDaiPair(ctx, file);
      if (created !== null) {
        file.pairs['OUSD/DAI'] = created;
        onProgress(file);
        return { status: 'done', file, message: `stablecoin was already deployed; ${note}` };
      }
    }
    throw new ConfigError(['the stablecoin is already deployed on this chain (ousd/cdpEngine/psm are set)']);
  }
  const pair = file.pairs['OXMR/DAI'];
  const dai = file.tokens.DAI;

  const [r0, r1] = await read<readonly [bigint, bigint, number]>(ctx, pair, abiOf('UniswapV2Pair'), 'getReserves');
  if (r0 === 0n || r1 === 0n) {
    throw new ConfigError([`the OXMR/DAI pool ${pair} has no liquidity yet: seed it (a real deposit, then add liquidity) before deploying the stablecoin`]);
  }

  // Oracle.
  if (file.oracle === null) {
    const s = cfg.stable;
    const twap = await deployArtifact(ctx, 'TwapOracle', [pair, file.oxmr, s.twapPeriod, s.twapMaxMoveBps, s.twapMaxAge]);
    if (s.chainlinkFeed === null) {
      file.oracle = twap;
    } else {
      const cl = await deployArtifact(ctx, 'ChainlinkOracle', [s.chainlinkFeed, s.chainlinkMaxStaleness, s.sequencerFeed ?? zeroAddress, s.sequencerFeed === null ? 0n : s.sequencerGrace]);
      file.oracle = await deployArtifact(ctx, 'OracleRouter', [cl, twap, s.maxDeviationBps]);
    }
    onProgress(file);
  }
  const oracle = file.oracle;
  if (oracle === null) throw new Error('unreachable');

  if (!(await oracleValid(ctx, oracle))) {
    await tryRefreshTwap(ctx, await twapAddressOf(ctx, oracle), pair);
  }
  if (!(await oracleValid(ctx, oracle))) {
    return {
      status: 'oracle-pending',
      file,
      message:
        `oracle ${oracle} has no valid price yet. The TWAP needs two completed windows of ${cfg.stable.twapPeriod} s: ` +
        'call pair.sync() and twap.update() once per window (the keeper does this), then run deploy-stable again.',
    };
  }

  // The owner of the engine and the PSM. Deployed here when the governance phase has not run yet.
  const timelock = await ensureTimelock(ctx, file, onProgress);

  // OUSD needs the engine and PSM addresses; they need OUSD. Predict them from the deployer nonce.
  const nonce = await ctx.pub.getTransactionCount({ address: cfg.deployer, blockTag: 'pending' });
  const ousdAddr = getContractAddress({ from: cfg.deployer, nonce: BigInt(nonce) });
  const engineAddr = getContractAddress({ from: cfg.deployer, nonce: BigInt(nonce + 1) });
  const psmAddr = getContractAddress({ from: cfg.deployer, nonce: BigInt(nonce + 2) });

  const daiDecimals = Number(await read<number>(ctx, dai, erc20Abi as never, 'decimals'));
  const ousd = await deployArtifact(ctx, 'OUSD', [[engineAddr, psmAddr]]);
  const engine = await deployArtifact(ctx, 'CdpEngine', [
    ousd,
    file.oxmr,
    pair,
    oracle,
    timelock,
    cfg.guardian,
    cfg.treasury,
    cfg.stable.hardCeilingWhole * WHOLE_OUSD,
  ]);
  const psm = await deployArtifact(ctx, 'PegStabilityModule', [
    ousd,
    dai,
    cfg.treasury,
    timelock,
    cfg.stable.psmFeeBps,
    cfg.stable.psmCapWhole * 10n ** BigInt(daiDecimals),
  ]);
  if (ousd !== ousdAddr || engine !== engineAddr || psm !== psmAddr) {
    throw new Error(`address prediction failed: got ${ousd}/${engine}/${psm}, predicted ${ousdAddr}/${engineAddr}/${psmAddr}`);
  }
  file.ousd = ousd;
  file.cdpEngine = engine;
  file.psm = psm;
  onProgress(file);
  const { pair: ousdDai, note } = await ensureOusdDaiPair(ctx, file);
  if (ousdDai !== null) file.pairs['OUSD/DAI'] = ousdDai;
  onProgress(file);
  return { status: 'done', file, message: `stablecoin deployed; ${note}` };
}
