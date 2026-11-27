// SPDX-License-Identifier: GPL-3.0-or-later
// SG-14 to SG-20 with a mocked wallet: reader, refunds, leader, batching, fee split, the co-signer's
// independent check, never-pay-twice (also across a restart), settlement.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deriveSubaddress } from '@xmrdex/xmr-utils';
import type { Address, Hex } from 'viem';
import { beforeEach, describe, expect, it } from 'vitest';
import { configuredSigners } from '../../src/config.js';
import { requestsHash, toBytes32 } from '../../src/evm/eip712.js';
import { PeerRefusal, type PeerHandler, type PeerServer } from '../../src/peer/transport.js';
import type { SetPlan } from '../../src/store/store.js';
import type { TransferDescription, TxInfo } from '../../src/vault/backend.js';
import { acceptsLeader, isLeaderNow, leaderOf, slotOf } from '../../src/withdrawals/leader.js';
import { belongsToVault, decideWithdrawal, feeShares, MAX_DESTINATIONS, planSelfPayments, selectBatch, verifyTransfer } from '../../src/withdrawals/plan.js';
import { syncSettings, WithdrawalProcessor } from '../../src/withdrawals/processor.js';
import { requestHashOf, WithdrawalReader } from '../../src/withdrawals/reader.js';
import { coSign, hex32, integratedAddress, output, refreshChain, ROUNDS, TEST_ADDRESSES, testBed, VAULT_KEYS, xmrAddress, XMR, type TestBed } from './helpers.js';

const FEE = 3_000_000_001n;
const MAX_FEE = 5_000_000_000n;
const INPUT = output(1, { amount: 10n * XMR });

/** The description a wallet would give for a transaction that pays `plan` from INPUT. */
function describeTx(plan: SetPlan, over: Partial<TransferDescription> = {}): TransferDescription {
  const shares = feeShares(FEE, plan.withdrawals.length);
  const recipients = plan.withdrawals.map((w, i) => ({ address: w.address, amount: BigInt(w.amount) - (shares[i] as bigint) }));
  const selfTotal = plan.selfPayments.reduce((a, x) => a + BigInt(x), 0n);
  if (selfTotal > 0n) recipients.push({ address: VAULT_KEYS.address, amount: selfTotal });
  const amountOut = INPUT.amount - FEE;
  return {
    amountIn: INPUT.amount, amountOut, fee: FEE, changeAddress: VAULT_KEYS.address, changeAmount: amountOut - recipients.reduce((a, r) => a + r.amount, 0n),
    dummyOutputs: 0, extra: `01${'ab'.repeat(32)}`, paymentId: '', recipients, ringSize: 16,
    sources: [{ pubkey: INPUT.pubkey, amount: INPUT.amount, globalIndex: INPUT.globalIndex }], unlockTime: 0n, ...over,
  };
}
const planOf = (...items: [string, number, bigint][]): SetPlan => ({ withdrawals: items.map(([id, n, amount]) => ({ id, address: xmrAddress(n), amount: amount.toString() })), selfPayments: [] });
const check = (plan: SetPlan, d: TransferDescription | TransferDescription[], over: Record<string, unknown> = {}) =>
  verifyTransfer({
    descriptions: Array.isArray(d) ? d : [d], plan, vaultAddress: VAULT_KEYS.address, network: 'mainnet', outputs: [INPUT],
    maxFeePerPayout: 10_000_000_000n, maxSelfPayments: 3, minSplitAmount: XMR / 10n, ...over,
  });

describe('fee split, batching, change splitting (SG-16, SG-17)', () => {
  it('fee is split equally; the first payouts carry the remainder (the wallet rule, example of the RPC document)', () => {
    expect(feeShares(2_634_000_000n, 2)).toEqual([1_317_000_000n, 1_317_000_000n]);
    expect(1_500_000_000_000n - 1_317_000_000n).toBe(1_498_683_000_000n);
    expect(feeShares(10n, 3)).toEqual([4n, 3n, 3n]);
    expect(feeShares(11n, 3)).toEqual([4n, 4n, 3n]);
    expect(feeShares(7n, 1)).toEqual([7n]);
    expect(feeShares(FEE, 15).reduce((a, b) => a + b, 0n)).toBe(FEE);
  });

  it('a batch holds at most 15 payouts, oldest first, one per address', () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ id: BigInt(40 - i), address: xmrAddress(i % 6), amount: XMR }));
    const batch = selectBatch(many, MAX_DESTINATIONS);
    expect(batch.length).toBeLessThanOrEqual(15);
    expect(new Set(batch.map((b) => b.address)).size).toBe(batch.length);
    expect(batch[0]?.id).toBe(1n);
    const distinct = Array.from({ length: 20 }, (_, i) => ({ id: BigInt(i + 1), address: xmrAddress(i % 6, 'mainnet', i < 6 ? 'standard' : 'subaddress'), amount: XMR }));
    expect(selectBatch(distinct, MAX_DESTINATIONS).map((b) => b.id)).toEqual([1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n, 9n, 10n, 11n, 12n]);
    expect(selectBatch(many, 4)).toHaveLength(4);
  });

  it('a payout to an integrated address goes alone', () => {
    const list = [{ id: 1n, address: xmrAddress(0), amount: XMR }, { id: 2n, address: integratedAddress(1), amount: XMR }, { id: 3n, address: xmrAddress(2), amount: XMR }];
    expect(selectBatch(list, 15).map((b) => b.id)).toEqual([1n, 3n]);
    expect(selectBatch(list.slice(1), 15).map((b) => b.id)).toEqual([2n]);
  });

  it('self-payments restore MIN_UNLOCKED_OUTPUTS and are skipped when they would be dust', () => {
    const base = { unlockedBalance: 7n * XMR, payoutTotal: 1n * XMR, minOutputs: 3, minSplitAmount: XMR / 10n, freeSlots: 14 };
    expect(planSelfPayments({ ...base, spendableOutputs: 1 })).toEqual([2n * XMR, 2n * XMR]);
    expect(planSelfPayments({ ...base, spendableOutputs: 2 })).toEqual([(6n * XMR) / 4n]);
    expect(planSelfPayments({ ...base, spendableOutputs: 3 })).toEqual([]);
    expect(planSelfPayments({ ...base, spendableOutputs: 1, freeSlots: 1 })).toHaveLength(1);
    expect(planSelfPayments({ ...base, spendableOutputs: 1, unlockedBalance: XMR + XMR / 4n })).toEqual([XMR / 8n]);
    expect(planSelfPayments({ ...base, spendableOutputs: 1, unlockedBalance: XMR + XMR / 20n })).toEqual([]);
    expect(planSelfPayments({ ...base, spendableOutputs: 0 })).toEqual([]);
  });
});

describe('leader per time slot (SG-16)', () => {
  const sorted = [TEST_ADDRESSES[2], TEST_ADDRESSES[1], TEST_ADDRESSES[0]] as Address[];
  it('exactly one signer is leader in every slot, and the role rotates through the sorted set', () => {
    for (let slot = 0; slot < 30; slot++) {
      const t = slot * 60_000 + 5_000;
      expect(TEST_ADDRESSES.slice(0, 3).filter((a) => isLeaderNow(sorted, a as Address, t, 60))).toHaveLength(1);
      expect(leaderOf(sorted, slotOf(t, 60))).toBe(sorted[slot % 3]);
    }
  });
  it('a proposal is accepted only from the leader of the current slot, with a small clock tolerance', () => {
    const now = 100 * 60_000 + 30_000;
    const leader = leaderOf(sorted, 100);
    expect(acceptsLeader(sorted, leader, 100, now, 60, 2)).toBe(true);
    expect(acceptsLeader(sorted, leaderOf(sorted, 101), 100, now, 60, 2)).toBe(false);
    expect(acceptsLeader(sorted, leaderOf(sorted, 101), 101, now, 60, 2)).toBe(false);
    expect(acceptsLeader(sorted, leaderOf(sorted, 99), 99, now, 60, 2)).toBe(false);
    expect(acceptsLeader(sorted, leaderOf(sorted, 101), 101, 101 * 60_000 - 1_000, 60, 2)).toBe(true);
    expect(acceptsLeader(sorted, leaderOf(sorted, 101), 101, 101 * 60_000 - 3_000, 60, 2)).toBe(false);
  });
});

