// SPDX-License-Identifier: GPL-3.0-or-later
// The per-signer conservation ledger: what counts as verified in and signed out, and every refusal.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Address } from 'viem';
import { describe, expect, it } from 'vitest';
import { createApi } from '../../src/api/server.js';
import { fundFromTx, rebuildLedger } from '../../src/audit/ledger.js';
import { configuredSigners } from '../../src/config.js';
import { DepositWatcher } from '../../src/deposits/watcher.js';
import { toBytes32 } from '../../src/evm/eip712.js';
import { PeerRefusal, type PeerHandler, type PeerServer } from '../../src/peer/transport.js';
import type { Relayer } from '../../src/relayer/relayer.js';
import { LedgerRefusal, Store, type SetPlan } from '../../src/store/store.js';
import type { TransferDescription } from '../../src/vault/backend.js';
import { leaderOf, slotOf } from '../../src/withdrawals/leader.js';
import { feeShares, verifyTransfer } from '../../src/withdrawals/plan.js';
import { WithdrawalProcessor } from '../../src/withdrawals/processor.js';
import { WithdrawalReader } from '../../src/withdrawals/reader.js';
import { hex32, output, refreshChain, TEST_ADDRESSES, testBed, VAULT_KEYS, xmrAddress, XMR, type TestBed } from './helpers.js';

const FEE = 3_000_000_001n;
const INPUT = output(1, { amount: 10n * XMR, minor: 0 });
const lc = (a: string): string => a.toLowerCase();
const LEADER = TEST_ADDRESSES[0] as Address;
const ME = TEST_ADDRESSES[1] as Address;
const TOKEN = 'test-only-vault-token-0123456789abcdef';
const OXIDE = { VAULT_BACKEND: 'oxide', VAULT_URL: 'http://vault.test:7400', VAULT_API_TOKEN: TOKEN, WALLET_PASSWORD: undefined, MONERO_WALLET_RPC_URL: undefined };

/** A payout of `plan` from INPUT: the fee is taken from the payouts, the rest returns to the vault. */
function describeTx(plan: SetPlan, over: Partial<TransferDescription> = {}): TransferDescription {
  const shares = feeShares(FEE, plan.withdrawals.length);
  const recipients = plan.withdrawals.map((w, i) => ({ address: w.address, amount: BigInt(w.amount) - (shares[i] as bigint) }));
  const selfTotal = plan.selfPayments.reduce((a, x) => a + BigInt(x), 0n);
  if (selfTotal > 0n) recipients.push({ address: VAULT_KEYS.address, amount: selfTotal });
  const amountOut = INPUT.amount - FEE;
  return {
    amountIn: INPUT.amount, amountOut, fee: FEE, changeAddress: VAULT_KEYS.address, changeAmount: amountOut - recipients.reduce((a, r) => a + r.amount, 0n),
    dummyOutputs: 0, extra: `01${'ab'.repeat(32)}`, paymentId: '0'.repeat(16), recipients, ringSize: 16,
    sources: [{ pubkey: INPUT.pubkey, amount: INPUT.amount, globalIndex: 0 }], unlockTime: 0n, ...over,
  };
}
const planOf = (...items: [string, number, bigint][]): SetPlan => ({ withdrawals: items.map(([id, n, amount]) => ({ id, address: xmrAddress(n), amount: amount.toString() })), selfPayments: [] });
const verified = (plan: SetPlan, d: TransferDescription) =>
  verifyTransfer({ descriptions: [d], plan, vaultAddress: VAULT_KEYS.address, network: 'mainnet', outputs: [INPUT], maxFeePerPayout: 10_000_000_000n, maxSelfPayments: 3, minSplitAmount: XMR / 10n });
const setIdOf = (plan: SetPlan, d: TransferDescription): string => {
  const v = verified(plan, d);
  return v.ok ? v.setId : 'bad';
};

