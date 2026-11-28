// Read-back verification: re-reads every address, role, owner, parameter and immutable from the chain and compares it
// with what the configuration intended. Runs after a deployment and alone (`npm run verify`).
import { keccak256, zeroAddress, type Abi, type Address, type Hex } from 'viem';
import { erc20Abi } from '@xmrdex/abis';
import { artifactExists, loadArtifact, maskImmutables, stripMetadata, type ContractName } from './artifacts.ts';
import { read, type Ctx } from './chain.ts';
import { LEND_MARKET_KEYS, PAIR_KEYS, type PairKey } from '@xmrdex/abis';
import { EXPECTED_DECIMALS, LAUNCH_ORDER, LOCAL_CHAIN_ID, TOKEN_SYMBOLS } from './env.ts';
import { governancePairs } from './governance.ts';
import { marketId } from './lend.ts';
import { abiOf, type DeploymentFile } from './model.ts';

export interface Check {
  name: string;
  ok: boolean;
  expected: string;
  actual: string;
}

export interface VerifyReport {
  ok: boolean;
  checks: Check[];
  /** Facts worth telling the operator that are not failures (for example: the bridge is paused). */
  notes: string[];
}

function show(v: unknown): string {
  if (typeof v === 'string' && v.length > 100) return `${v.slice(0, 50)}...${v.slice(-20)} (${v.length} chars)`;
  if (typeof v === 'bigint') return v.toString();
  if (Array.isArray(v)) return `[${v.map(show).join(', ')}]`;
  return String(v);
}

function norm(v: unknown): unknown {
  if (typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v)) return v.toLowerCase();
  if (typeof v === 'string' && /^0x[0-9a-fA-F]*$/.test(v)) return v.toLowerCase();
  if (typeof v === 'number') return BigInt(v);
  if (Array.isArray(v)) return v.map(norm);
  return v;
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(norm(a), (_k, x) => (typeof x === 'bigint' ? x.toString() : x)) === JSON.stringify(norm(b), (_k, x) => (typeof x === 'bigint' ? x.toString() : x));
}

class Checker {
  readonly checks: Check[] = [];
  private readonly ctx: Ctx;
  constructor(ctx: Ctx) {
    this.ctx = ctx;
  }
  record(name: string, actual: unknown, expected: unknown): void {
    this.checks.push({ name, ok: same(actual, expected), expected: show(expected), actual: show(actual) });
  }
  fail(name: string, why: string): void {
    this.checks.push({ name, ok: false, expected: 'readable', actual: why });
  }
  /** Reads `fn` on `address` and compares it with `expected`. A failing read is a failed check. */
  async eq(name: string, address: Address, abi: Abi, fn: string, expected: unknown, args: readonly unknown[] = []): Promise<void> {
    try {
      this.record(name, await read<unknown>(this.ctx, address, abi, fn, args), expected);
    } catch (e) {
      this.fail(name, `read failed: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`);
    }
  }
  async safe(name: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (e) {
      this.fail(name, `failed: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`);
    }
  }
}

function sortedLower(a: readonly string[]): string[] {
  return [...a].map((x) => x.toLowerCase()).sort();
}

export interface VerifyOptions {
  /** First block for the role-history scan of the timelock. Default: the deployment's `deployBlock`, else 0. */
  fromBlock?: bigint;
  /**
   * true right after phase 1 only: a bridge that was just deployed must not be paused. Later phases and `verify` read
   * back a bridge that may be running; a pause is a normal state there (a signer's solvency or veto alarm, or an
   * operator), so it is reported as a note and is not a failure.
   */
  requireUnpaused?: boolean;
}

/** The note for a paused bridge in a later phase or in `verify`. */
export function pausedNote(pauseCount: bigint | null): string {
  return (
    `the bridge is PAUSED${pauseCount === null ? '' : ` (pause number ${pauseCount})`}. This read-back does not count that as a ` +
    'failure: a pause is a normal state of a running bridge (a signer paused it on a solvency or veto alarm, or an operator ' +
    'did). The contracts of this phase were checked as usual. Deposits and withdrawals stay stopped until the signers ' +
    'unpause it with a proposal (signer/RUNBOOK.md, section 7); later deployment phases can run meanwhile.'
  );
}

/** Blocks per `eth_getLogs` of the role-history scan. Public RPCs refuse wide ranges; see `chunkedEvents`. */
export const LOG_CHUNK = 2000n;

