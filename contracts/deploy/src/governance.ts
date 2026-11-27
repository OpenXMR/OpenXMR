// Governance phase (SPEC D26, review findings G-1 to G-5): timelock, LpVotes with weights computed from the pools, the
// bootstrap stake, PoolGovernor with a quorum floor and a proposal threshold, the cancel-only guardian, the roles, and
// the hand-over of pair creation to the timelock.
//
// Order, and why (the same order as contracts/gov/test/utils/GovDeployer.sol):
//   1. timelock (deployer is temporary admin; it may already exist: the stablecoin phase needs its address)
//   2. LpVotes(timelock, factory, pairs, weights)
//   3. PoolGovernor(...)                     -- holds no role yet
//   4. bootstrap stake + delegation          -- voting units exist BEFORE the governor can queue anything
//   5. PROPOSER/CANCELLER -> governor, CANCELLER -> guardian, deployer renounces the admin role
//   6. factory.setPairCreator(timelock)      -- when the deployer still holds the right
// Nothing is sent before every number has been computed and every guard has passed.
import { zeroAddress, type Abi, type Address, type Hex } from 'viem';
import { erc20Abi, type GovParams, type PairKey } from '@xmrdex/abis';
import { deployArtifact, read, send, walletForKey, type Ctx } from './chain.ts';
import { requireArtifacts } from './core.ts';
import {
  ConfigError,
  ETHEREUM_MAINNET_CHAIN_ID,
  LAUNCH_ORDER,
  LOCAL_CHAIN_ID,
  MAINNET_GOV_MINIMUMS,
  UNSAFE_GOV_OVERRIDE,
  type Config,
} from './env.ts';
import { abiOf, type DeploymentFile } from './model.ts';
import {
  formatUsdE18,
  impliedXmrPriceUsdE18,
  medianPrice,
  unitsOfStake,
  unitsToUsdE18,
  usdToUnits,
  weightOfOxmrPool,
  weightOfUsdPool,
  WeightError,
} from './weights.ts';

/** The pairs LpVotes is deployed with: the five launch pairs, then OUSD/DAI when the stablecoin phase created it. */
export function governancePairs(d: DeploymentFile): { key: PairKey; address: Address }[] {
  const out: { key: PairKey; address: Address }[] = LAUNCH_ORDER.map((s) => {
    const key = `OXMR/${s}` as PairKey;
    return { key, address: d.pairs[key as keyof DeploymentFile['pairs']] as Address };
  });
  const ousdDai = d.pairs['OUSD/DAI'];
  if (ousdDai !== undefined) out.push({ key: 'OUSD/DAI', address: ousdDai });
  return out;
}

export interface GovSafetyInput {
  chainId: number;
  testChainIds: number[];
  override: boolean;
  timelockDelay: bigint;
  votingDelay: number;
  votingPeriod: number;
  quorumFloor: bigint;
  proposalThreshold: bigint;
  guardian: Address | null;
  guardianHasCode: boolean;
  weightsComputed: boolean;
  bootstrapUnits: bigint;
}

/**
 * The launch rules of SPEC D26. Returns the reasons a configuration is refused (empty = accepted) and warnings.
 * - chain id 31337 (local development): everything is allowed, the unsafe parts are returned as warnings;
 * - any other chain: refused, unless UNSAFE_TESTNET_GOVERNANCE_OVERRIDE is set AND the chain is a known test chain;
 * - chain id 1: the override does not exist.
 */