interface Rig {
  bed: TestBed;
  reader: WithdrawalReader;
  processor: WithdrawalProcessor;
  watcher: DepositWatcher;
  handlers: Map<string, PeerHandler>;
}
/** A signer with an EMPTY ledger on the oxide shape (commitment round), with one spendable vault output. */
function rig(i: number, env: Record<string, string | undefined> = {}): Rig {
  const bed = testBed({ i, ledger: false, env: { ...OXIDE, MIN_UNLOCKED_OUTPUTS: '1', ...env } });
  bed.vault.commitRound = true;
  const reader = new WithdrawalReader(bed.ctx);
  const processor = new WithdrawalProcessor(bed.ctx, reader, { onSynced: () => undefined, onBadProposal: async () => undefined });
  const handlers = new Map<string, PeerHandler>();
  processor.register({ register: (m: string, h: PeerHandler) => void handlers.set(m, h) } as unknown as PeerServer);
  bed.vault.outputs = [{ ...INPUT }];
  bed.vault.balance = { balance: 10n * XMR, unlocked: 10n * XMR, importNeeded: false };
  return { bed, reader, processor, watcher: new DepositWatcher(bed.ctx), handlers };
}
const call = (r: Rig, method: string, body: unknown, from: Address) => (r.handlers.get(method) as PeerHandler)(body, from);
const refusal = async (p: Promise<unknown>): Promise<PeerRefusal> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof PeerRefusal) return e;
    throw e;
  }
  throw new Error('expected a refusal');
};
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
/** A deposit of `amount` on route 1 that this signer sees with `confirmations`; two scans record and attest it. */
async function deposit(r: Rig, n: number, amount: bigint, confirmations = 40): Promise<ReturnType<typeof output>> {
  const o = output(100 + n, { amount, blockHeight: r.bed.vault.heights.daemon - confirmations });
  r.bed.vault.outputs.push(o);
  r.bed.vault.confirm(o);
  await r.watcher.scan();
  await r.watcher.scan();
  return o;
}
const totals = (r: Rig) => r.bed.ctx.store.ledgerTotals();
const errors = (r: Rig) => r.bed.logs.filter((l) => l.level === 'error' && String(l.msg).startsWith('CONSERVATION LEDGER'));
const commitments = () => ({ [lc(LEADER)]: 'aa', [lc(ME)]: 'c0' });

/** Co-signer `ME` is asked by `LEADER` to prepare a payout of `plan`. */
async function proposal(r: Rig, plan: SetPlan, over: Partial<TransferDescription> = {}) {
  const slot = slotLedBy(r, 0);
  r.bed.peerAnswers.set('payout/conflicts', () => ({ bound: [] }));
  const d = describeTx(plan, over);
  r.bed.vault.descriptions.set('c0ffee', [d]);
  const setId = setIdOf(plan, d);
  return { slot, setId, request: { slot, setId, txSet: 'c0ffee', withdrawalIds: plan.withdrawals.map((w) => w.id), selfPayments: plan.selfPayments } };
}

describe('conservation ledger: what counts as verified in', () => {
  it('a deposit counts when this signer attests it, at the amount it saw, and once (a new epoch signs again but does not count again)', async () => {
    const r = rig(1);
    const young = await deposit(r, 1, 3n * XMR, 9);
    expect(totals(r)).toEqual({ verifiedIn: 0n, signedOut: 0n });
    expect(r.bed.ctx.store.liveDeposit(young.pubkey)?.state).toBe('confirming');
    const o = await deposit(r, 2, 4n * XMR);
    expect(r.bed.ctx.store.liveDeposit(o.pubkey)?.state).toBe('attested');
    expect(totals(r)).toEqual({ verifiedIn: 4n * XMR, signedOut: 0n });
    expect(r.bed.ctx.store.ledgerEntries(o.pubkey)).toMatchObject([{ kind: 'deposit', amount: 4n * XMR }]);
    r.bed.evm.chain.epoch = 2n;
    await refreshChain(r.bed);
    await r.watcher.scan();
    expect(r.bed.ctx.store.attestationCount(o.pubkey)).toBe(2);
    expect(totals(r).verifiedIn).toBe(4n * XMR);
  });

  it('outputs this signer does not attest never count: rejected, to the primary address, or not confirmed', async () => {
    const r = rig(1);
    await deposit(r, 1, 5n * XMR, 40);
    const before = totals(r).verifiedIn;
    for (const over of [{ unlockTime: 99n, unlocked: false }, { minor: 0 }, { minor: 9 }, { transferType: 'block' }, { amount: 1n }]) {
      const o = output(200 + r.bed.vault.outputs.length, { amount: 7n * XMR, blockHeight: 50, ...over });
      r.bed.vault.outputs.push(o);
      r.bed.vault.confirm(o);
    }
    await r.watcher.scan();
    await r.watcher.scan();
    expect(totals(r).verifiedIn).toBe(before);
  });

  it('the liquidity-bootstrap deposit is an ordinary route deposit: counted when attested, in its lane', async () => {
    const r = rig(1);
    const o = await deposit(r, 1, 500n * XMR, 29);
    expect(totals(r).verifiedIn).toBe(0n);
    r.bed.vault.heights = { wallet: 101, daemon: 101, synced: true };
    r.bed.vault.confirm(o);
    await r.watcher.scan();
    expect(totals(r).verifiedIn).toBe(500n * XMR);
  });

  it('a reorganisation that removes an attested deposit takes it back, and counts it again when it is mined again', async () => {
    const r = rig(1);
    const o = await deposit(r, 1, 6n * XMR);
    expect(totals(r).verifiedIn).toBe(6n * XMR);
    r.bed.vault.outputs = r.bed.vault.outputs.filter((x) => x.pubkey !== o.pubkey);
    await r.watcher.scan();
    expect(totals(r).verifiedIn).toBe(0n);
    expect(errors(r)).toHaveLength(1);
    expect(r.bed.ctx.store.ledgerEntries(o.pubkey).map((e) => e.kind)).toEqual(['deposit', 'deposit-void']);
    // A payout is now refused although the deposit row still says "attested".
    await requests(r, [1n, 0, XMR]);
    const p = await proposal(r, planOf(['1', 0, XMR]));
    expect((await refusal(call(r, 'payout/prepare', p.request, LEADER))).code).toBe('ledger');
    r.bed.vault.outputs.push(o);
    await r.watcher.scan();
    expect(totals(r).verifiedIn).toBe(6n * XMR);
    expect(r.bed.ctx.store.ledgerEntries(o.pubkey).map((e) => e.kind)).toEqual(['deposit', 'deposit-void', 'deposit']);
    // The same output with another amount is not the deposit that was attested.
    (r.bed.vault.outputs.find((x) => x.pubkey === o.pubkey) as { amount: bigint }).amount = 60n * XMR;
    await r.watcher.scan();
    expect(totals(r).verifiedIn).toBe(0n);
  });

  it('an attested deposit that the vault later reports as not spendable (an earlier output with its key appeared) no longer counts', async () => {
    const r = rig(1);
    const o = await deposit(r, 1, 6n * XMR);
    (r.bed.vault.outputs.find((x) => x.pubkey === o.pubkey) as { frozen: boolean }).frozen = true;
    await r.watcher.scan();
    expect(totals(r).verifiedIn).toBe(0n);
    expect(errors(r)).toHaveLength(1);
  });

  it('a vault that is not at the node\'s height changes nothing', async () => {
    const r = rig(1);
    const o = await deposit(r, 1, 6n * XMR);
    r.bed.vault.outputs = r.bed.vault.outputs.filter((x) => x.pubkey !== o.pubkey);
    r.bed.vault.heights = { wallet: 99, daemon: 100, synced: false };
    await r.watcher.scan();
    expect(totals(r).verifiedIn).toBe(6n * XMR);
  });
});

