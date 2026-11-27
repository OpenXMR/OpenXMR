// SPDX-License-Identifier: GPL-3.0-or-later
// The withdrawal processor on a backend with a commitment round (the oxide vault: threshold signatures),
// with a mocked vault: both signing rounds on the leader and on the co-signer, every refusal path, what
// a failed attempt leaves behind, repeating the rounds for the same proposal, and a vault with ONE signer
// (threshold 1, no peers) in the strict payout mode.
import type { Address } from 'viem';
import { describe, expect, it } from 'vitest';
import { configuredSigners, loadConfig } from '../../src/config.js';
import { PeerRefusal, type PeerHandler, type PeerServer } from '../../src/peer/transport.js';
import type { SetPlan } from '../../src/store/store.js';
import { NotBroadcast, type TransferDescription } from '../../src/vault/backend.js';
import { leaderOf, slotOf } from '../../src/withdrawals/leader.js';
import { feeShares, verifyTransfer } from '../../src/withdrawals/plan.js';
import { WithdrawalProcessor } from '../../src/withdrawals/processor.js';
import { WithdrawalReader } from '../../src/withdrawals/reader.js';
import { hex32, output, refreshChain, TEST_ADDRESSES, testBed, testEnv, VAULT_KEYS, xmrAddress, XMR, type TestBed } from './helpers.js';

const FEE = 3_000_000_001n;
const INPUT = output(1, { amount: 10n * XMR });
const lc = (a: string): string => a.toLowerCase();
/** Test-only token for the configuration of the oxide backend. */
const TOKEN = 'test-only-vault-token-0123456789abcdef';
const OXIDE = { VAULT_BACKEND: 'oxide', VAULT_URL: 'http://vault.test:7400', VAULT_API_TOKEN: TOKEN, WALLET_PASSWORD: undefined, MONERO_WALLET_RPC_URL: undefined };

function describeTx(plan: SetPlan, over: Partial<TransferDescription> = {}): TransferDescription {
  const shares = feeShares(FEE, plan.withdrawals.length);
  const recipients = plan.withdrawals.map((w, i) => ({ address: w.address, amount: BigInt(w.amount) - (shares[i] as bigint) }));
  const amountOut = INPUT.amount - FEE;
  return {
    amountIn: INPUT.amount, amountOut, fee: FEE, changeAddress: VAULT_KEYS.address, changeAmount: amountOut - recipients.reduce((a, r) => a + r.amount, 0n),
    dummyOutputs: 0, extra: `01${'ab'.repeat(32)}`, paymentId: '0'.repeat(16), recipients, ringSize: 16,
    sources: [{ pubkey: INPUT.pubkey, amount: INPUT.amount, globalIndex: 0 }], unlockTime: 0n, ...over,
  };
}
const planOf = (...items: [string, number, bigint][]): SetPlan => ({ withdrawals: items.map(([id, n, amount]) => ({ id, address: xmrAddress(n), amount: amount.toString() })), selfPayments: [] });
const setIdOf = (plan: SetPlan, d: TransferDescription): string => {
  const v = verifyTransfer({ descriptions: [d], plan, vaultAddress: VAULT_KEYS.address, network: 'mainnet', outputs: [INPUT], maxFeePerPayout: 10_000_000_000n, maxSelfPayments: 3, minSplitAmount: XMR / 10n });
  return v.ok ? v.setId : 'bad';
};

interface Rig {
  bed: TestBed;
  reader: WithdrawalReader;
  processor: WithdrawalProcessor;
  handlers: Map<string, PeerHandler>;
  badProposals: string[];
}

