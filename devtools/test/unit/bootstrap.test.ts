// Devnet-only tooling (GPL-3.0-or-later). Bootstrap steps against mocked ports (nothing here touches a chain).
import { deriveSubaddress } from '@xmrdex/xmr-utils';
import { describe, expect, it } from 'vitest';
import {
  BootstrapError,
  BootstrapRunner,
  quoteAmount,
  runBootstrap,
  type BootstrapPorts,
  type BootstrapSettings,
} from '../../src/bootstrap.js';
import type { Deployments } from '../../src/evm.js';
import { VAULT_SPEND_PUB, VAULT_VIEW_PRIV } from './helpers.js';

const a = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as `0x${string}`;
const LP = a(0x99);
const dep: Deployments = {
  chainId: 31337,
  bridge: a(1),
  oxmr: a(2),
  factory: a(3),
  router: a(4),
  weth: a(5),
  tokens: { WBTC: a(10), USDT: a(11), USDC: a(12), DAI: a(13) },
};
const settings: BootstrapSettings = {
  xmrPerPool: '10',
  prices: { DAI: '300', USDC: '300', USDT: '300', WETH: '0.1', WBTC: '0.003' },
  signerApis: ['s1', 's2', 's3'],
  depositConfirmations: 10,
  waitMs: 1000,
  pollMs: 100,
  ousdDaiPerSide: '3000',
};
const OUSD = a(20);
const PSM = a(21);
const depWithStable: Deployments = { ...dep, ousd: OUSD, psm: PSM };
const XMR = 10n ** 12n;

interface World {
  ports: BootstrapPorts;
  calls: string[];
  oxmr: bigint;
}

/** A tiny fake world. `mintsAfterBlocks`: OXMR appears once this many blocks were mined after the send (null: never). */
function world(
  opts: {
    pools?: string[];
    oxmr?: bigint;
    ready?: Record<string, boolean>;
    mintsAfterBlocks?: number | null;
    route?: number | null;
    dep?: Deployments | null;
    /** The OUSD/DAI pair exists in the factory. */
    ousdDaiPair?: boolean;
    /** The OUSD/DAI pool already holds liquidity. */
    ousdDaiFunded?: boolean;
    /** PSM fee in basis points (taken from the OUSD paid out). */
    psmFeeBps?: bigint;
  } = {},
): World {
  const calls: string[] = [];
  const w: World = { ports: undefined as unknown as BootstrapPorts, calls, oxmr: opts.oxmr ?? 0n };
  const withLiquidity = new Set(opts.pools ?? []);
  let clock = 0;
  let sent: bigint | null = null;
  let mined = 0;
  let ousd = 0n;
  w.ports = {
    deployments: () => (opts.dep === undefined ? dep : opts.dep),
    lpAddress: LP,
    pairHasLiquidity: async (x, token) => (x === OUSD ? opts.ousdDaiFunded === true : withLiquidity.has(token)),
    pairExists: async (x, y) => opts.ousdDaiPair === true && x === OUSD && y === dep.tokens.DAI,
    psmSwapDaiForOusd: async (psm, amount, to) => {
      calls.push(`psm ${psm} ${amount} ${to}`);
      ousd += amount - (amount * (opts.psmFeeBps ?? 10n)) / 10_000n;
    },
    findRoute: async () => opts.route ?? null,
    registerRoute: async (r) => {
      calls.push(`registerRoute ${r}`);
      return 7;
    },
    vaultKeys: async () => ({ spendPub: VAULT_SPEND_PUB, viewPriv: VAULT_VIEW_PRIV, threshold: 2 }),
    deriveDepositAddress: (s, v, i) => deriveSubaddress({ spendPub: s, viewPriv: v, major: 0, minor: i, network: 'mainnet' }),
    readySigners: async (api) => (((opts.ready ?? { s1: true, s2: true, s3: false })[api] ?? false) ? [`signer-of-${api}`] : []),
    sendXmr: async (address, pico) => {
      calls.push(`send ${address} ${pico}`);
      sent = pico;
      return 'txid1';
    },
    mineBlocks: async (n) => {
      calls.push(`mine ${n}`);
      mined += n;
      if (sent !== null && opts.mintsAfterBlocks !== null && mined >= (opts.mintsAfterBlocks ?? 0)) {
        w.oxmr += sent;
        sent = null;
      }
    },
    tokenBalance: async (token) => (token === OUSD ? ousd : w.oxmr),
    mintMockToken: async (t, to, v) => void calls.push(`mintMock ${t} ${to} ${v}`),
    approve: async (t, s, v) => void calls.push(`approve ${t} ${s} ${v}`),
    addLiquidity: async (x) => void calls.push(`addLiquidity ${x.tokenB} ${x.amountA} ${x.amountB}`),
    addLiquidityEth: async (x) => void calls.push(`addLiquidityEth ${x.amountToken} ${x.amountEth}`),
    blockTimestamp: async () => 1_000n,
    now: () => clock,
    sleep: async (ms) => void (clock += ms),
  };
  return w;
}

