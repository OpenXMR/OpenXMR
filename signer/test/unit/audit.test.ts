// SPDX-License-Identifier: GPL-3.0-or-later
// SG-13 (queue watcher veto), SG-21 (solvency auditor), SG-22 (reserve report), SG-24 (signing failures).
import type { Address } from 'viem';
import { beforeEach, describe, expect, it } from 'vitest';
import { QueueWatcher } from '../../src/audit/queueWatcher.js';
import { SolvencyAuditor } from '../../src/audit/solvency.js';
import { recordPeer } from '../../src/context.js';
import { DepositWatcher } from '../../src/deposits/watcher.js';
import { toBytes32 } from '../../src/evm/eip712.js';
import { hex32, output, refreshChain, TEST_ADDRESSES, testBed, xmrAddress, XMR, type TestBed } from './helpers.js';

let bed: TestBed;
let deposits: DepositWatcher;
let queue: QueueWatcher;

beforeEach(() => {
  bed = testBed();
  deposits = new DepositWatcher(bed.ctx);
  queue = new QueueWatcher(bed.ctx, () => deposits.scan());
  bed.ctx.store.setMeta('covered_index', '50');
});

/** An attested deposit in this signer's own store. */
async function attestedDeposit(n = 1, amount = 200n * XMR) {
  const o = output(n, { amount, blockHeight: 60 });
  bed.vault.outputs.push(o);
  bed.vault.confirm(o);
  await deposits.scan();
  await deposits.scan();
  expect(bed.ctx.store.liveDeposit(o.pubkey)?.state).toBe('attested');
  return o;
}
/** A MintQueued event on the fake bridge. */
function queued(outPubkey: string, txid: string, amount: bigint, route = 1): void {
  bed.evm.queued.push({ outPubKey: toBytes32(outPubkey), routeIndex: route, amount, txid: toBytes32(txid), executableAt: BigInt(bed.evm.chain.blockTime + 600), blockNumber: bed.evm.chain.block });
  bed.evm.deposits.set(toBytes32(outPubkey), 'queued');
}
const sentFns = () => bed.evm.sent.map((s) => s.fn);
const queuedRow = (key: string) => bed.ctx.store.queuedMints('open', 'approved', 'vetoed', 'executed', 'cancelled').find((q) => q.outPubkey === key);