describe('conservation ledger: checked before every payout signature', () => {
  it('co-signer: refuses a payout that takes out more than it verified in; nothing is bound and the vault is not asked', async () => {
    const r = rig(1);
    await deposit(r, 1, 2n * XMR);
    await requests(r, [1n, 0, XMR], [2n, 1, 2n * XMR]);
    const p = await proposal(r, planOf(['1', 0, XMR], ['2', 1, 2n * XMR]));
    const e = await refusal(call(r, 'payout/prepare', p.request, LEADER));
    expect(e.code).toBe('ledger');
    expect(e.message).toContain(`signed out 0 + this payout ${3n * XMR} would exceed verified in ${2n * XMR}`);
    expect(r.bed.vault.calls.filter((c) => c.startsWith('commit') || c.startsWith('sign'))).toEqual([]);
    expect(r.bed.ctx.store.getSet(p.setId)).toBeNull();
    expect(r.bed.ctx.store.boundSet(1n)).toBeNull();
    expect(totals(r)).toEqual({ verifiedIn: 2n * XMR, signedOut: 0n });
    expect(errors(r)).toHaveLength(1);
    // No share either, whatever the leader sends.
    expect((await refusal(call(r, 'payout/sign', { slot: p.slot, setId: p.setId, commitments: commitments() }, LEADER))).code).toBe('not-prepared');
  });

  it('co-signer on the wallet-RPC shape: the same refusal, and the wallet is not asked to sign', async () => {
    const r = rig(1);
    r.bed.vault.commitRound = false;
    await deposit(r, 1, 2n * XMR);
    await requests(r, [1n, 0, XMR], [2n, 1, 2n * XMR]);
    const p = await proposal(r, planOf(['1', 0, XMR], ['2', 1, 2n * XMR]));
    expect((await refusal(call(r, 'payout/sign', p.request, LEADER))).code).toBe('ledger');
    expect(r.bed.vault.calls).not.toContain('sign');
    expect(r.bed.ctx.store.boundSet(1n)).toBeNull();
  });

  it('a payout of exactly what is left is signed; the next piconero is not. Fee, change and self-payments are counted as what they are', async () => {
    const r = rig(1);
    await deposit(r, 1, 3n * XMR);
    await requests(r, [1n, 0, XMR], [2n, 1, 2n * XMR], [3n, 2, XMR]);
    const plan: SetPlan = { ...planOf(['1', 0, XMR], ['2', 1, 2n * XMR]), selfPayments: [XMR.toString()] };
    const d = describeTx(plan);
    const v = verified(plan, d);
    // What leaves the vault: the two payouts after their fee shares, plus the fee. Change (10 - 3 - 1 XMR)
    // and the self-payment (1 XMR) stay in the vault and are not counted.
    expect(v).toMatchObject({ ok: true, leftVault: 3n * XMR });
    expect(d.changeAmount).toBe(6n * XMR);
    expect(d.recipients.reduce((a, x) => a + x.amount, 0n) + FEE).toBe(4n * XMR);
    const p = await proposal(r, plan);
    expect(await call(r, 'payout/prepare', p.request, LEADER)).toEqual({ commitment: 'c0' });
    expect(totals(r)).toEqual({ verifiedIn: 3n * XMR, signedOut: 3n * XMR });
    expect(await call(r, 'payout/sign', { slot: p.slot, setId: p.setId, commitments: commitments() }, LEADER)).toEqual({ share: 'ee' });
    // Nothing is left: the smallest further payout is refused.
    r.bed.clock.t += 180_000;
    const q = await proposal(r, planOf(['3', 2, XMR]), { extra: `01${'cd'.repeat(32)}` });
    expect((await refusal(call(r, 'payout/prepare', q.request, LEADER))).code).toBe('ledger');
    expect(totals(r).signedOut).toBe(3n * XMR);
  });

  it('a set under which no signature left gives its amount back; a set this signer signed for keeps it', async () => {
    const r = rig(1);
    await deposit(r, 1, 2n * XMR);
    await requests(r, [1n, 0, 2n * XMR], [2n, 1, 2n * XMR]);
    const p = await proposal(r, planOf(['1', 0, 2n * XMR]));
    // The backend makes no commitment: nothing was signed, the record is released, the ledger gives the amount back.
    r.bed.vault.commitResult = new Error('no-session');
    expect((await refusal(call(r, 'payout/prepare', p.request, LEADER))).code).toBe('commit-failed');
    expect(r.bed.ctx.store.ledgerEntries(p.setId).map((e) => e.kind)).toEqual(['payout', 'payout-void']);
    expect(totals(r).signedOut).toBe(0n);
    // The same proposal again: counted again, then signed. From now on the amount stays counted.
    r.bed.vault.commitResult = 'c0';
    await call(r, 'payout/prepare', p.request, LEADER);
    await call(r, 'payout/sign', { slot: p.slot, setId: p.setId, commitments: commitments() }, LEADER);
    expect(r.bed.ctx.store.ledgerEntries(p.setId).map((e) => e.kind)).toEqual(['payout', 'payout-void', 'payout']);
    expect(totals(r).signedOut).toBe(2n * XMR);
    // Another proposal for other withdrawals finds nothing left.
    r.bed.clock.t += 180_000;
    const q = await proposal(r, planOf(['2', 1, 2n * XMR]), { extra: `01${'cd'.repeat(32)}` });
    expect((await refusal(call(r, 'payout/prepare', q.request, LEADER))).code).toBe('ledger');
    // Only an operator's release of the signed set (it can never be mined) gives its amount back.
    r.bed.ctx.store.releaseSet(p.setId, 'released', 'operator: the set is dead');
    expect(totals(r).signedOut).toBe(0n);
    expect((await call(r, 'payout/prepare', { ...q.request, slot: slotLedBy(r, 0) }, LEADER))).toEqual({ commitment: 'c0' });
  });

  it('a share is only given for a set that is counted', async () => {
    const r = rig(1);
    await deposit(r, 1, 2n * XMR);
    await requests(r, [1n, 0, 2n * XMR]);
    const p = await proposal(r, planOf(['1', 0, 2n * XMR]));
    await call(r, 'payout/prepare', p.request, LEADER);
    expect(r.bed.ctx.store.ledgerActive('payout', p.setId)).toBe(true);
    // A record that is bound but whose ledger entry was taken back cannot arise through the program; it is
    // written here directly to show that the share round checks the ledger itself, not only the binding.
    (r.bed.ctx.store as unknown as { ledgerInsert: (kind: string, ref: string, amount: bigint, note: string) => void }).ledgerInsert('payout-void', p.setId, 2n * XMR, 'test');
    expect((await refusal(call(r, 'payout/sign', { slot: p.slot, setId: p.setId, commitments: commitments() }, LEADER))).code).toBe('ledger');
    expect(r.bed.vault.calls.filter((c) => c.startsWith('sign'))).toEqual([]);
    expect(r.bed.ctx.store.getSet(p.setId)?.state).toBe('signing');
  });

  it('leader: does not propose beyond its own ledger; nothing is sent to a peer and nothing is bound', async () => {
    const r = rig(0);
    await deposit(r, 1, XMR / 4n);
    const slot = slotLedBy(r, 0);
    await requests(r, [1n, 0, XMR / 2n]);
    r.bed.peerAnswers.set('sync/export', () => ({ info: 'ab' }));
    r.bed.peerAnswers.set('sync/import', () => ({ outputs: 1 }));
    const asked: string[] = [];
    r.bed.peerAnswers.set('payout/prepare', () => void asked.push('prepare'));
    const plan = planOf(['1', 0, XMR / 2n]);
    const d = describeTx(plan);
    r.bed.vault.descriptions.set('c0ffee', [d]);
    r.bed.vault.proposeResult = { txSet: 'c0ffee', fee: FEE, amountsByDest: d.recipients.map((x) => x.amount), keyImages: [INPUT.keyImage] };
    await r.processor.leaderRound();
    expect(asked).toEqual([]);
    expect(r.bed.vault.calls.filter((c) => c.startsWith('commit') || c.startsWith('submit'))).toEqual([]);
    expect(r.bed.ctx.store.getSet(setIdOf(plan, d))).toBeNull();
    expect(r.bed.ctx.store.boundSet(1n)).toBeNull();
    expect(errors(r)).toHaveLength(1);
    expect(slot).toBeGreaterThan(0);
    // With the deposit that backs it, the same round goes through.
    await deposit(r, 2, XMR / 4n);
    r.bed.clock.t += 180_000;
    slotLedBy(r, 0);
    r.bed.peerAnswers.set('payout/prepare', () => ({ commitment: 'bb' }));
    r.bed.peerAnswers.set('payout/sign', () => ({ share: 'ee' }));
    await r.processor.leaderRound();
    expect(r.bed.ctx.store.getSet(setIdOf(plan, d))).toMatchObject({ state: 'signed' });
    expect(totals(r)).toEqual({ verifiedIn: XMR / 2n, signedOut: XMR / 2n });
  });

  it('a refund writes nothing: no XMR leaves the vault with it', async () => {
    const r = rig(1);
    await deposit(r, 1, 2n * XMR);
    r.bed.evm.request(1n, XMR, xmrAddress(0, 'testnet'));
    await r.reader.sync();
    expect(r.bed.ctx.store.withdrawal(1n)?.decision).toBe('refund');
    expect(r.bed.ctx.store.refundSig(1n, 1n)).not.toBeNull();
    expect(totals(r)).toEqual({ verifiedIn: 2n * XMR, signedOut: 0n });
    expect(r.bed.ctx.store.ledgerEntries().map((e) => e.kind)).toEqual(['deposit']);
  });

  it('a payout by other signers that this signer verified on its own node counts as out, also beyond its own in (and is reported)', async () => {
    const r = rig(2);
    await requests(r, [1n, 0, XMR]);
    const plan = planOf(['1', 0, XMR]);
    const txid = hex32(0x9001);
    r.bed.vault.txs.set(txid, { txid, inPool: false, blockHeight: 99, blockHash: hex32(1), confirmations: 3, keyImages: [hex32(0x77)], extra: `01${'ab'.repeat(32)}`, fee: FEE, unlockTime: 0n, doubleSpendSeen: false });
    r.bed.vault.txKeyPayments.set(xmrAddress(0), XMR - FEE);
    const res = await call(r, 'sigs/paid', { setId: 'ab'.repeat(32), ids: plan.withdrawals.map((w) => w.id), txid, txKey: 'cd'.repeat(32), epoch: '1' }, LEADER);
    expect(res).toEqual({ signature: null, observed: true });
    expect(totals(r)).toEqual({ verifiedIn: 0n, signedOut: XMR });
    expect(r.bed.ctx.store.ledgerEntries('ab'.repeat(32))).toMatchObject([{ kind: 'observed', amount: XMR }]);
    expect(errors(r)).toHaveLength(1);
  });
});

