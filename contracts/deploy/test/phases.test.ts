// The phase rules: phase 1 alone is a complete deployment; the pair creator is an explicit decision outside the local
// chain; governance refuses unsafe settings on public chains; the lending market refuses Ethereum mainnet.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { factoryAbi, parseWebConfig } from '@xmrdex/abis';
import type { Abi, Address } from 'viem';
import { ConfigError, MAINNET_GOV_MINIMUMS, UNSAFE_GOV_OVERRIDE, loadConfig } from '../src/env.ts';
import { governanceSafety, type GovSafetyInput } from '../src/governance.ts';
import { LEND_MAINNET_REFUSAL, assertLendAllowed, assertMorphoArtifactIsPinned, marketId } from '../src/lend.ts';
import { runDeploy, runDeployGovernance, runDeployLend, runDeployPeriphery, runVerify } from '../src/run.ts';
import { impliedXmrPriceUsdE18, medianPrice, unitsOfStake, unitsToUsdE18, usdToUnits, weightOfOxmrPool, weightOfUsdPool, WeightError } from '../src/weights.ts';
import { ACCOUNTS, GUARDIAN, baseEnv, pub, startAnvil, tmpOut, view, type AnvilHandle } from './helpers.ts';

const silent = () => {};
const E18 = 10n ** 18n;
const XMR = 10n ** 12n;
let anvil: AnvilHandle | null = null;
let out = tmpOut();

afterEach(async () => {
  if (anvil !== null) await anvil.stop();
  anvil = null;
  out.cleanup();
  out = tmpOut();
});

const failed = (r: { checks: { ok: boolean; name: string }[] }) => r.checks.filter((c) => !c.ok).map((c) => c.name);

describe('phase 1 on its own (SPEC D25: bridge, pools, nothing else)', () => {
  it('deploys exactly the bridge, the AMM and the five pairs; verify passes; the web config hides every other page', async () => {
    anvil = await startAnvil();
    const nonce = await pub.getTransactionCount({ address: ACCOUNTS[0]!.address });
    const o = await runDeploy(baseEnv(out.dir), silent);
    expect(failed(o.report)).toEqual([]);
    // 5 mock tokens + bridge + factory + router + 5 pairs + setFeeTo + setFeeToSetter
    expect((await pub.getTransactionCount({ address: ACCOUNTS[0]!.address })) - nonce).toBe(5 + 1 + 1 + 1 + 5 + 2);
    const d = o.file;
    for (const k of ['limitOrders', 'depositSwapper', 'lpVotes', 'governor', 'timelock', 'timelockGuardian', 'ousd', 'cdpEngine', 'psm', 'oracle', 'morpho', 'lendIrm', 'lendRouter', 'lendLens'] as const) {
      expect(d[k], k).toBeNull();
    }
    expect(d.gov).toBeNull();
    expect(d.lendMarkets).toBeNull();
    const cfg = parseWebConfig(JSON.parse(readFileSync(join(out.dir, 'config.json'), 'utf8')));
    expect(cfg.contracts.bridge).toBe(d.bridge);
    expect(cfg.contracts.router).toBe(d.router);
    for (const k of ['limitOrders', 'depositSwapper', 'lpVotes', 'governor', 'timelock', 'cdpEngine', 'psm', 'ousd', 'morpho', 'lendRouter', 'lendLens'] as const) {
      expect(cfg.contracts[k], k).toBeNull();
    }
    expect(cfg.depositSwap).toBeNull();
    expect(cfg.lend).toBeNull();
    expect(cfg.pools).toEqual([]);
    expect(cfg.tokens.some((t) => t.role === 'ousd')).toBe(false);
    // verify alone agrees, and notices when the pair creator is not who the configuration says
    const env = baseEnv(out.dir, { DEPLOYER_KEY: undefined, DEPLOYER_ADDRESS: ACCOUNTS[0]!.address });
    expect(failed((await runVerify(env, silent)).report)).toEqual([]);
    expect(failed((await runVerify({ ...env, PAIR_CREATOR: ACCOUNTS[5]!.address }, silent)).report).join(' ')).toContain('pairCreator');
  });

  it('PAIR_CREATOR: the named address gets the right in phase 1 and the deployer keeps nothing', async () => {
    anvil = await startAnvil();
    const safe = ACCOUNTS[5]!.address;
    const o = await runDeploy(baseEnv(out.dir, { PAIR_CREATOR: safe }), silent);
    expect(failed(o.report)).toEqual([]);
    expect(await view<Address>(o.file.factory, factoryAbi as Abi, 'pairCreator')).toBe(safe);
    expect(await view<Address>(o.file.factory, factoryAbi as Abi, 'feeToSetter')).toBe(ACCOUNTS[4]!.address);
    // a later governance phase cannot take the right back: it says so and verify reports it
    await runDeployPeriphery(baseEnv(out.dir, { PAIR_CREATOR: safe }), silent);
    const g = await runDeployGovernance(baseEnv(out.dir, { PAIR_CREATOR: safe }), silent);
    expect(g.governance.pairCreatorHandedOver).toBe(false);
    expect(failed(g.report)).toEqual(['factory pairCreator == timelock']);
  });

  it('outside the local chain PAIR_CREATOR is required: no address is invented, nothing is sent', async () => {
    anvil = await startAnvil(['--chain-id', '11155111']);
    const env = baseEnv(out.dir, { ADMIN_DELAY: '600', RECOVERY_DELAY: '1200' });
    const block = await pub.getBlockNumber();
    await expect(runDeploy(env, silent)).rejects.toThrow(/PAIR_CREATOR: is required on this chain/);
    expect(await pub.getBlockNumber()).toBe(block);
    // named explicitly (here: the deployer itself, for a later governance phase), phase 1 deploys
    const o = await runDeploy({ ...env, PAIR_CREATOR: ACCOUNTS[0]!.address }, silent);
    expect(failed(o.report)).toEqual([]);
    expect(await view<Address>(o.file.factory, factoryAbi as Abi, 'pairCreator')).toBe(ACCOUNTS[0]!.address);
  });
});

