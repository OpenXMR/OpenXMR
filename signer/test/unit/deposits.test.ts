// SPDX-License-Identifier: GPL-3.0-or-later
// SG-07, SG-08, SG-09: deposit rules with a mocked wallet. Every rule of SPEC 5.2 has a named test.
import type { Hex } from 'viem';
import { beforeEach, describe, expect, it } from 'vitest';
import { beats, REASONS } from '../../src/deposits/rules.js';
import { DepositWatcher } from '../../src/deposits/watcher.js';
import { toBytes32 } from '../../src/evm/eip712.js';
import { NOTES, Relayer } from '../../src/relayer/relayer.js';
import { hex32, output, refreshChain, TEST_ADDRESSES, TEST_KEYS, testBed, XMR, type TestBed } from './helpers.js';
import { signMessage } from '../../src/evm/eip712.js';

let bed: TestBed;
let watcher: DepositWatcher;

/** Puts one output into the mock wallet at `confirmations` and registers its transaction on the mock node. */
function seed(n: number, confirmations: number, over: Parameters<typeof output>[1] = {}) {
  const o = output(n, { blockHeight: bed.vault.heights.daemon - confirmations, ...over });
  bed.vault.outputs.push(o);
  bed.vault.confirm(o);
  return o;
}
const signedMints = () => bed.evm.signedMessages.filter((m) => m.primaryType === 'Mint');
const row = (o: { pubkey: string }) => bed.ctx.store.liveDeposit(o.pubkey);
/** Two scans: the first records an output, the second may attest it. */
const scanTwice = async () => {
  await watcher.scan();
  await watcher.scan();
};

beforeEach(() => {
  bed = testBed();
  watcher = new DepositWatcher(bed.ctx);
});

describe('deposit watcher: acceptance', () => {
  it('attests an output only after DEPOSIT_CONFIRMATIONS', async () => {
    const o = seed(1, 9);
    await scanTwice();
    expect(row(o)).toMatchObject({ state: 'confirming' });
    expect(signedMints()).toHaveLength(0);

    bed.vault.heights = { wallet: 101, daemon: 101, synced: true };
    bed.vault.confirm(o);
    await watcher.scan();
    expect(row(o)).toMatchObject({ state: 'attested', reason: null });
    expect(signedMints()).toEqual([{ primaryType: 'Mint', message: { outPubKey: toBytes32(o.pubkey), txid: toBytes32(o.txid), routeIndex: 1, recipient: TEST_ADDRESSES[3], amount: 2n * XMR, attempt: 0, epoch: 1n } }]);
    const signature = bed.ctx.store.attestation(o.pubkey, 1n, 0) as Hex;
    expect(await bed.evm.recover(signedMints()[0] as never, signature)).toBe(TEST_ADDRESSES[0]);
  });

  it('signs exactly once per epoch, signs again after a signer rotation, and follows the mint', async () => {
    const o = seed(1, 12);
    await scanTwice();
    await watcher.scan();
    await watcher.scan();
    expect(signedMints()).toHaveLength(1);
    expect(bed.ctx.store.attestationCount(o.pubkey)).toBe(1);

    bed.evm.chain.epoch = 2n;
    await refreshChain(bed);
    await watcher.scan();
    await watcher.scan();
    expect(signedMints()).toHaveLength(2);
    expect(bed.ctx.store.attestation(o.pubkey, 1n, 0)).not.toBe(bed.ctx.store.attestation(o.pubkey, 2n, 0));
    expect(bed.ctx.store.attestationCount(o.pubkey)).toBe(2);

    bed.evm.deposits.set(toBytes32(o.pubkey), 'minted');
    bed.evm.chain.epoch = 3n;
    await refreshChain(bed);
    await watcher.scan();
    expect(row(o)).toMatchObject({ state: 'minted' });
    expect(signedMints()).toHaveLength(2);
  });

  it('two outputs of one transaction are two deposits', async () => {
    const a = seed(1, 12);
    const b = seed(2, 12, { txid: a.txid, amount: 1n * XMR });
    await scanTwice();
    expect(signedMints().map((m) => (m.message as { outPubKey: string }).outPubKey)).toEqual([toBytes32(a.pubkey), toBytes32(b.pubkey)]);
  });
});

