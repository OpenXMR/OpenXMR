// SPDX-License-Identifier: GPL-3.0-or-later
// SG-02 (store) and the offline part of SG-03 (RPC hygiene: integers as numbers, amounts as bigint).
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { JsonRpc, MoneroRpcError, MoneroTransportError } from '../../src/monero/rpc.js';
import { WalletRpc } from '../../src/monero/wallet.js';
import { AlreadyBound, Store, type PayoutSet } from '../../src/store/store.js';
import { asAmount, asInt, FailClosed, Mutex, parseJson, toJson, U64_MAX } from '../../src/util.js';
import { WalletRpcVault } from '../../src/vault/walletRpc.js';
import { hex32, XMR } from './helpers.js';

/** A fetch that records request bodies and answers from a queue of raw response texts. */
function fakeFetch(answers: (string | { status: number; body: string })[]): { fetch: typeof fetch; sent: { url: string; body: string }[] } {
  const sent: { url: string; body: string }[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(url), body: String(init?.body) });
    const next = answers.shift();
    if (next === undefined) throw new Error('connection refused');
    return typeof next === 'string' ? new Response(next, { status: 200 }) : new Response(next.body, { status: next.status });
  }) as typeof fetch;
  return { fetch: impl, sent };
}
const result = (r: string): string => `{"id":"0","jsonrpc":"2.0","result":${r}}`;

describe('lossless JSON for 64-bit amounts', () => {
  it('parses integers above 2^53 exactly and leaves small ones as numbers', () => {
    const v = parseJson('{"balance":18446744073709551615,"height":674,"big":9007199254740993,"f":1.5}') as Record<string, unknown>;
    expect(v).toEqual({ balance: U64_MAX, height: 674, big: 9007199254740993n, f: 1.5 });
  });
  it('writes a bigint as a bare JSON number, never as a string', () => {
    expect(toJson({ amount: 18446744073709551615n, n: 3 })).toBe('{"amount":18446744073709551615,"n":3}');
  });
  it('amount and integer readers reject anything that is not an exact unsigned integer', () => {
    expect(asAmount(5, 'x')).toBe(5n);
    expect(asAmount(U64_MAX, 'x')).toBe(U64_MAX);
    for (const bad of ['5', 1.5, -1, U64_MAX + 1n, null, undefined]) expect(() => asAmount(bad, 'x')).toThrow(FailClosed);
    for (const bad of ['5', 1.5, -1, 5n, 2 ** 53]) expect(() => asInt(bad, 'x')).toThrow(FailClosed);
  });
});