describe('queue watcher (SG-13)', () => {
  it('approves a queued mint that matches a deposit this signer accepted: same key, route, amount and txid', async () => {
    const o = await attestedDeposit();
    queued(o.pubkey, o.txid, o.amount);
    await queue.run();
    expect(queuedRow(o.pubkey)?.state).toBe('approved');
    expect(sentFns()).toEqual([]);
  });

  it('vetoes a queued mint whose amount, route or transaction differs from the recorded deposit: cancel, then pause', async () => {
    for (const forge of ['amount', 'route', 'txid'] as const) {
      bed = testBed();
      deposits = new DepositWatcher(bed.ctx);
      queue = new QueueWatcher(bed.ctx, () => deposits.scan());
      bed.ctx.store.setMeta('covered_index', '50');
      bed.evm.routes.set(2, TEST_ADDRESSES[3] as Address);
      const o = await attestedDeposit();
      queued(o.pubkey, forge === 'txid' ? hex32(0xbad) : o.txid, forge === 'amount' ? o.amount + 1n : o.amount, forge === 'route' ? 2 : 1);
      await queue.run();
      expect(sentFns()).toEqual(['cancelQueuedMint', 'pause']);
      expect(bed.evm.sent[0]?.args).toEqual([toBytes32(o.pubkey)]);
      expect(queuedRow(o.pubkey)?.state).toBe('vetoed');
      expect(bed.logs.some((l) => l.level === 'error' && String(l.msg).startsWith('VETO'))).toBe(true);
    }
  });

  it('vetoes a queued mint for a deposit this signer rejected', async () => {
    const o = output(1, { amount: 200n * XMR, blockHeight: 60, unlockTime: 5000n });
    bed.vault.outputs.push(o);
    await deposits.scan();
    queued(o.pubkey, o.txid, o.amount);
    await queue.run();
    expect(sentFns()).toEqual(['cancelQueuedMint', 'pause']);
  });

  it('does not veto a deposit it rejected only for "deposit predates route": that says when this signer looked, not what the deposit is', async () => {
    bed.ctx.store.recordRoute(2, TEST_ADDRESSES[3] as string, 95);
    bed.evm.routes.set(2, TEST_ADDRESSES[3] as Address);
    const o = output(1, { amount: 200n * XMR, blockHeight: 60, minor: 2 });
    bed.vault.outputs.push(o);
    bed.vault.confirm(o);
    await deposits.scan();
    await deposits.scan();
    expect(bed.ctx.store.liveDeposit(o.pubkey)).toMatchObject({ state: 'rejected', reason: 'deposit predates route' });
    queued(o.pubkey, o.txid, o.amount, 2);
    await queue.run();
    expect(sentFns()).toEqual([]);
    expect(queuedRow(o.pubkey)?.state).toBe('open');
  });

  it('after a veto the bridge can queue the same deposit again (next attempt); it is checked again', async () => {
    queued(hex32(0xf0), hex32(0xf1), 500n * XMR);
    await queue.run();
    expect(queuedRow(hex32(0xf0))?.state).toBe('vetoed');
    expect(await bed.evm.mintAttempt(toBytes32(hex32(0xf0)))).toBe(1);
    bed.evm.chain.paused = false;
    bed.evm.chain.block += 5n;
    queued(hex32(0xf0), hex32(0xf1), 500n * XMR);
    (bed.evm.queued[1] as { blockNumber: bigint }).blockNumber = bed.evm.chain.block;
    await refreshChain(bed);
    await queue.run();
    expect(sentFns()).toEqual(['cancelQueuedMint', 'pause', 'cancelQueuedMint', 'pause']);
  });

  it('vetoes a queued mint whose transaction this signer\'s node does not have (forged with stolen keys)', async () => {
    queued(hex32(0xf0), hex32(0xf1), 500n * XMR);
    await queue.run();
    expect(sentFns()).toEqual(['cancelQueuedMint', 'pause']);
    expect(queuedRow(hex32(0xf0))).toMatchObject({ state: 'vetoed', note: expect.stringContaining('does not exist') as string });
  });

  it('does not veto while it cannot be sure: wallet not synchronised, or route not yet covered', async () => {
    queued(hex32(0xf0), hex32(0xf1), 500n * XMR);
    bed.vault.heights = { wallet: 99, daemon: 100, synced: false };
    await queue.run();
    expect(queuedRow(hex32(0xf0))).toMatchObject({ state: 'open', note: expect.stringContaining('not synchronised') as string });
    bed.vault.heights = { wallet: 100, daemon: 100, synced: true };
    bed.ctx.store.setMeta('covered_index', '0');
    await queue.run();
    expect(queuedRow(hex32(0xf0))).toMatchObject({ state: 'open', note: expect.stringContaining('not covered') as string });
    expect(sentFns()).toEqual([]);
    bed.ctx.store.setMeta('covered_index', '50');
    await queue.run();
    expect(sentFns()).toEqual(['cancelQueuedMint', 'pause']);
  });

  it('neither vetoes nor approves a deposit it knows with the same data but has not accepted yet', async () => {
    const o = output(1, { amount: 200n * XMR, blockHeight: 96 });
    bed.vault.outputs.push(o);
    bed.vault.confirm(o);
    await deposits.scan();
    queued(o.pubkey, o.txid, o.amount);
    await queue.run();
    expect(queuedRow(o.pubkey)).toMatchObject({ state: 'open' });
    expect(sentFns()).toEqual([]);
    // Once its own confirmations are reached it attests, and then approves.
    bed.vault.heights = { wallet: 126, daemon: 126, synced: true };
    bed.vault.confirm(o);
    await deposits.scan();
    await queue.run();
    expect(queuedRow(o.pubkey)?.state).toBe('approved');
  });

  it('a transaction that exists but is unknown to the wallet is rescanned first; a missed deposit is rescued, not vetoed', async () => {
    const o = output(1, { amount: 200n * XMR, blockHeight: 60 });
    bed.vault.confirm(o);
    queued(o.pubkey, o.txid, o.amount);
    // The wallet "finds" the output only after the rescan.
    bed.vault.rescanTx = async (txid: string) => {
      bed.vault.calls.push(`rescan:${txid}`);
      bed.vault.outputs.push(o);
    };
    await queue.run();
    expect(bed.vault.calls).toContain(`rescan:${o.txid}`);
    expect(sentFns()).toEqual([]);
    expect(queuedRow(o.pubkey)?.state).toBe('open');
    // The deposit watcher's next pass attests the rescued output; the queue watcher then approves.
    await deposits.scan();
    await queue.run();
    expect(bed.ctx.store.liveDeposit(o.pubkey)?.state).toBe('attested');
    expect(queuedRow(o.pubkey)?.state).toBe('approved');
    expect(bed.vault.calls.filter((c) => c.startsWith('rescan'))).toHaveLength(1);
  });

  it('a transaction that exists but holds no such output is vetoed after the rescan', async () => {
    const o = output(1, { amount: 200n * XMR, blockHeight: 60 });
    bed.vault.confirm(o);
    queued(hex32(0xabc), o.txid, o.amount);
    await queue.run();
    expect(sentFns()).toEqual([]);
    await queue.run();
    expect(sentFns()).toEqual(['cancelQueuedMint', 'pause']);
  });

  it('a queued mint that was executed or cancelled meanwhile is closed without a transaction; no second pause', async () => {
    queued(hex32(0xf0), hex32(0xf1), 500n * XMR);
    bed.evm.deposits.set(toBytes32(hex32(0xf0)), 'none');
    await queue.run();
    expect(queuedRow(hex32(0xf0))?.state).toBe('cancelled');
    queued(hex32(0xf2), hex32(0xf3), 500n * XMR);
    bed.evm.chain.block += 1n;
    (bed.evm.queued[1] as { blockNumber: bigint }).blockNumber = bed.evm.chain.block;
    bed.evm.chain.paused = true;
    await refreshChain(bed);
    await queue.run();
    expect(sentFns()).toEqual(['cancelQueuedMint']);
  });
});