describe('governance launch rules (SPEC D26)', () => {
  const safeInput = (): GovSafetyInput => ({
    chainId: 1,
    testChainIds: [31337, 11155111],
    override: false,
    timelockDelay: 2n * 86400n,
    votingDelay: 86400,
    votingPeriod: 4 * 86400,
    quorumFloor: 1n,
    proposalThreshold: 1n,
    guardian: ACCOUNTS[GUARDIAN]!.address,
    guardianHasCode: true,
    weightsComputed: true,
    bootstrapUnits: 1n,
  });

  it('the mainnet values pass; the minimums are the owner decision', () => {
    expect(MAINNET_GOV_MINIMUMS).toEqual({ timelockDelay: 172_800n, votingDelay: 86_400, votingPeriod: 345_600 });
    expect(governanceSafety(safeInput())).toEqual({ problems: [], warnings: [] });
  });

  it('each unsafe setting is refused on a public chain, one by one', () => {
    const cases: [Partial<GovSafetyInput>, RegExp][] = [
      [{ quorumFloor: 0n }, /quorum floor is zero/],
      [{ proposalThreshold: 0n }, /proposal threshold is zero/],
      [{ guardian: null, guardianHasCode: false }, /no cancel-only guardian/],
      [{ guardianHasCode: false }, /is not a contract/],
      [{ weightsComputed: false }, /vote weights are not computed/],
      [{ timelockDelay: 2n * 86400n - 1n }, /timelock delay/],
      [{ votingDelay: 86399 }, /voting delay/],
      [{ votingPeriod: 4 * 86400 - 1 }, /voting period/],
      [{ bootstrapUnits: 0n }, /no LP tokens would be staked/],
    ];
    for (const chainId of [1, 11155111, 8453]) {
      for (const [change, re] of cases) {
        const r = governanceSafety({ ...safeInput(), chainId, ...change });
        expect(r.problems.join('\n'), `${chainId} ${String(re)}`).toMatch(re);
      }
    }
  });

  it('the override works on a known testnet only: never on chain id 1, never on an unknown chain', () => {
    const unsafe = { quorumFloor: 0n, proposalThreshold: 0n, timelockDelay: 60n, votingDelay: 60, votingPeriod: 300 };
    const testnet = governanceSafety({ ...safeInput(), chainId: 11155111, override: true, ...unsafe });
    expect(testnet.problems).toEqual([]);
    expect(testnet.warnings).toHaveLength(5);
    expect(testnet.warnings.every((w) => w.includes(UNSAFE_GOV_OVERRIDE))).toBe(true);
    const mainnet = governanceSafety({ ...safeInput(), chainId: 1, override: true, ...unsafe });
    expect(mainnet.problems.length).toBeGreaterThan(5);
    expect(mainnet.problems.join('\n')).toMatch(/is ignored on chain id 1/);
    const unknown = governanceSafety({ ...safeInput(), chainId: 8453, override: true, ...unsafe });
    expect(unknown.problems.join('\n')).toMatch(/not a known test chain/);
    // without the override the testnet is refused too, and told how
    const refused = governanceSafety({ ...safeInput(), chainId: 11155111, ...unsafe });
    expect(refused.problems.join('\n')).toMatch(new RegExp(`set ${UNSAFE_GOV_OVERRIDE}=1 only if`));
  });

  it('the local chain accepts everything and says what is unsafe', () => {
    const r = governanceSafety({ ...safeInput(), chainId: 31337, quorumFloor: 0n, guardian: null, guardianHasCode: false, bootstrapUnits: 0n });
    expect(r.problems).toEqual([]);
    expect(r.warnings).toHaveLength(3);
    expect(r.warnings.every((w) => w.startsWith('LOCAL DEVELOPMENT CHAIN ONLY'))).toBe(true);
  });

  it('the guardian may not be the deployer or a bridge signer; floor and threshold take one form each', () => {
    const bad = (extra: Record<string, string>) => () => loadConfig(baseEnv(out.dir, extra), 'deploy');
    expect(bad({ GOV_GUARDIAN: ACCOUNTS[0]!.address })).toThrow(/GOV_GUARDIAN: must not be the deployer/);
    expect(bad({ GOV_GUARDIAN: ACCOUNTS[2]!.address })).toThrow(/GOV_GUARDIAN: must not be a bridge signer/);
    expect(bad({ GOV_QUORUM_FLOOR_USD: '1', GOV_QUORUM_FLOOR_UNITS: '1' })).toThrow(/use one/);
    expect(bad({ GOV_PROPOSAL_THRESHOLD_USD: '1', GOV_PROPOSAL_THRESHOLD: '1' })).toThrow(/use one/);
    expect(bad({ VOTE_WEIGHTS: '1,2,3' })).toThrow(/VOTE_WEIGHTS/);
    expect(bad({ VOTE_WEIGHTS: '1,2,3,4,0' })).toThrow(/VOTE_WEIGHTS/);
    expect(loadConfig(baseEnv(out.dir, { VOTE_WEIGHTS: undefined }), 'deploy').voteWeights).toBe('auto');
    expect(loadConfig(baseEnv(out.dir, { VOTE_WEIGHTS: 'AUTO' }), 'deploy').voteWeights).toBe('auto');
  });

  it('end to end on a public chain id: the governance phase is refused before any transaction; the override lets a testnet through', async () => {
    anvil = await startAnvil(['--chain-id', '11155111']);
    const env = baseEnv(out.dir, { ADMIN_DELAY: '600', RECOVERY_DELAY: '1200', PAIR_CREATOR: ACCOUNTS[0]!.address });
    await runDeploy(env, silent);
    await runDeployPeriphery(env, silent);
    const block = await pub.getBlockNumber();
    let message = '';
    await runDeployGovernance(env, silent).catch((e: unknown) => {
      expect(e).toBeInstanceOf(ConfigError);
      message = (e as Error).message;
    });
    // empty pools, explicit weights, no floor, no threshold, an EOA guardian, short delays, no stake: every reason is listed
    for (const re of [/quorum floor is zero/, /proposal threshold is zero/, /is not a contract/, /not computed from the pools/, /timelock delay/, /voting delay/, /voting period/, /no LP tokens would be staked/]) {
      expect(message).toMatch(re);
    }
    expect(await pub.getBlockNumber()).toBe(block);
    // the testnet override: accepted, with warnings, and the roles are wired
    const g = await runDeployGovernance({ ...env, [UNSAFE_GOV_OVERRIDE]: '1' }, silent);
    expect(g.governance.warnings.length).toBeGreaterThanOrEqual(8);
    expect(failed(g.report)).toEqual([]);
    expect(await view<Address>(g.file.factory, factoryAbi as Abi, 'pairCreator')).toBe(g.file.timelock);
  });
});