describe('conservation ledger: the record itself', () => {
  it('is append-only: the database refuses to change or delete an entry, and a start refuses totals that do not match', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'sg-ledger-')), 'signer.sqlite');
    const s = new Store(file);
    s.ledgerDeposit(hex32(1), 5n);
    s.ledgerFunding('f', 7n, 'test');
    expect(s.ledgerDeposit(hex32(1), 5n)).toBe(false);
    expect(s.ledgerFunding('f', 7n, 'test')).toBe(false);
    expect(s.ledgerTotals()).toEqual({ verifiedIn: 12n, signedOut: 0n });
    s.close();
    const raw = new DatabaseSync(file);
    expect(() => raw.exec(`UPDATE ledger SET amount = '500'`)).toThrow(/append-only/);
    expect(() => raw.exec('DELETE FROM ledger')).toThrow(/append-only/);
    // Somebody raises the stored total without an entry that explains it.
    raw.exec(`UPDATE meta SET value = '999' WHERE key = 'ledger_in'`);
    raw.close();
    expect(() => new Store(file)).toThrow(/totals do not match/);
  });

  it('a payout is counted in the same transaction that binds its withdrawals: a refusal leaves no record at all', () => {
    const s = new Store(':memory:');
    s.ledgerDeposit(hex32(1), 10n);
    const set = (id: string, w: string) => ({
      setId: id, role: 'cosigner' as const, leader: '0xl', slot: 1, state: 'signing' as const, plan: { withdrawals: [{ id: w, address: 'A', amount: '6' }], selfPayments: [] },
      inputs: [], extra: '01', fee: 1n, txset: null, complete: false, txid: null, txidOwn: false, txKey: null, conflictTxid: null, note: null,
    });
    s.recordSet(set('s1', '1'), 6n);
    expect(() => s.recordSet(set('s2', '2'), 6n)).toThrow(LedgerRefusal);
    expect(s.getSet('s2')).toBeNull();
    expect(s.boundSet(2n)).toBeNull();
    expect(s.withdrawalLock(2n)).toBeNull();
    expect(() => s.recordSet(set('s3', '3'), 0n)).toThrow(LedgerRefusal);
    s.recordSet(set('s4', '4'), 4n);
    expect(s.ledgerTotals()).toEqual({ verifiedIn: 10n, signedOut: 10n });
    // A released set that is armed again is counted again, and refused when the room is gone.
    s.releaseSet('s1', 'failed', 'no share');
    s.recordSet(set('s5', '5'), 6n);
    expect(() => s.rearmSet('s1', 2)).toThrow(LedgerRefusal);
    expect(s.getSet('s1')?.state).toBe('failed');
  });

  it('a store from before the ledger carries over what it attested and what it signed', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'sg-ledger-')), 'signer.sqlite');
    const s = new Store(file);
    const dep = (n: number, state: 'confirming' | 'attested') => {
      const d = s.insertDeposit({ outPubkey: hex32(n), txid: hex32(100 + n), globalIndex: n, major: 0, minor: 1, amount: BigInt(n) * XMR, blockHeight: 10, blockHash: hex32(7), unlockTime: 0n, state: 'confirming', reason: null, duplicate: false });
      if (state === 'attested') s.setDepositState(d.id, 'attested', null);
    };
    dep(1, 'attested');
    dep(2, 'confirming');
    dep(3, 'attested');
    s.close();
    // Take the file back to schema 3: no ledger table, as an older program left it.
    const raw = new DatabaseSync(file);
    raw.exec(`DROP TRIGGER ledger_no_update; DROP TRIGGER ledger_no_delete; DROP TABLE ledger; DELETE FROM meta WHERE key LIKE 'ledger_%'; PRAGMA user_version = 3;`);
    raw.exec(`INSERT INTO payout_sets (set_id, role, leader, slot, state, plan, inputs, extra, fee, created, updated) VALUES
      ('live', 'cosigner', '0xl', 1, 'signed', '{"withdrawals":[{"id":"1","address":"A","amount":"1500000000000"}],"selfPayments":[]}', '[]', '01', '5', 1, 1),
      ('dead', 'cosigner', '0xl', 1, 'failed', '{"withdrawals":[{"id":"2","address":"A","amount":"900"}],"selfPayments":[]}', '[]', '01', '5', 1, 1),
      ('seen', 'observer', '0xl', 0, 'confirmed', '{"withdrawals":[{"id":"3","address":"A","amount":"500000000000"}],"selfPayments":[]}', '[]', '01', '5', 1, 1)`);
    raw.close();
    const t = new Store(file);
    expect(t.schemaVersion()).toBe(4);
    expect(t.ledgerTotals()).toEqual({ verifiedIn: 4n * XMR, signedOut: 2n * XMR });
    expect(t.ledgerEntries().map((e) => `${e.kind}:${e.ref.slice(-4)}`).sort()).toEqual(['deposit:0001', 'deposit:0003', 'observed:seen', 'payout:live']);
    t.close();
  });

  it('the public API states the totals and nothing else of the ledger', async () => {
    const r = rig(1);
    await deposit(r, 1, 3n * XMR);
    const api = createApi({ ctx: r.bed.ctx, peerServer: {} as PeerServer, relayer: {} as Relayer, watcher: r.watcher, healthy: () => true });
    const status = (await api.handle('GET', '/v1/status', '', 'c')).body as { ledger: unknown };
    expect(status.ledger).toEqual({ verifiedIn: (3n * XMR).toString(), signedOut: '0', available: (3n * XMR).toString() });
  });
});