export function governanceSafety(i: GovSafetyInput): { problems: string[]; warnings: string[] } {
  const unsafe: string[] = [];
  if (i.quorumFloor === 0n) unsafe.push('the quorum floor is zero (GOV_QUORUM_FLOOR_USD / GOV_QUORUM_FLOOR_UNITS): a share of a tiny staked supply would be a quorum');
  if (i.proposalThreshold === 0n) unsafe.push('the proposal threshold is zero (GOV_PROPOSAL_THRESHOLD_USD / GOV_PROPOSAL_THRESHOLD)');
  if (i.guardian === null) unsafe.push('there is no cancel-only guardian (GOV_GUARDIAN): nobody could stop a hostile queued proposal');
  else if (!i.guardianHasCode) unsafe.push(`the guardian ${i.guardian} is not a contract: SPEC D26 asks for a separate multi-signature Safe`);
  if (!i.weightsComputed) unsafe.push('the vote weights are not computed from the pools (VOTE_WEIGHTS must be "auto" or unset)');
  if (i.timelockDelay < MAINNET_GOV_MINIMUMS.timelockDelay) unsafe.push(`the timelock delay ${i.timelockDelay} s is below ${MAINNET_GOV_MINIMUMS.timelockDelay} s (2 days)`);
  if (i.votingDelay < MAINNET_GOV_MINIMUMS.votingDelay) unsafe.push(`the voting delay ${i.votingDelay} s is below ${MAINNET_GOV_MINIMUMS.votingDelay} s (1 day)`);
  if (i.votingPeriod < MAINNET_GOV_MINIMUMS.votingPeriod) unsafe.push(`the voting period ${i.votingPeriod} s is below ${MAINNET_GOV_MINIMUMS.votingPeriod} s (4 days)`);
  if (i.bootstrapUnits === 0n) unsafe.push('no LP tokens would be staked before the governor gets its roles (the bootstrap account holds none)');

  if (unsafe.length === 0) return { problems: [], warnings: [] };
  if (i.chainId === LOCAL_CHAIN_ID) return { problems: [], warnings: unsafe.map((u) => `LOCAL DEVELOPMENT CHAIN ONLY: ${u}`) };
  if (i.chainId === ETHEREUM_MAINNET_CHAIN_ID) {
    return { problems: unsafe.map((u) => `governance refused on Ethereum mainnet: ${u}`).concat(i.override ? [`${UNSAFE_GOV_OVERRIDE} is ignored on chain id 1`] : []), warnings: [] };
  }
  if (i.override && i.testChainIds.includes(i.chainId)) {
    return { problems: [], warnings: unsafe.map((u) => `${UNSAFE_GOV_OVERRIDE} IS SET, UNSAFE GOVERNANCE ACCEPTED ON A TESTNET: ${u}`) };
  }
  const how = i.testChainIds.includes(i.chainId)
    ? `set ${UNSAFE_GOV_OVERRIDE}=1 only if this testnet deployment is meant to be unsafe`
    : `chain ${i.chainId} is not a known test chain, so ${UNSAFE_GOV_OVERRIDE} cannot be used here`;
  return { problems: unsafe.map((u) => `governance refused on chain ${i.chainId}: ${u}`).concat([how]), warnings: [] };
}

interface PoolState {
  key: PairKey;
  address: Address;
  reserveOxmr: bigint;
  /** Reserve and decimals of the non-OXMR side (for OUSD/DAI: the DAI side). */
  reserveOther: bigint;
  otherDecimals: number;
  totalSupply: bigint;
  hasOxmr: boolean;
}

async function readPool(ctx: Ctx, d: DeploymentFile, key: PairKey, address: Address): Promise<PoolState> {
  const pAbi = abiOf('UniswapV2Pair');
  const [r0, r1] = await read<readonly [bigint, bigint, number]>(ctx, address, pAbi, 'getReserves');
  const token0 = (await read<Address>(ctx, address, pAbi, 'token0')).toLowerCase();
  const token1 = (await read<Address>(ctx, address, pAbi, 'token1')).toLowerCase();
  const totalSupply = await read<bigint>(ctx, address, pAbi, 'totalSupply');
  const oxmr = d.oxmr.toLowerCase();
  const hasOxmr = token0 === oxmr || token1 === oxmr;
  // The "other" side: for an OXMR pool the token that is not OXMR; for OUSD/DAI the DAI side.
  const dai = d.tokens.DAI.toLowerCase();
  const otherIs0 = hasOxmr ? token1 === oxmr : token0 === dai;
  const other = (otherIs0 ? token0 : token1) as Address;
  const otherDecimals = Number(await read<number>(ctx, other, erc20Abi as Abi, 'decimals'));
  return {
    key,
    address,
    reserveOxmr: hasOxmr ? (token0 === oxmr ? r0 : r1) : 0n,
    reserveOther: otherIs0 ? r0 : r1,
    otherDecimals,
    totalSupply,
    hasOxmr,
  };
}