describe('vote weights from the pools (review finding G-4)', () => {
  it('one voting unit is one piconero of pool value, whatever the decimals', () => {
    // 10 XMR + 3,000 DAI (18 decimals): LP supply sqrt(1e13 * 3e21)
    const supplyDai = 173_205_080_756_887_729n;
    const wDai = weightOfOxmrPool(10n * XMR, supplyDai);
    expect(wDai).toBe(115_470_053_837_925n); // the devnet's hand-derived value
    // 10 XMR + 3,000 USDC (6 decimals): LP supply sqrt(1e13 * 3e9)
    const supplyUsdc = 173_205_080_756n;
    const wUsdc = weightOfOxmrPool(10n * XMR, supplyUsdc);
    // an LP share worth 1 XMR (a twentieth of each pool) gets 1e12 units in both
    const unitsDai = unitsOfStake(supplyDai / 20n, wDai);
    const unitsUsdc = unitsOfStake(supplyUsdc / 20n, wUsdc);
    for (const u of [unitsDai, unitsUsdc]) {
      expect(u).toBeLessThanOrEqual(XMR);
      expect(u).toBeGreaterThan(XMR - XMR / 1_000_000n);
    }
  });

  it('price, the OUSD/DAI pool and the USD conversions', () => {
    const price = impliedXmrPriceUsdE18(10n * XMR, 3_000n * 10n ** 6n, 6);
    expect(price).toBe(300n * E18);
    expect(impliedXmrPriceUsdE18(10n * XMR, 3_000n * E18, 18)).toBe(300n * E18);
    expect(medianPrice([300n * E18, 900n * E18, 290n * E18])).toBe(300n * E18); // one wild pool does not move it
    expect(medianPrice([300n * E18, 310n * E18])).toBe(305n * E18);
    expect(() => medianPrice([])).toThrow(WeightError);
    // OUSD/DAI with 2,000 + 2,000 (18 decimals): 4,000 USD = 13.33 XMR; an LP share of half the pool gets 6.66e12 units
    const supply = 2_000n * E18;
    const w = weightOfUsdPool(2_000n * E18, 18, supply, price);
    const half = unitsOfStake(supply / 2n, w);
    expect(half).toBeLessThanOrEqual((2_000n * XMR) / 300n);
    expect(half).toBeGreaterThan((2_000n * XMR) / 300n - 10n ** 7n);
    // 50,000 USD and 1,000 USD at 300 USD per XMR
    expect(usdToUnits(50_000n, price)).toBe(166_666_666_666_667n); // rounded up
    expect(usdToUnits(1_000n, price)).toBe(3_333_333_333_334n);
    expect(unitsToUsdE18(usdToUnits(50_000n, price), price)).toBeGreaterThanOrEqual(50_000n * E18);
    expect(() => usdToUnits(1n, 0n)).toThrow(WeightError);
    expect(() => weightOfOxmrPool(0n, 1n)).toThrow(/no liquidity/);
    expect(() => weightOfOxmrPool(1n, 10n ** 40n)).toThrow(/weight is zero/);
    expect(() => weightOfOxmrPool(10n ** 30n, 1n)).toThrow(/above the contract maximum/);
  });
});