/** A provider's refusal of a log query because of its size ("range too large", "more than 10000 results"...). */
export function isRangeError(e: unknown): boolean {
  const details = e instanceof Error ? (e as { details?: unknown }).details : undefined;
  const text = e instanceof Error ? `${e.message} ${typeof details === 'string' ? details : ''}` : String(e);
  return /range|too large|too many|too much|exceed|limit|more than|10000|query returned/i.test(text);
}

/**
 * Every event of one kind from `fromBlock` to the latest block, read in windows of `chunk` blocks. When the provider
 * refuses a window as too large, that window is read again in halves, down to one block.
 */
export async function chunkedEvents<T>(fetch: (from: bigint, to: bigint) => Promise<T[]>, fromBlock: bigint, toBlock: bigint, chunk = LOG_CHUNK): Promise<T[]> {
  const out: T[] = [];
  let size = chunk;
  for (let from = fromBlock; from <= toBlock; ) {
    const to = from + size - 1n < toBlock ? from + size - 1n : toBlock;
    try {
      out.push(...(await fetch(from, to)));
      from = to + 1n;
    } catch (e) {
      if (!isRangeError(e) || size === 1n) throw e;
      size = size / 2n > 0n ? size / 2n : 1n;
    }
  }
  return out;
}

export async function verifyDeployment(ctx: Ctx, d: DeploymentFile, opts: VerifyOptions = {}): Promise<VerifyReport> {
  const { cfg } = ctx;
  const c = new Checker(ctx);
  const notes: string[] = [];
  const deployer = cfg.deployer;
  const timelock = d.timelock;
  const treasury = cfg.treasury;
  const governanceLive = d.governor !== null && d.lpVotes !== null && d.timelock !== null;

  c.record('chain id', ctx.chainId, d.chainId);

  // 1. Code at every address; creation-code identity for the contracts we deployed from artifacts.
  const codeChecks: [string, Address, ContractName | null][] = [
    ['bridge', d.bridge, 'XmrBridge'],
    ['oxmr', d.oxmr, 'OXMR'],
    ['factory', d.factory, 'UniswapV2Factory'],
    ['router', d.router, 'UniswapV2Router02'],
    ['weth', d.weth, cfg.deployTestTokens ? 'WETH9' : null],
    ['token WBTC', d.tokens.WBTC, cfg.deployTestTokens ? 'MockWBTC' : null],
    ['token USDT', d.tokens.USDT, cfg.deployTestTokens ? 'MockUSDT' : null],
    ['token USDC', d.tokens.USDC, cfg.deployTestTokens ? 'MockUSDC' : null],
    ['token DAI', d.tokens.DAI, cfg.deployTestTokens ? 'MockDAI' : null],
  ];
  for (const [k, a] of Object.entries(d.pairs)) codeChecks.push([`pair ${k}`, a, 'UniswapV2Pair']);
  if (d.limitOrders !== null) codeChecks.push(['limitOrders', d.limitOrders, 'LimitOrders']);
  if (d.depositSwapper !== null) codeChecks.push(['depositSwapper', d.depositSwapper, 'DepositSwapper']);
  if (d.lpVotes !== null) codeChecks.push(['lpVotes', d.lpVotes, 'LpVotes']);
  if (d.governor !== null) codeChecks.push(['governor', d.governor, 'PoolGovernor']);
  if (d.timelock !== null) codeChecks.push(['timelock', d.timelock, 'TimelockController']);
  if (d.morpho !== null) codeChecks.push(['morpho', d.morpho, 'Morpho']);
  if (d.lendIrm !== null) codeChecks.push(['lendIrm', d.lendIrm, 'KinkIrm']);
  if (d.lendRouter !== null) codeChecks.push(['lendRouter', d.lendRouter, 'LendRouter']);
  if (d.lendLens !== null) codeChecks.push(['lendLens', d.lendLens, 'LendLens']);
  for (const [k, m] of Object.entries(d.lendMarkets ?? {})) codeChecks.push([`lend oracle ${k}`, m.oracle, 'OracleAdapter']);
  if (d.ousd !== null) codeChecks.push(['ousd', d.ousd, 'OUSD']);
  if (d.cdpEngine !== null) codeChecks.push(['cdpEngine', d.cdpEngine, 'CdpEngine']);
  if (d.psm !== null) codeChecks.push(['psm', d.psm, 'PegStabilityModule']);
  for (const [label, address, art] of codeChecks) {
    await c.safe(`code ${label}`, async () => {
      const code = await ctx.pub.getCode({ address });
      if (code === undefined || code === '0x') return c.fail(`code ${label}`, `no contract at ${address}`);
      if (art === null || !artifactExists(cfg.contractsDir, art)) {
        c.record(`code ${label}`, 'present', 'present');
        return;
      }
      const a = loadArtifact(cfg.contractsDir, art);
      c.record(
        `bytecode ${label} equals ${art} artifact (without metadata hash)`,
        stripMetadata(maskImmutables(code as Hex, a.immutableRanges)),
        stripMetadata(maskImmutables(a.deployedBytecode, a.immutableRanges)),
      );
    });
  }
  if (d.oracle !== null) {
    await c.safe('code oracle', async () => {
      const code = await ctx.pub.getCode({ address: d.oracle! });
      c.record('code oracle', code !== undefined && code !== '0x' ? 'present' : 'missing', 'present');
    });
  }

  // 2. Tokens.
  for (const s of TOKEN_SYMBOLS) {
    const addr = s === 'WETH' ? d.weth : d.tokens[s];
    if (!cfg.deployTestTokens && cfg.tokens[s] !== undefined) c.record(`token ${s} address`, addr, cfg.tokens[s]);
    await c.eq(`token ${s} decimals`, addr, erc20Abi as Abi, 'decimals', EXPECTED_DECIMALS[s]);
  }
  await c.eq('oxmr decimals', d.oxmr, abiOf('OXMR'), 'decimals', 12);
  await c.eq('oxmr symbol', d.oxmr, abiOf('OXMR'), 'symbol', 'OXMR');
  await c.eq('oxmr bridge', d.oxmr, abiOf('OXMR'), 'bridge', d.bridge);

  // 3. Bridge.
  const bAbi = abiOf('XmrBridge');
  await c.eq('bridge oxmr', d.bridge, bAbi, 'oxmr', d.oxmr);
  await c.safe('bridge signers', async () => {
    const s = await read<readonly Address[]>(ctx, d.bridge, bAbi, 'getSigners');
    c.record('bridge signers (as a set)', sortedLower(s), sortedLower(cfg.signers));
  });
  await c.eq('bridge threshold', d.bridge, bAbi, 'threshold', cfg.threshold);
  await c.eq('bridge epoch', d.bridge, bAbi, 'epoch', 1n);
  await c.eq('bridge moneroNetwork', d.bridge, bAbi, 'moneroNetwork', cfg.moneroNetwork);
  await c.eq('bridge vaultSpendPub', d.bridge, bAbi, 'vaultSpendPub', cfg.vaultSpendPub);
  if (cfg.vaultViewPriv !== null) await c.eq('bridge vaultViewPriv', d.bridge, bAbi, 'vaultViewPriv', cfg.vaultViewPriv);
  const l = cfg.limits;
  await c.eq('bridge limits', d.bridge, bAbi, 'limits', [l.supplyCap, l.mintWindowCap, l.mintWindow, l.instantMintMax, l.largeMintDelay, l.minDeposit, l.minWithdrawal]);
  await c.eq('bridge adminDelay', d.bridge, bAbi, 'adminDelay', cfg.adminDelay);
  await c.eq('bridge recoveryDelay', d.bridge, bAbi, 'recoveryDelay', cfg.recoveryDelay);
  if (d.adminDelay !== undefined) c.record('deployments adminDelay', BigInt(d.adminDelay), cfg.adminDelay);
  if (d.recoveryDelay !== undefined) c.record('deployments recoveryDelay', BigInt(d.recoveryDelay), cfg.recoveryDelay);
  if (opts.requireUnpaused === true) await c.eq('bridge paused', d.bridge, bAbi, 'paused', false);
  else {
    await c.safe('bridge paused', async () => {
      if (!(await read<boolean>(ctx, d.bridge, bAbi, 'paused'))) return;
      const count = await read<bigint>(ctx, d.bridge, bAbi, 'pauseCount').catch(() => null);
      notes.push(pausedNote(count));
    });
  }
  await c.eq('bridge pendingRecoveryId', d.bridge, bAbi, 'pendingRecoveryId', 0n);
  for (const s of cfg.signers) await c.eq(`bridge isSigner ${s}`, d.bridge, bAbi, 'isSigner', true, [s]);
  await c.eq('bridge isSigner(deployer)', d.bridge, bAbi, 'isSigner', false, [deployer]);

  // 4. Factory, router, pairs.
  const fAbi = abiOf('UniswapV2Factory');
  if (governanceLive) {
    await c.eq('factory pairCreator == timelock', d.factory, fAbi, 'pairCreator', timelock);
  } else {
    // No governance yet: the right is with the address named for phase 1 (PAIR_CREATOR; on the local chain the
    // deployer, which keeps it until "deploy-governance").
    const expected = cfg.pairCreator ?? (ctx.chainId === LOCAL_CHAIN_ID ? deployer : null);
    if (expected === null) c.fail('factory pairCreator', 'PAIR_CREATOR is not configured, so the intended holder is unknown');
    else await c.eq('factory pairCreator == PAIR_CREATOR (no governance deployed)', d.factory, fAbi, 'pairCreator', expected);
  }
  await c.eq('factory feeToSetter == treasury', d.factory, fAbi, 'feeToSetter', treasury);
  await c.eq('factory feeTo', d.factory, fAbi, 'feeTo', cfg.feeSwitch ? treasury : zeroAddress);
  await c.safe('factory allPairsLength', async () => {
    const n = await read<bigint>(ctx, d.factory, fAbi, 'allPairsLength');
    c.checks.push({ name: 'factory has at least the 5 launch pairs', ok: n >= 5n, expected: '>= 5', actual: n.toString() });
  });
  if (d.pairs['OUSD/DAI'] !== undefined && d.ousd !== null) {
    await c.eq('factory getPair OUSD/DAI', d.factory, fAbi, 'getPair', d.pairs['OUSD/DAI'], [d.ousd, d.tokens.DAI]);
    await c.eq('pair OUSD/DAI factory', d.pairs['OUSD/DAI'], abiOf('UniswapV2Pair'), 'factory', d.factory);
  }
  await c.eq('router factory', d.router, abiOf('UniswapV2Router02'), 'factory', d.factory);
  await c.eq('router WETH', d.router, abiOf('UniswapV2Router02'), 'WETH', d.weth);
  const pAbi = abiOf('UniswapV2Pair');
  for (const sym of LAUNCH_ORDER) {
    const key = `OXMR/${sym}` as (typeof PAIR_KEYS)[number];
    const other = sym === 'WETH' ? d.weth : d.tokens[sym as 'WBTC' | 'USDT' | 'USDC' | 'DAI'];
    await c.eq(`factory getPair ${key}`, d.factory, fAbi, 'getPair', d.pairs[key], [d.oxmr, other]);
    await c.eq(`pair ${key} factory`, d.pairs[key], pAbi, 'factory', d.factory);
    await c.safe(`pair ${key} tokens`, async () => {
      const t0 = await read<Address>(ctx, d.pairs[key], pAbi, 'token0');
      const t1 = await read<Address>(ctx, d.pairs[key], pAbi, 'token1');
      c.record(`pair ${key} tokens`, sortedLower([t0, t1]), sortedLower([d.oxmr, other]));
    });
  }
  // The router computes pair addresses itself from a constant (the pair init-code hash): it must match the pair code.
  if (artifactExists(cfg.contractsDir, 'UniswapV2Pair')) {
    await c.safe('router init-code hash', async () => {
      const hash = keccak256(loadArtifact(cfg.contractsDir, 'UniswapV2Pair').bytecode).slice(2).toLowerCase();
      const code = ((await ctx.pub.getCode({ address: d.router })) ?? '0x').toLowerCase();
      c.checks.push({ name: 'router embeds the pair init-code hash', ok: code.includes(hash), expected: `code contains ${hash.slice(0, 10)}...`, actual: code.includes(hash) ? 'yes' : 'no' });
    });
  }

  // 5. Periphery (when deployed).
  if (d.limitOrders !== null) {
    const lo = abiOf('LimitOrders');
    await c.eq('limitOrders router', d.limitOrders, lo, 'router', d.router);
    await c.eq('limitOrders factory', d.limitOrders, lo, 'factory', d.factory);
  }
  if (d.depositSwapper !== null) {
    const ds = abiOf('DepositSwapper');
    await c.eq('depositSwapper bridge', d.depositSwapper, ds, 'bridge', d.bridge);
    await c.eq('depositSwapper router', d.depositSwapper, ds, 'router', d.router);
    await c.eq('depositSwapper oxmr', d.depositSwapper, ds, 'oxmr', d.oxmr);
    await c.eq('depositSwapper weth', d.depositSwapper, ds, 'weth', d.weth);
    await c.eq('depositSwapper headStart', d.depositSwapper, ds, 'headStart', BigInt(cfg.depositSwap.headStart));
    c.record('deployments depositSwapKeeper', d.depositSwapKeeper, cfg.depositSwap.keeper);
  }

  // 6. Governance (when deployed). The weights, the quorum floor and the proposal threshold were computed from the
  //    pools at deployment and recorded in the deployments file: the chain must still hold exactly those numbers.
  const tl = abiOf('TimelockController');
  if (governanceLive && d.lpVotes !== null && d.governor !== null && d.timelock !== null) {
    const lv = abiOf('LpVotes');
    await c.eq('lpVotes owner == timelock', d.lpVotes, lv, 'owner', timelock);
    await c.eq('lpVotes pendingOwner', d.lpVotes, lv, 'pendingOwner', zeroAddress);
    await c.eq('lpVotes factory', d.lpVotes, lv, 'factory', d.factory);
    if (d.gov === null) c.fail('deployments gov', 'the governance numbers are missing from the deployments file');
    const recorded = d.gov?.weights ?? {};
    const expectedPairs = governancePairs(d).filter((p) => recorded[p.key] !== undefined);
    c.checks.push({ name: 'every launch pair has a recorded vote weight', ok: LAUNCH_ORDER.every((s) => recorded[`OXMR/${s}` as PairKey] !== undefined), expected: 'all five', actual: Object.keys(recorded).join(', ') });
    for (const [i, p] of expectedPairs.entries()) {
      await c.eq(`lpVotes weight ${p.key} == recorded`, d.lpVotes, lv, 'weight', BigInt(recorded[p.key]!), [p.address]);
      // explicit weights in the configuration must be the ones on chain
      if (cfg.voteWeights !== 'auto' && cfg.voteWeights[i] !== undefined) c.record(`lpVotes weight ${p.key} == VOTE_WEIGHTS`, BigInt(recorded[p.key]!), cfg.voteWeights[i]);
    }
    const gv = abiOf('PoolGovernor');
    await c.eq('governor token == lpVotes', d.governor, gv, 'token', d.lpVotes);
    await c.eq('governor timelock', d.governor, gv, 'timelock', timelock);
    await c.eq('governor votingDelay', d.governor, gv, 'votingDelay', BigInt(cfg.gov.votingDelay));
    await c.eq('governor votingPeriod', d.governor, gv, 'votingPeriod', BigInt(cfg.gov.votingPeriod));
    await c.eq('governor quorumNumerator', d.governor, gv, 'quorumNumerator', BigInt(cfg.gov.quorumPercent), []);
    if (d.gov !== null) {
      await c.eq('governor proposalThreshold == recorded', d.governor, gv, 'proposalThreshold', BigInt(d.gov.proposalThreshold));
      await c.eq('governor quorumFloor == recorded', d.governor, gv, 'quorumFloor', BigInt(d.gov.quorumFloor), []);
      if (cfg.gov.proposalThresholdUnits !== null) c.record('governor proposalThreshold == GOV_PROPOSAL_THRESHOLD', BigInt(d.gov.proposalThreshold), cfg.gov.proposalThresholdUnits);
      if (cfg.gov.quorumFloorUnits !== null) c.record('governor quorumFloor == GOV_QUORUM_FLOOR_UNITS', BigInt(d.gov.quorumFloor), cfg.gov.quorumFloorUnits);
    }
    c.record('deployments timelockGuardian == GOV_GUARDIAN', d.timelockGuardian, cfg.gov.guardian);
  }
  if (d.timelock !== null) {
  const timelockAddress = d.timelock;
  await c.eq('timelock minDelay', timelockAddress, tl, 'getMinDelay', cfg.gov.timelockDelay);
  await c.safe('timelock roles', async () => {
    const role = (n: string) => read<Hex>(ctx, timelockAddress, tl, n);
    // Final layout: the governor proposes; the governor and the cancel-only guardian cancel; anyone executes; the
    // timelock administers itself. Before "deploy-governance" the timelock exists without proposer, and the
    // deployer is still its temporary admin (it can do nothing else until then).
    const cancellers: Address[] = d.governor === null ? [] : [d.governor, ...(d.timelockGuardian !== null ? [d.timelockGuardian] : [])];
    const roles: [string, Hex, Address[]][] = [
      ['PROPOSER_ROLE', await role('PROPOSER_ROLE'), d.governor === null ? [] : [d.governor]],
      ['CANCELLER_ROLE', await role('CANCELLER_ROLE'), cancellers],
      ['EXECUTOR_ROLE', await role('EXECUTOR_ROLE'), [zeroAddress]],
      ['DEFAULT_ADMIN_ROLE', await role('DEFAULT_ADMIN_ROLE'), d.governor === null ? [timelockAddress, deployer] : [timelockAddress]],
    ];
    // Role history: every grant and revoke since the timelock exists.
    const from = opts.fromBlock ?? BigInt(d.deployBlock ?? 0);
    const latest = await ctx.pub.getBlockNumber({ cacheTime: 0 });
    const scan = (eventName: 'RoleGranted' | 'RoleRevoked') =>
      chunkedEvents((fromBlock, toBlock) => ctx.pub.getContractEvents({ address: timelockAddress, abi: tl, eventName, fromBlock, toBlock }), from, latest);
    const granted = await scan('RoleGranted');
    const revoked = await scan('RoleRevoked');
    const events = [...granted.map((e) => ({ e, add: true })), ...revoked.map((e) => ({ e, add: false }))].sort(
      (a, b) => Number(a.e.blockNumber! - b.e.blockNumber!) || a.e.logIndex! - b.e.logIndex!,
    );
    const holders = new Map<string, Set<string>>();
    for (const { e, add } of events) {
      const args = e.args as { role: Hex; account: Address };
      const set = holders.get(args.role) ?? new Set<string>();
      if (add) set.add(args.account.toLowerCase());
      else set.delete(args.account.toLowerCase());
      holders.set(args.role, set);
    }
    for (const [label, hash, expected] of roles) {
      c.record(`timelock ${label} holders (from history)`, sortedLower([...(holders.get(hash) ?? [])]), sortedLower(expected));
      for (const who of expected) await c.eq(`timelock hasRole ${label} ${who}`, timelockAddress, tl, 'hasRole', true, [hash, who]);
      // The deployer holds no role, with one exception: before "deploy-governance" it is still the temporary admin.
      if (!(d.governor === null && label === 'DEFAULT_ADMIN_ROLE')) await c.eq(`timelock hasRole ${label} deployer`, timelockAddress, tl, 'hasRole', false, [hash, deployer]);
    }
    // The guardian is cancel-only: it holds no other role.
    if (d.timelockGuardian !== null) {
      for (const [label, hash] of roles) {
        if (label === 'CANCELLER_ROLE') continue;
        await c.eq(`timelock hasRole ${label} guardian`, timelockAddress, tl, 'hasRole', false, [hash, d.timelockGuardian]);
      }
    }
    const known = new Set(roles.map((r) => r[1].toLowerCase()));
    const unknown = [...holders.entries()].filter(([h, s]) => !known.has(h.toLowerCase()) && s.size > 0);
    c.checks.push({ name: 'timelock has no other role holders', ok: unknown.length === 0, expected: 'none', actual: unknown.length === 0 ? 'none' : show(unknown.map(([h]) => h)) });
  });
  }

  // 7. Stablecoin (only when that phase has run).
  if (d.ousd !== null && d.cdpEngine !== null && d.psm !== null && d.oracle !== null && timelock !== null) {
    const xu = abiOf('OUSD');
    await c.safe('ousd minters', async () => {
      const m = await read<readonly Address[]>(ctx, d.ousd!, xu, 'minters');
      c.record('ousd minters == engine + psm', sortedLower(m), sortedLower([d.cdpEngine!, d.psm!]));
    });
    for (const who of [deployer, timelock, treasury, cfg.guardian]) {
      await c.eq(`ousd isMinter ${who}`, d.ousd, xu, 'isMinter', false, [who]);
    }
    await c.eq('ousd decimals', d.ousd, xu, 'decimals', 18);
    const ce = abiOf('CdpEngine');
    await c.eq('engine ousd', d.cdpEngine, ce, 'ousd', d.ousd);
    await c.eq('engine collateral == oxmr', d.cdpEngine, ce, 'collateralToken', d.oxmr);
    await c.eq('engine pair == OXMR/DAI', d.cdpEngine, ce, 'pair', d.pairs['OXMR/DAI']);
    await c.eq('engine oracle', d.cdpEngine, ce, 'oracle', d.oracle);
    await c.eq('engine owner == timelock', d.cdpEngine, ce, 'owner', timelock);
    await c.eq('engine pendingOwner', d.cdpEngine, ce, 'pendingOwner', zeroAddress);
    await c.eq('engine guardian', d.cdpEngine, ce, 'guardian', cfg.guardian);
    await c.eq('engine treasury', d.cdpEngine, ce, 'treasury', treasury);
    await c.eq('engine hardDebtCeiling', d.cdpEngine, ce, 'hardDebtCeiling', cfg.stable.hardCeilingWhole * 10n ** 18n);
    await c.eq('engine borrowingPaused', d.cdpEngine, ce, 'borrowingPaused', false);
    for (const [getter, def] of [
      ['borrowRatioBps', 'DEFAULT_BORROW_RATIO_BPS'],
      ['liquidationRatioBps', 'DEFAULT_LIQUIDATION_RATIO_BPS'],
      ['liquidationBonusBps', 'DEFAULT_BONUS_BPS'],
      ['closeFactorBps', 'DEFAULT_CLOSE_FACTOR_BPS'],
      ['borrowRatePerSecond', 'DEFAULT_BORROW_RATE_PER_SECOND'],
      ['minDebt', 'DEFAULT_MIN_DEBT'],
      ['ceilingBps', 'DEFAULT_CEILING_BPS'],
    ] as const) {
      await c.safe(`engine ${getter}`, async () => {
        const dv = await read<bigint>(ctx, d.cdpEngine!, ce, def);
        await c.eq(`engine ${getter} == default`, d.cdpEngine!, ce, getter, dv);
      });
    }
    // Interest and the lending-market reading of the two ratios: 3% a year, loan to value 50%, threshold 66.67%.
    await c.eq('engine borrowRatePerYear == 3%', d.cdpEngine, ce, 'borrowRatePerYear', 3n * 10n ** 16n);
    await c.eq('engine maxLtvBps', d.cdpEngine, ce, 'maxLtvBps', 5000n);
    await c.eq('engine liquidationThresholdBps', d.cdpEngine, ce, 'liquidationThresholdBps', 6667n);
    const ps = abiOf('PegStabilityModule');
    await c.eq('psm ousd', d.psm, ps, 'ousd', d.ousd);
    await c.eq('psm dai', d.psm, ps, 'dai', d.tokens.DAI);
    await c.eq('psm treasury', d.psm, ps, 'treasury', treasury);
    await c.eq('psm owner == timelock', d.psm, ps, 'owner', timelock);
    await c.eq('psm pendingOwner', d.psm, ps, 'pendingOwner', zeroAddress);
    await c.eq('psm feeBps', d.psm, ps, 'feeBps', cfg.stable.psmFeeBps);
    await c.safe('psm daiCap', async () => {
      const dec = await read<number>(ctx, d.tokens.DAI, erc20Abi as Abi, 'decimals');
      await c.eq('psm daiCap', d.psm!, ps, 'daiCap', cfg.stable.psmCapWhole * 10n ** BigInt(dec));
    });
    // Oracle: router (primary + TWAP fallback) or the TWAP itself.
    const s = cfg.stable;
    let twap = d.oracle;
    if (s.chainlinkFeed !== null) {
      const or = abiOf('OracleRouter');
      twap = await read<Address>(ctx, d.oracle, or, 'fallbackOracle');
      await c.eq('oracleRouter maxDeviationBps', d.oracle, or, 'maxDeviationBps', s.maxDeviationBps);
      await c.safe('oracleRouter primary', async () => {
        const primary = await read<Address>(ctx, d.oracle!, or, 'primary');
        const co = abiOf('ChainlinkOracle');
        await c.eq('chainlinkOracle feed', primary, co, 'feed', s.chainlinkFeed);
        await c.eq('chainlinkOracle maxStaleness', primary, co, 'maxStaleness', s.chainlinkMaxStaleness);
        await c.eq('chainlinkOracle sequencerUptimeFeed', primary, co, 'sequencerUptimeFeed', s.sequencerFeed ?? zeroAddress);
        await c.eq('chainlinkOracle sequencerGracePeriod', primary, co, 'sequencerGracePeriod', s.sequencerFeed === null ? 0n : s.sequencerGrace);
      });
    }
    const to = abiOf('TwapOracle');
    await c.eq('twap pair', twap, to, 'pair', d.pairs['OXMR/DAI']);
    await c.eq('twap baseToken == oxmr', twap, to, 'baseToken', d.oxmr);
    await c.eq('twap period', twap, to, 'period', s.twapPeriod);
    await c.eq('twap maxMoveBps', twap, to, 'maxMoveBps', s.twapMaxMoveBps);
    await c.eq('twap maxAge', twap, to, 'maxAge', s.twapMaxAge);
  }

  // 8. Lending market (only when that phase has run).
  if (d.morpho !== null && d.lendIrm !== null && d.lendRouter !== null && d.lendLens !== null && d.lendMarkets !== null && d.oracle !== null) {
    const mo = abiOf('Morpho');
    const l = cfg.lend;
    await c.eq('morpho owner == timelock', d.morpho, mo, 'owner', timelock);
    await c.eq('morpho feeRecipient (none)', d.morpho, mo, 'feeRecipient', zeroAddress);
    await c.eq('morpho isIrmEnabled(lendIrm)', d.morpho, mo, 'isIrmEnabled', true, [d.lendIrm]);
    await c.eq('morpho isLltvEnabled', d.morpho, mo, 'isLltvEnabled', true, [l.lltv]);
    const ir = abiOf('KinkIrm');
    await c.eq('lendIrm kink', d.lendIrm, ir, 'kink', l.kink);
    // the model stores per-second rates: compare the yearly figures it was built from
    await c.safe('lendIrm rates', async () => {
      const year = await read<bigint>(ctx, d.lendIrm!, ir, 'SECONDS_PER_YEAR');
      await c.eq('lendIrm baseRate', d.lendIrm!, ir, 'baseRate', l.baseRatePerYear / year);
      await c.eq('lendIrm rateAtKink', d.lendIrm!, ir, 'rateAtKink', l.rateAtKinkPerYear / year);
      await c.eq('lendIrm rateAtFull', d.lendIrm!, ir, 'rateAtFull', l.rateAtFullPerYear / year);
    });
    await c.eq('lendRouter morpho', d.lendRouter, abiOf('LendRouter'), 'morpho', d.morpho);
    await c.eq('lendRouter borrowLtv', d.lendRouter, abiOf('LendRouter'), 'borrowLtv', l.borrowLtv);
    await c.eq('lendLens morpho', d.lendLens, abiOf('LendLens'), 'morpho', d.morpho);
    await c.eq('lendLens borrowLtv', d.lendLens, abiOf('LendLens'), 'borrowLtv', l.borrowLtv);
    c.record('lending markets', Object.keys(d.lendMarkets).sort(), [...LEND_MARKET_KEYS].sort());
    const oa = abiOf('OracleAdapter');
    for (const sym of LEND_MARKET_KEYS) {
      const m = d.lendMarkets[sym];
      if (m === undefined) continue;
      const loanToken = d.tokens[sym];
      await c.eq(`lend oracle ${sym} source == oracle`, m.oracle, oa, 'source', d.oracle);
      await c.eq(`lend oracle ${sym} collateralToken == oxmr`, m.oracle, oa, 'collateralToken', d.oxmr);
      await c.eq(`lend oracle ${sym} loanToken`, m.oracle, oa, 'loanToken', loanToken);
      c.record(`lend market ${sym} id`, m.id, marketId({ loanToken, collateralToken: d.oxmr, oracle: m.oracle, irm: d.lendIrm, lltv: l.lltv }));
      await c.eq(`lend market ${sym} params`, d.morpho, mo, 'idToMarketParams', [loanToken, d.oxmr, m.oracle, d.lendIrm, l.lltv], [m.id]);
      await c.safe(`lend market ${sym} state`, async () => {
        const st = await read<readonly bigint[]>(ctx, d.morpho!, mo, 'market', [m.id]);
        c.checks.push({ name: `lend market ${sym} exists (lastUpdate > 0)`, ok: st[4]! > 0n, expected: '> 0', actual: String(st[4]) });
        c.record(`lend market ${sym} fee`, st[5], 0n);
      });
      await c.safe(`lend lens ${sym}`, async () => {
        const data = await read<{ lltv: bigint; borrowLtv: bigint; params: { loanToken: Address } }>(ctx, d.lendLens!, abiOf('LendLens'), 'getMarket', [m.id]);
        c.record(`lend lens ${sym} lltv`, data.lltv, l.lltv);
        c.record(`lend lens ${sym} borrowLtv`, data.borrowLtv, l.borrowLtv);
        c.record(`lend lens ${sym} loanToken`, data.params.loanToken, loanToken);
      });
    }
  }

  return { ok: c.checks.every((x) => x.ok), checks: c.checks, notes };
}

export function formatReport(r: VerifyReport): string {
  const bad = r.checks.filter((x) => !x.ok);
  const lines = bad.map((x) => `MISMATCH ${x.name}: expected ${x.expected}, got ${x.actual}`);
  for (const n of r.notes) lines.push(`NOTE: ${n}`);
  lines.push(`${r.checks.length - bad.length}/${r.checks.length} checks passed`);
  return lines.join('\n');
}