export interface GovPlan {
  pairs: { key: PairKey; address: Address }[];
  weights: bigint[];
  weightsComputed: boolean;
  xmrPriceUsdE18: bigint;
  quorumFloor: bigint;
  proposalThreshold: bigint;
  bootstrapAccount: Address;
  bootstrapBalances: bigint[];
  bootstrapUnits: bigint;
}

const STABLE_QUOTES = ['OXMR/DAI', 'OXMR/USDC', 'OXMR/USDT'] as const;

/** Reads the pools and computes every number of the governance phase. Sends nothing. */
export async function planGovernance(ctx: Ctx, d: DeploymentFile, bootstrapAccount: Address): Promise<GovPlan> {
  const { cfg } = ctx;
  const pairs = governancePairs(d);
  const pools: PoolState[] = [];
  for (const p of pairs) pools.push(await readPool(ctx, d, p.key, p.address));

  // XMR price in USD: the median of the OXMR/stablecoin pools that have liquidity.
  const prices: bigint[] = [];
  for (const k of STABLE_QUOTES) {
    const p = pools.find((x) => x.key === k);
    if (p && p.reserveOxmr > 0n && p.reserveOther > 0n) prices.push(impliedXmrPriceUsdE18(p.reserveOxmr, p.reserveOther, p.otherDecimals));
  }
  const xmrPriceUsdE18 = prices.length > 0 ? medianPrice(prices) : 0n;

  let weights: bigint[];
  const weightsComputed = cfg.voteWeights === 'auto';
  if (cfg.voteWeights === 'auto') {
    weights = pools.map((p) => {
      try {
        return p.hasOxmr ? weightOfOxmrPool(p.reserveOxmr, p.totalSupply) : weightOfUsdPool(p.reserveOther, p.otherDecimals, p.totalSupply, xmrPriceUsdE18);
      } catch (e) {
        if (e instanceof WeightError) {
          throw new ConfigError([
            `VOTE_WEIGHTS=auto: pool ${p.key} (${p.address}): ${e.message}. Vote weights are computed from the pools' reserves, ` +
              'so every pool must be seeded before "deploy-governance" (on chain id 31337 explicit VOTE_WEIGHTS are accepted instead)',
          ]);
        }
        throw e;
      }
    });
  } else {
    if (cfg.voteWeights.length !== pairs.length) {
      throw new ConfigError([`VOTE_WEIGHTS: ${cfg.voteWeights.length} values given, this deployment has ${pairs.length} pairs (${pairs.map((p) => p.key).join(', ')})`]);
    }
    weights = [...cfg.voteWeights];
  }

  const fromUsd = (name: string, usd: bigint): bigint => {
    if (!weightsComputed) throw new ConfigError([`${name}: a value in USD needs VOTE_WEIGHTS=auto (only then is one voting unit one piconero of pool value)`]);
    if (xmrPriceUsdE18 === 0n) throw new ConfigError([`${name}: no OXMR/stablecoin pool has liquidity, so the XMR price in USD is unknown`]);
    return usdToUnits(usd, xmrPriceUsdE18);
  };
  const g = cfg.gov;
  const quorumFloor = g.quorumFloorUsd !== null ? fromUsd('GOV_QUORUM_FLOOR_USD', g.quorumFloorUsd) : (g.quorumFloorUnits ?? 0n);
  const proposalThreshold = g.proposalThresholdUsd !== null ? fromUsd('GOV_PROPOSAL_THRESHOLD_USD', g.proposalThresholdUsd) : (g.proposalThresholdUnits ?? 0n);

  const bootstrapBalances: bigint[] = [];
  let bootstrapUnits = 0n;
  for (const [i, p] of pairs.entries()) {
    const bal = await read<bigint>(ctx, p.address, erc20Abi as Abi, 'balanceOf', [bootstrapAccount]);
    bootstrapBalances.push(bal);
    bootstrapUnits += unitsOfStake(bal, weights[i]!);
  }
  return { pairs, weights, weightsComputed, xmrPriceUsdE18, quorumFloor, proposalThreshold, bootstrapAccount, bootstrapBalances, bootstrapUnits };
}