describe('Monero RPC transport', () => {
  it('sends integers as JSON numbers and amounts above 2^53 without loss', async () => {
    const f = fakeFetch([result('{}')]);
    await new JsonRpc('w', 'http://w', 1000, f.fetch).call('transfer', { account_index: 0, destinations: [{ address: 'A', amount: 12345678901234567890n }] });
    expect(f.sent[0]?.url).toBe('http://w/json_rpc');
    expect(f.sent[0]?.body).toBe('{"jsonrpc":"2.0","id":"0","method":"transfer","params":{"account_index":0,"destinations":[{"address":"A","amount":12345678901234567890}]}}');
  });
  it('checks the range at the boundary before anything is sent', async () => {
    const f = fakeFetch([]);
    const rpc = new JsonRpc('w', 'http://w', 1000, f.fetch);
    await expect(rpc.call('transfer', { amount: U64_MAX + 1n })).rejects.toThrow(RangeError);
    await expect(rpc.call('transfer', { amount: -1n })).rejects.toThrow(RangeError);
    await expect(rpc.call('get_address', { account_index: 1.5 })).rejects.toThrow(RangeError);
    expect(f.sent).toHaveLength(0);
  });
  it('an RPC error carries its code; anything else is a transport error with unknown outcome', async () => {
    const f = fakeFetch(['{"error":{"code":-37,"message":"not enough unlocked money"},"id":"0"}', { status: 500, body: 'oops' }, 'not json', '{"id":"0"}']);
    const rpc = new JsonRpc('w', 'http://w', 1000, f.fetch);
    await expect(rpc.call('transfer')).rejects.toMatchObject({ name: 'MoneroRpcError', code: -37 });
    await expect(rpc.call('transfer')).rejects.toBeInstanceOf(MoneroTransportError);
    await expect(rpc.call('transfer')).rejects.toBeInstanceOf(MoneroTransportError);
    await expect(rpc.call('transfer')).rejects.toBeInstanceOf(MoneroTransportError);
    await expect(rpc.call('transfer')).rejects.toBeInstanceOf(MoneroTransportError);
  });
  it('wallet answers: a balance above 2^53 arrives as the exact bigint; a mistyped field fails closed', async () => {
    const f = fakeFetch([
      result('{"balance":18446744073709551615,"unlocked_balance":9007199254740993,"multisig_import_needed":false}'),
      result('{"balance":"5","unlocked_balance":1,"multisig_import_needed":false}'),
      result('{"transfers":[{"amount":3000000000000,"block_height":674,"frozen":false,"global_index":747,"key_image":"","pubkey":"' + hex32(1) + '","spent":false,"subaddr_index":{"major":0,"minor":2},"tx_hash":"' + hex32(2) + '","unlocked":false}]}'),
      result('{}'),
    ]);
    const wallet = new WalletRpc(new JsonRpc('w', 'http://w', 1000, f.fetch));
    expect(await wallet.getBalance()).toEqual({ balance: U64_MAX, unlocked: 9007199254740993n, importNeeded: false });
    await expect(wallet.getBalance()).rejects.toThrow(FailClosed);
    expect(await wallet.incomingTransfers()).toMatchObject([{ amount: 3n * XMR, minor: 2, keyImage: '', pubkey: hex32(1) }]);
    expect(await wallet.incomingTransfers()).toEqual([]);
    expect(f.sent[2]?.body).toContain('"account_index":0');
  });
  it('a restarted wallet RPC (-13, no wallet open) is reopened and the call repeated once', async () => {
    const f = fakeFetch(['{"error":{"code":-13,"message":"No wallet file"},"id":"0"}', result('{}'), result('{"height":7}')]);
    const vault = new WalletRpcVault({ walletRpcUrl: 'http://w', daemonRpcUrl: 'http://d', walletName: 'vault', password: 'pw-for-test', network: 'mainnet', threshold: 2, timeoutMs: 1000, fetchImpl: f.fetch });
    await vault.persist();
    expect(f.sent.map((s) => (JSON.parse(s.body) as { method: string }).method)).toEqual(['store', 'open_wallet', 'store']);
  });
  it('transfer on a wallet that is not a ready multisig wallet is refused before it is sent', async () => {
    const f = fakeFetch([result('{"multisig":false,"ready":false,"threshold":0,"total":0}')]);
    const vault = new WalletRpcVault({ walletRpcUrl: 'http://w', daemonRpcUrl: 'http://d', walletName: 'vault', password: 'pw-for-test', network: 'mainnet', threshold: 2, timeoutMs: 1000, fetchImpl: f.fetch });
    await expect(vault.proposeTransfer([{ address: 'A', amount: 1n }], [0])).rejects.toThrow(FailClosed);
    expect(f.sent).toHaveLength(1);
  });
});

const set = (id: string, withdrawals: string[], over: Partial<PayoutSet> = {}): Omit<PayoutSet, 'created' | 'updated'> => ({
  setId: id, role: 'cosigner', leader: '0xleader', slot: 1, state: 'signing', plan: { withdrawals: withdrawals.map((w) => ({ id: w, address: 'A', amount: '1' })), selfPayments: [] },
  inputs: [{ pubkey: hex32(1), keyImage: hex32(2) }], extra: '01', fee: 5n, txset: null, complete: false, txid: null, txidOwn: false, txKey: null, conflictTxid: null, note: null, ...over,
});
/** Records a set; what leaves the vault with it is the sum of its withdrawals (1 each in these tests). */
const put = (s: Store, x: ReturnType<typeof set>): void => s.recordSet(x, BigInt(x.plan.withdrawals.length));
const deposit = (n: number, over: Record<string, unknown> = {}) => ({
  outPubkey: hex32(n), txid: hex32(100 + n), globalIndex: n, major: 0, minor: 1, amount: 2n ** 64n - 1n, blockHeight: 10, blockHash: hex32(7), unlockTime: 0n,
  state: 'confirming' as const, reason: null, duplicate: false, ...over,
});