describe('address validation (SG-15)', () => {
  it('a wrong-network address, a bad checksum and a malformed string are refunded', () => {
    expect(decideWithdrawal(xmrAddress(0, 'testnet'), 'mainnet', VAULT_KEYS, XMR, MAX_FEE)).toMatchObject({ decision: 'refund', reason: expect.stringContaining('testnet') as string });
    expect(decideWithdrawal(xmrAddress(0, 'stagenet'), 'mainnet', VAULT_KEYS, XMR, MAX_FEE)).toMatchObject({ decision: 'refund' });
    const good = xmrAddress(0);
    const bad = good.slice(0, -1) + (good.endsWith('1') ? '2' : '1');
    expect(decideWithdrawal(bad, 'mainnet', VAULT_KEYS, XMR, MAX_FEE)).toMatchObject({ decision: 'refund', reason: expect.stringContaining('checksum') as string });
    expect(decideWithdrawal('4'.repeat(95), 'mainnet', VAULT_KEYS, XMR, MAX_FEE)).toMatchObject({ decision: 'refund' });
    expect(decideWithdrawal(good, 'mainnet', VAULT_KEYS, XMR, MAX_FEE)).toEqual({ decision: 'pay' });
    expect(decideWithdrawal(integratedAddress(2), 'mainnet', VAULT_KEYS, XMR, MAX_FEE)).toEqual({ decision: 'pay' });
    expect(decideWithdrawal(xmrAddress(1, 'mainnet', 'subaddress'), 'mainnet', VAULT_KEYS, XMR, MAX_FEE)).toEqual({ decision: 'pay' });
  });
  it('a withdrawal whose amount does not exceed the largest fee share is refunded', () => {
    expect(decideWithdrawal(xmrAddress(0), 'mainnet', VAULT_KEYS, MAX_FEE, MAX_FEE)).toMatchObject({ decision: 'refund', reason: expect.stringContaining('fee share') as string });
    expect(decideWithdrawal(xmrAddress(0), 'mainnet', VAULT_KEYS, MAX_FEE + 1n, MAX_FEE)).toEqual({ decision: 'pay' });
  });

  it('an address of the vault itself (primary or any subaddress) is refunded, never paid', () => {
    const route = deriveSubaddress({ spendPub: VAULT_KEYS.spendPub, viewPriv: VAULT_KEYS.viewPriv, major: 0, minor: 5, network: 'mainnet' });
    expect(belongsToVault(route, VAULT_KEYS)).toBe(true);
    expect(belongsToVault(VAULT_KEYS.address, VAULT_KEYS)).toBe(true);
    expect(belongsToVault(xmrAddress(1, 'mainnet', 'subaddress'), VAULT_KEYS)).toBe(false);
    expect(decideWithdrawal(route, 'mainnet', VAULT_KEYS, XMR, MAX_FEE)).toMatchObject({ decision: 'refund' });
    expect(decideWithdrawal(VAULT_KEYS.address, 'mainnet', VAULT_KEYS, XMR, MAX_FEE)).toMatchObject({ decision: 'refund' });
  });
});

describe('the check before co-signing (SG-18)', () => {
  const plan = planOf(['1', 0, 2n * XMR], ['2', 1, 3n * XMR]);

  it('accepts a set that pays exactly the plan: amount - feeShare each, change to the vault', () => {
    const r = check(plan, describeTx(plan));
    expect(r).toMatchObject({ ok: true, fee: FEE, shares: [1_500_000_001n, 1_500_000_000n], inputs: [{ pubkey: INPUT.pubkey, keyImage: INPUT.keyImage }] });
    // The id identifies the proposal: recipients in another order give the same id, another extra a different one.
    const d = describeTx(plan);
    const reordered = check(plan, { ...d, recipients: [...d.recipients].reverse() });
    expect(r.ok && reordered.ok && r.setId === reordered.setId).toBe(true);
    const otherKey = check(plan, { ...d, extra: `01${'cd'.repeat(32)}` });
    expect(r.ok && otherKey.ok && r.setId !== otherKey.setId).toBe(true);
  });
  it('refuses an extra recipient', () => {
    const d = describeTx(plan);
    d.recipients.push({ address: xmrAddress(3), amount: XMR });
    d.changeAmount -= XMR;
    expect(check(plan, d)).toMatchObject({ ok: false, code: 'extra-recipient', severe: true });
  });
  it('refuses a wrong amount (more or less than amount - feeShare)', () => {
    for (const delta of [1n, -1n]) {
      const d = describeTx(plan);
      (d.recipients[0] as { amount: bigint }).amount += delta;
      d.changeAmount -= delta;
      expect(check(plan, d)).toMatchObject({ ok: false, code: 'wrong-amount', severe: true });
    }
  });
  it('refuses a set that leaves a planned payout out', () => {
    const d = describeTx(plan);
    const dropped = d.recipients.pop() as { amount: bigint };
    d.changeAmount += dropped.amount;
    expect(check(plan, d)).toMatchObject({ ok: false, code: 'missing-recipient' });
  });
  it('refuses a fee above MAX_FEE_PER_PAYOUT, and a payout the fee would consume', () => {
    expect(check(plan, describeTx(plan), { maxFeePerPayout: 1_500_000_000n })).toMatchObject({ ok: false, code: 'fee-too-high', severe: false });
    const tiny = planOf(['1', 0, FEE]);
    expect(check(tiny, describeTx(tiny))).toMatchObject({ ok: false, code: 'fee-exceeds-amount' });
  });
  it('refuses change that does not return to the vault', () => {
    expect(check(plan, describeTx(plan, { changeAddress: xmrAddress(3) }))).toMatchObject({ ok: false, code: 'change-not-to-vault', severe: true });
  });
  it('refuses the vault address as a recipient unless self-payments are planned, and bounds them', () => {
    const withSelf: SetPlan = { ...plan, selfPayments: [(XMR / 2n).toString()] };
    expect(check(withSelf, describeTx(withSelf))).toMatchObject({ ok: true });
    expect(check(plan, describeTx(withSelf))).toMatchObject({ ok: false, code: 'extra-recipient' });
    expect(check(withSelf, describeTx(plan))).toMatchObject({ ok: false, code: 'missing-recipient' });
    const dust: SetPlan = { ...plan, selfPayments: ['1000'] };
    expect(check(dust, describeTx(dust))).toMatchObject({ ok: false, code: 'self-payments' });
    const many: SetPlan = { ...plan, selfPayments: Array.from({ length: 4 }, () => XMR.toString()) };
    expect(check(many, describeTx(many))).toMatchObject({ ok: false, code: 'self-payments' });
  });
  it('refuses inputs that are not spendable vault outputs in the signer\'s own wallet', () => {
    const d = describeTx(plan);
    expect(check(plan, d, { outputs: [] })).toMatchObject({ ok: false, code: 'unknown-input' });
    expect(check(plan, d, { outputs: [{ ...INPUT, spent: true }] })).toMatchObject({ ok: false, code: 'unknown-input' });
    expect(check(plan, d, { outputs: [{ ...INPUT, keyImage: '' }] })).toMatchObject({ ok: false, code: 'unknown-input' });
    expect(check(plan, d, { outputs: [{ ...INPUT, amount: 11n * XMR }] })).toMatchObject({ ok: false, code: 'unknown-input' });
    expect(check(plan, { ...d, sources: [...d.sources, ...d.sources] })).toMatchObject({ ok: false, code: 'input-twice' });
  });
  it('refuses a time lock, two transactions in one set, an odd ring size, a fee that is not inputs minus outputs', () => {
    expect(check(plan, describeTx(plan, { unlockTime: 100n }))).toMatchObject({ ok: false, code: 'unlock-time', severe: true });
    expect(check(plan, [describeTx(plan), describeTx(plan)])).toMatchObject({ ok: false, code: 'tx-count', severe: true });
    expect(check(plan, [])).toMatchObject({ ok: false, code: 'tx-count' });
    expect(check(plan, describeTx(plan, { ringSize: 11 }))).toMatchObject({ ok: false, code: 'shape' });
    expect(check(plan, describeTx(plan, { fee: FEE - 1n }))).toMatchObject({ ok: false, code: 'fee-mismatch' });
  });
  it('refuses a plan with a wrong-network address, the same address twice, too many destinations, or no withdrawal', () => {
    const wrong: SetPlan = { withdrawals: [{ id: '1', address: xmrAddress(0, 'testnet'), amount: XMR.toString() }], selfPayments: [] };
    expect(check(wrong, describeTx(wrong))).toMatchObject({ ok: false, code: 'bad-address' });
    const twice = planOf(['1', 0, XMR], ['2', 0, XMR]);
    expect(check(twice, describeTx(twice))).toMatchObject({ ok: false, code: 'address-twice' });
    const sameId = planOf(['1', 0, XMR], ['1', 1, XMR]);
    expect(check(sameId, describeTx(sameId))).toMatchObject({ ok: false, code: 'duplicate-id' });
    const sixteen: SetPlan = { withdrawals: Array.from({ length: 16 }, (_, i) => ({ id: String(i + 1), address: xmrAddress(i), amount: XMR.toString() })), selfPayments: [] };
    expect(check(sixteen, describeTx(sixteen))).toMatchObject({ ok: false, code: 'too-many' });
    expect(check({ withdrawals: [], selfPayments: [XMR.toString()] }, describeTx(plan))).toMatchObject({ ok: false, code: 'empty-plan' });
  });
  it('an integrated address must be alone and carry its own payment id', () => {
    const alone: SetPlan = { withdrawals: [{ id: '1', address: integratedAddress(0), amount: (2n * XMR).toString() }], selfPayments: [] };
    expect(check(alone, describeTx(alone, { paymentId: '0102030405060708' }))).toMatchObject({ ok: true });
    expect(check(alone, describeTx(alone))).toMatchObject({ ok: true });
    expect(check(alone, describeTx(alone, { paymentId: 'ffffffffffffffff' }))).toMatchObject({ ok: false, code: 'payment-id' });
    const mixed: SetPlan = { withdrawals: [...alone.withdrawals, { id: '2', address: xmrAddress(1), amount: XMR.toString() }], selfPayments: [] };
    expect(check(mixed, describeTx(mixed))).toMatchObject({ ok: false, code: 'integrated-not-alone' });
    expect(check(plan, describeTx(plan, { paymentId: '0102030405060708' }))).toMatchObject({ ok: false, code: 'payment-id' });
  });
});