describe('deposit watcher: outputs that are recorded with a reason and never signed', () => {
  const expectRejected = async (o: { pubkey: string }, reason: string) => {
    await scanTwice();
    await watcher.scan();
    expect(row(o)).toMatchObject({ state: 'rejected' });
    expect(row(o)?.reason).toContain(reason);
    expect(signedMints()).toHaveLength(0);
    expect(bed.ctx.store.attestationCount(o.pubkey)).toBe(0);
  };

  it('non-zero unlock time (time-locked output)', async () => {
    await expectRejected(seed(1, 50, { unlockTime: 756n, unlocked: false }), REASONS.locked);
  });
  it('a coinbase output', async () => {
    await expectRejected(seed(1, 80, { transferType: 'block', unlockTime: 0n }), REASONS.coinbase);
  });
  it('below minDeposit', async () => {
    await expectRejected(seed(1, 12, { amount: XMR / 1000n - 1n }), REASONS.belowMin);
  });
  it('account other than 0', async () => {
    await expectRejected(seed(1, 12, { major: 1 }), REASONS.account);
  });
  it('subaddress index 0 (the vault primary address)', async () => {
    await expectRejected(seed(1, 12, { minor: 0 }), REASONS.index0);
  });
  it('unknown route', async () => {
    await expectRejected(seed(1, 12, { minor: 7 }), REASONS.noRoute);
  });
  it('zero amount', async () => {
    await expectRejected(seed(1, 12, { amount: 0n }), REASONS.zero);
  });

  it('duplicate output key (burning bug): a deposit that is attested keeps its place; the later output is rejected', async () => {
    const first = seed(1, 12);
    await scanTwice();
    expect(row(first)).toMatchObject({ state: 'attested' });
    // The wallet now reports another, larger output under the same one-time key.
    bed.vault.outputs = [output(1, { txid: hex32(0xdead), globalIndex: 999, amount: 50n * XMR, blockHeight: 95 })];
    await scanTwice();
    const rows = bed.ctx.store.depositsByRoute(1);
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.duplicate)).toMatchObject({ state: 'rejected', reason: 'duplicate output key', amount: 50n * XMR });
    expect(row(first)).toMatchObject({ state: 'attested', txid: first.txid });
    expect(signedMints()).toHaveLength(1);
    expect(bed.logs.some((l) => l.level === 'error' && String(l.msg).includes('second output'))).toBe(true);
  });

  it('duplicate output key before attestation: the first on the chain is credited, the one the vault can spend; a later, LARGER one is rejected', async () => {
    const first = seed(1, 3);
    await watcher.scan();
    // The vault daemon lists both and marks the later one as not spendable, whatever its amount.
    const large = output(1, { txid: hex32(0xdead), globalIndex: 999, amount: 50n * XMR, blockHeight: 98, frozen: true });
    bed.vault.outputs.push(large);
    bed.vault.confirm(large);
    await scanTwice();
    expect(bed.ctx.store.depositsByRoute(1).find((r) => r.txid === large.txid)).toMatchObject({ state: 'rejected', duplicate: true, reason: 'duplicate output key', amount: 50n * XMR });
    expect(row(first)).toMatchObject({ state: 'confirming', txid: first.txid, amount: 2n * XMR });
    expect(signedMints()).toHaveLength(0);
    bed.vault.heights = { wallet: 128, daemon: 128, synced: true };
    for (const o of bed.vault.outputs) bed.vault.confirm(o);
    await scanTwice();
    expect(row(first)).toMatchObject({ state: 'attested' });
    // Exactly the spendable amount is credited: 2 XMR, never the 50 XMR the vault cannot pay out.
    expect(signedMints().map((m) => (m.message as { amount: bigint }).amount)).toEqual([2n * XMR]);
    expect(bed.ctx.store.depositsByRoute(1).filter((r) => r.state !== 'rejected')).toHaveLength(1);
  });

  it('duplicate output key: an EARLIER output found later (rescan, reorganisation) takes the place of one that is not attested yet, also when it is smaller', async () => {
    const later = seed(1, 3, { amount: 50n * XMR });
    await watcher.scan();
    expect(row(later)).toMatchObject({ state: 'confirming' });
    const earlier = output(1, { txid: hex32(0xdead), globalIndex: 5, amount: 1n * XMR, blockHeight: 80 });
    bed.vault.outputs = [earlier, { ...later, frozen: true }];
    bed.vault.confirm(earlier);
    await scanTwice();
    expect(row(earlier)).toMatchObject({ state: 'attested', txid: earlier.txid, amount: 1n * XMR });
    expect(bed.ctx.store.depositsByRoute(1).find((r) => r.txid === later.txid)).toMatchObject({ state: 'rejected', duplicate: true });
    expect(signedMints().map((m) => (m.message as { amount: bigint }).amount)).toEqual([1n * XMR]);
  });

  it('an output the vault reports as not spendable is never credited, also when it is the only one this signer sees with that key', async () => {
    const o = seed(1, 40, { frozen: true, amount: 9n * XMR });
    await scanTwice();
    expect(row(o)).toMatchObject({ state: 'rejected', reason: REASONS.unspendable });
    expect(signedMints()).toHaveLength(0);
  });

  it('duplicate output key before attestation: a smaller second output loses; both in one listing give one credit', async () => {
    const large = seed(1, 12, { amount: 9n * XMR });
    bed.vault.outputs.push(output(1, { txid: hex32(0xbeef), globalIndex: 801, amount: 1n * XMR, blockHeight: large.blockHeight }));
    await scanTwice();
    await watcher.scan();
    expect(row(large)).toMatchObject({ state: 'attested', amount: 9n * XMR });
    expect(bed.ctx.store.depositsByRoute(1).filter((r) => r.duplicate)).toMatchObject([{ amount: 1n * XMR, state: 'rejected', reason: 'duplicate output key' }]);
    expect(signedMints()).toHaveLength(1);
  });

  it('duplicate output key: the first on the chain wins (lowest height, then lowest global index), as in the vault daemon; the amount plays no part', () => {
    const a = { blockHeight: 10, globalIndex: 50, amount: 5n };
    expect(beats({ blockHeight: 9, globalIndex: 99 }, a)).toBe(true);
    expect(beats({ blockHeight: 11, globalIndex: 1 }, a)).toBe(false);
    expect(beats({ blockHeight: 10, globalIndex: 49 }, a)).toBe(true);
    expect(beats({ blockHeight: 10, globalIndex: 51 }, a)).toBe(false);
    expect(beats(a, a)).toBe(false);
  });

  it('a deposit in a block older than the moment its route was first seen registered ("deposit predates route")', async () => {
    bed.ctx.store.recordRoute(2, TEST_ADDRESSES[3] as string, 95);
    bed.evm.routes.set(2, TEST_ADDRESSES[3] as never);
    const early = seed(1, 12, { minor: 2 });
    const later = seed(2, 12, { minor: 2, blockHeight: 95 });
    bed.vault.heights = { wallet: 106, daemon: 106, synced: true };
    bed.vault.confirm(early);
    bed.vault.confirm(later);
    await scanTwice();
    expect(row(early)).toMatchObject({ state: 'rejected', reason: REASONS.predatesRoute });
    expect(row(later)).toMatchObject({ state: 'attested' });
    expect(signedMints()).toHaveLength(1);
  });

  it('wallet data that changes after the first sighting', async () => {
    const o = seed(1, 3);
    await watcher.scan();
    bed.vault.outputs = [{ ...o, amount: 9n * XMR }];
    await watcher.scan();
    expect(row(o)).toMatchObject({ state: 'rejected', reason: REASONS.changed, amount: 2n * XMR });
    expect(signedMints()).toHaveLength(0);
  });
});