function rig(options: Parameters<typeof testBed>[0] = {}): Rig {
  const bed = testBed({ ...options, env: { ...OXIDE, MIN_UNLOCKED_OUTPUTS: '1', ...options.env } });
  bed.vault.commitRound = true;
  const reader = new WithdrawalReader(bed.ctx);
  const badProposals: string[] = [];
  const processor = new WithdrawalProcessor(bed.ctx, reader, { onSynced: () => undefined, onBadProposal: async (_l, code) => void badProposals.push(code) });
  const handlers = new Map<string, PeerHandler>();
  processor.register({ register: (m: string, h: PeerHandler) => void handlers.set(m, h) } as unknown as PeerServer);
  bed.vault.outputs = [{ ...INPUT }];
  bed.vault.balance = { balance: 10n * XMR, unlocked: 10n * XMR, importNeeded: false };
  return { bed, reader, processor, handlers, badProposals };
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
/** Moves the test clock to the middle of the next slot whose leader is the signer with index `i`. */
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
const LEADER = TEST_ADDRESSES[0] as Address;
const ME = TEST_ADDRESSES[1] as Address;
const commitCalls = (r: Rig): number => r.bed.vault.calls.filter((c) => c.startsWith('commit:')).length;
const signCalls = (r: Rig): number => r.bed.vault.calls.filter((c) => c.startsWith('sign:')).length;

// ---------------------------------------------------------------------------------------------------
describe('co-signer, rounds mode: payout/prepare and payout/sign', () => {
  const plan = planOf(['1', 0, XMR], ['2', 1, 2n * XMR]);

  async function cosigner(): Promise<{ r: Rig; slot: number; request: Record<string, unknown>; setId: string }> {
    const r = rig({ i: 1 });
    const slot = slotLedBy(r, 0);
    await requests(r, [1n, 0, XMR], [2n, 1, 2n * XMR]);
    r.bed.peerAnswers.set('payout/conflicts', () => ({ bound: [] }));
    const d = describeTx(plan);
    r.bed.vault.descriptions.set('c0ffee', [d]);
    const setId = setIdOf(plan, d);
    return { r, slot, setId, request: { slot, setId, txSet: 'c0ffee', withdrawalIds: ['1', '2'], selfPayments: [] } };
  }
  const commitments = (extra: Record<string, string> = {}) => ({ [lc(LEADER)]: 'aa', [lc(ME)]: 'c0', ...extra });

  it('verifies and binds before it commits, and marks the set signed on disk before it asks for a share', async () => {
    const { r, slot, request, setId } = await cosigner();
    const seen: string[] = [];
    r.bed.vault.signCommit = async (txSet) => {
      seen.push(`commit sees ${r.bed.ctx.store.getSet(setId)?.state}`);
      return txSet === 'c0ffee' ? 'c0' : 'ff';
    };
    r.bed.vault.onSign = () => void seen.push(`sign sees ${r.bed.ctx.store.getSet(setId)?.state}`);
    expect(await call(r, 'payout/prepare', request, LEADER)).toEqual({ commitment: 'c0' });
    expect(r.bed.ctx.store.getSet(setId)).toMatchObject({ role: 'cosigner', state: 'signing', txset: 'c0ffee', slot });
    expect(r.bed.ctx.store.boundSet(1n)?.setId).toBe(setId);
    expect(await call(r, 'payout/sign', { slot, setId, commitments: commitments() }, LEADER)).toEqual({ share: 'ee' });
    expect(seen).toEqual(['commit sees signing', 'sign sees signed']);
    expect(r.bed.ctx.store.getSet(setId)).toMatchObject({ state: 'signed', complete: false, txid: null });
    expect(r.bed.vault.calls).toContain('sign:2');
  });

  it('refuses a proposal with an extra recipient, a wrong amount, or change that leaves the vault: nothing is bound, nothing committed', async () => {
    const { r, request } = await cosigner();
    const base = describeTx(plan);
    const cases: [string, Partial<TransferDescription>][] = [
      ['extra-recipient', { recipients: [...base.recipients, { address: xmrAddress(5), amount: XMR / 2n }], changeAmount: base.changeAmount - XMR / 2n }],
      ['wrong-amount', { recipients: [{ address: xmrAddress(0), amount: XMR / 2n }, base.recipients[1] as { address: string; amount: bigint }], changeAmount: base.changeAmount + (XMR - (feeShares(FEE, 2)[0] as bigint) - XMR / 2n) }],
      ['change-not-to-vault', { changeAddress: xmrAddress(3) }],
      ['unlock-time', { unlockTime: 100n }],
    ];
    for (const [code, over] of cases) {
      r.bed.vault.descriptions.set('c0ffee', [describeTx(plan, over)]);
      expect((await refusal(call(r, 'payout/prepare', request, LEADER))).code).toBe(code);
    }
    expect(r.badProposals).toEqual(cases.map(([code]) => code));
    expect(commitCalls(r)).toBe(0);
    expect(r.bed.ctx.store.boundSet(1n)).toBeNull();
    // A fee share above the cap is refused as well (not severe: the cap may simply differ in time).
    r.bed.vault.descriptions.set('c0ffee', [describeTx(plan, { fee: 20n * 10n ** 9n, amountOut: INPUT.amount - 20n * 10n ** 9n })]);
    expect((await refusal(call(r, 'payout/prepare', request, LEADER))).code).toBe('fee-too-high');
  });

  it('refuses when its own backend cannot build the proposal (unknown, spent or reserved input)', async () => {
    const { r, request } = await cosigner();
    r.bed.vault.descriptions.delete('c0ffee');
    expect((await refusal(call(r, 'payout/prepare', request, LEADER))).code).toBe('unbuildable');
    expect(commitCalls(r)).toBe(0);
    expect(r.bed.ctx.store.boundSet(1n)).toBeNull();
  });

  it('refuses a withdrawal it does not know, one that is not Pending, a wrong set id, and a sender that is not the leader', async () => {
    const { r, request, slot } = await cosigner();
    expect((await refusal(call(r, 'payout/prepare', { ...request, withdrawalIds: ['1', '9'] }, LEADER))).code).toBe('plan');
    expect((await refusal(call(r, 'payout/prepare', { ...request, setId: 'ab'.repeat(32) }, LEADER))).code).toBe('set-id');
    expect((await refusal(call(r, 'payout/prepare', request, TEST_ADDRESSES[2] as Address))).code).toBe('not-leader');
    expect((await refusal(call(r, 'payout/prepare', { ...request, slot: slot + 1 }, LEADER))).code).toBe('not-leader');
    (r.bed.evm.withdrawals.get(2n) as { status: string }).status = 'paid';
    expect((await refusal(call(r, 'payout/prepare', request, LEADER))).code).toBe('plan');
    expect(commitCalls(r)).toBe(0);
    expect(r.bed.ctx.store.boundSet(1n)).toBeNull();
  });

  it('refuses while the bridge is paused or its own solvency check fails', async () => {
    const { r, request, slot, setId } = await cosigner();
    r.bed.ctx.solvencyAlarm = true;
    expect((await refusal(call(r, 'payout/prepare', request, LEADER))).code).toBe('solvency-alarm');
    expect((await refusal(call(r, 'payout/sign', { slot, setId, commitments: commitments() }, LEADER))).code).toBe('solvency-alarm');
    r.bed.ctx.solvencyAlarm = false;
    r.bed.evm.chain.paused = true;
    await refreshChain(r.bed);
    expect((await refusal(call(r, 'payout/prepare', request, LEADER))).code).toBe('paused');
    expect(commitCalls(r)).toBe(0);
  });

  it('another signer holding the withdrawals for a different set, or (strict mode) not answering, stops the co-signer', async () => {
    const a = await cosigner();
    a.r.bed.peerAnswers.set('payout/conflicts', () => ({ bound: ['1'] }));
    expect((await refusal(call(a.r, 'payout/prepare', a.request, LEADER))).code).toBe('peer-conflict');
    expect(a.r.bed.ctx.store.getSet(a.setId)).toMatchObject({ state: 'failed' });
    expect(a.r.bed.ctx.store.boundSet(1n)).toBeNull();
    const b = await cosigner();
    b.r.bed.peerAnswers.delete('payout/conflicts');
    expect((await refusal(call(b.r, 'payout/prepare', b.request, LEADER))).code).toBe('peer-unreachable');
    expect(commitCalls(a.r) + commitCalls(b.r)).toBe(0);
  });

  it('gives no share for a set it did not prepare, in another slot, without its own or the leader\'s commitment, or below the threshold', async () => {
    const { r, request, slot, setId } = await cosigner();
    expect((await refusal(call(r, 'payout/sign', { slot, setId, commitments: commitments() }, LEADER))).code).toBe('not-prepared');
    await call(r, 'payout/prepare', request, LEADER);
    expect((await refusal(call(r, 'payout/sign', { slot, setId, commitments: { [lc(LEADER)]: 'aa' } }, LEADER))).code).toBe('commitments');
    expect((await refusal(call(r, 'payout/sign', { slot, setId, commitments: { [lc(ME)]: 'c0', [lc(TEST_ADDRESSES[2] as string)]: 'bb' } }, LEADER))).code).toBe('commitments');
    expect((await refusal(call(r, 'payout/sign', { slot, setId, commitments: { [lc(ME)]: 'c0' } }, LEADER))).code).toBe('commitments');
    expect((await refusal(call(r, 'payout/sign', { slot, setId, commitments: commitments({ '0x00000000000000000000000000000000000000aa': 'bb' }) }, LEADER))).code).toBe('malformed');
    expect((await refusal(call(r, 'payout/sign', { slot, setId, commitments: { ...commitments(), [lc(ME)]: 'not hex' } }, LEADER))).code).toBe('malformed');
    expect((await refusal(call(r, 'payout/sign', { slot, setId, commitments: commitments() }, TEST_ADDRESSES[2] as Address))).code).toBe('not-leader');
    expect((await refusal(call(r, 'payout/sign', { slot, setId: 'ab'.repeat(32), commitments: commitments() }, LEADER))).code).toBe('not-prepared');
    expect(signCalls(r)).toBe(0);
    // The slot ends: the leader of a later slot cannot collect a share for the old preparation.
    const later = slotLedBy(r, 0) === slot ? (r.bed.clock.t += 180_000, slotLedBy(r, 0)) : slotLedBy(r, 0);
    expect(later).not.toBe(slot);
    expect((await refusal(call(r, 'payout/sign', { slot: later, setId, commitments: commitments() }, LEADER))).code).toBe('not-prepared');
    expect(signCalls(r)).toBe(0);
  });

  it('a backend that gives no share (its nonces are gone after a restart) leaves nothing bound; a new proposal is then accepted', async () => {
    const { r, request, slot, setId } = await cosigner();
    await call(r, 'payout/prepare', request, LEADER);
    r.bed.vault.signResult = () => {
      throw new Error('vault daemon /v1/transfer/share: no-session: no open signing attempt for this commitment');
    };
    expect((await refusal(call(r, 'payout/sign', { slot, setId, commitments: commitments() }, LEADER))).code).toBe('sign-failed');
    expect(r.bed.ctx.store.getSet(setId)).toMatchObject({ state: 'failed' });
    expect(r.bed.ctx.store.boundSet(1n)).toBeNull();

    // A fresh proposal for the same withdrawals (another transaction, another set id).
    const d = describeTx(plan, { extra: `01${'cd'.repeat(32)}` });
    r.bed.vault.descriptions.set('beef', [d]);
    const fresh = { slot, setId: setIdOf(plan, d), txSet: 'beef', withdrawalIds: ['1', '2'], selfPayments: [] };
    r.bed.vault.signResult = (txSet) => ({ txSet, share: 'ee', txids: [] });
    expect(await call(r, 'payout/prepare', fresh, LEADER)).toEqual({ commitment: 'c0' });
    expect(await call(r, 'payout/sign', { slot, setId: fresh.setId, commitments: commitments() }, LEADER)).toEqual({ share: 'ee' });
    // Now a share exists: the withdrawals are bound to that set and no other set gets them.
    expect((await refusal(call(r, 'payout/prepare', request, LEADER))).code).toBe('bound'); // the released first set
    const d3 = describeTx(plan, { extra: `01${'ef'.repeat(32)}` });
    r.bed.vault.descriptions.set('f00d', [d3]);
    const third = await refusal(call(r, 'payout/prepare', { slot, setId: setIdOf(plan, d3), txSet: 'f00d', withdrawalIds: ['1', '2'], selfPayments: [] }, LEADER));
    expect(third.code).toBe('bound');
    expect(third.data).toEqual({ ids: ['1', '2'] });
  });

  it('a set that was prepared but never signed is released when its slot is over', async () => {
    const { r, request, setId } = await cosigner();
    await call(r, 'payout/prepare', request, LEADER);
    await r.processor.track();
    expect(r.bed.ctx.store.getSet(setId)).toMatchObject({ state: 'signing' }); // still its slot
    r.bed.clock.t += 60_000;
    r.bed.evm.chain.fetchedAt = r.bed.clock.t;
    r.bed.ctx.chain = { ...r.bed.evm.chain };
    await r.processor.track();
    expect(r.bed.ctx.store.getSet(setId)).toMatchObject({ state: 'failed' });
    expect(r.bed.ctx.store.boundSet(1n)).toBeNull();
  });

  it('the same proposal may be prepared and signed again (new attempt, new nonces); a changed proposal under the same id may not', async () => {
    const { r, request, slot, setId } = await cosigner();
    await call(r, 'payout/prepare', request, LEADER);
    await call(r, 'payout/sign', { slot, setId, commitments: commitments() }, LEADER);
    // The leader repeats the rounds in its next slot.
    r.bed.clock.t += 180_000;
    const next = slotLedBy(r, 0);
    expect(next).not.toBe(slot);
    expect(await call(r, 'payout/prepare', { ...request, slot: next }, LEADER)).toEqual({ commitment: 'c0' });
    expect(r.bed.ctx.store.getSet(setId)).toMatchObject({ state: 'signed', slot: next });
    expect(await call(r, 'payout/sign', { slot: next, setId, commitments: commitments() }, LEADER)).toEqual({ share: 'ee' });
    expect(signCalls(r)).toBe(2);
    // A failed share now does NOT release the set: a share was given for it before.
    r.bed.clock.t += 180_000;
    const third = slotLedBy(r, 0);
    await call(r, 'payout/prepare', { ...request, slot: third }, LEADER);
    r.bed.vault.signResult = () => {
      throw new Error('no-session');
    };
    expect((await refusal(call(r, 'payout/sign', { slot: third, setId, commitments: commitments() }, LEADER))).code).toBe('sign-failed');
    expect(r.bed.ctx.store.getSet(setId)).toMatchObject({ state: 'signed' });
    expect(r.bed.ctx.store.boundSet(1n)?.setId).toBe(setId);
    // Other bytes under the same set id.
    r.bed.vault.descriptions.set('c0ffee00', [describeTx(plan)]);
    expect((await refusal(call(r, 'payout/prepare', { ...request, slot: third, txSet: 'c0ffee00' }, LEADER))).code).toBe('known-set');
  });

  it('lists from a peer are bounded before the vault is touched', async () => {
    const { r, request, slot, setId } = await cosigner();
    let entered = 0;
    const exclusive = r.bed.vault.exclusive.bind(r.bed.vault);
    r.bed.vault.exclusive = (fn) => {
      entered += 1;
      return exclusive(fn);
    };
    const ids = (n: number) => Array.from({ length: n }, (_, i) => String(1_000_000 + i));
    expect((await refusal(call(r, 'payout/prepare', { ...request, withdrawalIds: ids(16) }, LEADER))).code).toBe('too-many');
    expect((await refusal(call(r, 'payout/prepare', { ...request, withdrawalIds: ['1', '1'] }, LEADER))).code).toBe('duplicate-id');
    expect((await refusal(call(r, 'payout/prepare', { ...request, selfPayments: ids(r.bed.ctx.cfg.minUnlockedOutputs + 1) }, LEADER))).code).toBe('too-many');
    expect((await refusal(call(r, 'payout/prepare', { ...request, txSet: 'not hex' }, LEADER))).code).toBe('malformed');
    const many = Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`0x${String(i).padStart(40, '0')}`, 'aa']));
    expect((await refusal(call(r, 'payout/sign', { slot, setId, commitments: many }, LEADER))).code).toBe('too-many');
    expect(entered).toBe(0);
  });

  it('a backend without a commitment round does not serve payout/prepare', async () => {
    const { r, request } = await cosigner();
    r.bed.vault.commitRound = false;
    expect((await refusal(call(r, 'payout/prepare', request, LEADER))).code).toBe('no-commit-round');
  });
});

