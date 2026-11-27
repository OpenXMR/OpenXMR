// Devnet-only tooling (GPL-3.0-or-later). Never part of the product; refuses to run outside the devnet.
//
// Liquidity bootstrap. OXMR only exists against real vault deposits, so the five launch pools are seeded
// through the real deposit path: register a route, derive the deposit subaddress from the vault keys stored in
// the bridge, wait for the signers, send regtest XMR, mine, wait for the mint, then add liquidity.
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
}

/** Everything the bootstrap touches on the outside. Real implementations: bootstrap-ports.ts. */
export interface BootstrapPorts {
  deployments(): Deployments | null;
  lpAddress: Address;
  /** True when the pair exists and has reserves. */
  pairHasLiquidity(tokenA: Address, tokenB: Address): Promise<boolean>;
  /** An earlier route registered by the LP account for itself, if any. */
  findRoute(recipient: Address): Promise<number | null>;
  registerRoute(recipient: Address): Promise<number>;
  vaultKeys(): Promise<{ spendPub: Hex; viewPriv: Hex; threshold: number }>;
  deriveDepositAddress(spendPub: Hex, viewPriv: Hex, routeIndex: number): string;
  signerReady(api: string, routeIndex: number): Promise<boolean>;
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
}

export async function runBootstrap(s: BootstrapSettings, p: BootstrapPorts, log: (m: string) => void = () => {}): Promise<BootstrapResult> {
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
      let ready = 0;
      for (const api of s.signerApis) if (await p.signerReady(api, routeIndex!)) ready++;
      return ready >= keys.threshold;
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