describe('deposit watcher: fail closed', () => {
  it('reorg guard: not signed while the transaction is at another block hash, missing, or in the pool', async () => {
    const o = seed(1, 12);
    await watcher.scan();
    const tx = bed.vault.txs.get(o.txid);
    bed.vault.txs.set(o.txid, { ...(tx as NonNullable<typeof tx>), blockHash: hex32(0xf00d) });
    await watcher.scan();
    expect(signedMints()).toHaveLength(0);
    expect(row(o)).toMatchObject({ state: 'confirming', blockHash: hex32(0xf00d) });
    expect(bed.logs.some((l) => String(l.msg).startsWith('reorg guard'))).toBe(true);

    bed.vault.txs.delete(o.txid);
    await watcher.scan();
    bed.vault.txs.set(o.txid, { ...(tx as NonNullable<typeof tx>), inPool: true, blockHeight: null, blockHash: null, confirmations: 0 });
    await watcher.scan();
    expect(signedMints()).toHaveLength(0);

    // Back in the chain at the block that is now recorded: attested.
    bed.vault.txs.set(o.txid, { ...(tx as NonNullable<typeof tx>), blockHash: hex32(0xf00d) });
    await watcher.scan();
    expect(row(o)).toMatchObject({ state: 'attested' });
  });

  it('reorg: an output that moves to another block is counted again from the new block', async () => {
    const o = seed(1, 12);
    await watcher.scan();
    bed.vault.outputs = [{ ...o, blockHeight: 97 }];
    bed.vault.confirm({ ...o, blockHeight: 97 });
    await scanTwice();
    expect(row(o)).toMatchObject({ state: 'confirming', blockHeight: 97 });
    expect(signedMints()).toHaveLength(0);
  });

  it('a double-spend flag or a time lock reported by the node stops the signature', async () => {
    const o = seed(1, 12);
    await watcher.scan();
    const tx = bed.vault.txs.get(o.txid) as NonNullable<ReturnType<typeof bed.vault.txs.get>>;
    bed.vault.txs.set(o.txid, { ...tx, doubleSpendSeen: true });
    await watcher.scan();
    bed.vault.txs.set(o.txid, { ...tx, unlockTime: 5n });
    await watcher.scan();
    expect(signedMints()).toHaveLength(0);
  });

  it('nothing is processed while wallet and node heights differ', async () => {
    const o = seed(1, 12);
    bed.vault.heights = { wallet: 99, daemon: 100, synced: false };
    await scanTwice();
    expect(row(o)).toBeNull();
    expect(signedMints()).toHaveLength(0);
  });

  it('nothing is signed while the bridge is paused, the signer set differs from the configuration, or the chain view is stale', async () => {
    const o = seed(1, 12);
    bed.evm.chain.paused = true;
    await refreshChain(bed);
    await scanTwice();
    expect(row(o)).toMatchObject({ state: 'confirming' });

    bed.evm.chain.paused = false;
    bed.evm.chain.signers = [TEST_ADDRESSES[0], TEST_ADDRESSES[1], TEST_ADDRESSES[3]] as never;
    await refreshChain(bed);
    await scanTwice();
    bed.evm.chain.signers = TEST_ADDRESSES.slice(0, 3) as never;
    bed.evm.chain.threshold = 3;
    await refreshChain(bed);
    await scanTwice();
    bed.evm.chain.threshold = 2;
    await refreshChain(bed);
    bed.clock.t += 10 * 60_000;
    await scanTwice();
    expect(signedMints()).toHaveLength(0);

    await refreshChain(bed);
    await watcher.scan();
    expect(row(o)).toMatchObject({ state: 'attested' });
  });

  it('an output without transfer details is not decided at all', async () => {
    const o = seed(1, 12, { unlockTime: null, transferType: null, doubleSpendSeen: null });
    await scanTwice();
    expect(row(o)).toBeNull();
    expect(signedMints()).toHaveLength(0);
  });

  it('route coverage: the wallet table is extended to nextRouteIndex + ROUTE_MARGIN', async () => {
    bed.evm.chain.nextRouteIndex = 12;
    await refreshChain(bed);
    await watcher.coverRoutes();
    expect(bed.vault.covered).toBe(62);
    expect(bed.ctx.store.getMeta('covered_index')).toBe('62');
  });
});