describe('conservation ledger: funding the vault through its primary address', () => {
  const TXID = hex32(0x5001);
  /** A sweep or top-up: an output of TXID to the vault's primary address. */
  function funded(r: Rig, over: Parameters<typeof output>[1] = {}, confirmations = 30) {
    const o = output(50, { txid: TXID, minor: 0, amount: 8n * XMR, blockHeight: r.bed.vault.heights.daemon - confirmations, ...over });
    r.bed.vault.outputs.push(o);
    r.bed.vault.confirm(o);
    return o;
  }
  const deps = (r: Rig) => ({ cfg: r.bed.ctx.cfg, store: r.bed.ctx.store, vault: r.bed.vault });

  it('counts an output to the primary address that this signer verified on its own node, once', async () => {
    const r = rig(1);
    const o = funded(r);
    // The watcher never counts it: the primary address is not a route.
    await r.watcher.scan();
    await r.watcher.scan();
    expect(totals(r).verifiedIn).toBe(0n);
    expect(await fundFromTx(deps(r), TXID)).toEqual([{ ref: `${TXID}:${o.pubkey}`, amount: 8n * XMR, counted: true }]);
    expect(totals(r).verifiedIn).toBe(8n * XMR);
    expect(await fundFromTx(deps(r), TXID)).toEqual([{ ref: `${TXID}:${o.pubkey}`, amount: 8n * XMR, counted: false }]);
    expect(totals(r).verifiedIn).toBe(8n * XMR);
  });

  it.each([
    ['a transaction the vault does not see', (_r: Rig) => undefined, /sees no output/],
    ['an output to a route address (that is a deposit)', (r: Rig) => void funded(r, { minor: 1 }), /sees no output/],
    ['fewer confirmations than the slow lane', (r: Rig) => void funded(r, {}, 29), /29 confirmations; 30 are needed/],
    ['a time-locked output', (r: Rig) => void funded(r, { unlockTime: 700n }), /non-zero unlock time/],
    ['a coinbase output', (r: Rig) => void funded(r, { transferType: 'block' }), /not a plain incoming transfer/],
    ['a repeated one-time key', (r: Rig) => void funded(r, { frozen: true }), /repeated one-time key/],
    ['the vault\'s own change', (r: Rig) => { funded(r); r.bed.vault.outgoing = [{ txid: TXID, height: 70, amount: XMR, fee: 1n }]; }, /own change/],
    ['a transaction its node has in another block', (r: Rig) => { const o = funded(r); r.bed.vault.txs.set(TXID, { ...(r.bed.vault.txs.get(TXID) as NonNullable<ReturnType<typeof r.bed.vault.txs.get>>), blockHeight: o.blockHeight + 1 }); }, /does not have the transaction confirmed/],
    ['a transaction its node does not have', (r: Rig) => { funded(r); r.bed.vault.txs.delete(TXID); }, /does not have the transaction confirmed/],
    ['books without all key images (spends could be hidden)', (r: Rig) => { funded(r); r.bed.vault.balance = { ...r.bed.vault.balance, importNeeded: true }; }, /no key image yet/],
    ['a vault behind its node', (r: Rig) => { funded(r); r.bed.vault.heights = { wallet: 99, daemon: 100, synced: false }; }, /heights differ/],
  ])('refuses %s', async (_name, arrange, message) => {
    const r = rig(1);
    arrange(r);
    await expect(fundFromTx(deps(r), TXID)).rejects.toThrow(message);
    expect(totals(r).verifiedIn).toBe(0n);
  });

  it('refuses a malformed transaction id', async () => {
    const r = rig(1);
    await expect(fundFromTx(deps(r), 'xyz')).rejects.toThrow(/txid/);
  });
});