/** The timelock delay rule, shared with the stablecoin phase (which may be the one that deploys the timelock). */
export function assertTimelockDelayAllowed(cfg: Config, chainId: number): void {
  if (chainId === LOCAL_CHAIN_ID) return;
  if (cfg.gov.timelockDelay >= MAINNET_GOV_MINIMUMS.timelockDelay) return;
  if (cfg.gov.unsafeTestnetOverride && chainId !== ETHEREUM_MAINNET_CHAIN_ID && cfg.testChainIds.includes(chainId)) return;
  throw new ConfigError([`GOV_TIMELOCK_DELAY: ${cfg.gov.timelockDelay} s is below ${MAINNET_GOV_MINIMUMS.timelockDelay} s (2 days), refused on chain ${chainId}`]);
}

/**
 * Deploys the timelock if the deployments file has none yet: no proposer, anyone may execute, the deployer is the
 * temporary admin (it grants the governor's and the guardian's roles in "deploy-governance" and renounces there).
 * Until then the timelock can do nothing: nobody can schedule an operation.
 */
export async function ensureTimelock(ctx: Ctx, file: DeploymentFile, onProgress: (f: DeploymentFile) => void = () => {}): Promise<Address> {
  if (file.timelock !== null) return file.timelock;
  assertTimelockDelayAllowed(ctx.cfg, ctx.chainId);
  requireArtifacts(ctx, ['TimelockController']);
  file.timelock = await deployArtifact(ctx, 'TimelockController', [ctx.cfg.gov.timelockDelay, [], [zeroAddress], ctx.cfg.deployer]);
  onProgress(file);
  return file.timelock;
}

export interface GovernanceResult {
  file: DeploymentFile;
  plan: GovPlan;
  warnings: string[];
  /** False when somebody else holds the factory's pairCreator and must hand it to the timelock. */
  pairCreatorHandedOver: boolean;
}