describe('store', () => {
  it('creates the schema, and a second open of the same file keeps everything (restart safety)', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'sg-store-')), 'signer.sqlite');
    const a = new Store(file);
    expect(a.schemaVersion()).toBe(4);
    a.ledgerFunding('opening', 100n, 'test');
    a.setMeta('withdrawal_cursor', '41');
    a.insertDeposit(deposit(1));
    a.putAttestation(hex32(1), 1n, 0, '0xsig');
    a.insertWithdrawal({ id: 7n, requester: '0xr', amount: 5n, xmrAddress: 'A', blockNumber: 3n, requestedAt: 0n, decision: 'pay', reason: null });
    put(a, set('s1', ['7']));
    a.close();
    const b = new Store(file);
    expect(b.schemaVersion()).toBe(4);
    expect(b.getMeta('withdrawal_cursor')).toBe('41');
    expect(b.liveDeposit(hex32(1))).toMatchObject({ amount: 2n ** 64n - 1n, state: 'confirming' });
    expect(b.attestation(hex32(1), 1n, 0)).toBe('0xsig');
    expect(b.withdrawal(7n)).toMatchObject({ amount: 5n, decision: 'pay', chainStatus: 'pending' });
    expect(b.boundSet(7n)?.setId).toBe('s1');
    b.close();
  });

  it('uniqueness: one live deposit per output key; a second output with the key can only be a rejected duplicate', () => {
    const s = new Store(':memory:');
    s.insertDeposit(deposit(1));
    expect(() => s.insertDeposit(deposit(1, { txid: hex32(999), globalIndex: 50 }))).toThrow();
    expect(() => s.insertDeposit(deposit(1, { txid: hex32(999), globalIndex: 50, duplicate: true }))).toThrow();
    s.insertDeposit(deposit(1, { txid: hex32(999), globalIndex: 50, duplicate: true, state: 'rejected', reason: 'dup' }));
    expect(s.liveDeposit(hex32(1))?.txid).toBe(hex32(101));
    expect(s.depositsByRoute(1)).toHaveLength(2);
  });

  it('uniqueness: one signature per output key and epoch, one per withdrawal and epoch', () => {
    const s = new Store(':memory:');
    expect(s.putAttestation(hex32(1), 1n, 0, '0xfirst')).toBe('0xfirst');
    expect(s.putAttestation(hex32(1), 1n, 0, '0xsecond')).toBe('0xfirst');
    expect(s.putAttestation(hex32(1), 2n, 0, '0xnext')).toBe('0xnext');
    expect(s.latestAttestation(hex32(1))).toEqual({ epoch: 2n, attempt: 0, signature: '0xnext' });
    // Bridge v2: a veto raises the attempt number; each attempt has its own signature.
    expect(s.putAttestation(hex32(1), 2n, 1, '0xagain')).toBe('0xagain');
    expect(s.attestation(hex32(1), 2n, 0)).toBe('0xnext');
    expect(s.latestAttestation(hex32(1))).toEqual({ epoch: 2n, attempt: 1, signature: '0xagain' });
    expect(s.attestationCount(hex32(1))).toBe(3);
    expect(s.putRefundSig(9n, 1n, '0xa')).toBe('0xa');
    expect(s.putRefundSig(9n, 1n, '0xb')).toBe('0xa');
    expect(s.hasRefundSig(9n)).toBe(true);
  });

  it('uniqueness: a withdrawal id is stored once', () => {
    const s = new Store(':memory:');
    const w = { id: 1n, requester: '0xr', amount: 5n, xmrAddress: 'A', blockNumber: 3n, requestedAt: 0n, decision: 'pay' as const, reason: null };
    expect(s.insertWithdrawal(w)).toBe(true);
    expect(s.insertWithdrawal({ ...w, amount: 6n, decision: 'refund' })).toBe(false);
    expect(s.withdrawal(1n)).toMatchObject({ amount: 5n, decision: 'pay' });
    expect(s.paidBy(hex32(4))).toBe(0n);
    s.setWithdrawalStatus(1n, 'paid', hex32(4));
    expect(s.paidBy(hex32(4))).toBe(5n);
    expect(s.paidBy(hex32(5))).toBe(0n);
    expect(s.pendingWithdrawals('pay')).toEqual([]);
  });

  it('never pay twice: a withdrawal id is bound to one payout set, all or nothing, until the set is released', () => {
    const s = new Store(':memory:');
    s.ledgerFunding('opening', 100n, 'test');
    put(s, set('s1', ['1', '2']));
    expect(() => put(s, set('s2', ['3', '2']))).toThrow(AlreadyBound);
    expect(s.getSet('s2')).toBeNull();
    expect(s.boundSet(3n)).toBeNull();
    expect(() => s.updateSet('s1', { state: 'failed' })).toThrow(FailClosed);
    s.updateSet('s1', { state: 'signed', txset: 'aa', complete: true, txid: hex32(5), txidOwn: true });
    expect(s.getSet('s1')).toMatchObject({ state: 'signed', complete: true, txidOwn: true });
    expect(s.leaderSetByTxid(hex32(5))).toBeNull();
    s.releaseSet('s1', 'released', 'operator');
    expect(s.boundSet(2n)).toBeNull();
    put(s, set('s2', ['3', '2']));
    expect(s.boundSet(2n)?.setId).toBe('s2');
  });

  it('a deposit that was attested can no longer be rejected; minted only follows attested', () => {
    const s = new Store(':memory:');
    const d = s.insertDeposit(deposit(1));
    expect(() => s.setDepositState(d.id, 'minted', null)).not.toThrow();
    const e = s.insertDeposit(deposit(2));
    s.setDepositState(e.id, 'attested', null);
    expect(() => s.setDepositState(e.id, 'rejected', 'late')).toThrow(FailClosed);
    s.setDepositState(e.id, 'minted', null);
    expect(() => s.setDepositState(e.id, 'attested', null)).toThrow(FailClosed);
  });

  it('peer nonces are single-use per sender; a Monero txid settles one list of withdrawals', () => {
    const s = new Store(':memory:');
    expect(s.useNonce('0xA', 'n1', 100)).toBe(true);
    expect(s.useNonce('0xa', 'n1', 101)).toBe(false);
    expect(s.useNonce('0xB', 'n1', 100)).toBe(true);
    s.pruneNonces(1000);
    expect(s.useNonce('0xA', 'n1', 2000)).toBe(true);
    expect(s.bindPaidTxid('t1', 'h1')).toBe(true);
    expect(s.bindPaidTxid('t1', 'h1')).toBe(true);
    expect(s.bindPaidTxid('t1', 'h2')).toBe(false);
  });

  it('outgoing vault transactions: recent ones are replaced, older ones are kept, settled ones drop out', () => {
    const s = new Store(':memory:');
    s.replaceOutgoingAbove(0, [{ txid: 'a', height: 10, left: 5n }, { txid: 'b', height: 20, left: 7n }]);
    s.replaceOutgoingAbove(15, [{ txid: 'c', height: 21, left: 9n }]);
    expect(s.unsettledOutgoing()).toEqual([{ txid: 'a', height: 10, left: 5n }, { txid: 'c', height: 21, left: 9n }]);
    s.settleOutgoing('a');
    expect(s.unsettledOutgoing().map((o) => o.txid)).toEqual(['c']);
  });

  it('refund and payout exclude each other for good, also when the payout set is released later', () => {
    const s = new Store(':memory:');
    s.ledgerFunding('opening', 100n, 'test');
    s.lockWithdrawal(1n, 'refund');
    s.lockWithdrawal(1n, 'refund');
    expect(() => s.lockWithdrawal(1n, 'payout')).toThrow(FailClosed);
    expect(() => put(s, set('s1', ['2', '1']))).toThrow(FailClosed);
    expect(s.getSet('s1')).toBeNull();
    expect(s.withdrawalLock(2n)).toBeNull();
    put(s, set('s2', ['2']));
    s.releaseSet('s2', 'failed', 'x');
    expect(s.withdrawalLock(2n)).toBe('payout');
    expect(() => s.lockWithdrawal(2n, 'refund')).toThrow(FailClosed);
    // A signer that only observed a payout of others is not committed by it.
    put(s, set('s3', ['3'], { role: 'observer' }));
    expect(s.withdrawalLock(3n)).toBeNull();
  });

  it('routes are remembered with the height at which they were first seen; a duplicate that wins replaces the live deposit', () => {
    const s = new Store(':memory:');
    s.recordRoute(4, '0xrecipient', 120);
    s.recordRoute(4, '0xother', 300);
    expect(s.route(4)).toEqual({ recipient: '0xrecipient', firstSeenHeight: 120 });
    expect(s.route(5)).toBeNull();
    const first = s.insertDeposit(deposit(1));
    s.demoteDeposit(first.id, 'duplicate output key');
    const winner = s.insertDeposit(deposit(1, { txid: hex32(999), globalIndex: 50 }));
    expect(s.liveDeposit(hex32(1))?.id).toBe(winner.id);
    s.setDepositState(winner.id, 'attested', null);
    expect(() => s.demoteDeposit(winner.id, 'x')).toThrow(FailClosed);
    s.setDepositRecipient(winner.id, '0xrecipient');
    expect(s.liveDeposit(hex32(1))?.recipient).toBe('0xrecipient');
  });

  it('a transaction rolls back completely', () => {
    const s = new Store(':memory:');
    expect(() => s.tx(() => { s.setMeta('k', 'v'); throw new Error('stop'); })).toThrow('stop');
    expect(s.getMeta('k')).toBeNull();
  });
});

describe('mutex', () => {
  it('runs sections one after another, also after a failure', async () => {
    const m = new Mutex();
    const order: string[] = [];
    const a = m.run(async () => { order.push('a1'); await new Promise((r) => setTimeout(r, 20)); order.push('a2'); });
    const b = m.run(async () => { order.push('b'); throw new Error('x'); });
    const c = m.run(async () => { order.push('c'); return 3; });
    await a;
    await expect(b).rejects.toThrow('x');
    expect(await c).toBe(3);
    expect(order).toEqual(['a1', 'a2', 'b', 'c']);
  });
});