describe('conservation ledger: a restored or replaced signer rebuilds it from its own chain data', () => {
  const deps = (r: Rig) => ({ cfg: r.bed.ctx.cfg, store: r.bed.ctx.store, vault: r.bed.vault, depositState: (k: `0x${string}`) => r.bed.evm.depositState(k) });
  /** Vault outputs as the chain holds them; `minted` says what the bridge credited. */
  function chain(r: Rig, items: { n: number; amount: bigint; minted: boolean; over?: Parameters<typeof output>[1]; confirmations?: number }[]) {
    for (const i of items) {
      const o = output(300 + i.n, { amount: i.amount, blockHeight: r.bed.vault.heights.daemon - (i.confirmations ?? 40), ...i.over });
      r.bed.vault.outputs.push(o);
      if (i.minted) r.bed.evm.deposits.set(toBytes32(o.pubkey), 'minted');
    }
  }

  it('in: route outputs on its own chain that the bridge minted. Out: what the vault\'s own books show as gone', async () => {
    const r = rig(1);
    chain(r, [
      { n: 1, amount: 5n * XMR, minted: true },
      { n: 2, amount: 7n * XMR, minted: true },
      { n: 3, amount: 100n * XMR, minted: false },
      { n: 4, amount: 50n * XMR, minted: true, over: { unlockTime: 9n } },
      { n: 5, amount: 50n * XMR, minted: true, over: { minor: 0 } },
      { n: 6, amount: 3n * XMR, minted: true, confirmations: 29 },
    ]);
    r.bed.vault.outgoing = [{ txid: hex32(0x71), height: 80, amount: 2n * XMR - 5n, fee: 5n }, { txid: hex32(0x72), height: null, amount: XMR, fee: 7n }];
    const res = await rebuildLedger(deps(r));
    expect(res).toMatchObject({ deposits: 2, verifiedIn: 12n * XMR, leftVault: 3n * XMR + 7n });
    expect(res.skipped.map((s) => s.why)).toEqual(['the bridge has not minted it', expect.stringContaining('unlock time'), expect.stringContaining('not enough confirmations')]);
    expect(totals(r)).toEqual({ verifiedIn: 12n * XMR, signedOut: 3n * XMR + 7n });
    // It is done once: a ledger with entries is never rebuilt over.
    await expect(rebuildLedger(deps(r))).rejects.toThrow(/not empty/);
  });

  it('of two outputs with one one-time key exactly one counts', async () => {
    const r = rig(1);
    chain(r, [{ n: 1, amount: 5n * XMR, minted: true }]);
    r.bed.vault.outputs.push({ ...(r.bed.vault.outputs.at(-1) as ReturnType<typeof output>), txid: hex32(0xdddd), globalIndex: 9999, amount: 20n * XMR, frozen: true });
    // The first on the chain is the one the vault can spend; the later, larger one never counts.
    expect((await rebuildLedger(deps(r))).verifiedIn).toBe(5n * XMR);
  });

  it('refuses while its books are incomplete, and takes nothing from a peer', async () => {
    const r = rig(1);
    chain(r, [{ n: 1, amount: 5n * XMR, minted: true }]);
    r.bed.vault.balance = { ...r.bed.vault.balance, importNeeded: true };
    await expect(rebuildLedger(deps(r))).rejects.toThrow(/no key image yet/);
    r.bed.vault.balance = { ...r.bed.vault.balance, importNeeded: false };
    r.bed.vault.heights = { wallet: 99, daemon: 100, synced: false };
    await expect(rebuildLedger(deps(r))).rejects.toThrow(/heights differ/);
    expect(r.bed.ctx.store.ledgerIsEmpty()).toBe(true);
    // No peer was asked for anything (the test bed fails every peer call that is not scripted).
    expect(r.bed.logs.filter((l) => String(l.msg).includes('peer'))).toEqual([]);
  });

  it('afterwards the signer signs within the rebuilt totals; the watcher does not count a rebuilt deposit again; a payout the rebuild counted is not counted twice', async () => {
    const r = rig(2);
    chain(r, [{ n: 1, amount: 5n * XMR, minted: true }]);
    const paidTx = hex32(0x71);
    r.bed.vault.outgoing = [{ txid: paidTx, height: 80, amount: XMR - FEE, fee: FEE }];
    await rebuildLedger(deps(r));
    expect(totals(r)).toEqual({ verifiedIn: 5n * XMR, signedOut: XMR });
    // The deposit watcher meets the same output in its new store.
    await r.watcher.scan();
    await r.watcher.scan();
    expect(totals(r).verifiedIn).toBe(5n * XMR);
    // The other signers ask this one to note the payout that is already part of the rebuilt total.
    await requests(r, [1n, 0, XMR]);
    r.bed.vault.txs.set(paidTx, { txid: paidTx, inPool: false, blockHeight: 80, blockHash: hex32(1), confirmations: 20, keyImages: [hex32(0x77)], extra: `01${'ab'.repeat(32)}`, fee: FEE, unlockTime: 0n, doubleSpendSeen: false });
    r.bed.vault.txKeyPayments.set(xmrAddress(0), XMR - FEE);
    await call(r, 'sigs/paid', { setId: 'ab'.repeat(32), ids: ['1'], txid: paidTx, txKey: 'cd'.repeat(32), epoch: '1' }, LEADER);
    expect(totals(r).signedOut).toBe(XMR);
  });
});