// ---------------------------------------------------------------------------------------------------
// Daemon-level tests: reader, co-signer handlers, leader round, settlement.
// ---------------------------------------------------------------------------------------------------

interface Rig {
  bed: TestBed;
  reader: WithdrawalReader;
  processor: WithdrawalProcessor;
  handlers: Map<string, PeerHandler>;
  badProposals: string[];
  synced: { n: number };
}

function rig(options: Parameters<typeof testBed>[0] = {}): Rig {
  const bed = testBed(options);
  const reader = new WithdrawalReader(bed.ctx);
  const badProposals: string[] = [];
  const synced = { n: 0 };
  const processor = new WithdrawalProcessor(bed.ctx, reader, { onSynced: () => void (synced.n += 1), onBadProposal: async (_l, code) => void badProposals.push(code) });
  const handlers = new Map<string, PeerHandler>();
  processor.register({ register: (m: string, h: PeerHandler) => void handlers.set(m, h) } as unknown as PeerServer);
  bed.vault.outputs = [{ ...INPUT }];
  bed.vault.balance = { balance: 10n * XMR, unlocked: 10n * XMR, importNeeded: false };
  return { bed, reader, processor, handlers, badProposals, synced };
}
const call = (r: Rig, method: string, body: unknown, from: Address) => (r.handlers.get(method) as PeerHandler)(body, from);
/** Moves the test clock to the middle of a slot whose leader is the signer with index `i`. */
function slotLedBy(r: Rig, i: number): number {
  const sorted = configuredSigners(r.bed.ctx.cfg);
  for (;;) {
    const slot = slotOf(r.bed.clock.t, 60);
    if (leaderOf(sorted, slot) === TEST_ADDRESSES[i]) {
      r.bed.clock.t = slot * 60_000 + 10_000;
      r.bed.evm.chain.fetchedAt = r.bed.clock.t;
      r.bed.ctx.chain = { ...r.bed.evm.chain };
      return slot;
    }
    r.bed.clock.t += 60_000;
  }
}
/** Adds Pending withdrawals on the fake bridge and lets the reader take them in. */
async function requests(r: Rig, ...items: [bigint, number, bigint][]): Promise<void> {
  for (const [id, n, amount] of items) r.bed.evm.request(id, amount, xmrAddress(n));
  await r.reader.sync();
}
/** A proposal for `plan` as a leader would send it; registers its description in the mock wallet. */
function proposal(r: Rig, plan: SetPlan, slot: number, txSet = 'c0ffee', over: Partial<TransferDescription> = {}) {
  const d = describeTx(plan, over);
  r.bed.vault.descriptions.set(txSet, [d]);
  const v = check(plan, d);
  return { slot, setId: v.ok ? v.setId : 'bad', txSet, withdrawalIds: plan.withdrawals.map((w) => w.id), selfPayments: plan.selfPayments };
}
const LEADER = TEST_ADDRESSES[0] as Address;
/** The request that asks a co-signer to verify and bind a proposal: one message on the wallet-RPC backend, the first of two on a backend with a commitment round. */
const ENTRY = ROUNDS ? 'payout/prepare' : 'payout/sign';