export async function deployGovernance(ctx: Ctx, start: DeploymentFile, onProgress: (f: DeploymentFile) => void = () => {}): Promise<GovernanceResult> {
  const { cfg } = ctx;
  requireArtifacts(ctx, ['LpVotes', 'PoolGovernor', 'TimelockController']);
  if (start.governor !== null || start.lpVotes !== null) {
    throw new ConfigError(['governance is already deployed on this chain (lpVotes/governor are set)']);
  }
  const file: DeploymentFile = { ...start };
  const g = cfg.gov;
  const bootstrapWallet = g.bootstrapKey === null ? null : walletForKey(ctx, g.bootstrapKey);
  const bootstrapAccount = bootstrapWallet?.account.address ?? cfg.deployer;

  // ---- everything is computed and checked before the first transaction ----
  const plan = await planGovernance(ctx, file, bootstrapAccount);
  let guardianHasCode = false;
  if (g.guardian !== null) {
    const code = await ctx.pub.getCode({ address: g.guardian });
    guardianHasCode = code !== undefined && code !== '0x';
  }
  let timelockDelay = g.timelockDelay;
  const tlAbi = abiOf('TimelockController');
  if (file.timelock !== null) {
    // An earlier phase deployed the timelock: its real delay is what counts, and the deployer must still be its admin.
    timelockDelay = await read<bigint>(ctx, file.timelock, tlAbi, 'getMinDelay');
    if (timelockDelay !== g.timelockDelay) {
      throw new ConfigError([`GOV_TIMELOCK_DELAY: the timelock ${file.timelock} was deployed with a delay of ${timelockDelay} s, the configuration says ${g.timelockDelay} s`]);
    }
    const adminRole = await read<Hex>(ctx, file.timelock, tlAbi, 'DEFAULT_ADMIN_ROLE');
    if (!(await read<boolean>(ctx, file.timelock, tlAbi, 'hasRole', [adminRole, cfg.deployer]))) {
      throw new ConfigError([`the deployer ${cfg.deployer} is not the temporary admin of the timelock ${file.timelock}: the roles cannot be granted`]);
    }
  }
  const safety = governanceSafety({
    chainId: ctx.chainId,
    testChainIds: cfg.testChainIds,
    override: g.unsafeTestnetOverride,
    timelockDelay,
    votingDelay: g.votingDelay,
    votingPeriod: g.votingPeriod,
    quorumFloor: plan.quorumFloor,
    proposalThreshold: plan.proposalThreshold,
    guardian: g.guardian,
    guardianHasCode,
    weightsComputed: plan.weightsComputed,
    bootstrapUnits: plan.bootstrapUnits,
  });
  if (safety.problems.length > 0) throw new ConfigError(safety.problems);
  for (const w of safety.warnings) ctx.log('WARNING', { warning: w });

  const price = plan.xmrPriceUsdE18;
  const usd = (units: bigint): string => (plan.weightsComputed && price > 0n ? formatUsdE18(unitsToUsdE18(units, price)) : 'unknown (explicit weights)');
  ctx.log('gov-plan', {
    xmrPriceUsd: price > 0n ? formatUsdE18(price) : 'unknown',
    xmrPriceUsdE18: price.toString(),
    weights: Object.fromEntries(plan.pairs.map((p, i) => [p.key, plan.weights[i]!.toString()])),
    weightsComputedFromReserves: plan.weightsComputed,
    quorumFloorUnits: plan.quorumFloor.toString(),
    quorumFloorUsd: usd(plan.quorumFloor),
    proposalThresholdUnits: plan.proposalThreshold.toString(),
    proposalThresholdUsd: usd(plan.proposalThreshold),
    bootstrapAccount,
    bootstrapDelegate: g.bootstrapDelegate ?? bootstrapAccount,
    bootstrapUnits: plan.bootstrapUnits.toString(),
    bootstrapUsd: usd(plan.bootstrapUnits),
    guardian: g.guardian,
    timelockDelay: timelockDelay.toString(),
    votingDelay: g.votingDelay,
    votingPeriod: g.votingPeriod,
  });

  // ---- 1-3: contracts ----
  const timelock = await ensureTimelock(ctx, file, onProgress);
  const lvAbi = abiOf('LpVotes');
  const lpVotes = await deployArtifact(ctx, 'LpVotes', [timelock, file.factory, plan.pairs.map((p) => p.address), plan.weights]);
  const governor = await deployArtifact(ctx, 'PoolGovernor', [lpVotes, timelock, g.votingDelay, g.votingPeriod, plan.proposalThreshold, BigInt(g.quorumPercent), plan.quorumFloor]);

  // ---- 4: the bootstrap stake, while the governor holds no role ----
  const proposerRole = await read<Hex>(ctx, timelock, tlAbi, 'PROPOSER_ROLE');
  const cancellerRole = await read<Hex>(ctx, timelock, tlAbi, 'CANCELLER_ROLE');
  const adminRole = await read<Hex>(ctx, timelock, tlAbi, 'DEFAULT_ADMIN_ROLE');
  if (await read<boolean>(ctx, timelock, tlAbi, 'hasRole', [proposerRole, governor])) throw new Error('the governor already holds the proposer role before the bootstrap stake');
  const as = bootstrapWallet ?? undefined;
  const delegate = g.bootstrapDelegate ?? bootstrapAccount;
  // The delegation comes first: the units then count for the delegate from the moment they exist. (Without it the
  // first stake delegates the account to itself.)
  if (plan.bootstrapUnits > 0n && delegate.toLowerCase() !== bootstrapAccount.toLowerCase()) {
    await send(ctx, { address: lpVotes, abi: lvAbi, functionName: 'delegate', args: [delegate] }, as);
  }
  for (const [i, p] of plan.pairs.entries()) {
    const amount = plan.bootstrapBalances[i]!;
    if (amount === 0n) continue;
    await send(ctx, { address: p.address, abi: abiOf('UniswapV2Pair'), functionName: 'approve', args: [lpVotes, amount] }, as);
    await send(ctx, { address: lpVotes, abi: lvAbi, functionName: 'stake', args: [p.address, amount] }, as);
  }
  const staked = await read<bigint>(ctx, lpVotes, lvAbi, 'totalVotingUnits');
  if (staked !== plan.bootstrapUnits) throw new Error(`bootstrap stake: ${staked} voting units on chain, ${plan.bootstrapUnits} planned`);
  if (staked > 0n) {
    const votes = await read<bigint>(ctx, lpVotes, lvAbi, 'getVotes', [delegate]);
    if (votes !== staked) throw new Error(`bootstrap stake: the delegate ${delegate} has ${votes} votes, expected ${staked}`);
  }
  ctx.log('gov-bootstrap', { stakedUnits: staked.toString(), delegate, governorHasRoles: false });

  // ---- 5: roles ----
  await send(ctx, { address: timelock, abi: tlAbi, functionName: 'grantRole', args: [proposerRole, governor] });
  await send(ctx, { address: timelock, abi: tlAbi, functionName: 'grantRole', args: [cancellerRole, governor] });
  if (g.guardian !== null) await send(ctx, { address: timelock, abi: tlAbi, functionName: 'grantRole', args: [cancellerRole, g.guardian] });
  await send(ctx, { address: timelock, abi: tlAbi, functionName: 'renounceRole', args: [adminRole, cfg.deployer] });
  // Recorded now: from here on the governor is live, whatever happens to the rest of this run.
  file.lpVotes = lpVotes;
  file.governor = governor;
  file.timelockGuardian = g.guardian;
  onProgress(file);

  // ---- 6: pair creation -> timelock ----
  const fAbi = abiOf('UniswapV2Factory');
  const holder = (await read<Address>(ctx, file.factory, fAbi, 'pairCreator')).toLowerCase();
  let pairCreatorHandedOver = true;
  if (holder === cfg.deployer.toLowerCase()) {
    await send(ctx, { address: file.factory, abi: fAbi, functionName: 'setPairCreator', args: [timelock] });
  } else if (holder !== timelock.toLowerCase()) {
    pairCreatorHandedOver = false;
    ctx.log('WARNING', { warning: `the factory's pairCreator is ${holder}, not the deployer: that account must call setPairCreator(${timelock}); until then votes cannot create pools and "verify" reports a mismatch` });
  }

  // ---- read back what was computed ----
  const gvAbi = abiOf('PoolGovernor');
  const back = {
    quorumFloor: await read<bigint>(ctx, governor, gvAbi, 'quorumFloor', []),
    proposalThreshold: await read<bigint>(ctx, governor, gvAbi, 'proposalThreshold'),
    weights: Object.fromEntries(await Promise.all(plan.pairs.map(async (p) => [p.key, (await read<bigint>(ctx, lpVotes, lvAbi, 'weight', [p.address])).toString()] as const))),
    totalVotingUnits: (await read<bigint>(ctx, lpVotes, lvAbi, 'totalVotingUnits')).toString(),
  };
  if (back.quorumFloor !== plan.quorumFloor || back.proposalThreshold !== plan.proposalThreshold) throw new Error('governor read-back differs from the plan');
  ctx.log('gov-readback', { quorumFloorUnits: back.quorumFloor.toString(), quorumFloorUsd: usd(back.quorumFloor), proposalThresholdUnits: back.proposalThreshold.toString(), proposalThresholdUsd: usd(back.proposalThreshold), weights: back.weights, totalVotingUnits: back.totalVotingUnits });

  const gov: GovParams = {
    xmrPriceUsdE18: price.toString(),
    quorumFloor: plan.quorumFloor.toString(),
    proposalThreshold: plan.proposalThreshold.toString(),
    weights: Object.fromEntries(plan.pairs.map((p, i) => [p.key, plan.weights[i]!.toString()])),
    bootstrapUnits: plan.bootstrapUnits.toString(),
  };
  file.gov = gov;
  onProgress(file);
  return { file, plan, warnings: safety.warnings, pairCreatorHandedOver };
}