describe('quoteAmount', () => {
  it('prices 1 XMR in each quote asset with its own decimals', () => {
    expect(quoteAmount(XMR, '300', 18)).toBe(300n * 10n ** 18n);
    expect(quoteAmount(XMR, '300', 6)).toBe(300_000_000n);
    expect(quoteAmount(XMR, '0.1', 18)).toBe(10n ** 17n);
    expect(quoteAmount(XMR, '0.003', 8)).toBe(300_000n);
    expect(quoteAmount(10n * XMR, '0.003', 8)).toBe(3_000_000n);
  });
});

describe('runBootstrap', () => {
  it('does the full deposit path and seeds all five pools', async () => {
    const w = world();
    const logs: string[] = [];
    const res = await runBootstrap(settings, w.ports, (m) => logs.push(m));
    expect(res.seeded).toEqual(['DAI', 'USDC', 'USDT', 'WETH', 'WBTC']);
    expect(res.routeIndex).toBe(7);
    expect(res.depositTxid).toBe('txid1');

    // order: register route, send to the derived subaddress, mine, then liquidity
    const reg = w.calls.indexOf(`registerRoute ${LP}`);
    const send = w.calls.findIndex((c) => c.startsWith('send '));
    const mine = w.calls.indexOf('mine 12');
    const firstLiq = w.calls.findIndex((c) => c.startsWith('addLiquidity'));
    expect(reg).toBeGreaterThanOrEqual(0);
    expect(send).toBeGreaterThan(reg);
    expect(mine).toBeGreaterThan(send);
    expect(firstLiq).toBeGreaterThan(mine);

    const expectedAddress = deriveSubaddress({ spendPub: VAULT_SPEND_PUB, viewPriv: VAULT_VIEW_PRIV, major: 0, minor: 7, network: 'mainnet' });
    expect(w.calls[send]).toBe(`send ${expectedAddress} ${50n * XMR}`);

    expect(w.calls).toContain(`mintMock ${dep.tokens.DAI} ${LP} ${3000n * 10n ** 18n}`);
    expect(w.calls).toContain(`mintMock ${dep.tokens.USDT} ${LP} ${3_000_000_000n}`);
    expect(w.calls).toContain(`mintMock ${dep.tokens.WBTC} ${LP} ${3_000_000n}`);
    expect(w.calls).toContain(`addLiquidityEth ${10n * XMR} ${10n ** 18n}`);
    expect(w.calls).toContain(`approve ${dep.oxmr} ${dep.router} ${50n * XMR}`);
    expect(logs.some((l) => l.includes(expectedAddress))).toBe(true);
  });

  it('reports the OUSD/DAI pool as absent before the stablecoin phase, and when the pair does not exist', async () => {
    const all = [dep.tokens.DAI, dep.tokens.USDC, dep.tokens.USDT, dep.weth, dep.tokens.WBTC];
    expect((await runBootstrap(settings, world({ pools: all }).ports)).ousdDai).toBe('absent');
    const noPair = world({ pools: all, dep: depWithStable });
    expect((await runBootstrap(settings, noPair.ports)).ousdDai).toBe('absent');
    expect(noPair.calls).toEqual([]);
  });

  it('seeds the OUSD/DAI pool through the PSM: DAI in, OUSD out, both into the pool at 1:1', async () => {
    const all = [dep.tokens.DAI, dep.tokens.USDC, dep.tokens.USDT, dep.weth, dep.tokens.WBTC];
    const w = world({ pools: all, dep: depWithStable, ousdDaiPair: true });
    const logs: string[] = [];
    const res = await runBootstrap(settings, w.ports, (m) => logs.push(m));
    expect(res.seeded).toEqual([]); // the launch pools were already there
    expect(res.ousdDai).toBe('seeded');
    const E18 = 10n ** 18n;
    expect(w.calls).toEqual([
      `mintMock ${dep.tokens.DAI} ${LP} ${6030n * E18}`, // 3,030 for the PSM (1% margin) + 3,000 for the pool
      `approve ${dep.tokens.DAI} ${PSM} ${3030n * E18}`,
      `psm ${PSM} ${3030n * E18} ${LP}`,
      `approve ${OUSD} ${dep.router} ${3000n * E18}`,
      `approve ${dep.tokens.DAI} ${dep.router} ${3000n * E18}`,
      `addLiquidity ${dep.tokens.DAI} ${3000n * E18} ${3000n * E18}`,
    ]);
    expect(logs.some((l) => l.includes('OUSD/DAI: added'))).toBe(true);
  });

  it('skips the OUSD/DAI pool when it has liquidity, and stops when the PSM pays too little', async () => {
    const all = [dep.tokens.DAI, dep.tokens.USDC, dep.tokens.USDT, dep.weth, dep.tokens.WBTC];
    const funded = world({ pools: all, dep: depWithStable, ousdDaiPair: true, ousdDaiFunded: true });
    expect((await runBootstrap(settings, funded.ports)).ousdDai).toBe('skipped');
    expect(funded.calls).toEqual([]);
    const greedy = world({ pools: all, dep: depWithStable, ousdDaiPair: true, psmFeeBps: 200n });
    await expect(runBootstrap(settings, greedy.ports)).rejects.toThrow(/the PSM paid .* OUSD/);
    expect(greedy.calls.some((c) => c.startsWith('addLiquidity'))).toBe(false);
  });

  it('is idempotent: all pools funded means nothing happens', async () => {
    const w = world({ pools: [dep.tokens.DAI, dep.tokens.USDC, dep.tokens.USDT, dep.weth, dep.tokens.WBTC] });
    const res = await runBootstrap(settings, w.ports);
    expect(res.seeded).toEqual([]);
    expect(res.skipped).toHaveLength(5);
    expect(w.calls).toEqual([]);
  });

  it('seeds only the missing pools and deposits only what they need', async () => {
    const w = world({ pools: [dep.tokens.DAI, dep.tokens.USDC, dep.tokens.USDT] });
    const res = await runBootstrap(settings, w.ports);
    expect(res.seeded).toEqual(['WETH', 'WBTC']);
    expect(w.calls.find((c) => c.startsWith('send '))).toMatch(new RegExp(` ${20n * XMR}$`));
  });

  it('skips the deposit when the LP account already holds enough OXMR', async () => {
    const w = world({ oxmr: 50n * XMR });
    const res = await runBootstrap(settings, w.ports);
    expect(res.depositTxid).toBeNull();
    expect(w.calls.some((c) => c.startsWith('send ') || c.startsWith('registerRoute'))).toBe(false);
    expect(res.seeded).toHaveLength(5);
  });

  it('reuses an existing route instead of registering another', async () => {
    const w = world({ route: 3 });
    const res = await runBootstrap(settings, w.ports);
    expect(res.routeIndex).toBe(3);
    expect(w.calls.some((c) => c.startsWith('registerRoute'))).toBe(false);
  });

  it('does not send XMR until threshold signers report the route ready', async () => {
    const w = world({ ready: { s1: true } });
    await expect(runBootstrap(settings, w.ports)).rejects.toThrow(/2 signer\(s\) to report route 7 ready/);
    expect(w.calls.some((c) => c.startsWith('send '))).toBe(false);
  });

  it('times out when the OXMR is never minted, and adds no liquidity', async () => {
    const w = world({ mintsAfterBlocks: null });
    await expect(runBootstrap(settings, w.ports)).rejects.toThrow(/OXMR mint/);
    expect(w.calls.some((c) => c.startsWith('addLiquidity') || c.startsWith('mintMock'))).toBe(false);
  });

  it('fails clearly without a deployments file', async () => {
    await expect(runBootstrap(settings, world({ dep: null }).ports)).rejects.toThrow(BootstrapError);
  });
});

describe('BootstrapRunner', () => {
  it('runs one job at a time and records the result or the error', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const runner = new BootstrapRunner(async (log) => {
      log('working');
      await gate;
      return { seeded: [], skipped: [], depositTxid: null, routeIndex: null, ousdDai: 'absent' as const };
    });
    expect(runner.trigger()).toBe(true);
    expect(runner.trigger()).toBe(false);
    expect(runner.status.state).toBe('running');
    release();
    await new Promise((r) => setTimeout(r, 5));
    expect(runner.status.state).toBe('done');
    expect(runner.status.log).toEqual(['working']);

    const failing = new BootstrapRunner(async () => {
      throw new Error('boom');
    });
    failing.trigger();
    await new Promise((r) => setTimeout(r, 5));
    expect(failing.status).toMatchObject({ state: 'failed', error: 'boom' });
    expect(failing.trigger()).toBe(true);
  });
});
