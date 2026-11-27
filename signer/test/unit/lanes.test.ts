// SPDX-License-Identifier: GPL-3.0-or-later
// Confirmation lanes: 10 confirmations below 50 XMR of vault deposits in the 10-block window, 30 from there on.
import { beforeEach, describe, expect, it } from 'vitest';
import { createApi } from '../../src/api/server.js';
import { ConfigError, loadConfig } from '../../src/config.js';
import { laneOf, routeAmountsByBlock, type LaneSettings } from '../../src/deposits/rules.js';
import { DepositWatcher } from '../../src/deposits/watcher.js';
import type { PeerServer } from '../../src/peer/transport.js';
import type { Relayer } from '../../src/relayer/relayer.js';
import { output, testBed, testEnv, XMR, type TestBed } from './helpers.js';

const S: LaneSettings = { fastConfirmations: 10, slowConfirmations: 30, largeAmount: 50n * XMR, windowBlocks: 10 };
const blocks = (entries: [number, bigint][]) => new Map(entries);

describe('lane rule (pure)', () => {
  it('below the amount: fast; exactly the amount: slow', () => {
    expect(laneOf(100, blocks([[100, 50n * XMR - 1n]]), S)).toEqual({ lane: 'fast', required: 10, windowAmount: 50n * XMR - 1n });
    expect(laneOf(100, blocks([[100, 50n * XMR]]), S)).toEqual({ lane: 'slow', required: 30, windowAmount: 50n * XMR });
  });

  it('the sum of the window counts, not the deposit: a split over blocks and routes is slow for every part', () => {
    // Ten parts of 5 XMR in ten consecutive blocks: one window holds all of them.
    const split = blocks(Array.from({ length: 10 }, (_, i) => [100 + i, 5n * XMR] as [number, bigint]));
    for (let h = 100; h < 110; h++) expect(laneOf(h, split, S).lane).toBe('slow');
  });

  it('a window is 10 consecutive blocks that contain the deposit: 9 blocks apart is inside, 10 blocks apart is not', () => {
    const near = blocks([[100, 25n * XMR], [109, 25n * XMR]]);
    expect(laneOf(100, near, S).lane).toBe('slow');
    expect(laneOf(109, near, S).lane).toBe('slow');
    const far = blocks([[100, 25n * XMR], [110, 25n * XMR]]);
    expect(laneOf(100, far, S).lane).toBe('fast');
    expect(laneOf(110, far, S).lane).toBe('fast');
  });

  it('a deposit between two others is slow when either side fills a window with it, though no window holds all three', () => {
    const three = blocks([[95, 30n * XMR], [100, 20n * XMR], [109, 30n * XMR]]);
    expect(laneOf(100, three, S)).toMatchObject({ lane: 'slow', windowAmount: 50n * XMR });
    // 95 and 109 are 14 blocks apart; 95 is slow through 100, 109 is slow through 100.
    expect(laneOf(95, three, S).lane).toBe('slow');
    expect(laneOf(109, three, S).lane).toBe('slow');
  });

  it('only route addresses count: the vault primary address (change) and other accounts are left out', () => {
    const byBlock = routeAmountsByBlock([
      { major: 0, minor: 0, amount: 900n * XMR, blockHeight: 100 },
      { major: 1, minor: 3, amount: 900n * XMR, blockHeight: 100 },
      { major: 0, minor: 1, amount: 20n * XMR, blockHeight: 100 },
      { major: 0, minor: 7, amount: 29n * XMR, blockHeight: 100 },
    ]);
    expect(byBlock.get(100)).toBe(49n * XMR);
    expect(laneOf(100, byBlock, S).lane).toBe('fast');
  });

  it('is deterministic: the order of the outputs does not matter', () => {
    const outs = [
      { major: 0, minor: 1, amount: 20n * XMR, blockHeight: 100 },
      { major: 0, minor: 2, amount: 20n * XMR, blockHeight: 104 },
      { major: 0, minor: 3, amount: 10n * XMR, blockHeight: 108 },
    ];
    const a = laneOf(104, routeAmountsByBlock(outs), S);
    const b = laneOf(104, routeAmountsByBlock([...outs].reverse()), S);
    expect(a).toEqual(b);
    expect(a.lane).toBe('slow');
  });
});

