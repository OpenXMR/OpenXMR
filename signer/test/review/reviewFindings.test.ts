// SPDX-License-Identifier: GPL-3.0-or-later
// Regression tests for the findings of the independent review (REVIEW.md). Each test started as the
// reviewer's proof of concept of a behaviour that should not be possible and now shows the fixed behaviour.
// Part of `npm test`.
import type { Address, Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { ConfigError, configuredSigners, loadConfig } from '../../src/config.js';
import { requestsHash, toBytes32 } from '../../src/evm/eip712.js';
import type { PeerHandler, PeerRefusal, PeerServer } from '../../src/peer/transport.js';
import type { SetPlan } from '../../src/store/store.js';
import type { TransferDescription, TxInfo } from '../../src/vault/backend.js';
import { leaderOf, slotOf } from '../../src/withdrawals/leader.js';
import { feeShares, MAX_DESTINATIONS, outputsDigest, verifyTransfer } from '../../src/withdrawals/plan.js';
import { syncSettings, WithdrawalProcessor } from '../../src/withdrawals/processor.js';
import { WithdrawalReader } from '../../src/withdrawals/reader.js';
import { coSign, hex32, output, ROUNDS, TEST_ADDRESSES, testBed, testEnv, VAULT_KEYS, xmrAddress, XMR, type TestBed } from '../unit/helpers.js';

const FEE = 3_000_000_001n;
const INPUT = output(1, { amount: 10n * XMR });

interface Rig {
  bed: TestBed;
  reader: WithdrawalReader;
  processor: WithdrawalProcessor;
  handlers: Map<string, PeerHandler>;
}

function rig(i: number, env: Record<string, string> = {}): Rig {
  const bed = testBed({ i, env });
  const reader = new WithdrawalReader(bed.ctx);
  const processor = new WithdrawalProcessor(bed.ctx, reader, { onSynced: () => undefined, onBadProposal: async () => undefined });
  const handlers = new Map<string, PeerHandler>();
  processor.register({ register: (m: string, h: PeerHandler) => void handlers.set(m, h) } as unknown as PeerServer);
  bed.vault.outputs = [{ ...INPUT }];
  bed.vault.balance = { balance: 10n * XMR, unlocked: 10n * XMR, importNeeded: false };
  return { bed, reader, processor, handlers };
}
const call = (r: Rig, method: string, body: unknown, from: Address) => (r.handlers.get(method) as PeerHandler)(body, from);
const refusal = async (p: Promise<unknown>): Promise<PeerRefusal> => (await p.catch((e: unknown) => e)) as PeerRefusal;

/** Positions the rig in the middle of the next slot led by signer `i`. */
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
async function requests(r: Rig, ...items: [bigint, number, bigint][]): Promise<void> {
  for (const [id, n, amount] of items) r.bed.evm.request(id, amount, xmrAddress(n));
  await r.reader.sync();
}
function describeTx(plan: SetPlan): TransferDescription {
  const shares = feeShares(FEE, plan.withdrawals.length);
  const recipients = plan.withdrawals.map((w, i) => ({ address: w.address, amount: BigInt(w.amount) - (shares[i] as bigint) }));
  const amountOut = INPUT.amount - FEE;
  return {
    amountIn: INPUT.amount, amountOut, fee: FEE, changeAddress: VAULT_KEYS.address, changeAmount: amountOut - recipients.reduce((a, x) => a + x.amount, 0n),
    dummyOutputs: 0, extra: `01${'ab'.repeat(32)}`, paymentId: '', recipients, ringSize: 16,
    sources: [{ pubkey: INPUT.pubkey, amount: INPUT.amount, globalIndex: INPUT.globalIndex }], unlockTime: 0n,
  };
}
const LEADER = TEST_ADDRESSES[0] as Address;

describe('S-4 (was R-1): a peer that objects to the plan round after round is an alarm', () => {
  it('objections are counted per peer, shown with the signing failures, and logged at error level from the threshold on', async () => {
    const r = rig(0, { MIN_UNLOCKED_OUTPUTS: '1', SIGNING_FAILURE_THRESHOLD: '2' });
    await requests(r, [1n, 0, 2n * XMR], [2n, 1, 3n * XMR]);
    const objector = r.bed.ctx.cfg.peers[0]?.address as Address;
    const honest = r.bed.ctx.cfg.peers[1]?.address as Address;
    r.bed.peerAnswers.set('sync/export', (to) => (to === objector ? { info: 'ab', objections: ['1', '2'] } : { info: 'ab', objections: [] }));
    r.bed.peerAnswers.set('sync/import', () => ({ outputs: 1 }));
    const alarms = () => r.bed.logs.filter((l) => l.level === 'error' && String(l.msg).includes('keeps objecting'));

    slotLedBy(r, 0);
    await r.processor.leaderRound();
    // Unchanged on purpose (no protocol change): an objected id is left out of this round.
    expect(r.bed.vault.calls.some((c) => c.startsWith('propose'))).toBe(false);
    expect(r.bed.ctx.failures.get(objector)).toMatchObject({ objections: 1, consecutiveObjections: 1 });
    expect(r.bed.ctx.failures.get(honest)).toMatchObject({ objections: 0 });
    expect(alarms()).toHaveLength(0);

    // The ids are skipped for three slots; when they are planned again and the same peer objects again: alarm.
    r.bed.clock.t += 4 * 3 * 60_000;
    slotLedBy(r, 0);
    await r.processor.leaderRound();
    expect(r.bed.ctx.failures.get(objector)).toMatchObject({ objections: 2, consecutiveObjections: 2 });
    expect(alarms()).toMatchObject([{ peer: objector, rounds: 2 }]);

    // A round without objection clears the streak, not the total.
    r.bed.peerAnswers.set('sync/export', () => ({ info: 'ab', objections: [] }));
    r.bed.clock.t += 4 * 3 * 60_000;
    slotLedBy(r, 0);
    await r.processor.leaderRound();
    expect(r.bed.ctx.failures.get(objector)).toMatchObject({ objections: 2, consecutiveObjections: 0 });
  });
});

describe('S-5 (was R-2): lists from a peer are bounded before the wallet mutex is taken', () => {
  it.skipIf(ROUNDS)('a plan longer than the batch maximum plus the self-payments is refused without touching the wallet', async () => {
    const r = rig(1);
    const slot = slotLedBy(r, 0);
    let entered = 0;
    const exclusive = r.bed.vault.exclusive.bind(r.bed.vault);
    r.bed.vault.exclusive = (fn) => {
      entered += 1;
      return exclusive(fn);
    };
    const base = { slot, height: 100, digest: outputsDigest(r.bed.vault.outputs), settings: syncSettings(r.bed.ctx.cfg) };
    const max = MAX_DESTINATIONS + r.bed.ctx.cfg.minUnlockedOutputs;
    const ids = (n: number) => Array.from({ length: n }, (_, i) => String(1_000_000 + i));
    expect(await refusal(call(r, 'sync/export', { ...base, planIds: ids(20_000) }, LEADER))).toMatchObject({ code: 'too-many' });
    expect(await refusal(call(r, 'sync/export', { ...base, planIds: ids(max + 1) }, LEADER))).toMatchObject({ code: 'too-many' });
    expect(await refusal(call(r, 'sync/export', { ...base, planIds: ['7', '7'] }, LEADER))).toMatchObject({ code: 'duplicate-id' });
    expect(await refusal(call(r, 'payout/sign', { slot, setId: 'x', txSet: 'c0ffee', withdrawalIds: ids(MAX_DESTINATIONS + 1), selfPayments: [] }, LEADER))).toMatchObject({ code: 'too-many' });
    expect(await refusal(call(r, 'payout/sign', { slot, setId: 'x', txSet: 'c0ffee', withdrawalIds: ['1'], selfPayments: ids(r.bed.ctx.cfg.minUnlockedOutputs + 1) }, LEADER))).toMatchObject({ code: 'too-many' });
    expect(await refusal(call(r, 'payout/conflicts', { setId: 'x', ids: ids(MAX_DESTINATIONS + 1) }, LEADER))).toMatchObject({ code: 'too-many' });
    expect(await refusal(call(r, 'sigs/paid', { setId: 'x', ids: ids(MAX_DESTINATIONS + 1), txid: hex32(1), txKey: null, epoch: '1' }, LEADER))).toMatchObject({ code: 'too-many' });
    expect(entered).toBe(0);
    // The largest plan that is allowed is still served.
    expect(await call(r, 'sync/export', { ...base, planIds: ids(max) }, LEADER)).toMatchObject({ info: 'ab' });
    expect(entered).toBe(1);
  });
});

describe('S-1 (was R-3, kills mutation M12): a payout counts as paid only at PAYOUT_CONFIRMATIONS depth', () => {
  const plan: SetPlan = { withdrawals: [{ id: '1', address: xmrAddress(0), amount: (2n * XMR).toString() }, { id: '2', address: xmrAddress(1), amount: (3n * XMR).toString() }], selfPayments: [] };
  const TXID = hex32(0x7777);
  const d = describeTx(plan);
  const txAt = (conf: number): TxInfo => ({ txid: TXID, inPool: conf === 0, blockHeight: conf === 0 ? null : 99, blockHash: hex32(1), confirmations: conf, keyImages: [INPUT.keyImage], extra: d.extra, fee: FEE, unlockTime: 0n, doubleSpendSeen: false });
  async function signedRig() {
    const r = rig(1, { PAYOUT_CONFIRMATIONS: '10' });
    const slot = slotLedBy(r, 0);
    await requests(r, [1n, 0, 2n * XMR], [2n, 1, 3n * XMR]);
    r.bed.peerAnswers.set('payout/conflicts', () => ({ bound: [] }));
    r.bed.vault.descriptions.set('c0ffee', [d]);
    const v = verifyTransfer({ descriptions: [d], plan, vaultAddress: VAULT_KEYS.address, network: 'mainnet', outputs: [INPUT], maxFeePerPayout: 5_000_000_000n, maxSelfPayments: 3, minSplitAmount: XMR / 10n });
    const setId = v.ok ? v.setId : '';
    await coSign((m, b, f) => call(r, m, b, f), { slot, setId, txSet: 'c0ffee', withdrawalIds: ['1', '2'], selfPayments: [] }, LEADER, TEST_ADDRESSES[1] as Address);
    const shares = feeShares(FEE, 2);
    r.bed.vault.txKeyPayments.set(xmrAddress(0), 2n * XMR - (shares[0] as bigint));
    r.bed.vault.txKeyPayments.set(xmrAddress(1), 3n * XMR - (shares[1] as bigint));
    return { r, setId };
  }
  const paid = (setId: string) => ({ setId, ids: ['1', '2'], txid: TXID, txKey: 'cd'.repeat(32), epoch: '1' });

  it('WithdrawalsPaid is refused at 1 and at 9 confirmations and signed at 10; until then the set is not confirmed', async () => {
    const { r, setId } = await signedRig();
    for (const depth of [0, 1, 9]) {
      r.bed.vault.txs.set(TXID, txAt(depth));
      expect(await refusal(call(r, 'sigs/paid', paid(setId), LEADER))).toMatchObject({ code: 'not-confirmed' });
      await r.processor.track();
      expect(r.bed.ctx.store.getSet(setId)).toMatchObject({ state: 'signed' });
    }
    expect(r.bed.evm.signedMessages.filter((m) => m.primaryType === 'WithdrawalsPaid')).toHaveLength(0);

    r.bed.vault.txs.set(TXID, txAt(10));
    const res = (await call(r, 'sigs/paid', paid(setId), LEADER)) as { signature: Hex };
    const hashes = [1n, 2n].map((id) => ({ id, requestHash: (r.bed.evm.withdrawals.get(id) as { requestHash: Hex }).requestHash }));
    const message = { primaryType: 'WithdrawalsPaid', message: { requestsHash: requestsHash(hashes), xmrTxid: toBytes32(TXID), epoch: 1n } } as const;
    expect(await r.bed.evm.recover(message, res.signature)).toBe(TEST_ADDRESSES[1]);
    expect(r.bed.ctx.store.getSet(setId)).toMatchObject({ state: 'confirmed' });
  });

  it.skipIf(ROUNDS)('a payout that drops below the depth again is tracked again and submitted again while its inputs are unspent; it stays bound', async () => {
    const { r, setId } = await signedRig();
    r.bed.vault.txs.set(TXID, txAt(10));
    await r.processor.track();
    expect(r.bed.ctx.store.getSet(setId)).toMatchObject({ state: 'confirmed' });
    // A reorganisation removes the transaction from the chain and the pool.
    r.bed.vault.txs.delete(TXID);
    await r.processor.track();
    expect(r.bed.ctx.store.getSet(setId)).toMatchObject({ state: 'signed' });
    expect(r.bed.logs.some((l) => l.level === 'error' && String(l.msg).includes('no longer that deep'))).toBe(true);
    expect(r.bed.evm.sent.filter((s) => s.fn === 'markWithdrawalsPaid')).toHaveLength(0);
    r.bed.clock.t += 2 * 60_000;
    r.bed.evm.chain.fetchedAt = r.bed.clock.t;
    r.bed.ctx.chain = { ...r.bed.evm.chain };
    await r.processor.track();
    expect(r.bed.vault.calls.filter((c) => c === 'submit')).toHaveLength(1);
    // The withdrawals stay bound to this set: no other set can pay them.
    expect(r.bed.ctx.store.boundSet(1n)?.setId).toBe(setId);
    expect(r.bed.ctx.store.boundSet(2n)?.setId).toBe(setId);
  });

  it('configuration: the default is DEPOSIT_CONFIRMATIONS; below 10 is refused except on the local devnet', () => {
    expect(loadConfig(testEnv(0, { PAYOUT_CONFIRMATIONS: undefined, DEPOSIT_CONFIRMATIONS: '32' })).payoutConfirmations).toBe(32);
    expect(loadConfig(testEnv(0, { PAYOUT_CONFIRMATIONS: '1' })).payoutConfirmations).toBe(1);
    expect(loadConfig(testEnv(0, { PAYOUT_CONFIRMATIONS: '10', EVM_CHAIN_ID: '1', AUTO_APPROVE_ADMIN: undefined })).payoutConfirmations).toBe(10);
    expect(() => loadConfig(testEnv(0, { PAYOUT_CONFIRMATIONS: '9', EVM_CHAIN_ID: '1' }))).toThrow(ConfigError);
    expect(() => loadConfig(testEnv(0, { PAYOUT_CONFIRMATIONS: '1', EVM_CHAIN_ID: '11155111' }))).toThrow(/PAYOUT_CONFIRMATIONS/);
  });
});

describe('S-6: automatic admin approval cannot leave the devnet', () => {
  it('AUTO_APPROVE_ADMIN=true is refused at start unless the EVM chain id is 31337', () => {
    expect(loadConfig(testEnv(0, { AUTO_APPROVE_ADMIN: 'true' })).autoApproveAdmin).toBe(true);
    expect(() => loadConfig(testEnv(0, { AUTO_APPROVE_ADMIN: 'true', EVM_CHAIN_ID: '1', PAYOUT_CONFIRMATIONS: '10' }))).toThrow(/AUTO_APPROVE_ADMIN is only allowed on the local devnet/);
    expect(loadConfig(testEnv(0, { AUTO_APPROVE_ADMIN: 'false', EVM_CHAIN_ID: '1', PAYOUT_CONFIRMATIONS: '10' })).autoApproveAdmin).toBe(false);
  });
});

describe('S-7: settings that must agree are exchanged in the info-exchange round', () => {
  it('a signer refuses to take part with a leader whose values differ, and says which', async () => {
    const r = rig(1);
    const slot = slotLedBy(r, 0);
    const base = { slot, height: 100, digest: outputsDigest(r.bed.vault.outputs), planIds: [] };
    const mine = syncSettings(r.bed.ctx.cfg);
    const e = await refusal(call(r, 'sync/export', { ...base, settings: { ...mine, maxFeePerPayout: '9000000000', payoutConfirmations: '3' } }, LEADER));
    expect(e).toMatchObject({ code: 'settings' });
    expect(e.message).toContain('maxFeePerPayout: 5000000000 here, 9000000000 at the leader');
    expect(e.message).toContain('payoutConfirmations: 1 here, 3 at the leader');
    expect(e.message).not.toContain('threshold');
    expect((await refusal(call(r, 'sync/export', { ...base, settings: {} }, LEADER))).code).toBe('settings');
    expect(r.bed.vault.calls).not.toContain('export');
    expect(await call(r, 'sync/export', { ...base, settings: mine }, LEADER)).toEqual({ info: 'ab', objections: [] });
    expect(Object.keys(mine).sort()).toEqual(['depositConfirmations', 'depositConfirmationsLarge', 'depositLargeAmount', 'depositWindowBlocks', 'evmConfirmations', 'maxBatch', 'maxFeePerPayout', 'minSplitAmount', 'minUnlockedOutputs', 'offlineSigners', 'payoutConfirmations', 'slotSeconds', 'threshold']);
  });

  it('the leader sends its settings and counts a refusal for that reason against the peer', async () => {
    const r = rig(0, { MIN_UNLOCKED_OUTPUTS: '1' });
    slotLedBy(r, 0);
    await requests(r, [1n, 0, 2n * XMR]);
    const seen: unknown[] = [];
    r.bed.peerAnswers.set('sync/export', (_to, body) => {
      seen.push((body as { settings: unknown }).settings);
      const refused = new Error('settings that must be equal on all signers differ: maxFeePerPayout') as Error & { name: string; code: string; data: unknown };
      refused.name = 'PeerRefusal';
      throw refused;
    });
    await r.processor.leaderRound();
    expect(seen[0]).toEqual(syncSettings(r.bed.ctx.cfg));
    expect(r.bed.logs.some((l) => String(l.detail ?? '').includes('settings that must be equal'))).toBe(true);
    expect(r.bed.vault.calls.some((c) => c.startsWith('propose'))).toBe(false);
  });
});