describe('withdrawal reader (SG-14, SG-15)', () => {
  it('takes a request only after EVM_CONFIRMATIONS', async () => {
    const r = rig();
    r.bed.evm.request(1n, XMR, xmrAddress(0), 998n);
    await r.reader.sync();
    expect(r.bed.ctx.store.withdrawal(1n)).toBeNull();
    r.bed.evm.chain.block = 1001n;
    await refreshChain(r.bed);
    await r.reader.sync();
    expect(r.bed.ctx.store.withdrawal(1n)).toMatchObject({ amount: XMR, decision: 'pay', chainStatus: 'pending' });
  });

  it('survives a restart without loss or duplication', async () => {
    const storePath = join(mkdtempSync(join(tmpdir(), 'sg-reader-')), 'signer.sqlite');
    const a = rig({ storePath });
    a.bed.evm.request(1n, XMR, xmrAddress(0), 900n);
    a.bed.evm.request(2n, XMR, xmrAddress(1), 998n);
    await a.reader.sync();
    expect(a.bed.ctx.store.getMeta('withdrawal_cursor')).toBe('997');
    a.bed.ctx.store.close();

    const b = rig({ storePath });
    b.bed.evm.requests = a.bed.evm.requests;
    b.bed.evm.withdrawals = a.bed.evm.withdrawals;
    b.bed.evm.request(3n, XMR, xmrAddress(2), 999n);
    b.bed.evm.chain.block = 1010n;
    await refreshChain(b.bed);
    const asked: [bigint, bigint][] = [];
    const original = b.bed.evm.withdrawalRequests.bind(b.bed.evm);
    b.bed.evm.withdrawalRequests = async (from, to) => {
      asked.push([from, to]);
      return original(from, to);
    };
    await b.reader.sync();
    await b.reader.sync();
    expect(asked).toEqual([[998n, 1007n]]);
    expect(b.bed.ctx.store.pendingWithdrawals('pay').map((w) => w.id)).toEqual([1n, 2n, 3n]);
  });

  it('signs Refund for an unpayable address, once per epoch, and only while the request is Pending and unchanged', async () => {
    const r = rig();
    r.bed.evm.request(1n, XMR, xmrAddress(0, 'testnet'));
    r.bed.evm.request(2n, XMR, xmrAddress(1));
    r.bed.evm.request(3n, XMR, VAULT_KEYS.address);
    await r.reader.sync();
    await r.reader.sync();
    expect(r.bed.ctx.store.withdrawal(1n)).toMatchObject({ decision: 'refund' });
    const w1 = r.bed.ctx.store.withdrawal(1n) as NonNullable<ReturnType<typeof r.bed.ctx.store.withdrawal>>;
    expect(r.bed.evm.signedMessages).toEqual([
      { primaryType: 'Refund', message: { id: 1n, requestHash: requestHashOf(w1), epoch: 1n } },
      { primaryType: 'Refund', message: { id: 3n, requestHash: (r.bed.evm.withdrawals.get(3n) as { requestHash: string }).requestHash, epoch: 1n } },
    ]);
    // The hash this signer computes is the hash the bridge stores; the ids are committed to a refund for good.
    expect(requestHashOf(w1)).toBe((r.bed.evm.withdrawals.get(1n) as { requestHash: string }).requestHash);
    expect(r.bed.ctx.store.withdrawalLock(1n)).toBe('refund');
    expect(r.bed.ctx.store.withdrawalLock(2n)).toBeNull();
    expect(r.bed.ctx.store.refundSig(2n, 1n)).toBeNull();

    // A request whose on-chain data differs from the event that was read is not refunded.
    r.bed.evm.request(4n, XMR, xmrAddress(0, 'stagenet'), 999n);
    r.bed.evm.chain.block = 1010n;
    await refreshChain(r.bed);
    await r.reader.sync();
    r.bed.evm.chain.epoch = 2n;
    (r.bed.evm.withdrawals.get(1n) as { amount: bigint }).amount = 2n * XMR;
    (r.bed.evm.withdrawals.get(3n) as { status: string }).status = 'refunded';
    await refreshChain(r.bed);
    await r.reader.sync();
    expect(r.bed.ctx.store.refundSig(1n, 2n)).toBeNull();
    expect(r.bed.ctx.store.refundSig(3n, 2n)).toBeNull();
    expect(r.bed.ctx.store.refundSig(4n, 2n)).not.toBeNull();
    expect(r.bed.ctx.store.withdrawal(3n)).toMatchObject({ chainStatus: 'refunded' });
  });
});

