// Deployment from nothing on a fresh Anvil (phase 1, periphery, governance), every address and role read back
// independently of the verify module. The stablecoin and lending phases are in smoke.test.ts; the phase rules and
// guards in phases.test.ts.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { erc20Abi, factoryAbi, lpVotesAbi, pairAbi, poolGovernorAbi, timelockAbi, oxmrAbi, xmrBridgeAbi, routerAbi, parseDeployments, parseWebConfig } from '@xmrdex/abis';
import type { Abi, Address } from 'viem';
import { zeroAddress } from 'viem';
import { loadConfig } from '../src/env.ts';
import { connect } from '../src/chain.ts';
import { verifyDeployment } from '../src/verify.ts';
import { runDeploy, runDeployGovernance, runDeployPeriphery, runVerify, type DeployOutcome } from '../src/run.ts';
import { ACCOUNTS, GUARDIAN, baseEnv, full, pub, startAnvil, tmpOut, tx, view, type AnvilHandle } from './helpers.ts';

let anvil: AnvilHandle;
const out = tmpOut();
let o: DeployOutcome;
const silent = () => {};
const A = (x: Address) => x.toLowerCase();

beforeAll(async () => {
  anvil = await startAnvil();
  const phase1 = await runDeploy(baseEnv(out.dir), silent);
  expect(phase1.report.checks.filter((c) => !c.ok)).toEqual([]);
  const periphery = await runDeployPeriphery(baseEnv(out.dir), silent);
  expect(periphery.report.checks.filter((c) => !c.ok)).toEqual([]);
  o = await runDeployGovernance(baseEnv(out.dir), silent);
});
afterAll(async () => {
  await anvil.stop();
  out.cleanup();
});