describe('lane configuration', () => {
  it('defaults: 10 and 30 confirmations, 50 XMR, a window of 10 blocks', () => {
    const c = loadConfig(testEnv(0, { DEPOSIT_CONFIRMATIONS: undefined }));
    expect(c).toMatchObject({ depositConfirmations: 10, depositConfirmationsLarge: 30, depositLargeAmount: 50n * XMR, depositWindowBlocks: 10 });
  });
  it('refuses a slow lane below the fast one, a window longer than the fast lane, and an amount of zero', () => {
    const bad = (env: Record<string, string>) => {
      try {
        loadConfig(testEnv(0, env));
      } catch (e) {
        if (e instanceof ConfigError) return e.problems.join('; ');
        throw e;
      }
      return '';
    };
    expect(bad({ DEPOSIT_CONFIRMATIONS: '20', DEPOSIT_CONFIRMATIONS_LARGE: '19' })).toContain('DEPOSIT_CONFIRMATIONS_LARGE');
    expect(bad({ DEPOSIT_CONFIRMATIONS: '10', DEPOSIT_WINDOW_BLOCKS: '11' })).toContain('DEPOSIT_WINDOW_BLOCKS');
    expect(bad({ DEPOSIT_LARGE_AMOUNT: '0' })).toContain('DEPOSIT_LARGE_AMOUNT');
    expect(bad({ DEPOSIT_WINDOW_BLOCKS: '0' })).toContain('DEPOSIT_WINDOW_BLOCKS');
    expect(bad({ DEPOSIT_CONFIRMATIONS: '12', DEPOSIT_CONFIRMATIONS_LARGE: '12', DEPOSIT_WINDOW_BLOCKS: '12' })).toBe('');
  });
});