// ---------------------------------------------------------------------------------------------------
describe('leader, rounds mode', () => {
  async function leader(count = 1, env: Record<string, string | undefined> = {}): Promise<{ r: Rig; slot: number; plan: SetPlan; setId: string }> {
    const r = rig({ i: 0, env });
    const slot = slotLedBy(r, 0);
    await requests(r, ...Array.from({ length: count }, (_, i): [bigint, number, bigint] => [BigInt(i + 1), i, XMR / 2n]));
    r.bed.peerAnswers.set('sync/export', () => ({ info: 'ab' }));
    r.bed.peerAnswers.set('sync/import', () => ({ outputs: 1 }));
    const plan: SetPlan = { withdrawals: Array.from({ length: count }, (_, i) => ({ id: String(i + 1), address: xmrAddress(i), amount: (XMR / 2n).toString() })), selfPayments: [] };
    const d = describeTx(plan);
    r.bed.vault.descriptions.set('c0ffee', [d]);
    r.bed.vault.proposeResult = { txSet: 'c0ffee', fee: FEE, amountsByDest: d.recipients.map((x) => x.amount), keyImages: [INPUT.keyImage] };
    return { r, slot, plan, setId: setIdOf(plan, d) };
  }
  const nextSlot = (r: Rig): number => {
    r.bed.clock.t += 180_000;
    return slotLedBy(r, 0);
  };

  it('collects THRESHOLD-1 commitments, then the shares, then lets the backend complete and broadcast', async () => {
    const { r, slot, setId } = await leader(2);
    const asked: string[] = [];
    r.bed.peerAnswers.set('payout/prepare', (to, body) => {
      asked.push(`prepare ${to} sees ${r.bed.ctx.store.getSet(setId)?.state}`);
      expect(body).toMatchObject({ slot, setId, txSet: 'c0ffee', withdrawalIds: ['1', '2'], selfPayments: [] });
      return { commitment: 'bb' };
    });
    r.bed.peerAnswers.set('payout/sign', (to, body) => {
      asked.push(`sign ${to} sees ${r.bed.ctx.store.getSet(setId)?.state}`);
      const first = configuredSigners(r.bed.ctx.cfg).find((a) => a !== TEST_ADDRESSES[0]) as string;
      expect(body).toEqual({ slot, setId, commitments: { [lc(TEST_ADDRESSES[0] as string)]: 'c0', [lc(first)]: 'bb' } });
      return { share: 'ee' };
    });
    await r.processor.leaderRound();
    // One co-signer is enough for 2-of-3: the lowest address is asked, and only that one.
    const first = configuredSigners(r.bed.ctx.cfg).find((a) => a !== TEST_ADDRESSES[0]);
    expect(asked).toEqual([`prepare ${first} sees signing`, `sign ${first} sees signing`]);
    expect(r.bed.vault.calls.filter((c) => c.startsWith('commit:') || c.startsWith('submit') || c.startsWith('abort'))).toEqual(['commit:c0ffee', 'submit:2:1']);
    expect(r.bed.ctx.store.getSet(setId)).toMatchObject({ role: 'leader', state: 'signed', complete: true, txid: hex32(0x7777), txidOwn: true });
    expect(r.bed.ctx.store.boundSet(1n)?.setId).toBe(setId);
  });

  it('a co-signer that refuses to prepare is skipped; with nobody left the set is released and nothing was signed', async () => {
    const a = await leader();
    let n = 0;
    a.r.bed.peerAnswers.set('payout/prepare', () => {
      n += 1;
      if (n === 1) throw new PeerRefusal('extra-recipient', 'no');
      return { commitment: 'bb' };
    });
    a.r.bed.peerAnswers.set('payout/sign', () => ({ share: 'ee' }));
    await a.r.processor.leaderRound();
    expect(n).toBe(2);
    expect(a.r.bed.ctx.store.getSet(a.setId)).toMatchObject({ state: 'signed', complete: true });

    const b = await leader();
    b.r.bed.peerAnswers.set('payout/prepare', () => {
      throw new PeerRefusal('plan', 'no', { ids: ['1'] });
    });
    await b.r.processor.leaderRound();
    expect(b.r.bed.ctx.store.getSet(b.setId)).toMatchObject({ state: 'failed' });
    expect(b.r.bed.ctx.store.boundSet(1n)).toBeNull();
    expect(b.r.bed.vault.calls.filter((c) => c.startsWith('abort') || c.startsWith('submit'))).toEqual(['abort:c0']);
    // The withdrawal a peer objected to is left out for a few slots.
    nextSlot(b.r);
    b.r.bed.vault.calls.length = 0;
    await b.r.processor.leaderRound();
    expect(b.r.bed.vault.calls.filter((c) => c.startsWith('propose'))).toEqual([]);
  });

  it('a share that does not come back ends the attempt (own nonces destroyed) and keeps the set; the SAME proposal is signed again later', async () => {
    const { r, setId } = await leader();
    r.bed.peerAnswers.set('payout/prepare', () => ({ commitment: 'bb' }));
    r.bed.peerAnswers.set('payout/sign', () => {
      throw new Error('timeout');
    });
    await r.processor.leaderRound();
    expect(r.bed.vault.calls.filter((c) => c.startsWith('abort') || c.startsWith('submit'))).toEqual(['abort:c0']);
    expect(r.bed.ctx.store.getSet(setId)).toMatchObject({ state: 'signing', complete: false });
    expect(r.bed.ctx.store.boundSet(1n)?.setId).toBe(setId);

    // Next slot of this leader: no new proposal, the recorded one again.
    const slot = nextSlot(r);
    r.bed.vault.calls.length = 0;
    const prepared: unknown[] = [];
    r.bed.peerAnswers.set('payout/prepare', (_to, body) => {
      prepared.push(body);
      return { commitment: 'bd' };
    });
    r.bed.peerAnswers.set('payout/sign', () => ({ share: 'ee' }));
    await r.processor.leaderRound();
    expect(r.bed.vault.calls.filter((c) => c.startsWith('propose'))).toEqual([]);
    expect(prepared).toEqual([{ slot, setId, txSet: 'c0ffee', withdrawalIds: ['1'], selfPayments: [] }]);
    expect(r.bed.vault.calls.filter((c) => c.startsWith('commit:') || c.startsWith('submit'))).toEqual(['commit:c0ffee', 'submit:2:1']);
    expect(r.bed.ctx.store.getSet(setId)).toMatchObject({ state: 'signed', complete: true, txid: hex32(0x7777) });
  });

  it('an unfinished set whose proposal can no longer be built stays bound when a share may be out, and is released when none can be', async () => {
    // A share was asked for: stays bound, operator review.
    const a = await leader();
    a.r.bed.peerAnswers.set('payout/prepare', () => ({ commitment: 'bb' }));
    a.r.bed.peerAnswers.set('payout/sign', () => {
      throw new PeerRefusal('sign-failed', 'no');
    });
    await a.r.processor.leaderRound();
    expect(a.r.bed.ctx.store.getSet(a.setId)).toMatchObject({ state: 'signing' });
    nextSlot(a.r);
    a.r.bed.vault.descriptions.delete('c0ffee'); // the backend refuses: an input was spent
    await a.r.processor.leaderRound();
    expect(a.r.bed.ctx.store.getSet(a.setId)).toMatchObject({ state: 'signing' });
    expect(a.r.bed.ctx.store.boundSet(1n)?.setId).toBe(a.setId);
    expect(a.r.bed.logs.some((l) => l.level === 'error' && String(l.msg).includes('operator review'))).toBe(true);

    // The leader stopped between its record and the first request (a crash): nothing is out, the set goes.
    const b = await leader();
    b.r.bed.vault.commitResult = new Error('daemon down');
    b.r.bed.peerAnswers.set('payout/prepare', () => ({ commitment: 'bb' }));
    await b.r.processor.leaderRound();
    expect(b.r.bed.ctx.store.getSet(b.setId)).toMatchObject({ state: 'failed' });
    expect(b.r.bed.ctx.store.boundSet(1n)).toBeNull();
  });

  it('a transaction the node refuses is recorded with its id and submitted again by the tracker', async () => {
    const { r, setId } = await leader();
    r.bed.peerAnswers.set('payout/prepare', () => ({ commitment: 'bb' }));
    r.bed.peerAnswers.set('payout/sign', () => ({ share: 'ee' }));
    r.bed.vault.submitResult = () => {
      throw new NotBroadcast(hex32(0x8888), 'node down');
    };
    await r.processor.leaderRound();
    expect(r.bed.ctx.store.getSet(setId)).toMatchObject({ state: 'signed', complete: true, txid: hex32(0x8888), txidOwn: true });
    r.bed.vault.submitResult = () => [hex32(0x8888)];
    r.bed.vault.calls.length = 0;
    r.bed.clock.t += 61_000;
    r.bed.evm.chain.fetchedAt = r.bed.clock.t;
    r.bed.ctx.chain = { ...r.bed.evm.chain };
    await r.processor.track();
    expect(r.bed.vault.calls).toContain('submit');
  });

  it('a completion with an unknown outcome keeps the set bound and lets the tracker ask the backend for what it has', async () => {
    const { r, setId } = await leader();
    r.bed.peerAnswers.set('payout/prepare', () => ({ commitment: 'bb' }));
    r.bed.peerAnswers.set('payout/sign', () => ({ share: 'ee' }));
    r.bed.vault.submitResult = () => {
      throw new Error('socket hang up');
    };
    await r.processor.leaderRound();
    expect(r.bed.ctx.store.getSet(setId)).toMatchObject({ state: 'signed', complete: true, txid: null });
    expect(r.bed.ctx.store.boundSet(1n)?.setId).toBe(setId);
    // No second proposal for the bound withdrawal.
    nextSlot(r);
    r.bed.vault.calls.length = 0;
    await r.processor.leaderRound();
    expect(r.bed.vault.calls.filter((c) => c.startsWith('propose'))).toEqual([]);
  });

  it('a payout that drops out of the chain again is tracked again and broadcast again from the backend; it stays bound', async () => {
    const { r, setId } = await leader();
    r.bed.peerAnswers.set('payout/prepare', () => ({ commitment: 'bb' }));
    r.bed.peerAnswers.set('payout/sign', () => ({ share: 'ee' }));
    await r.processor.leaderRound();
    const txid = hex32(0x7777);
    const d = describeTx(planOf(['1', 0, XMR / 2n]));
    r.bed.vault.txs.set(txid, { txid, inPool: false, blockHeight: 99, blockHash: hex32(1), confirmations: 1, keyImages: [INPUT.keyImage], extra: d.extra, fee: FEE, unlockTime: 0n, doubleSpendSeen: false });
    await r.processor.track();
    expect(r.bed.ctx.store.getSet(setId)).toMatchObject({ state: 'confirmed', txid });
    // A reorganisation removes the transaction from the chain and the pool.
    r.bed.vault.txs.delete(txid);
    await r.processor.track();
    expect(r.bed.ctx.store.getSet(setId)).toMatchObject({ state: 'signed' });
    expect(r.bed.evm.sent.filter((s) => s.fn === 'markWithdrawalsPaid')).toHaveLength(0);
    r.bed.vault.calls.length = 0;
    r.bed.clock.t += 2 * 60_000;
    r.bed.evm.chain.fetchedAt = r.bed.clock.t;
    r.bed.ctx.chain = { ...r.bed.evm.chain };
    await r.processor.track();
    // Broadcast again: the stored transaction, no new signing round.
    expect(r.bed.vault.calls.filter((c) => c.startsWith('submit') || c.startsWith('commit') || c.startsWith('sign'))).toEqual(['submit']);
    expect(r.bed.ctx.store.boundSet(1n)?.setId).toBe(setId);
  });

  it('sync data goes out keyed by the signer it comes from', async () => {
    const { r } = await leader();
    const imports: unknown[] = [];
    r.bed.peerAnswers.set('sync/import', (_to, body) => {
      imports.push((body as { infos: unknown }).infos);
      return { outputs: 1 };
    });
    r.bed.peerAnswers.set('payout/prepare', () => ({ commitment: 'bb' }));
    r.bed.peerAnswers.set('payout/sign', () => ({ share: 'ee' }));
    await r.processor.leaderRound();
    expect(r.bed.vault.calls).toContain('import:2');
    const [p1, p2] = configuredSigners(r.bed.ctx.cfg).filter((a) => a !== TEST_ADDRESSES[0]).map(lc) as [string, string];
    const me = lc(TEST_ADDRESSES[0] as string);
    expect(imports).toHaveLength(2);
    expect(imports).toContainEqual({ [me]: 'ab', [p2]: 'ab' });
    expect(imports).toContainEqual({ [me]: 'ab', [p1]: 'ab' });
  });
});