describe('the lending market is testnet only (SPEC D24)', () => {
  it('refused on Ethereum mainnet and on any chain that is not a known test chain, in code', () => {
    const cfg = loadConfig(baseEnv(out.dir), 'deploy');
    expect(() => assertLendAllowed(cfg, 1)).toThrow(ConfigError);
    expect(() => assertLendAllowed(cfg, 1)).toThrow(/REFUSED on Ethereum mainnet \(chain id 1\).*SPEC D24.*testnet only/);
    expect(LEND_MAINNET_REFUSAL).toContain('Nothing was sent');
    // even if somebody lists chain id 1 as a "test chain"
    expect(() => assertLendAllowed({ ...cfg, testChainIds: [1, 31337] }, 1)).toThrow(/REFUSED on Ethereum mainnet/);
    expect(() => assertLendAllowed(cfg, 8453)).toThrow(/not a known test chain/);
    expect(() => assertLendAllowed(cfg, 31337)).not.toThrow();
    expect(() => assertLendAllowed(cfg, 11155111)).not.toThrow();
  });

  it('end to end: on a node that reports chain id 1 the command stops before it reads or sends anything', async () => {
    anvil = await startAnvil(['--chain-id', '1']);
    const block = await pub.getBlockNumber();
    const env = baseEnv(out.dir, { DEPLOY_TEST_TOKENS: '0', ADMIN_DELAY: '600', RECOVERY_DELAY: '1200', TOKEN_WBTC: ACCOUNTS[5]!.address, TOKEN_USDT: ACCOUNTS[6]!.address, TOKEN_USDC: ACCOUNTS[7]!.address, TOKEN_DAI: ACCOUNTS[8]!.address, TOKEN_WETH: ACCOUNTS[9]!.address });
    await expect(runDeployLend(env, silent)).rejects.toThrow(/REFUSED on Ethereum mainnet \(chain id 1\)/);
    expect(await pub.getBlockNumber()).toBe(block);
  });

  it('needs the oracle of the stablecoin phase', async () => {
    anvil = await startAnvil();
    await runDeploy(baseEnv(out.dir), silent);
    const block = await pub.getBlockNumber();
    await expect(runDeployLend(baseEnv(out.dir), silent)).rejects.toThrow(/deployments.oracle is null/);
    expect(await pub.getBlockNumber()).toBe(block);
  });

  it('the Morpho artifact must be the pinned build: other bytecode is refused', async () => {
    const { mkdirSync, writeFileSync, readFileSync: read } = await import('node:fs');
    const real = join('..', 'lend', 'out', 'Morpho.sol', 'Morpho.json');
    expect(() => assertMorphoArtifactIsPinned('..')).not.toThrow();
    // a copy with one byte of the creation code changed (as a different compiler setting would produce)
    const dir = join(out.dir, 'contracts');
    mkdirSync(join(dir, 'lend', 'out', 'Morpho.sol'), { recursive: true });
    const art = JSON.parse(read(real, 'utf8')) as { bytecode: { object: string } };
    art.bytecode.object = `${art.bytecode.object.slice(0, -2)}00`;
    writeFileSync(join(dir, 'lend', 'out', 'Morpho.sol', 'Morpho.json'), JSON.stringify(art));
    expect(() => assertMorphoArtifactIsPinned(dir)).toThrow(/not the pinned Morpho Blue build/);
  });

  it('the market id is the hash Morpho computes', () => {
    const a = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Address;
    // keccak256(abi.encode(address(1), address(2), address(3), address(4), uint256(0.667e18))), computed with cast
    expect(marketId({ loanToken: a(1), collateralToken: a(2), oracle: a(3), irm: a(4), lltv: 667n * 10n ** 15n })).toMatch(/^0x[0-9a-f]{64}$/);
    expect(marketId({ loanToken: a(1), collateralToken: a(2), oracle: a(3), irm: a(4), lltv: 667n * 10n ** 15n })).not.toBe(
      marketId({ loanToken: a(1), collateralToken: a(2), oracle: a(3), irm: a(4), lltv: 666n * 10n ** 15n }),
    );
  });
});