describe('deposit watcher: lanes', () => {
  let bed: TestBed;
  let watcher: DepositWatcher;
  const signedMints = () => bed.evm.signedMessages.filter((m) => m.primaryType === 'Mint');
  const row = (o: { pubkey: string }) => bed.ctx.store.liveDeposit(o.pubkey);
  /** An output in block `height`; its transaction is known to the mock node. */
  const at = (n: number, height: number, amount: bigint, over: Parameters<typeof output>[1] = {}) => {
    const o = output(n, { blockHeight: height, amount, ...over });
    bed.vault.outputs.push(o);
    bed.vault.confirm(o);
    return o;
  };
  const tip = async (daemon: number) => {
    bed.vault.heights = { wallet: daemon, daemon, synced: true };
    for (const o of bed.vault.outputs) bed.vault.confirm(o);
    await watcher.scan();
    await watcher.scan();
  };

  beforeEach(() => {
    bed = testBed();
    watcher = new DepositWatcher(bed.ctx);
    bed.ctx.store.recordRoute(2, bed.evm.address, 50);
    bed.evm.routes.set(2, bed.evm.address);
    bed.evm.chain.nextRouteIndex = 3;
  });

  it('a deposit of 50 XMR is attested at 30 confirmations, not at 10 and not at 29', async () => {
    const o = at(1, 100, 50n * XMR);
    await tip(110);
    expect(row(o)).toMatchObject({ state: 'confirming', requiredConfirmations: 30, windowAmount: 50n * XMR });
    await tip(129);
    expect(signedMints()).toHaveLength(0);
    await tip(130);
    expect(row(o)).toMatchObject({ state: 'attested', requiredConfirmations: 30 });
    expect(signedMints()).toHaveLength(1);
  });

  it('a deposit of just under 50 XMR is attested at 10 confirmations', async () => {
    const o = at(1, 100, 50n * XMR - 1n);
    await tip(109);
    expect(signedMints()).toHaveLength(0);
    await tip(110);
    expect(row(o)).toMatchObject({ state: 'attested', requiredConfirmations: 10 });
  });

  it('a split over transactions, routes and blocks gets no fast lane: every part waits 30', async () => {
    const parts = [at(1, 100, 10n * XMR), at(2, 100, 10n * XMR, { minor: 2 }), at(3, 103, 10n * XMR), at(4, 106, 10n * XMR, { minor: 2 }), at(5, 109, 10n * XMR)];
    await tip(125);
    for (const p of parts) expect(row(p)).toMatchObject({ state: 'confirming', requiredConfirmations: 30 });
    expect(signedMints()).toHaveLength(0);
    await tip(130);
    expect(parts.map((p) => row(p)?.state)).toEqual(['attested', 'attested', 'confirming', 'confirming', 'confirming']);
    await tip(139);
    expect(parts.map((p) => row(p)?.state)).toEqual(['attested', 'attested', 'attested', 'attested', 'attested']);
  });

  it('a later deposit pushes an earlier one that is not attested yet into the slow lane', async () => {
    const early = at(1, 100, 30n * XMR);
    await tip(105);
    expect(row(early)).toMatchObject({ state: 'confirming', requiredConfirmations: 10 });
    const late = at(2, 107, 30n * XMR, { minor: 2 });
    await tip(110);
    expect(row(early)).toMatchObject({ state: 'confirming', requiredConfirmations: 30, windowAmount: 60n * XMR });
    expect(signedMints()).toHaveLength(0);
    expect(bed.logs.some((l) => l.msg === 'deposit changed its confirmation lane')).toBe(true);
    await tip(130);
    expect(row(early)?.state).toBe('attested');
    expect(row(late)?.state).toBe('confirming');
  });

  it('a deposit in the first block outside every window does not change a deposit attested at 10 (the case cannot arise later)', async () => {
    const early = at(1, 100, 30n * XMR);
    await tip(110);
    expect(row(early)).toMatchObject({ state: 'attested', requiredConfirmations: 10 });
    // Block 110 is the first one that can still appear after the attestation; it shares no window with block 100.
    const late = at(2, 110, 30n * XMR, { minor: 2 });
    await tip(111);
    expect(row(early)).toMatchObject({ state: 'attested', requiredConfirmations: 10 });
    expect(row(late)).toMatchObject({ state: 'confirming', requiredConfirmations: 10 });
    expect(signedMints()).toHaveLength(1);
  });

  it('outputs that are never credited still count for the window (below the minimum, unknown route, time-locked)', async () => {
    at(1, 100, 49n * XMR, { minor: 9 });
    at(2, 101, 1n * XMR - 1n, { unlockTime: 500n, unlocked: false });
    const o = at(3, 102, 2n);
    const p = at(4, 103, 1n * XMR, { minor: 2 });
    await tip(113);
    expect(row(p)).toMatchObject({ state: 'confirming', requiredConfirmations: 30 });
    expect(row(o)?.requiredConfirmations).toBe(30);
    expect(signedMints()).toHaveLength(0);
  });

  it('change returning to the vault primary address does not slow deposits down', async () => {
    at(1, 100, 900n * XMR, { minor: 0 });
    const o = at(2, 100, 1n * XMR);
    await tip(110);
    expect(row(o)).toMatchObject({ state: 'attested', requiredConfirmations: 10 });
  });

  it('reorganisation: a deposit that moves next to another one is decided again from the new chain', async () => {
    const a = at(1, 100, 30n * XMR);
    const b = at(2, 115, 30n * XMR, { minor: 2 });
    await tip(109);
    expect(row(a)?.requiredConfirmations).toBe(10);
    // The chain is replaced from block 100 on: `a` is now in block 108, seven blocks from `b`.
    (bed.vault.outputs[0] as { blockHeight: number }).blockHeight = 108;
    await tip(118);
    expect(row(a)).toMatchObject({ state: 'confirming', blockHeight: 108, requiredConfirmations: 30 });
    expect(row(b)?.requiredConfirmations ?? 30).toBe(30);
    expect(signedMints()).toHaveLength(0);
    await tip(138);
    expect(row(a)?.state).toBe('attested');
  });

  it('reorganisation the other way: when the neighbour leaves the chain the deposit returns to the fast lane', async () => {
    const a = at(1, 100, 30n * XMR);
    at(2, 104, 30n * XMR, { minor: 2 });
    await tip(108);
    expect(row(a)?.requiredConfirmations).toBe(30);
    bed.vault.outputs.pop();
    await tip(110);
    expect(row(a)).toMatchObject({ state: 'attested', requiredConfirmations: 10 });
  });

  it('the reorg guard uses the lane: a slow deposit whose transaction has fewer than 30 confirmations on the node is not signed', async () => {
    const o = at(1, 100, 80n * XMR);
    bed.vault.heights = { wallet: 130, daemon: 130, synced: true };
    // The node reports the transaction with 12 confirmations only.
    bed.vault.txs.set(o.txid, { ...(bed.vault.txs.get(o.txid) as NonNullable<ReturnType<typeof bed.vault.txs.get>>), confirmations: 12 });
    await watcher.scan();
    await watcher.scan();
    expect(row(o)?.state).toBe('confirming');
    expect(signedMints()).toHaveLength(0);
    expect(bed.logs.some((l) => String(l.msg).startsWith('reorg guard'))).toBe(true);
  });

  it('the public API shows the lane and the confirmations each deposit needs, and the rule', async () => {
    const small = at(1, 60, 1n * XMR);
    const big = at(2, 100, 70n * XMR, { minor: 2 });
    await tip(112);
    const api = createApi({ ctx: bed.ctx, peerServer: {} as PeerServer, relayer: {} as Relayer, watcher, healthy: () => true });
    const lanes = { fast: { confirmations: 10 }, slow: { confirmations: 30 }, largeAmount: (50n * XMR).toString(), windowBlocks: 10 };
    const r1 = (await api.handle('GET', '/v1/deposits?route=1', '', 'c')).body as { requiredConfirmations: number; lanes: unknown; deposits: Record<string, unknown>[] };
    expect(r1.requiredConfirmations).toBe(10);
    expect(r1.lanes).toEqual(lanes);
    expect(r1.deposits[0]).toMatchObject({ outPubKey: small.pubkey, lane: 'fast', requiredConfirmations: 10, windowAmount: (1n * XMR).toString(), state: 'attested' });
    const r2 = (await api.handle('GET', '/v1/deposits?route=2', '', 'c')).body as { deposits: Record<string, unknown>[] };
    expect(r2.deposits[0]).toMatchObject({ outPubKey: big.pubkey, lane: 'slow', requiredConfirmations: 30, confirmations: 12, windowAmount: (70n * XMR).toString(), state: 'confirming' });
    const status = (await api.handle('GET', '/v1/status', '', 'c')).body as { depositConfirmations: number; depositLanes: unknown };
    expect(status.depositConfirmations).toBe(10);
    expect(status.depositLanes).toEqual(lanes);
  });
});
