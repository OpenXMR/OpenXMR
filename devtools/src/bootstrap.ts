// Devnet-only tooling (GPL-3.0-or-later). Never part of the product; refuses to run outside the devnet.
//
// Liquidity bootstrap. OXMR only exists against real vault deposits, so the five launch pools are seeded
// through the real deposit path: register a route, derive the deposit subaddress from the vault keys stored in
// the bridge, wait for the signers, send regtest XMR, mine, wait for the mint, then add liquidity.
//
// The OUSD/DAI pool (it exists once the stablecoin phase has run) is seeded through the peg module: mock DAI is
// swapped for OUSD in the PSM, then both go into the pool at 1:1. The bootstrap is run again after that phase; pools
// that already hold liquidity are skipped.
import type { Address, Hex } from 'viem';
import { parseDecimal } from './amounts.js';
import { POOL_QUOTES, QUOTE_DECIMALS, type PoolQuote, type TokenSymbol } from './config.js';
import type { Deployments } from './evm.js';

const XMR_DECIMALS = 12;
const PRICE_DECIMALS = 18;

export interface BootstrapSettings {
  /** Human-unit XMR put into each pool. */
  xmrPerPool: string;
  /** Human-unit price of 1 XMR in each quote asset. */
  prices: Record<PoolQuote, string>;
  signerApis: string[];
  /** Blocks to mine after the deposit so that signers see enough confirmations. */
  depositConfirmations: number;
  waitMs: number;
  pollMs: number;
  /** Human-unit amount of OUSD and of DAI put into the OUSD/DAI pool. */
  ousdDaiPerSide: string;
}

/** Everything the bootstrap touches on the outside. Real implementations: bootstrap-ports.ts. */
export interface BootstrapPorts {
  deployments(): Deployments | null;
  lpAddress: Address;
  /** True when the pair exists and has reserves. */
  pairHasLiquidity(tokenA: Address, tokenB: Address): Promise<boolean>;
  /** True when the factory has a pair for the two tokens (with or without reserves). */
  pairExists(tokenA: Address, tokenB: Address): Promise<boolean>;
  /** DAI -> OUSD through the peg module, credited to `to`. */
  psmSwapDaiForOusd(psm: Address, daiAmount: bigint, to: Address): Promise<void>;
  /** An earlier route registered by the LP account for itself, if any. */
  findRoute(recipient: Address): Promise<number | null>;
  registerRoute(recipient: Address): Promise<number>;
  vaultKeys(): Promise<{ spendPub: Hex; viewPriv: Hex; threshold: number }>;
  deriveDepositAddress(spendPub: Hex, viewPriv: Hex, routeIndex: number): string;
  /**
   * The signers of the bridge that say, in a signed answer served by `api`, that the route is ready
   * (addresses in lower case). One API hands on the answers of signers that have no public port.
   */
  readySigners(api: string, routeIndex: number): Promise<string[]>;
  sendXmr(address: string, pico: bigint): Promise<string>;
  mineBlocks(blocks: number): Promise<void>;
  tokenBalance(token: Address, owner: Address): Promise<bigint>;
  mintMockToken(token: Address, to: Address, amount: bigint): Promise<void>;
  approve(token: Address, spender: Address, amount: bigint): Promise<void>;
  addLiquidity(a: { tokenA: Address; tokenB: Address; amountA: bigint; amountB: bigint; to: Address; deadline: bigint }): Promise<void>;
  addLiquidityEth(a: { token: Address; amountToken: bigint; amountEth: bigint; to: Address; deadline: bigint }): Promise<void>;
  blockTimestamp(): Promise<bigint>;
  now(): number;
  sleep(ms: number): Promise<void>;
}

export class BootstrapError extends Error {}

export interface PoolPlan {
  quote: PoolQuote;
  token: Address;
  xmrAmount: bigint;
  tokenAmount: bigint;
}

/** Amount of the quote asset for `xmr` piconero at `price` quote-units per XMR (exact integer maths). */
export function quoteAmount(xmrPico: bigint, price: string, quoteDecimals: number): bigint {
  const p = parseDecimal(price, PRICE_DECIMALS);
  return (xmrPico * p * 10n ** BigInt(quoteDecimals)) / (10n ** BigInt(XMR_DECIMALS) * 10n ** BigInt(PRICE_DECIMALS));
}