describe('co-signer (SG-18, SG-19)', () => {
  let r: Rig;
  let slot: number;
  const plan = planOf(['1', 0, 2n * XMR], ['2', 1, 3n * XMR]);

  beforeEach(async () => {
    r = rig({ i: 1 });
    slot = slotLedBy(r, 0);
    await requests(r, [1n, 0, 2n * XMR], [2n, 1, 3n * XMR], [3n, 2, XMR]);
    r.bed.peerAnswers.set('payout/conflicts', () => ({ bound: [] }));
  });
  // 'sign' on the wallet-RPC shape, 'sign:<signers>' on a backend with a commitment round.
  const signCalls = () => r.bed.vault.calls.filter((c) => c === 'sign' || c.startsWith('sign:')).length;
  const refusal = async (p: Promise<unknown>): Promise<PeerRefusal> => {
    const e = await p.catch((x: unknown) => x);
    expect(e).toBeInstanceOf(PeerRefusal);
    return e as PeerRefusal;
  };

  it.skipIf(ROUNDS)('signs a set that passes, and the record exists before the wallet is asked to sign', async () => {
    const p = proposal(r, plan, slot);
    r.bed.vault.onSign = () => {
      expect(r.bed.ctx.store.getSet(p.setId)).toMatchObject({ state: 'signing', role: 'cosigner' });
      expect(r.bed.ctx.store.boundSet(1n)?.setId).toBe(p.setId);
      expect(r.bed.ctx.store.boundSet(2n)?.setId).toBe(p.setId);
    };
    expect(await call(r, ENTRY, p, LEADER)).toEqual({ txSet: 'c0ffeeaa', txid: hex32(0x7777) });
    expect(r.bed.ctx.store.getSet(p.setId)).toMatchObject({ state: 'signed', txset: 'c0ffeeaa', complete: true, txidOwn: true, fee: FEE });
    expect(signCalls()).toBe(1);
  });

  it('refuses a proposal from anyone but the leader of the current slot', async () => {
    const p = proposal(r, plan, slot);
    expect((await refusal(call(r, ENTRY, p, TEST_ADDRESSES[2] as Address))).code).toBe('not-leader');
    expect((await refusal(call(r, ENTRY, { ...p, slot: slot + 1 }, LEADER))).code).toBe('not-leader');
    expect((await refusal(call(r, 'sync/export', { slot, height: 100, digest: 'x', planIds: [], settings: syncSettings(r.bed.ctx.cfg) }, TEST_ADDRESSES[2] as Address))).code).toBe('not-leader');
    expect(signCalls()).toBe(0);
  });

  it('refuses a set with an extra recipient and reports the leader', async () => {
    const d = describeTx(plan);
    d.recipients.push({ address: xmrAddress(4 + 1), amount: XMR });
    d.changeAmount -= XMR;
    const p = proposal(r, plan, slot);
    r.bed.vault.descriptions.set(p.txSet, [d]);
    expect((await refusal(call(r, ENTRY, p, LEADER))).code).toBe('extra-recipient');
    expect(r.badProposals).toEqual(['extra-recipient']);
    expect(signCalls()).toBe(0);
    expect(r.bed.ctx.store.boundSet(1n)).toBeNull();
  });

  it('refuses a wrong amount, a fee above the maximum, and change that leaves the vault', async () => {
    const tooMuch = describeTx(plan);
    (tooMuch.recipients[0] as { amount: bigint }).amount += 5n;
    tooMuch.changeAmount -= 5n;
    const p = proposal(r, plan, slot);
    r.bed.vault.descriptions.set(p.txSet, [tooMuch]);
    expect((await refusal(call(r, ENTRY, p, LEADER))).code).toBe('wrong-amount');
    r.bed.vault.descriptions.set(p.txSet, [describeTx(plan, { changeAddress: xmrAddress(3) })]);
    expect((await refusal(call(r, ENTRY, p, LEADER))).code).toBe('change-not-to-vault');
    const strict = rig({ i: 1, env: { MAX_FEE_PER_PAYOUT: '1000' } });
    const strictSlot = slotLedBy(strict, 0);
    await requests(strict, [1n, 0, 2n * XMR], [2n, 1, 3n * XMR]);
    expect((await refusal(call(strict, ENTRY, proposal(strict, plan, strictSlot), LEADER))).code).toBe('fee-too-high');
    expect(strict.badProposals).toEqual([]);
    expect(signCalls()).toBe(0);
  });

  it('refuses an unknown withdrawal, one that is not Pending, one whose data changed, and one this signer refunds', async () => {
    const unknown = planOf(['1', 0, 2n * XMR], ['9', 3, XMR]);
    expect(await refusal(call(r, ENTRY, proposal(r, unknown, slot), LEADER))).toMatchObject({ code: 'plan', data: { ids: ['9'] } });

    (r.bed.evm.withdrawals.get(2n) as { status: string }).status = 'paid';
    expect(await refusal(call(r, ENTRY, proposal(r, plan, slot), LEADER))).toMatchObject({ code: 'plan', data: { ids: ['2'] } });
    (r.bed.evm.withdrawals.get(2n) as { status: string }).status = 'pending';
    (r.bed.evm.withdrawals.get(2n) as { amount: bigint }).amount = 4n * XMR;
    expect(await refusal(call(r, ENTRY, proposal(r, plan, slot), LEADER))).toMatchObject({ code: 'plan', data: { ids: ['2'] } });

    r.bed.evm.request(5n, XMR, xmrAddress(0, 'testnet'));
    await r.reader.sync();
    const refunded: SetPlan = { withdrawals: [{ id: '5', address: xmrAddress(0, 'testnet'), amount: XMR.toString() }], selfPayments: [] };
    expect(await refusal(call(r, ENTRY, { slot, setId: 'x', txSet: 'c0ffee', withdrawalIds: ['5'], selfPayments: refunded.selfPayments }, LEADER))).toMatchObject({ code: 'plan' });
    expect(signCalls()).toBe(0);
  });

  it('the co-signer uses its own amount and address for each id, not the leader\'s', async () => {
    // The leader "plans" id 1 with a larger amount; the transaction pays that larger amount.
    const inflated = planOf(['1', 0, 5n * XMR]);
    const p = proposal(r, inflated, slot);
    expect((await refusal(call(r, ENTRY, p, LEADER))).code).toBe('wrong-amount');
    expect(r.badProposals).toEqual(['wrong-amount']);
  });

  it('never pays twice: a second set for a withdrawal already signed for is refused, also after a restart', async () => {
    const storePath = join(mkdtempSync(join(tmpdir(), 'sg-twice-')), 'signer.sqlite');
    r = rig({ i: 1, storePath });
    slot = slotLedBy(r, 0);
    await requests(r, [1n, 0, 2n * XMR], [2n, 1, 3n * XMR], [3n, 2, XMR]);
    r.bed.peerAnswers.set('payout/conflicts', () => ({ bound: [] }));
    await coSign((m, b, f) => call(r, m, b, f), proposal(r, plan, slot), LEADER, TEST_ADDRESSES[1] as Address);
    expect(signCalls()).toBe(1);

    // A replacement that pays withdrawal 2 again, together with a new one.
    const second = planOf(['2', 1, 3n * XMR], ['3', 2, XMR]);
    expect(await refusal(call(r, ENTRY, proposal(r, second, slot, 'beef', { extra: `01${'cd'.repeat(32)}` }), LEADER))).toMatchObject({ code: 'bound', data: { ids: ['2'] } });
    expect(await refusal(call(r, 'sync/export', { slot, height: 100, digest: 'x', planIds: ['2'], settings: syncSettings(r.bed.ctx.cfg) }, LEADER))).toMatchObject({ code: 'outputs-differ' });
    r.bed.ctx.store.close();

    const again = rig({ i: 1, storePath });
    const laterSlot = slotLedBy(again, 0);
    again.bed.evm.withdrawals = r.bed.evm.withdrawals;
    again.bed.peerAnswers.set('payout/conflicts', () => ({ bound: [] }));
    expect(await refusal(call(again, ENTRY, proposal(again, second, laterSlot, 'beef', { extra: `01${'cd'.repeat(32)}` }), LEADER))).toMatchObject({ code: 'bound', data: { ids: ['2'] } });
    expect(again.bed.vault.calls.filter((c) => c.startsWith('sign') || c.startsWith('commit'))).toEqual([]);
    expect(again.bed.ctx.store.boundSet(3n)).toBeNull();
    // Asked by another signer, it reports the binding.
    expect(await call(again, 'payout/conflicts', { setId: 'other', ids: ['1', '2', '3'] }, TEST_ADDRESSES[2] as Address)).toEqual({ bound: ['1', '2'] });
  });

  it.skipIf(ROUNDS)('the same proposal again gets the stored signed set back; the wallet is not asked twice', async () => {
    const p = proposal(r, plan, slot);
    const first = await call(r, ENTRY, p, LEADER);
    expect(await call(r, ENTRY, p, LEADER)).toEqual(first);
    expect(signCalls()).toBe(1);
  });

  it('refuses when another signer reports the withdrawals bound to a different set', async () => {
    r.bed.peerAnswers.set('payout/conflicts', () => ({ bound: ['1'] }));
    expect((await refusal(call(r, ENTRY, proposal(r, plan, slot), LEADER))).code).toBe('peer-conflict');
    expect(signCalls()).toBe(0);
    expect(r.bed.ctx.store.boundSet(1n)).toBeNull();
  });

  it('with PAYOUT_REQUIRE_ALL_PEERS an unreachable signer stops the signature', async () => {
    const strict = rig({ i: 1, env: { PAYOUT_REQUIRE_ALL_PEERS: 'true' } });
    const s = slotLedBy(strict, 0);
    await requests(strict, [1n, 0, 2n * XMR], [2n, 1, 3n * XMR]);
    expect((await refusal(call(strict, ENTRY, proposal(strict, plan, s), LEADER))).code).toBe('peer-unreachable');
  });

  it.skipIf(ROUNDS)('when the wallet refuses to sign, nothing stays bound; while the bridge is paused nothing is signed', async () => {
    const p = proposal(r, plan, slot);
    r.bed.vault.signResult = () => {
      throw new Error('stale data');
    };
    expect((await refusal(call(r, ENTRY, p, LEADER))).code).toBe('sign-failed');
    expect(r.bed.ctx.store.getSet(p.setId)).toMatchObject({ state: 'failed' });
    expect(r.bed.ctx.store.boundSet(1n)).toBeNull();

    r.bed.evm.chain.paused = true;
    await refreshChain(r.bed);
    expect((await refusal(call(r, ENTRY, proposal(r, plan, slot, 'feed'), LEADER))).code).toBe('paused');
  });

  it('refund and payout exclude each other: an id this signer committed to a refund is never co-signed, and the reverse', async () => {
    r.bed.ctx.store.lockWithdrawal(2n, 'refund');
    expect(await refusal(call(r, ENTRY, proposal(r, plan, slot), LEADER))).toMatchObject({ code: 'plan', data: { ids: ['2'] } });
    expect(signCalls()).toBe(0);
    const single = planOf(['1', 0, 2n * XMR]);
    await call(r, ENTRY, proposal(r, single, slot, 'feed'), LEADER);
    expect(r.bed.ctx.store.withdrawalLock(1n)).toBe('payout');
    expect(() => r.bed.ctx.store.lockWithdrawal(1n, 'refund')).toThrow();
  });

  it('signs no payout while its own solvency alarm is raised, and reports the plan as objected', async () => {
    const { outputsDigest } = await import('../../src/withdrawals/plan.js');
    r.bed.ctx.solvencyAlarm = true;
    expect((await refusal(call(r, ENTRY, proposal(r, plan, slot), LEADER))).code).toBe('solvency-alarm');
    expect(await call(r, 'sync/export', { slot, height: 100, digest: outputsDigest(r.bed.vault.outputs), planIds: ['1', '2'], settings: syncSettings(r.bed.ctx.cfg) }, LEADER)).toEqual({ info: 'ab', objections: ['1', '2'] });
    expect(signCalls()).toBe(0);
  });

  it('info exchange: exports once per slot, only at the leader\'s height and with identical outputs', async () => {
    const { outputsDigest } = await import('../../src/withdrawals/plan.js');
    const digest = outputsDigest(r.bed.vault.outputs);
    expect((await refusal(call(r, 'sync/export', { slot, height: 99, digest, planIds: [], settings: syncSettings(r.bed.ctx.cfg) }, LEADER))).code).toBe('height');
    expect((await refusal(call(r, 'sync/export', { slot, height: 100, digest: 'other', planIds: [], settings: syncSettings(r.bed.ctx.cfg) }, LEADER))).code).toBe('outputs-differ');
    // Withdrawals this signer would not co-sign are reported, but the exchange itself still happens.
    expect(await call(r, 'sync/export', { slot, height: 100, digest, planIds: ['1', '9'], settings: syncSettings(r.bed.ctx.cfg) }, LEADER)).toEqual({ info: 'ab', objections: ['9'] });
    expect((await refusal(call(r, 'sync/export', { slot, height: 100, digest, planIds: [], settings: syncSettings(r.bed.ctx.cfg) }, LEADER))).code).toBe('already-exported');
    // Sync data is keyed by the signer it comes from; anything else is refused.
    await expect(call(r, 'sync/import', { slot, infos: ['ab'] }, LEADER)).rejects.toThrow();
    expect((await refusal(call(r, 'sync/import', { slot, infos: { '0x00000000000000000000000000000000000000aa': 'ab' } }, LEADER))).code).toBe('malformed');
    expect((await refusal(call(r, 'sync/import', { slot, infos: { [LEADER]: 'not hex' } }, LEADER))).code).toBe('malformed');
    expect((await refusal(call(r, 'sync/import', { slot, infos: {} }, LEADER))).code).toBe('infos');
    expect(r.synced.n).toBe(0);
    expect(await call(r, 'sync/import', { slot, infos: { [LEADER]: 'ab' } }, LEADER)).toEqual({ outputs: 1 });
    expect(r.synced.n).toBe(1);
    expect((await refusal(call(r, 'sync/import', { slot: slot + 3, infos: { [LEADER]: 'ab' } }, LEADER))).code).toBe('not-leader');
  });
});