describe('relayer', () => {
  const attested = async () => {
    const o = seed(1, 12);
    await scanTwice();
    return o;
  };
  const peerSignature = async (i: number) => signMessage(TEST_KEYS[i] as Hex, bed.evm.domain, signedMints()[0] as never);
  const relayerBed = () => {
    bed = testBed({ env: { RELAYER_ENABLED: 'true' } });
    watcher = new DepositWatcher(bed.ctx);
    // Slot of the test clock in which signer 1 (index 0) is leader, so the relayer acts at once.
    while (Math.floor(bed.clock.t / 60_000) % 3 !== 2) bed.clock.t += 60_000;
    bed.evm.chain.fetchedAt = bed.clock.t;
    bed.ctx.chain = { ...bed.evm.chain };
    return new Relayer(bed.ctx);
  };

  it('submits mint with exactly M signatures, sorted by signer address, each checked first', async () => {
    const relayer = relayerBed();
    const o = await attested();
    const good = await peerSignature(1);
    bed.peerAnswers.set('sigs/mint', (to) => ({ signature: to === TEST_ADDRESSES[1] ? good : null }));
    await relayer.run();
    const mint = bed.evm.sent.find((s) => s.fn === 'mint');
    expect(mint?.args.slice(0, 4)).toEqual([toBytes32(o.pubkey), toBytes32(o.txid), 1, 2n * XMR]);
    // 0x7099... (signer 2) sorts before 0xf39F... (signer 1).
    expect(mint?.args[4]).toEqual([good, bed.ctx.store.attestation(o.pubkey, 1n, 0)]);
  });

  it('does not use a peer signature that does not recover to that peer', async () => {
    const relayer = relayerBed();
    const o = await attested();
    const forged = await peerSignature(3);
    bed.peerAnswers.set('sigs/mint', () => ({ signature: forged }));
    await relayer.run();
    expect(bed.evm.sent).toHaveLength(0);
    expect(row(o)?.note).toContain('waiting for signatures (1 of 2)');
    expect(bed.ctx.failures.get(TEST_ADDRESSES[1] as never)?.failed).toBe(1);
  });

  it('reports "waiting for capacity" instead of submitting a mint that would exceed the supply cap', async () => {
    const relayer = relayerBed();
    const o = await attested();
    bed.evm.chain.totalSupply = bed.evm.chain.limits.supplyCap - 1n * XMR;
    bed.evm.chain.pendingWithdrawals = XMR / 2n;
    await refreshChain(bed);
    bed.peerAnswers.set('sigs/mint', async () => ({ signature: await peerSignature(1) }));
    await relayer.run();
    expect(row(o)?.note).toBe(NOTES.capacity);
    expect(bed.evm.sent).toHaveLength(0);
    // It keeps waiting and is submitted when capacity returns (review S-2).
    bed.evm.chain.pendingWithdrawals = 0n;
    bed.evm.chain.totalSupply = 0n;
    bed.clock.t += 60_000;
    await refreshChain(bed);
    while (Math.floor(bed.clock.t / 60_000) % 3 !== 2) bed.clock.t += 60_000;
    await refreshChain(bed);
    await relayer.run();
    expect(bed.evm.sent.map((s) => s.fn)).toEqual(['mint']);
    expect(row(o)?.note).toBeNull();
  });

  it('submits nothing while the bridge is paused', async () => {
    const relayer = relayerBed();
    const o = await attested();
    bed.evm.chain.paused = true;
    await refreshChain(bed);
    await relayer.run();
    expect(row(o)?.note).toBe(NOTES.paused);
    expect(bed.evm.sent).toHaveLength(0);
  });

  it('after a veto the deposit is signed again for the next attempt and relayed with those signatures', async () => {
    const relayer = relayerBed();
    const o = await attested();
    bed.evm.attempts.set(toBytes32(o.pubkey), 1);
    await watcher.scan();
    expect(signedMints().map((m) => (m.message as { attempt: number }).attempt)).toEqual([0, 1]);
    const peer = await signMessage(TEST_KEYS[1] as Hex, bed.evm.domain, signedMints()[1] as never);
    const asked: unknown[] = [];
    bed.peerAnswers.set('sigs/mint', (to, body) => {
      asked.push(body);
      return { signature: to === TEST_ADDRESSES[1] ? peer : null };
    });
    await relayer.run();
    expect(asked[0]).toMatchObject({ outPubKey: o.pubkey, epoch: '1', attempt: 1 });
    expect(bed.evm.sent.find((s) => s.fn === 'mint')?.args[4]).toEqual([peer, bed.ctx.store.attestation(o.pubkey, 1n, 1)]);
  });

  it('stops signing a deposit after MAX_MINT_ATTEMPTS vetoes and logs at error level', async () => {
    const o = seed(1, 12);
    await scanTwice();
    for (const attempt of [1, 2, 3]) {
      bed.evm.attempts.set(toBytes32(o.pubkey), attempt);
      await watcher.scan();
      await watcher.scan();
    }
    expect(signedMints().map((m) => (m.message as { attempt: number }).attempt)).toEqual([0, 1, 2]);
    expect(row(o)?.note).toContain('MAX_MINT_ATTEMPTS');
    expect(bed.logs.filter((l) => l.level === 'error' && String(l.msg).includes('vetoed too often'))).toHaveLength(1);
    // Parked, not abandoned (review S-2): listed for the status, and signed again when the epoch changes.
    expect(bed.ctx.store.depositsWithNote('parked').map((d) => d.outPubkey)).toEqual([o.pubkey]);
    expect(row(o)).toMatchObject({ state: 'attested' });
    bed.evm.chain.epoch = 2n;
    await refreshChain(bed);
    await watcher.scan();
    expect(signedMints().map((m) => [(m.message as { epoch: bigint }).epoch, (m.message as { attempt: number }).attempt])).toEqual([[1n, 0], [1n, 1], [1n, 2], [2n, 3]]);
    expect(row(o)?.note).toBeNull();
    expect(bed.ctx.store.depositsWithNote('parked')).toEqual([]);
    // In the new epoch the count starts again: three more vetoes park it again.
    for (const attempt of [4, 5, 6]) {
      bed.evm.attempts.set(toBytes32(o.pubkey), attempt);
      await watcher.scan();
    }
    expect(signedMints()).toHaveLength(6);
    expect(row(o)?.note).toContain('parked: vetoed 3 times in epoch 2');
  });

  it('after a signer rotation a queued mint of the old epoch is dropped and the deposit is signed for the new epoch', async () => {
    const o = seed(1, 12);
    await scanTwice();
    const key = toBytes32(o.pubkey);
    bed.evm.deposits.set(key, 'queued');
    bed.evm.queuedEpochs.set(key, 1n);
    await watcher.scan();
    expect(bed.evm.sent).toEqual([]);
    bed.evm.chain.epoch = 2n;
    await refreshChain(bed);
    await watcher.scan();
    expect(bed.evm.sent).toEqual([{ fn: 'dropStaleQueuedMint', args: [key] }]);
    await watcher.scan();
    expect(signedMints().map((m) => (m.message as { epoch: bigint }).epoch)).toEqual([1n, 2n]);
  });

  it('executes a queued mint only when it is due, still queued, and approved by this signer', async () => {
    const relayer = relayerBed();
    const key = hex32(0x51);
    bed.ctx.store.insertQueuedMint({ outPubkey: key, route: 1, amount: 200n * XMR, txid: hex32(0x52), executableAt: bed.evm.chain.blockTime + 100 });
    bed.evm.deposits.set(toBytes32(key), 'queued');
    await relayer.run();
    bed.ctx.store.updateQueuedMint(key, { state: 'approved' });
    await relayer.run();
    expect(bed.evm.sent).toHaveLength(0);
    bed.evm.chain.blockTime += 100;
    await refreshChain(bed);
    bed.clock.t += 60_000;
    await refreshChain(bed);
    await relayer.run();
    expect(bed.evm.sent.map((s) => s.fn)).toEqual(['executeQueuedMint']);
  });
});