export function quoteToken(dep: Deployments, quote: PoolQuote): Address {
  return quote === 'WETH' ? dep.weth : dep.tokens[quote as TokenSymbol];
}

export interface BootstrapResult {
  seeded: PoolQuote[];
  skipped: PoolQuote[];
  depositTxid: string | null;
  routeIndex: number | null;
  /** "absent": no stablecoin or no OUSD/DAI pair yet; "skipped": the pool already has liquidity. */
  ousdDai: 'seeded' | 'skipped' | 'absent';
}

const DAI_DECIMALS = 18;

/** Seeds the OUSD/DAI pool through the PSM when it exists and is empty. */
export async function seedOusdDai(s: BootstrapSettings, p: BootstrapPorts, log: (m: string) => void = () => {}): Promise<BootstrapResult['ousdDai']> {
  const dep = p.deployments();
  if (!dep) throw new BootstrapError('deployments file not found: deploy the contracts first');
  if (!dep.ousd || !dep.psm) return 'absent';
  const dai = dep.tokens.DAI;
  if (!(await p.pairExists(dep.ousd, dai))) {
    log('OUSD/DAI: the pair does not exist (it needs a pool proposal), skipped');
    return 'absent';
  }
  if (await p.pairHasLiquidity(dep.ousd, dai)) {
    log('OUSD/DAI: already has liquidity, skipped');
    return 'skipped';
  }
  const amount = parseDecimal(s.ousdDaiPerSide, DAI_DECIMALS);
  if (amount <= 0n) throw new BootstrapError('BOOTSTRAP_OUSD_DAI must be greater than zero');
  const lp = p.lpAddress;
  // 1% more DAI into the PSM than OUSD is needed: its fee (0.1% by default) is taken from the output.
  const daiIn = amount + amount / 100n;
  await p.mintMockToken(dai, lp, daiIn + amount);
  const before = await p.tokenBalance(dep.ousd, lp);
  await p.approve(dai, dep.psm, daiIn);
  await p.psmSwapDaiForOusd(dep.psm, daiIn, lp);
  const got = (await p.tokenBalance(dep.ousd, lp)) - before;
  if (got < amount) throw new BootstrapError(`the PSM paid ${got} OUSD for ${daiIn} DAI, ${amount} are needed (is its fee above 1%?)`);
  await p.approve(dep.ousd, dep.router, amount);
  await p.approve(dai, dep.router, amount);
  const deadline = (await p.blockTimestamp()) + 3600n;
  await p.addLiquidity({ tokenA: dep.ousd, tokenB: dai, amountA: amount, amountB: amount, to: lp, deadline });
  log(`OUSD/DAI: added ${amount} / ${amount} (OUSD minted through the PSM)`);
  return 'seeded';
}

export async function runBootstrap(s: BootstrapSettings, p: BootstrapPorts, log: (m: string) => void = () => {}): Promise<BootstrapResult> {
  const launch = await seedLaunchPools(s, p, log);
  return { ...launch, ousdDai: await seedOusdDai(s, p, log) };
}