describe('leader round (SG-16, SG-19, SG-20)', () => {
  const signedSet = 'c0ffeeaa';
  async function leaderRig(count: number, env: Record<string, string> = {}) {
    const r = rig({ i: 0, env: { MIN_UNLOCKED_OUTPUTS: '1', ...env } });
    const slot = slotLedBy(r, 0);
    await requests(r, ...Array.from({ length: count }, (_, i): [bigint, number, bigint] => [BigInt(i + 1), i, XMR / 2n]));
    return { r, slot };
  }
  function script(r: Rig, n: number) {
    const plan: SetPlan = { withdrawals: Array.from({ length: n }, (_, i) => ({ id: String(i + 1), address: xmrAddress(i), amount: (XMR / 2n).toString() })), selfPayments: [] };
    const d = describeTx(plan);
    r.bed.vault.descriptions.set('c0ffee', [d]);
    r.bed.vault.descriptions.set(signedSet, [d]);
    r.bed.vault.proposeResult = { txSet: 'c0ffee', fee: FEE, amountsByDest: d.recipients.map((x) => x.amount), keyImages: [INPUT.keyImage] };
    const v = check(plan, d);
    return { plan, setId: v.ok ? v.setId : '' };
  }
  const online = (r: Rig) => {
    r.bed.peerAnswers.set('sync/export', () => ({ info: 'ab' }));
    r.bed.peerAnswers.set('sync/import', () => ({ outputs: 1 }));
  };

  it('only the leader of the slot proposes, and only one round per slot', async () => {
    const rigs = [0, 1, 2].map((i) => rig({ i, env: { MIN_UNLOCKED_OUTPUTS: '1' } }));
    const first = rigs[0] as Rig;
    slotLedBy(first, 2);
    for (const x of rigs) {
      x.bed.clock.t = first.bed.clock.t;
      x.bed.evm.chain.fetchedAt = x.bed.clock.t;
      x.bed.ctx.chain = { ...x.bed.evm.chain };
      await requests(x, [1n, 0, XMR / 2n]);
      online(x);
      script(x, 1);
      x.bed.peerAnswers.set('payout/sign', () => ({ txSet: signedSet, txid: hex32(0x7777) }));
      await x.processor.leaderRound();
      await x.processor.leaderRound();
    }
    expect(rigs.map((x) => x.bed.vault.calls.filter((c) => c.startsWith('propose')).length)).toEqual([0, 0, 1]);
    expect(rigs.map((x) => x.bed.vault.calls.filter((c) => c === 'export').length)).toEqual([0, 0, 1]);
  });

  it.skipIf(ROUNDS)('pays a batch of at most 15, with the fee charged to the payouts only, and submits after M signatures', async () => {
    const { r } = await leaderRig(20);
    online(r);
    const { setId } = script(r, 15);
    const asked: Address[] = [];
    r.bed.peerAnswers.set('payout/sign', (to, body) => {
      asked.push(to);
      expect(body).toMatchObject({ setId, txSet: 'c0ffee', withdrawalIds: Array.from({ length: 15 }, (_, i) => String(i + 1)), selfPayments: [] });
      return { txSet: signedSet, txid: hex32(0x7777) };
    });
    await r.processor.leaderRound();
    expect(r.bed.vault.calls).toContain(`propose:15:${Array.from({ length: 15 }, (_, i) => i).join(',')}`);
    expect(asked).toHaveLength(1);
    expect(r.bed.vault.calls.filter((c) => c === 'submit')).toHaveLength(1);
    expect(r.bed.ctx.store.getSet(setId)).toMatchObject({ role: 'leader', state: 'signed', complete: true, txid: hex32(0x7777), txKey: 'cd'.repeat(32) });
    expect(r.bed.ctx.store.boundSet(15n)?.setId).toBe(setId);
    expect(r.bed.ctx.store.boundSet(16n)).toBeNull();
    expect(r.synced.n).toBe(1);
  });

  it.skipIf(ROUNDS)('abandons a set every co-signer refused; keeps the withdrawals bound when an answer is unknown', async () => {
    const a = await leaderRig(1);
    online(a.r);
    const sa = script(a.r, 1);
    a.r.bed.peerAnswers.set('payout/sign', () => {
      throw new PeerRefusal('height', 'not synced');
    });
    await a.r.processor.leaderRound();
    expect(a.r.bed.ctx.store.getSet(sa.setId)).toMatchObject({ state: 'failed' });
    expect(a.r.bed.ctx.store.boundSet(1n)).toBeNull();
    expect(a.r.bed.vault.calls).not.toContain('submit');

    const b = await leaderRig(1);
    online(b.r);
    const sb = script(b.r, 1);
    let n = 0;
    b.r.bed.peerAnswers.set('payout/sign', () => {
      n += 1;
      if (n === 1) throw new Error('timeout');
      throw new PeerRefusal('height', 'not synced');
    });
    await b.r.processor.leaderRound();
    expect(b.r.bed.ctx.store.getSet(sb.setId)).toMatchObject({ state: 'signed', complete: false });
    expect(b.r.bed.ctx.store.boundSet(1n)?.setId).toBe(sb.setId);
    // Bound: the next round leaves the withdrawal alone.
    slotLedBy(b.r, 0);
    b.r.bed.clock.t += 180_000;
    slotLedBy(b.r, 0);
    b.r.bed.vault.calls.length = 0;
    await b.r.processor.leaderRound();
    expect(b.r.bed.vault.calls.filter((c) => c.startsWith('propose'))).toEqual([]);
  });

  it.skipIf(ROUNDS)('does not send a set that fails its own check, and does not accept a different set back', async () => {
    const a = await leaderRig(1);
    online(a.r);
    script(a.r, 1);
    a.r.bed.vault.descriptions.set('c0ffee', [describeTx(planOf(['1', 0, XMR / 2n]), { changeAddress: xmrAddress(3) })]);
    let asked = 0;
    a.r.bed.peerAnswers.set('payout/sign', () => {
      asked += 1;
      return { txSet: signedSet };
    });
    await a.r.processor.leaderRound();
    expect(asked).toBe(0);
    expect(a.r.bed.ctx.store.boundSet(1n)).toBeNull();

    const b = await leaderRig(1);
    online(b.r);
    const sb = script(b.r, 1);
    b.r.bed.vault.descriptions.set('0ddba11', [describeTx(planOf(['1', 3, XMR / 2n]))]);
    b.r.bed.peerAnswers.set('payout/sign', () => ({ txSet: '0ddba11' }));
    await b.r.processor.leaderRound();
    expect(b.r.bed.vault.calls).not.toContain('submit');
    expect(b.r.bed.ctx.store.getSet(sb.setId)).toMatchObject({ state: 'signed', complete: false });
  });

  it('leaves out withdrawals a peer reports as bound, and proposes nothing while paused', async () => {
    const { r } = await leaderRig(2);
    r.bed.peerAnswers.set('sync/export', (to) => ({ info: 'ab', objections: to === TEST_ADDRESSES[1] ? ['1'] : [] }));
    r.bed.peerAnswers.set('sync/import', () => ({ outputs: 1 }));
    const plan: SetPlan = { withdrawals: [{ id: '2', address: xmrAddress(1), amount: (XMR / 2n).toString() }], selfPayments: [] };
    const d = describeTx(plan);
    r.bed.vault.descriptions.set('c0ffee', [d]);
    r.bed.vault.descriptions.set(signedSet, [d]);
    r.bed.vault.proposeResult = { txSet: 'c0ffee', fee: FEE, amountsByDest: [d.recipients[0]?.amount ?? 0n], keyImages: [INPUT.keyImage] };
    // The plan travels in the first signing request of either backend shape.
    const first = (_to: Address, body: unknown) => {
      expect((body as { withdrawalIds: string[] }).withdrawalIds).toEqual(['2']);
      return { txSet: signedSet, txid: hex32(0x7777), commitment: 'bb' };
    };
    r.bed.peerAnswers.set('payout/prepare', first);
    r.bed.peerAnswers.set('payout/sign', ROUNDS ? () => ({ share: 'ee' }) : first);
    await r.processor.leaderRound();
    expect(r.bed.ctx.store.boundSet(1n)).toBeNull();
    expect(r.bed.ctx.store.boundSet(2n)).not.toBeNull();

    const paused = await leaderRig(1);
    online(paused.r);
    script(paused.r, 1);
    paused.r.bed.evm.chain.paused = true;
    await refreshChain(paused.r.bed);
    await paused.r.processor.leaderRound();
    expect(paused.r.bed.vault.calls.filter((c) => c.startsWith('propose') || c === 'export')).toEqual([]);

    // The same while this signer's own solvency alarm is raised.
    const alarmed = await leaderRig(1);
    online(alarmed.r);
    script(alarmed.r, 1);
    alarmed.r.bed.ctx.solvencyAlarm = true;
    await alarmed.r.processor.leaderRound();
    expect(alarmed.r.bed.vault.calls.filter((c) => c.startsWith('propose'))).toEqual([]);
  });

  it('submits a refund once M signers signed it', async () => {
    const r = rig({ i: 0 });
    slotLedBy(r, 0);
    r.bed.evm.request(1n, XMR, xmrAddress(0, 'testnet'));
    await r.reader.sync();
    const { signMessage } = await import('../../src/evm/eip712.js');
    const { TEST_KEYS } = await import('./helpers.js');
    const peerSig = await signMessage(TEST_KEYS[2] as Hex, r.bed.evm.domain, { primaryType: 'Refund', message: { id: 1n, requestHash: requestHashOf(r.bed.ctx.store.withdrawal(1n) as never), epoch: 1n } });
    r.bed.peerAnswers.set('sigs/refund', (to) => ({ signature: to === TEST_ADDRESSES[2] ? peerSig : null }));
    await r.processor.leaderRound();
    expect(r.bed.evm.sent).toEqual([{ fn: 'refundWithdrawal', args: [1n, [peerSig, r.bed.ctx.store.refundSig(1n, 1n)]] }]);
  });
});