// ---------------------------------------------------------------------------------------------------
describe('a vault with ONE signer (threshold 1, no peers) on the oxide backend', () => {
  const SINGLE = { THRESHOLD: '1', PEERS: undefined };

  it('the configuration accepts it only on the oxide backend, and only without peers', () => {
    const c = loadConfig(testEnv(0, { ...OXIDE, ...SINGLE }));
    expect(c).toMatchObject({ vaultBackend: 'oxide', threshold: 1, peers: [], requireAllPeersClear: true, vaultUrl: 'http://vault.test:7400' });
    expect(configuredSigners(c)).toEqual([TEST_ADDRESSES[0]]);
    expect(() => loadConfig(testEnv(0, { ...OXIDE, THRESHOLD: '1' }))).toThrow(/PEERS must be empty/);
    expect(() => loadConfig(testEnv(0, SINGLE))).toThrow(/THRESHOLD/); // wallet-RPC multisig has no 1-of-1
    expect(() => loadConfig(testEnv(0, { ...OXIDE, PEERS: undefined }))).toThrow(/PEERS is required/);
    expect(() => loadConfig(testEnv(0, { ...OXIDE, VAULT_API_TOKEN: 'short' }))).toThrow(/VAULT_API_TOKEN/);
    expect(() => loadConfig(testEnv(0, { ...OXIDE, VAULT_URL: undefined }))).toThrow(/VAULT_URL/);
    expect(() => loadConfig(testEnv(0, { VAULT_BACKEND: 'frost' }))).toThrow(/VAULT_BACKEND/);
  });

  it('pays a withdrawal alone: no sync round with anybody, both signing rounds local, strict mode does not block', async () => {
    const r = rig({ i: 0, env: SINGLE });
    r.bed.evm.chain.signers = [TEST_ADDRESSES[0] as Address];
    r.bed.evm.chain.threshold = 1;
    r.bed.vault.keyStateResult = { started: true, ready: true, threshold: 1, total: 1 };
    await refreshChain(r.bed);
    expect(r.bed.ctx.cfg.requireAllPeersClear).toBe(true);
    const slot = slotOf(r.bed.clock.t, 60);
    r.bed.clock.t = slot * 60_000 + 10_000;
    r.bed.evm.chain.fetchedAt = r.bed.clock.t;
    r.bed.ctx.chain = { ...r.bed.evm.chain };
    await requests(r, [1n, 0, XMR / 2n]);
    const plan = planOf(['1', 0, XMR / 2n]);
    const d = describeTx(plan);
    r.bed.vault.descriptions.set('c0ffee', [d]);
    r.bed.vault.proposeResult = { txSet: 'c0ffee', fee: FEE, amountsByDest: d.recipients.map((x) => x.amount), keyImages: [INPUT.keyImage] };
    // No peer answers anything: there is no peer.
    await r.processor.leaderRound();
    expect(r.bed.vault.calls.filter((c) => /^(import|propose|commit|submit|abort)/.test(c))).toEqual(['import:0', 'propose:1:0', 'commit:c0ffee', 'submit:1:0']);
    expect(r.bed.ctx.store.getSet(setIdOf(plan, d))).toMatchObject({ role: 'leader', state: 'signed', complete: true, txid: hex32(0x7777) });
    // Every slot is this signer's slot.
    expect(leaderOf(configuredSigners(r.bed.ctx.cfg), slot + 1)).toBe(TEST_ADDRESSES[0]);
  });

  it('a failed completion leaves the set for the next slot, where the same proposal is signed', async () => {
    const r = rig({ i: 0, env: SINGLE });
    r.bed.evm.chain.signers = [TEST_ADDRESSES[0] as Address];
    r.bed.evm.chain.threshold = 1;
    r.bed.vault.keyStateResult = { started: true, ready: true, threshold: 1, total: 1 };
    const slot = slotOf(r.bed.clock.t, 60);
    r.bed.clock.t = slot * 60_000 + 10_000;
    r.bed.evm.chain.fetchedAt = r.bed.clock.t;
    r.bed.ctx.chain = { ...r.bed.evm.chain };
    await requests(r, [1n, 0, XMR / 2n]);
    const plan = planOf(['1', 0, XMR / 2n]);
    const d = describeTx(plan);
    r.bed.vault.descriptions.set('c0ffee', [d]);
    r.bed.vault.proposeResult = { txSet: 'c0ffee', fee: FEE, amountsByDest: d.recipients.map((x) => x.amount), keyImages: [INPUT.keyImage] };
    r.bed.vault.commitResult = new Error('vault daemon restarting');
    await r.processor.leaderRound();
    // No share was asked of anybody: the set is released and a later round proposes again.
    expect(r.bed.ctx.store.getSet(setIdOf(plan, d))).toMatchObject({ state: 'failed' });
    expect(r.bed.ctx.store.boundSet(1n)).toBeNull();
    r.bed.vault.commitResult = 'c0';
    r.bed.clock.t += 60_000;
    r.bed.evm.chain.fetchedAt = r.bed.clock.t;
    r.bed.ctx.chain = { ...r.bed.evm.chain };
    const d2 = describeTx(plan, { extra: `01${'cd'.repeat(32)}` });
    r.bed.vault.descriptions.set('beef', [d2]);
    r.bed.vault.proposeResult = { txSet: 'beef', fee: FEE, amountsByDest: d2.recipients.map((x) => x.amount), keyImages: [INPUT.keyImage] };
    await r.processor.leaderRound();
    expect(r.bed.ctx.store.getSet(setIdOf(plan, d2))).toMatchObject({ state: 'signed', complete: true });
  });
});