describe('deployment from nothing', () => {
  it('passes its own read-back verification', () => {
    const failed = o.report.checks.filter((c) => !c.ok);
    expect(failed).toEqual([]);
    expect(o.report.checks.length).toBeGreaterThan(80);
  });

  it('writes deployments/31337.json in the shape of SPEC 4.6', () => {
    const raw = JSON.parse(readFileSync(join(out.dir, 'deployments', '31337.json'), 'utf8')) as Record<string, unknown>;
    expect(Object.keys(raw).sort()).toEqual(
      [
        'adminDelay', 'bridge', 'cdpEngine', 'chainId', 'deployBlock', 'depositSwapKeeper', 'depositSwapper', 'factory', 'gov', 'governor', 'lendIrm', 'lendLens',
        'lendMarkets', 'lendRouter', 'limitOrders', 'lpVotes', 'morpho', 'oracle', 'ousd', 'oxmr', 'pairs', 'psm', 'recoveryDelay', 'router', 'timelock',
        'timelockGuardian', 'tokens', 'weth',
      ],
    );
    // the lending phase has not run either
    expect([raw.morpho, raw.lendIrm, raw.lendRouter, raw.lendLens, raw.lendMarkets]).toEqual([null, null, null, null, null]);
    expect(raw.timelockGuardian).toBe(ACCOUNTS[GUARDIAN]!.address);
    expect(raw.gov).toMatchObject({ quorumFloor: '0', proposalThreshold: '0', bootstrapUnits: '0', xmrPriceUsdE18: '0' });
    expect(Object.keys(raw.pairs as object).sort()).toEqual(['OXMR/DAI', 'OXMR/USDC', 'OXMR/USDT', 'OXMR/WBTC', 'OXMR/WETH']);
    expect(Object.keys(raw.tokens as object).sort()).toEqual(['DAI', 'USDC', 'USDT', 'WBTC']);
    expect(parseDeployments(raw).chainId).toBe(31337);
    expect([raw.adminDelay, raw.recoveryDelay]).toEqual([600, 1200]);
    // the stablecoin phase has not run: those four are null, not missing
    expect([raw.ousd, raw.cdpEngine, raw.psm, raw.oracle]).toEqual([null, null, null, null]);
    expect(readFileSync(join(out.dir, 'deployments', '31337.json'), 'utf8')).not.toContain('\r');
  });

  it('writes config.json in the shape of SPEC 5.5 and the validator accepts it', () => {
    const text = readFileSync(join(out.dir, 'config.json'), 'utf8');
    const cfg = parseWebConfig(JSON.parse(text));
    // startBlock: the deployment's first block (a fresh chain: 0); no logChunk unless WEB_LOG_CHUNK is set
    expect(cfg.chain).toEqual({ id: 31337, name: 'Local devnet', rpcUrl: 'http://127.0.0.1:8565', explorerUrl: null, nativeSymbol: 'ETH', startBlock: 0 });
    expect(cfg.monero).toEqual({ network: 2, confirmations: 10 });
    expect(cfg.signerApis).toHaveLength(3);
    expect(cfg.devnet?.toolsUrl).toBe('http://localhost:7200');
    const by = Object.fromEntries(cfg.tokens.map((t) => [t.symbol, t]));
    expect(by.OXMR).toMatchObject({ decimals: 12, freezable: false, role: 'oxmr', name: 'Open Monero' });
    expect(by.USDT).toMatchObject({ decimals: 6, freezable: true, role: null });
    expect(by.USDC).toMatchObject({ decimals: 6, freezable: true, role: null });
    expect(by.DAI).toMatchObject({ decimals: 18, freezable: false, role: 'dai' });
    expect(by.WBTC).toMatchObject({ decimals: 8, freezable: false });
    expect(by.WETH).toMatchObject({ role: 'weth' });
    expect(cfg.contracts.ousd).toBeNull();
    expect(cfg.contracts.morpho).toBeNull();
    expect(cfg.contracts.timelockGuardian).toBe(ACCOUNTS[GUARDIAN]!.address);
    expect(cfg.pools).toEqual([]);
    expect(cfg.lend).toBeNull();
    expect(cfg.depositSwap).toEqual({ keeper: null });
    expect(text).not.toContain('\r');
  });

  it('every role is where it should be (independent reads)', async () => {
    const d = full(o.file);
    const deployer = ACCOUNTS[0]!.address;
    const treasury = ACCOUNTS[4]!.address;
    expect(await view<Address>(d.factory, factoryAbi as Abi, 'pairCreator')).toBe(d.timelock);
    expect(await view<Address>(d.factory, factoryAbi as Abi, 'feeToSetter')).toBe(treasury);
    expect(await view<Address>(d.factory, factoryAbi as Abi, 'feeTo')).toBe(treasury);
    expect(await view<Address>(d.lpVotes, lpVotesAbi as Abi, 'owner')).toBe(d.timelock);
    expect(await view<Address>(d.lpVotes, lpVotesAbi as Abi, 'pendingOwner')).toBe(zeroAddress);
    expect(await view<Address>(d.governor, poolGovernorAbi as Abi, 'timelock')).toBe(d.timelock);
    expect(await view<Address>(d.governor, poolGovernorAbi as Abi, 'token')).toBe(d.lpVotes);
    expect(await view<Address>(d.oxmr, oxmrAbi as Abi, 'bridge')).toBe(d.bridge);
    expect(await view<Address>(d.bridge, xmrBridgeAbi as Abi, 'oxmr')).toBe(d.oxmr);
    expect(await view<Address>(d.router, routerAbi as Abi, 'factory')).toBe(d.factory);
    const tl = timelockAbi as Abi;
    for (const role of ['PROPOSER_ROLE', 'CANCELLER_ROLE', 'EXECUTOR_ROLE', 'DEFAULT_ADMIN_ROLE']) {
      const h = await view<`0x${string}`>(d.timelock, tl, role);
      expect(await view<boolean>(d.timelock, tl, 'hasRole', [h, deployer]), `deployer holds ${role}`).toBe(false);
    }
    const prop = await view<`0x${string}`>(d.timelock, tl, 'PROPOSER_ROLE');
    expect(await view<boolean>(d.timelock, tl, 'hasRole', [prop, d.governor])).toBe(true);
    // the guardian can cancel and nothing else
    const guardian = ACCOUNTS[GUARDIAN]!.address;
    const canc = await view<`0x${string}`>(d.timelock, tl, 'CANCELLER_ROLE');
    expect(await view<boolean>(d.timelock, tl, 'hasRole', [canc, guardian])).toBe(true);
    for (const role of ['PROPOSER_ROLE', 'EXECUTOR_ROLE', 'DEFAULT_ADMIN_ROLE']) {
      const h = await view<`0x${string}`>(d.timelock, tl, role);
      expect(await view<boolean>(d.timelock, tl, 'hasRole', [h, guardian]), `guardian holds ${role}`).toBe(false);
    }
    expect(await view<Address>(d.lpVotes, lpVotesAbi as Abi, 'factory')).toBe(d.factory);
    // factory: the deployer can no longer create pairs, set fees or move the setter
    for (const [fn, args] of [['createPair', [d.weth, d.tokens.DAI]], ['setPairCreator', [deployer]], ['setFeeTo', [deployer]], ['setFeeToSetter', [deployer]]] as const) {
      await expect(tx(0, d.factory, factoryAbi as Abi, fn, args as unknown as unknown[]), fn).rejects.toThrow();
    }
    await expect(tx(0, d.lpVotes, lpVotesAbi as Abi, 'setPair', [d.pairs['OXMR/DAI'], 5n])).rejects.toThrow();
    await expect(tx(0, d.bridge, xmrBridgeAbi as Abi, 'pause')).rejects.toThrow(); // deployer is not a signer
  });

  it('the five launch pairs exist, are registered in LpVotes with their weight, and are empty (no seeded liquidity)', async () => {
    const d = full(o.file);
    for (const [key, pair] of Object.entries(d.pairs)) {
      expect(await view<bigint>(d.lpVotes, lpVotesAbi as Abi, 'weight', [pair]), key).toBe(10n ** 18n);
      const [r0, r1] = await view<readonly [bigint, bigint, number]>(pair, pairAbi as Abi, 'getReserves');
      expect([r0, r1]).toEqual([0n, 0n]);
    }
    expect(await view<bigint>(d.factory, factoryAbi as Abi, 'allPairsLength')).toBe(5n);
  });

  it('verify runs alone against the existing deployment', async () => {
    const env = baseEnv(out.dir, { DEPLOYER_KEY: undefined, DEPLOYER_ADDRESS: ACCOUNTS[0]!.address });
    const r = await runVerify(env, silent);
    expect(r.report.checks.filter((c) => !c.ok)).toEqual([]);
  });

  it('verify fails (non-zero) on every kind of mismatch', async () => {
    const verifyWith = async (extra: Record<string, string | undefined>) => {
      const env = baseEnv(out.dir, { DEPLOYER_KEY: undefined, DEPLOYER_ADDRESS: ACCOUNTS[0]!.address, ...extra });
      return (await runVerify(env, silent)).report;
    };
    const names = (r: { checks: { ok: boolean; name: string }[] }) => r.checks.filter((c) => !c.ok).map((c) => c.name).join(' | ');
    expect(names(await verifyWith({ THRESHOLD: '3' }))).toContain('threshold');
    expect(names(await verifyWith({ SIGNERS: [1, 2, 4].map((i) => ACCOUNTS[i]!.address).join(',') }))).toContain('signers');
    expect(names(await verifyWith({ MONERO_NETWORK: '1' }))).toContain('moneroNetwork');
    expect(names(await verifyWith({ ADMIN_DELAY: '601' }))).toContain('adminDelay');
    expect(names(await verifyWith({ RECOVERY_DELAY: '1300' }))).toContain('recoveryDelay');
    expect(names(await verifyWith({ LIMIT_MIN_DEPOSIT: '5' }))).toContain('limits');
    expect(names(await verifyWith({ TREASURY: ACCOUNTS[5]!.address }))).toContain('feeToSetter');
    expect(names(await verifyWith({ FEE_SWITCH: 'off' }))).toContain('feeTo');
    expect(names(await verifyWith({ GOV_VOTING_PERIOD: '301' }))).toContain('votingPeriod');
    expect(names(await verifyWith({ VOTE_WEIGHTS: '1,1,1,1,1' }))).toContain('weight');
    expect(names(await verifyWith({ GOV_GUARDIAN: ACCOUNTS[7]!.address }))).toContain('timelockGuardian');
    expect(names(await verifyWith({ GOV_QUORUM_FLOOR_UNITS: '5' }))).toContain('quorumFloor');
    expect(names(await verifyWith({ GOV_PROPOSAL_THRESHOLD: '5' }))).toContain('proposalThreshold');
    expect(names(await verifyWith({ DEPOSIT_SWAP_HEAD_START: '601' }))).toContain('headStart');
    expect(names(await verifyWith({ DEPOSIT_SWAP_KEEPER: ACCOUNTS[7]!.address }))).toContain('depositSwapKeeper');
    expect(names(await verifyWith({ VAULT_VIEW_PRIV: '0x0800000000000000000000000000000000000000000000000000000000000000' }))).toContain('vaultViewPriv');
    // a role holder that should not exist: pretend the governor is the deployer
    expect(names(await verifyWith({ DEPLOYER_ADDRESS: o.file.governor! }))).toContain('hasRole');
    // wrong address in the deployments file
    const cfg = loadConfig(baseEnv(out.dir, { DEPLOYER_KEY: undefined, DEPLOYER_ADDRESS: ACCOUNTS[0]!.address }), 'verify');
    const ctx = await connect(cfg, silent);
    const swapped = await verifyDeployment(ctx, { ...o.file, router: o.file.limitOrders! });
    // a guardian recorded in the file that holds no role, and one that holds more than the canceller role
    const noGuardian = await verifyDeployment(ctx, { ...o.file, timelockGuardian: ACCOUNTS[7]!.address });
    expect(names(noGuardian)).toContain('CANCELLER_ROLE');
    const governorAsGuardian = await verifyDeployment(ctx, { ...o.file, timelockGuardian: o.file.governor });
    expect(names(governorAsGuardian)).toContain('PROPOSER_ROLE guardian');
    expect(swapped.ok).toBe(false);
    expect(names(swapped)).toContain('bytecode router');
    const nonexistent = await verifyDeployment(ctx, { ...o.file, bridge: ACCOUNTS[7]!.address });
    expect(nonexistent.ok).toBe(false);
  });

  it('the command line: exit 0 on a clean verify, 1 on a mismatch, 2 on a configuration error', () => {
    const run = (extra: Record<string, string | undefined>) => {
      const env = Object.fromEntries(Object.entries(baseEnv(out.dir, { DEPLOYER_KEY: undefined, DEPLOYER_ADDRESS: ACCOUNTS[0]!.address, ...extra })).filter(([, v]) => v !== undefined)) as Record<string, string>;
      return spawnSync(process.execPath, ['src/cli.ts', 'verify'], { env: { PATH: process.env.PATH ?? '', ...env }, encoding: 'utf8' });
    };
    expect(run({}).status).toBe(0);
    const bad = run({ THRESHOLD: '3' });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('MISMATCH bridge threshold');
    const cfgErr = run({ SIGNERS: undefined });
    expect(cfgErr.status).toBe(2);
    expect(cfgErr.stderr).toContain('SIGNERS: is required');
    expect(spawnSync(process.execPath, ['src/cli.ts', 'nonsense'], { encoding: 'utf8' }).status).toBe(64);
  });

  it('the deployer key can come from a file instead of the environment', () => {
    const f = join(out.dir, 'key.local');
    writeFileSync(f, `0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
`);
    const cfg = loadConfig(baseEnv(out.dir, { DEPLOYER_KEY: undefined, DEPLOYER_KEY_FILE: f }), 'deploy');
    expect(cfg.deployer).toBe(ACCOUNTS[0]!.address);
    expect(() => loadConfig(baseEnv(out.dir, { DEPLOYER_KEY_FILE: f }), 'deploy')).toThrow(/use one/);
  });

  it('verify notices a change made after the deployment (treasury changes the fee recipient)', async () => {
    const d = full(o.file);
    await tx(4, d.factory, factoryAbi as Abi, 'setFeeTo', [zeroAddress]);
    const env = baseEnv(out.dir, { DEPLOYER_KEY: undefined, DEPLOYER_ADDRESS: ACCOUNTS[0]!.address });
    const r = (await runVerify(env, silent)).report;
    expect(r.ok).toBe(false);
    expect(r.checks.filter((c) => !c.ok).map((c) => c.name)).toEqual(['factory feeTo']);
    await tx(4, d.factory, factoryAbi as Abi, 'setFeeTo', [ACCOUNTS[4]!.address]);
    expect((await runVerify(env, silent)).report.ok).toBe(true);
  });

  it('with existing token addresses in the environment, no mock token is deployed and nothing is seeded (DP-08)', async () => {
    const d = full(o.file);
    const second = tmpOut();
    try {
      const nonceBefore = await pub.getTransactionCount({ address: ACCOUNTS[0]!.address });
      const env = baseEnv(second.dir, {
        DEPLOY_TEST_TOKENS: '0',
        TOKEN_WBTC: d.tokens.WBTC,
        TOKEN_USDT: d.tokens.USDT,
        TOKEN_USDC: d.tokens.USDC,
        TOKEN_DAI: d.tokens.DAI,
        TOKEN_WETH: d.weth,
        FEE_SWITCH: 'off',
      });
      const o2 = await runDeploy(env, silent);
      expect(o2.report.checks.filter((c) => !c.ok)).toEqual([]);
      expect(o2.file.tokens).toEqual(d.tokens);
      expect(o2.file.weth).toBe(d.weth);
      expect(o2.file.factory).not.toBe(d.factory);
      // phase 1 only: 1 bridge + factory + router + 5 pairs + setFeeToSetter (feeTo untouched: switch off; pairCreator
      // stays with the deployer on the local chain) = 9 transactions
      const used = (await pub.getTransactionCount({ address: ACCOUNTS[0]!.address })) - nonceBefore;
      expect(used).toBe(1 + 1 + 1 + 5 + 1);
      expect([o2.file.limitOrders, o2.file.depositSwapper, o2.file.lpVotes, o2.file.governor, o2.file.timelock]).toEqual([null, null, null, null, null]);
      expect(await view<Address>(o2.file.factory, factoryAbi as Abi, 'feeTo')).toBe(zeroAddress);
      for (const pair of Object.values(o2.file.pairs)) expect((await view<readonly [bigint, bigint, number]>(pair, pairAbi as Abi, 'getReserves'))[0]).toBe(0n);
      expect(await view<number>(d.tokens.DAI, erc20Abi as Abi, 'decimals')).toBe(18);
    } finally {
      second.cleanup();
    }
  });
});