describe('settlement: WithdrawalsPaid (SG-20)', () => {
  const plan = planOf(['1', 0, 2n * XMR], ['2', 1, 3n * XMR]);
  const TXID = hex32(0x7777);
  async function signedRig() {
    const r = rig({ i: 1 });
    const slot = slotLedBy(r, 0);
    await requests(r, [1n, 0, 2n * XMR], [2n, 1, 3n * XMR], [3n, 2, XMR]);
    r.bed.peerAnswers.set('payout/conflicts', () => ({ bound: [] }));
    const p = proposal(r, plan, slot);
    await coSign((m, b, f) => call(r, m, b, f), p, LEADER, TEST_ADDRESSES[1] as Address);
    const d = describeTx(plan);
    const tx: TxInfo = { txid: TXID, inPool: false, blockHeight: 99, blockHash: hex32(1), confirmations: 1, keyImages: [INPUT.keyImage], extra: d.extra, fee: FEE, unlockTime: 0n, doubleSpendSeen: false };
    r.bed.vault.txs.set(TXID, tx);
    const shares = feeShares(FEE, 2);
    r.bed.vault.txKeyPayments.set(xmrAddress(0), 2n * XMR - (shares[0] as bigint));
    r.bed.vault.txKeyPayments.set(xmrAddress(1), 3n * XMR - (shares[1] as bigint));
    return { r, p, tx };
  }
  const paidRequest = (setId: string, ids: string[], txid = TXID, txKey: string | null = 'cd'.repeat(32)) => ({ setId, ids, txid, txKey, epoch: '1' });
  const code = async (p: Promise<unknown>) => ((await p.catch((x: unknown) => x)) as PeerRefusal).code;

  it('a signer of the set signs WithdrawalsPaid for the confirmed transaction of that set', async () => {
    const { r, p } = await signedRig();
    const res = (await call(r, 'sigs/paid', paidRequest(p.setId, ['1', '2']), LEADER)) as { signature: Hex; observed: boolean };
    expect(res.observed).toBe(false);
    const hashes = [1n, 2n].map((id) => ({ id, requestHash: requestHashOf(r.bed.ctx.store.withdrawal(id) as never) }));
    const message = { primaryType: 'WithdrawalsPaid', message: { requestsHash: requestsHash(hashes), xmrTxid: toBytes32(TXID), epoch: 1n } } as const;
    expect(await r.bed.evm.recover(message, res.signature)).toBe(TEST_ADDRESSES[1]);
    expect(r.bed.ctx.store.getSet(p.setId)).toMatchObject({ state: 'confirmed', txid: TXID });
    expect(r.bed.ctx.store.spends().get(INPUT.keyImage)).toMatchObject({ txid: TXID });
  });

  it('refuses: other ids or order, unconfirmed transaction, other inputs, other extra, payment not proven, reused txid', async () => {
    const { r, p, tx } = await signedRig();
    expect(await code(call(r, 'sigs/paid', paidRequest(p.setId, ['2', '1']), LEADER))).toBe('ids');
    expect(await code(call(r, 'sigs/paid', paidRequest(p.setId, ['1']), LEADER))).toBe('ids');
    expect(await code(call(r, 'sigs/paid', { ...paidRequest(p.setId, ['1', '2']), epoch: '2' }, LEADER))).toBe('epoch');
    r.bed.vault.txs.set(TXID, { ...tx, inPool: true, confirmations: 0 });
    expect(await code(call(r, 'sigs/paid', paidRequest(p.setId, ['1', '2']), LEADER))).toBe('not-confirmed');
    r.bed.vault.txs.set(TXID, { ...tx, keyImages: [hex32(0xbad)] });
    expect(await code(call(r, 'sigs/paid', paidRequest(p.setId, ['1', '2']), LEADER))).toBe('other-transaction');
    r.bed.vault.txs.set(TXID, { ...tx, extra: `01${'ee'.repeat(32)}` });
    expect(await code(call(r, 'sigs/paid', paidRequest(p.setId, ['1', '2']), LEADER))).toBe('other-transaction');
    r.bed.vault.txs.set(TXID, { ...tx, fee: FEE + 1n });
    expect(await code(call(r, 'sigs/paid', paidRequest(p.setId, ['1', '2']), LEADER))).toBe('other-transaction');
    r.bed.vault.txs.set(TXID, tx);
    r.bed.vault.txKeyPayments.set(xmrAddress(1), 1n);
    expect(await code(call(r, 'sigs/paid', paidRequest(p.setId, ['1', '2']), LEADER))).toBe('not-paid');
    r.bed.vault.txKeyPayments.set(xmrAddress(1), 3n * XMR - (feeShares(FEE, 2)[1] as bigint));
    (r.bed.evm.withdrawals.get(2n) as { status: string }).status = 'refunded';
    expect(await code(call(r, 'sigs/paid', paidRequest(p.setId, ['1', '2']), LEADER))).toBe('not-pending');
    (r.bed.evm.withdrawals.get(2n) as { status: string }).status = 'pending';
    r.bed.ctx.store.bindPaidTxid(TXID, 'some-other-list');
    expect(await code(call(r, 'sigs/paid', paidRequest(p.setId, ['1', '2']), LEADER))).toBe('txid-reused');
    expect(r.bed.evm.signedMessages.filter((m) => m.primaryType === 'WithdrawalsPaid')).toHaveLength(0);
  });

  it('a signer that took no part signs nothing; it verifies the payout by its transaction key and notes it', async () => {
    const r = rig({ i: 1 });
    slotLedBy(r, 0);
    await requests(r, [1n, 0, 2n * XMR]);
    const tx: TxInfo = { txid: TXID, inPool: false, blockHeight: 99, blockHash: hex32(1), confirmations: 1, keyImages: [hex32(0xaa)], extra: '01', fee: FEE, unlockTime: 0n, doubleSpendSeen: false };
    r.bed.vault.txs.set(TXID, tx);
    expect(await code(call(r, 'sigs/paid', paidRequest('foreign', ['1']), LEADER))).toBe('not-paid');
    expect(await code(call(r, 'sigs/paid', paidRequest('foreign', ['1'], TXID, null), LEADER))).toBe('no-proof');
    r.bed.vault.txKeyPayments.set(xmrAddress(0), 2n * XMR - FEE);
    expect(await call(r, 'sigs/paid', paidRequest('foreign', ['1']), LEADER)).toEqual({ signature: null, observed: true });
    expect(r.bed.ctx.store.getSet('foreign')).toMatchObject({ role: 'observer', state: 'confirmed', txid: TXID });
    expect(r.bed.evm.signedMessages).toHaveLength(0);
    // From now on this signer co-signs no other payout of that withdrawal.
    r.bed.peerAnswers.set('payout/conflicts', () => ({ bound: [] }));
    const p = proposal(r, planOf(['1', 0, 2n * XMR]), slotOf(r.bed.clock.t, 60));
    expect(await code(call(r, ENTRY, p, LEADER))).toBe('bound');
  });

  it('the leader of a set collects M signatures and submits markWithdrawalsPaid; later the set is closed', async () => {
    const r = rig({ i: 0, env: { MIN_UNLOCKED_OUTPUTS: '1' } });
    slotLedBy(r, 0);
    await requests(r, [1n, 0, XMR / 2n]);
    r.bed.peerAnswers.set('sync/export', () => ({ info: 'ab' }));
    r.bed.peerAnswers.set('sync/import', () => ({ outputs: 1 }));
    const one = planOf(['1', 0, XMR / 2n]);
    const d = describeTx(one);
    r.bed.vault.descriptions.set('c0ffee', [d]);
    r.bed.vault.descriptions.set('c0ffeeaa', [d]);
    r.bed.vault.proposeResult = { txSet: 'c0ffee', fee: FEE, amountsByDest: [d.recipients[0]?.amount ?? 0n], keyImages: [INPUT.keyImage] };
    r.bed.peerAnswers.set('payout/prepare', () => ({ commitment: 'bb' }));
    r.bed.peerAnswers.set('payout/sign', () => ({ txSet: 'c0ffeeaa', txid: TXID, share: 'ee' }));
    await r.processor.leaderRound();

    r.bed.vault.txs.set(TXID, { txid: TXID, inPool: true, blockHeight: null, blockHash: null, confirmations: 0, keyImages: [INPUT.keyImage], extra: d.extra, fee: FEE, unlockTime: 0n, doubleSpendSeen: false });
    await r.processor.track();
    expect(r.bed.evm.sent).toEqual([]);
    r.bed.vault.txs.set(TXID, { txid: TXID, inPool: false, blockHeight: 99, blockHash: hex32(1), confirmations: 1, keyImages: [INPUT.keyImage], extra: d.extra, fee: FEE, unlockTime: 0n, doubleSpendSeen: false });
    r.bed.vault.txKeyPayments.set(xmrAddress(0), XMR / 2n - FEE);
    const { signMessage } = await import('../../src/evm/eip712.js');
    const { TEST_KEYS } = await import('./helpers.js');
    const message = { primaryType: 'WithdrawalsPaid', message: { requestsHash: requestsHash([{ id: 1n, requestHash: requestHashOf(r.bed.ctx.store.withdrawal(1n) as never) }]), xmrTxid: toBytes32(TXID), epoch: 1n } } as const;
    const asked: Address[] = [];
    r.bed.peerAnswers.set('sigs/paid', async (to, body) => {
      asked.push(to);
      expect(body).toMatchObject({ ids: ['1'], txid: TXID, txKey: 'cd'.repeat(32), epoch: '1' });
      return to === TEST_ADDRESSES[2] ? { signature: await signMessage(TEST_KEYS[2] as Hex, r.bed.evm.domain, message), observed: false } : { signature: null, observed: true };
    });
    await r.processor.track();
    expect(asked).toHaveLength(2);
    const paid = r.bed.evm.sent.find((s) => s.fn === 'markWithdrawalsPaid');
    expect(paid?.args.slice(0, 2)).toEqual([[1n], toBytes32(TXID)]);
    expect(paid?.args[2]).toHaveLength(2);

    (r.bed.evm.withdrawals.get(1n) as { status: string }).status = 'paid';
    await r.processor.track();
    expect(r.bed.ctx.store.setsInState('paid')).toHaveLength(1);
  });

  it('the mined transaction is recognised by inputs and transaction key; the encrypted dummy payment id in its extra may differ', async () => {
    const { r, p, tx } = await signedRig();
    // Observed on regtest: a two-output transaction carries 8 bytes that differ between description and chain.
    r.bed.vault.txs.set(TXID, { ...tx, extra: `${tx.extra}020901${'77'.repeat(8)}` });
    // With a commitment round a co-signer never holds the transaction id: it finds the transaction by the
    // spend of the set's inputs, which the auditor records from the vault's books.
    if (ROUNDS) r.bed.ctx.store.putSpend(INPUT.keyImage, TXID, 99);
    await r.processor.track();
    expect(r.bed.ctx.store.getSet(p.setId)).toMatchObject({ state: 'confirmed', txid: TXID, txidOwn: !ROUNDS });
  });

  it('an input spent by a different transaction marks the set as conflicted and keeps the withdrawals bound', async () => {
    const { r, p, tx } = await signedRig();
    const other = hex32(0x999);
    r.bed.vault.txs.delete(TXID);
    r.bed.vault.txs.set(other, { ...tx, txid: other, extra: `01${'99'.repeat(32)}` });
    r.bed.ctx.store.putSpend(INPUT.keyImage, other, 99);
    await r.processor.track();
    expect(r.bed.ctx.store.getSet(p.setId)).toMatchObject({ state: 'conflicted', conflictTxid: other });
    expect(r.bed.ctx.store.boundSet(1n)?.setId).toBe(p.setId);
    expect(r.bed.logs.some((l) => l.level === 'error' && String(l.msg).includes('different transaction'))).toBe(true);
  });
});
