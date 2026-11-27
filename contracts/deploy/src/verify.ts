// Read-back verification: re-reads every address, role, owner, parameter and immutable from the chain and compares it
// with what the configuration intended. Runs after a deployment and alone (`npm run verify`).
import { keccak256, zeroAddress, type Abi, type Address, type Hex } from 'viem';
import { erc20Abi } from '@xmrdex/abis';
import { artifactExists, loadArtifact, maskImmutables, stripMetadata, type ContractName } from './artifacts.ts';
import { read, type Ctx } from './chain.ts';
import { EXPECTED_DECIMALS, LAUNCH_ORDER, TOKEN_SYMBOLS } from './env.ts';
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
  /** First block for the role-history scan of the timelock. Default 0. */
  fromBlock?: bigint;
}

export async function verifyDeployment(ctx: Ctx, d: DeploymentFile, opts: VerifyOptions = {}): Promise<VerifyReport> {
  const { cfg } = ctx;
  const c = new Checker(ctx);
  const deployer = cfg.deployer;
  const timelock = d.timelock;
  const treasury = cfg.treasury;

  c.record('chain id', ctx.chainId, d.chainId);

  // 1. Code at every address; creation-code identity for the contracts we deployed from artifacts.
  const codeChecks: [string, Address, ContractName | null][] = [
    ['bridge', d.bridge, 'XmrBridge'],
    ['oxmr', d.oxmr, 'OXMR'],
    ['factory', d.factory, 'UniswapV2Factory'],
    ['router', d.router, 'UniswapV2Router02'],
    ['limitOrders', d.limitOrders, 'LimitOrders'],
    ['depositSwapper', d.depositSwapper, 'DepositSwapper'],
    ['lpVotes', d.lpVotes, 'LpVotes'],
    ['governor', d.governor, 'PoolGovernor'],
    ['timelock', d.timelock, 'TimelockController'],
    ['weth', d.weth, cfg.deployTestTokens ? 'WETH9' : null],
    ['token WBTC', d.tokens.WBTC, cfg.deployTestTokens ? 'MockWBTC' : null],
    ['token USDT', d.tokens.USDT, cfg.deployTestTokens ? 'MockUSDT' : null],
    ['token USDC', d.tokens.USDC, cfg.deployTestTokens ? 'MockUSDC' : null],
    ['token DAI', d.tokens.DAI, cfg.deployTestTokens ? 'MockDAI' : null],
  ];
  for (const [k, a] of Object.entries(d.pairs)) codeChecks.push([`pair ${k}`, a, 'UniswapV2Pair']);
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
  await c.eq('bridge paused', d.bridge, bAbi, 'paused', false);
  await c.eq('bridge pendingRecoveryId', d.bridge, bAbi, 'pendingRecoveryId', 0n);
  for (const s of cfg.signers) await c.eq(`bridge isSigner ${s}`, d.bridge, bAbi, 'isSigner', true, [s]);
  await c.eq('bridge isSigner(deployer)', d.bridge, bAbi, 'isSigner', false, [deployer]);

  // 4. Factory, router, pairs.
  const fAbi = abiOf('UniswapV2Factory');
  await c.eq('factory pairCreator == timelock', d.factory, fAbi, 'pairCreator', timelock);
  await c.eq('factory feeToSetter == treasury', d.factory, fAbi, 'feeToSetter', treasury);
  await c.eq('factory feeTo', d.factory, fAbi, 'feeTo', cfg.feeSwitch ? treasury : zeroAddress);
  await c.safe('factory allPairsLength', async () => {
    const n = await read<bigint>(ctx, d.factory, fAbi, 'allPairsLength');
    c.checks.push({ name: 'factory has at least the 5 launch pairs', ok: n >= 5n, expected: '>= 5', actual: n.toString() });
  });
  await c.eq('router factory', d.router, abiOf('UniswapV2Router02'), 'factory', d.factory);
  await c.eq('router WETH', d.router, abiOf('UniswapV2Router02'), 'WETH', d.weth);
  const pAbi = abiOf('UniswapV2Pair');
  for (const sym of LAUNCH_ORDER) {
    const key = `OXMR/${sym}` as keyof DeploymentFile['pairs'];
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

  // 5. Periphery.
  const lo = abiOf('LimitOrders');
  await c.eq('limitOrders router', d.limitOrders, lo, 'router', d.router);
  await c.eq('limitOrders factory', d.limitOrders, lo, 'factory', d.factory);
  const ds = abiOf('DepositSwapper');
  await c.eq('depositSwapper bridge', d.depositSwapper, ds, 'bridge', d.bridge);
  await c.eq('depositSwapper router', d.depositSwapper, ds, 'router', d.router);
  await c.eq('depositSwapper oxmr', d.depositSwapper, ds, 'oxmr', d.oxmr);
  await c.eq('depositSwapper weth', d.depositSwapper, ds, 'weth', d.weth);

  // 6. Governance.
  const lv = abiOf('LpVotes');
  await c.eq('lpVotes owner == timelock', d.lpVotes, lv, 'owner', timelock);
  await c.eq('lpVotes pendingOwner', d.lpVotes, lv, 'pendingOwner', zeroAddress);
  for (let i = 0; i < LAUNCH_ORDER.length; i++) {
    const key = `OXMR/${LAUNCH_ORDER[i]}` as keyof DeploymentFile['pairs'];
    await c.eq(`lpVotes weight ${key}`, d.lpVotes, lv, 'weight', cfg.voteWeights[i], [d.pairs[key]]);
  }
  const gv = abiOf('PoolGovernor');
  await c.eq('governor token == lpVotes', d.governor, gv, 'token', d.lpVotes);
  await c.eq('governor timelock', d.governor, gv, 'timelock', timelock);
  await c.eq('governor votingDelay', d.governor, gv, 'votingDelay', BigInt(cfg.gov.votingDelay));
  await c.eq('governor votingPeriod', d.governor, gv, 'votingPeriod', BigInt(cfg.gov.votingPeriod));
  await c.eq('governor proposalThreshold', d.governor, gv, 'proposalThreshold', cfg.gov.proposalThreshold);
  await c.eq('governor quorumNumerator', d.governor, gv, 'quorumNumerator', BigInt(cfg.gov.quorumPercent), []);
  const tl = abiOf('TimelockController');
  await c.eq('timelock minDelay', d.timelock, tl, 'getMinDelay', cfg.gov.timelockDelay);
  await c.safe('timelock roles', async () => {
    const role = (n: string) => read<Hex>(ctx, d.timelock, tl, n);
    const roles: [string, Hex, Address[]][] = [
      ['PROPOSER_ROLE', await role('PROPOSER_ROLE'), [d.governor]],
      ['CANCELLER_ROLE', await role('CANCELLER_ROLE'), [d.governor]],
      ['EXECUTOR_ROLE', await role('EXECUTOR_ROLE'), [zeroAddress]],
      ['DEFAULT_ADMIN_ROLE', await role('DEFAULT_ADMIN_ROLE'), [d.timelock]],
    ];
    // Role history: every grant and revoke since the timelock exists.
    const from = opts.fromBlock ?? 0n;
    const granted = await ctx.pub.getContractEvents({ address: d.timelock, abi: tl, eventName: 'RoleGranted', fromBlock: from, toBlock: 'latest' });
    const revoked = await ctx.pub.getContractEvents({ address: d.timelock, abi: tl, eventName: 'RoleRevoked', fromBlock: from, toBlock: 'latest' });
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
      for (const who of expected) await c.eq(`timelock hasRole ${label} ${who}`, d.timelock, tl, 'hasRole', true, [hash, who]);
      await c.eq(`timelock hasRole ${label} deployer`, d.timelock, tl, 'hasRole', false, [hash, deployer]);
    }
    const known = new Set(roles.map((r) => r[1].toLowerCase()));
    const unknown = [...holders.entries()].filter(([h, s]) => !known.has(h.toLowerCase()) && s.size > 0);
    c.checks.push({ name: 'timelock has no other role holders', ok: unknown.length === 0, expected: 'none', actual: unknown.length === 0 ? 'none' : show(unknown.map(([h]) => h)) });
  });

  // 7. Stablecoin (only when phase 2 has run).
  if (d.ousd !== null && d.cdpEngine !== null && d.psm !== null && d.oracle !== null) {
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

  return { ok: c.checks.every((x) => x.ok), checks: c.checks };
}

export function formatReport(r: VerifyReport): string {
  const bad = r.checks.filter((x) => !x.ok);
  const lines = bad.map((x) => `MISMATCH ${x.name}: expected ${x.expected}, got ${x.actual}`);
  lines.push(`${r.checks.length - bad.length}/${r.checks.length} checks passed`);
  return lines.join('\n');
}