describe('solvency auditor (SG-21) and reserves (SG-22)', () => {
  let auditor: SolvencyAuditor;
  const vaultHolds = (amount: bigint, importNeeded = false) => {
    bed.vault.outputs = [output(1, { amount })];
    bed.vault.balance = { balance: amount, unlocked: amount, importNeeded };
  };
  beforeEach(() => {
    auditor = new SolvencyAuditor(bed.ctx);
  });

  it('balance >= supply + pending: solvent, no pause, and the reserve report lists every output', async () => {
    vaultHolds(10n * XMR);
    bed.evm.chain.totalSupply = 7n * XMR;
    bed.evm.chain.pendingWithdrawals = 3n * XMR;
    expect(await auditor.audit()).toMatchObject({ evaluated: true, solvent: true, balance: 10n * XMR, supply: 7n * XMR, pending: 3n * XMR, inFlight: 0n });
    expect(sentFns()).toEqual([]);
    expect(bed.ctx.reserves).toMatchObject({
      trusted: true, solvent: true, vaultBalance: (10n * XMR).toString(), supply: (7n * XMR).toString(), pendingWithdrawals: (3n * XMR).toString(),
      outputs: [{ outputKey: hex32(0x1001), amount: (10n * XMR).toString(), height: 90, isSpent: false, spent: null }],
    });
  });

  it('forced mismatch: balance + in flight < supply + pending -> pause() after the grace period, logged at error level', async () => {
    vaultHolds(10n * XMR);
    bed.evm.chain.totalSupply = 10n * XMR + 1n;
    expect(await auditor.audit()).toMatchObject({ evaluated: true, solvent: false, paused: false });
    expect(sentFns()).toEqual([]);
    // The alarm is raised from the first failed check: no payout is proposed or co-signed, also inside the grace period.
    expect(bed.ctx.solvencyAlarm).toBe(true);
    bed.clock.t += 29_000;
    expect(await auditor.audit()).toMatchObject({ solvent: false, paused: false });
    bed.clock.t += 2_000;
    expect(await auditor.audit()).toMatchObject({ solvent: false, paused: true });
    expect(sentFns()).toEqual(['pause']);
    expect(bed.logs.filter((l) => l.level === 'error' && String(l.msg).startsWith('SOLVENCY VIOLATION'))).toHaveLength(1);
    // Already paused: no second transaction.
    bed.clock.t += 5_000;
    await auditor.audit();
    expect(sentFns()).toEqual(['pause']);
  });

  it('a violation that disappears inside the grace period does not pause', async () => {
    vaultHolds(10n * XMR);
    bed.evm.chain.totalSupply = 11n * XMR;
    await auditor.audit();
    bed.clock.t += 20_000;
    bed.evm.chain.totalSupply = 10n * XMR;
    expect(await auditor.audit()).toMatchObject({ solvent: true });
    expect(bed.ctx.solvencyAlarm).toBe(false);
    bed.clock.t += 20_000;
    bed.evm.chain.totalSupply = 11n * XMR;
    expect(await auditor.audit()).toMatchObject({ solvent: false, paused: false });
    expect(sentFns()).toEqual([]);
  });

  it('the balance is not trusted while outputs await an info exchange or heights differ: no verdict, no pause', async () => {
    vaultHolds(1n * XMR, true);
    bed.evm.chain.totalSupply = 100n * XMR;
    bed.clock.t += 100_000;
    await refreshChain(bed);
    expect(await auditor.audit()).toMatchObject({ evaluated: false, why: expect.stringContaining('info exchange') as string });
    vaultHolds(1n * XMR, false);
    bed.vault.heights = { wallet: 99, daemon: 100, synced: false };
    expect(await auditor.audit()).toMatchObject({ evaluated: false, why: expect.stringContaining('heights') as string });
    expect(bed.ctx.reserves).toMatchObject({ trusted: false, solvent: null });
    expect(sentFns()).toEqual([]);
  });

  it('payouts of an earlier vault do not disturb the books of this one (signer rotation)', async () => {
    const store = bed.ctx.store;
    // 50 XMR were paid long ago from another vault: Paid on the bridge, unknown to this wallet.
    store.insertWithdrawal({ id: 1n, requester: '0xr', amount: 50n * XMR, xmrAddress: xmrAddress(1), blockNumber: 1n, requestedAt: 0n, decision: 'pay', reason: null });
    store.setWithdrawalStatus(1n, 'paid', hex32(0x777));
    store.insertWithdrawal({ id: 2n, requester: '0xr', amount: 1n * XMR, xmrAddress: xmrAddress(2), blockNumber: 2n, requestedAt: 0n, decision: 'pay', reason: null });
    vaultHolds(9n * XMR);
    bed.vault.outgoing = [{ txid: hex32(0x52), height: 99, amount: 1n * XMR - 7n, fee: 7n }];
    bed.evm.chain.totalSupply = 9n * XMR;
    bed.evm.chain.pendingWithdrawals = 1n * XMR;
    expect(await auditor.audit()).toMatchObject({ solvent: true, inFlight: 1n * XMR });
  });

  it('payouts in flight: what the wallet sent out minus what the bridge has as Paid', async () => {
    const store = bed.ctx.store;
    for (const [id, amount, status] of [[1n, 2n * XMR, 'paid'], [2n, 1n * XMR, 'pending']] as const) {
      store.insertWithdrawal({ id, requester: '0xr', amount, xmrAddress: xmrAddress(Number(id)), blockNumber: 1n, requestedAt: 0n, decision: 'pay', reason: null });
      if (status === 'paid') store.setWithdrawalStatus(id, 'paid', hex32(0x51));
    }
    // 10 XMR came in; 2 XMR were paid and marked; 1 XMR is in the pool, its withdrawal still Pending.
    vaultHolds(7n * XMR);
    bed.vault.outgoing = [
      { txid: hex32(0x51), height: 95, amount: 2n * XMR - 5n, fee: 5n },
      { txid: hex32(0x52), height: null, amount: 1n * XMR - 7n, fee: 7n },
    ];
    bed.evm.chain.totalSupply = 7n * XMR;
    bed.evm.chain.pendingWithdrawals = 1n * XMR;
    expect(await auditor.audit()).toMatchObject({ solvent: true, inFlight: 1n * XMR });
    // Marked paid: the in-flight amount and the pending total fall together.
    store.setWithdrawalStatus(2n, 'paid', hex32(0x52));
    bed.evm.chain.pendingWithdrawals = 0n;
    expect(await auditor.audit()).toMatchObject({ solvent: true, inFlight: 0n });
    // The same books expose a payout that no withdrawal explains.
    bed.vault.balance = { balance: 6n * XMR, unlocked: 6n * XMR, importNeeded: false };
    expect(await auditor.audit()).toMatchObject({ solvent: false });
  });

  it('for a payout this signer built, the amount that left the vault is taken from its own plan (self-payments stay inside)', async () => {
    const store = bed.ctx.store;
    store.insertWithdrawal({ id: 1n, requester: '0xr', amount: 1n * XMR, xmrAddress: xmrAddress(1), blockNumber: 1n, requestedAt: 0n, decision: 'pay', reason: null });
    store.recordSet({
      setId: 's1', role: 'leader', leader: TEST_ADDRESSES[0] as string, slot: 1, state: 'signed', plan: { withdrawals: [{ id: '1', address: xmrAddress(1), amount: XMR.toString() }], selfPayments: [(2n * XMR).toString()] },
      inputs: [{ pubkey: hex32(0x1001), keyImage: hex32(0x3001) }], extra: '01', fee: 9n, txset: 'aa', complete: true, txid: hex32(0x60), txidOwn: true, txKey: null, conflictTxid: null, note: null,
    }, XMR);
    vaultHolds(9n * XMR);
    // The building wallet reports amount = payout + self-payment while the transaction is young.
    bed.vault.outgoing = [{ txid: hex32(0x60), height: null, amount: 3n * XMR - 9n, fee: 9n }];
    bed.evm.chain.totalSupply = 9n * XMR;
    bed.evm.chain.pendingWithdrawals = 1n * XMR;
    expect(await auditor.audit()).toMatchObject({ solvent: true, inFlight: 1n * XMR });
    bed.evm.chain.totalSupply = 9n * XMR + 1n;
    expect(await auditor.audit()).toMatchObject({ solvent: false });
  });

  it('outgoing history is read once: older transactions are kept as a checkpoint', async () => {
    vaultHolds(10n * XMR);
    bed.vault.heights = { wallet: 1000, daemon: 1000, synced: true };
    bed.vault.outgoing = [{ txid: hex32(0x51), height: 500, amount: 3n * XMR, fee: 1n }, { txid: hex32(0x52), height: 990, amount: 1n * XMR, fee: 1n }];
    expect((await auditor.audit()).inFlight).toBe(4n * XMR + 2n);
    expect(bed.vault.calls.filter((c) => c.startsWith('outgoing'))).toEqual(['outgoing:0']);
    expect((await auditor.audit()).inFlight).toBe(4n * XMR + 2n);
    expect(bed.vault.calls.filter((c) => c.startsWith('outgoing'))).toEqual(['outgoing:0', 'outgoing:900']);
  });

  it('reserve report: a spent output carries its key image and the spending transaction', async () => {
    const spent = output(1, { amount: 3n * XMR, spent: true });
    bed.vault.outputs = [spent, output(2, { amount: 4n * XMR })];
    bed.vault.balance = { balance: 4n * XMR, unlocked: 4n * XMR, importNeeded: false };
    bed.vault.outgoing = [{ txid: hex32(0x51), height: 95, amount: 3n * XMR - 1n, fee: 1n }];
    bed.vault.txs.set(hex32(0x51), { txid: hex32(0x51), inPool: false, blockHeight: 95, blockHash: hex32(9), confirmations: 5, keyImages: [spent.keyImage], extra: '01', fee: 1n, unlockTime: 0n, doubleSpendSeen: false });
    await auditor.audit();
    expect(bed.ctx.reserves?.outputs).toEqual([
      { outputKey: spent.pubkey, amount: (3n * XMR).toString(), height: 90, txid: spent.txid, route: 1, isSpent: true, spent: { keyImage: spent.keyImage, txid: hex32(0x51) } },
      { outputKey: hex32(0x1002), amount: (4n * XMR).toString(), height: 90, txid: hex32(0x2002), route: 1, isSpent: false, spent: null },
    ]);
  });
});

describe('signing-failure monitoring (SG-24)', () => {
  it('counts refused and failed rounds per peer and logs at error level from the threshold on', () => {
    const peer = TEST_ADDRESSES[1] as Address;
    recordPeer(bed.ctx, peer, 'refused', 'payout/sign: fee-too-high');
    recordPeer(bed.ctx, peer, 'failed', 'payout/sign: timeout');
    expect(bed.logs.filter((l) => l.level === 'error')).toHaveLength(0);
    recordPeer(bed.ctx, peer, 'failed', 'sync/export: timeout');
    expect(bed.ctx.failures.get(peer)).toEqual({ refused: 1, failed: 2, consecutive: 3, objections: 0, consecutiveObjections: 0, lastError: 'sync/export: timeout' });
    expect(bed.logs.filter((l) => l.level === 'error' && l.peer === peer)).toHaveLength(1);
    recordPeer(bed.ctx, peer, 'ok');
    expect(bed.ctx.failures.get(peer)).toMatchObject({ refused: 1, failed: 2, consecutive: 0 });
    recordPeer(bed.ctx, peer, 'failed', 'x');
    expect(bed.logs.filter((l) => l.level === 'error')).toHaveLength(1);
  });
});