async function seedLaunchPools(s: BootstrapSettings, p: BootstrapPorts, log: (m: string) => void): Promise<Omit<BootstrapResult, 'ousdDai'>> {
  const dep = p.deployments();
  if (!dep) throw new BootstrapError('deployments file not found: deploy the contracts first');
  const lp = p.lpAddress;
  const xmrPico = parseDecimal(s.xmrPerPool, XMR_DECIMALS);
  if (xmrPico <= 0n) throw new BootstrapError('BOOTSTRAP_XMR_PER_POOL must be greater than zero');

  // 1. Which pools still need liquidity (idempotence).
  const plans: PoolPlan[] = [];
  const skipped: PoolQuote[] = [];
  for (const quote of POOL_QUOTES) {
    const token = quoteToken(dep, quote);
    if (await p.pairHasLiquidity(dep.oxmr, token)) {
      skipped.push(quote);
      log(`OXMR/${quote}: already has liquidity, skipped`);
      continue;
    }
    plans.push({ quote, token, xmrAmount: xmrPico, tokenAmount: quoteAmount(xmrPico, s.prices[quote], QUOTE_DECIMALS[quote]) });
  }
  if (plans.length === 0) return { seeded: [], skipped, depositTxid: null, routeIndex: null };

  // 2. Get enough OXMR through a real deposit.
  const needed = plans.reduce((sum, x) => sum + x.xmrAmount, 0n);
  const have = await p.tokenBalance(dep.oxmr, lp);
  let depositTxid: string | null = null;
  let routeIndex: number | null = null;
  if (have < needed) {
    const deposit = needed - have;
    routeIndex = (await p.findRoute(lp)) ?? (await p.registerRoute(lp));
    log(`route ${routeIndex} for ${lp}`);
    const keys = await p.vaultKeys();
    const address = p.deriveDepositAddress(keys.spendPub, keys.viewPriv, routeIndex);
    log(`deposit address (account 0, index ${routeIndex}): ${address}`);
    await waitFor(p, s, `${keys.threshold} signer(s) to report route ${routeIndex} ready`, async () => {
      // Distinct signers count, not URLs: a signer without a public port answers through another one's API.
      const ready = new Set<string>();
      for (const api of s.signerApis) for (const signer of await p.readySigners(api, routeIndex!)) ready.add(signer);
      return ready.size >= keys.threshold;
    });
    depositTxid = await p.sendXmr(address, deposit);
    log(`sent ${deposit} piconero in ${depositTxid}`);
    await p.mineBlocks(s.depositConfirmations + 2);
    await waitFor(p, s, 'the OXMR mint', async () => (await p.tokenBalance(dep.oxmr, lp)) >= needed);
    log('OXMR minted');
  } else {
    log('OXMR balance is already enough, no deposit needed');
  }

  // 3. Mock tokens and liquidity through the router.
  await p.approve(dep.oxmr, dep.router, needed);
  const seeded: PoolQuote[] = [];
  for (const plan of plans) {
    const deadline = (await p.blockTimestamp()) + 3600n;
    if (plan.quote === 'WETH') {
      await p.addLiquidityEth({ token: dep.oxmr, amountToken: plan.xmrAmount, amountEth: plan.tokenAmount, to: lp, deadline });
    } else {
      await p.mintMockToken(plan.token, lp, plan.tokenAmount);
      await p.approve(plan.token, dep.router, plan.tokenAmount);
      await p.addLiquidity({ tokenA: dep.oxmr, tokenB: plan.token, amountA: plan.xmrAmount, amountB: plan.tokenAmount, to: lp, deadline });
    }
    seeded.push(plan.quote);
    log(`OXMR/${plan.quote}: added ${plan.xmrAmount} / ${plan.tokenAmount}`);
  }
  return { seeded, skipped, depositTxid, routeIndex };
}

async function waitFor(p: BootstrapPorts, s: BootstrapSettings, what: string, check: () => Promise<boolean>): Promise<void> {
  const deadline = p.now() + s.waitMs;
  for (;;) {
    if (await check()) return;
    if (p.now() >= deadline) throw new BootstrapError(`timed out waiting for ${what}`);
    await p.sleep(s.pollMs);
  }
}

export interface BootstrapJob {
  state: 'idle' | 'running' | 'done' | 'failed';
  startedAt: string | null;
  log: string[];
  result: BootstrapResult | null;
  error: string | null;
}

/** Runs the bootstrap in the background, one at a time; the HTTP API reports its progress. */
export class BootstrapRunner {
  private job: BootstrapJob = { state: 'idle', startedAt: null, log: [], result: null, error: null };

  constructor(private readonly start: (log: (m: string) => void) => Promise<BootstrapResult>) {}

  get status(): BootstrapJob {
    return this.job;
  }

  /** Starts a run. Returns false when one is already running. */
  trigger(): boolean {
    if (this.job.state === 'running') return false;
    const job: BootstrapJob = { state: 'running', startedAt: new Date().toISOString(), log: [], result: null, error: null };
    this.job = job;
    this.start((m) => job.log.push(m)).then(
      (r) => {
        job.result = r;
        job.state = 'done';
      },
      (e: unknown) => {
        job.error = e instanceof Error ? e.message : String(e);
        job.state = 'failed';
      },
    );
    return true;
  }
}
