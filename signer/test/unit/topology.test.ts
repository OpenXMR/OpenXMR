// SPDX-License-Identifier: GPL-3.0-or-later
// Two machines and an offline recovery key: the signer set with a signer that never answers, who leads,
// who is asked, how the vault numbers its signers; and the signed answers a machine without a public
// port gives through its peer.
import { recoverMessageAddress, type Address, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { createApi } from '../../src/api/server.js';
import { answerSigner, SIGNED_PREFIX, SignedAnswers, signAnswer, type AnswerPayload, type SignedAnswer } from '../../src/api/signed.js';
import { SolvencyAuditor } from '../../src/audit/solvency.js';
import { runCeremony } from '../../src/cli/setup.js';
import { ceremonyIdOf, ConfigError, configuredSigners, loadConfig, onlinePeers, onlineSigners, vaultParticipants } from '../../src/config.js';
import { running } from '../../src/context.js';
import { DepositWatcher } from '../../src/deposits/watcher.js';
import { PeerRefusal, type PeerHandler, type PeerServer } from '../../src/peer/transport.js';
import type { Relayer } from '../../src/relayer/relayer.js';
import type { SetPlan } from '../../src/store/store.js';
import { FailClosed } from '../../src/util.js';
import { OxideVault } from '../../src/vault/oxide.js';
import type { TransferDescription } from '../../src/vault/backend.js';
import { leaderOf, slotOf } from '../../src/withdrawals/leader.js';
import { feeShares, verifyTransfer } from '../../src/withdrawals/plan.js';
import { syncSettings, WithdrawalProcessor } from '../../src/withdrawals/processor.js';
import { WithdrawalReader } from '../../src/withdrawals/reader.js';
import { BRIDGE, output, TEST_ADDRESSES, TEST_KEYS, testBed, testEnv, VAULT_KEYS, xmrAddress, XMR, type TestBed } from './helpers.js';

// PUBLIC TEST KEYS (Anvil). A and B have machines; C is the recovery key on paper; T is the throwaway
// address the temporary machine uses during the ceremony.
const [A, B, C, T] = TEST_ADDRESSES as [Address, Address, Address, Address];
const TOKEN = 'test-only-vault-token-0123456789abcdef';
const OXIDE = { VAULT_BACKEND: 'oxide', VAULT_URL: 'http://vault.test:7400', VAULT_API_TOKEN: TOKEN, WALLET_PASSWORD: undefined, MONERO_WALLET_RPC_URL: undefined };
/** Run-phase environment of machine `i` (0 = A, 1 = B): one peer with a URL, C offline. */
const twoMachines = (i: 0 | 1, extra: Record<string, string | undefined> = {}) =>
  testEnv(i, { ...OXIDE, PEERS: `${i === 0 ? B : A}@http://peer.test:7100`, OFFLINE_SIGNERS: C, MIN_UNLOCKED_OUTPUTS: '1', ...extra });
const problems = (env: Record<string, string | undefined>): string => {
  try {
    loadConfig(env);
  } catch (e) {
    if (e instanceof ConfigError) return e.problems.join('; ');
    throw e;
  }
  return '';
};

describe('configuration with an offline signer', () => {
  it('the set is A, B and C; C has no URL, is no run-phase peer and leads no slot', () => {
    const c = loadConfig(twoMachines(0));
    expect(configuredSigners(c)).toEqual([C, B, A]);
    expect(onlineSigners(c)).toEqual([B, A]);
    expect(onlinePeers(c).map((p) => p.address)).toEqual([B]);
    expect(c.threshold).toBe(2);
  });

  it('the vault numbers the machines first and the offline key last, whatever its address is', () => {
    // C (0x3C44...) sorts before B (0x7099...) and A (0xf39F...): by address it would be participant 1.
    expect(vaultParticipants(loadConfig(twoMachines(0)))).toEqual([B, A, C]);
    expect(vaultParticipants(loadConfig(twoMachines(1)))).toEqual([B, A, C]);
    // During the ceremony the temporary machine uses another address, T, and is a peer with a URL.
    const ceremony = (i: number, self: Address) => {
      const peers = [A, B, T].filter((x) => x !== self).map((x) => `${x}@http://${x.slice(2, 6)}.test:7100`).join(',');
      return loadConfig(testEnv(i, { ...OXIDE, PEERS: peers, OFFLINE_SIGNERS: T }));
    };
    const [onA, onB, onT] = [ceremony(0, A), ceremony(1, B), ceremony(3, T)];
    for (const c of [onA, onB, onT]) expect(vaultParticipants(c)).toEqual([B, A, T]);
    // All three compute the same ceremony id; it differs from the id of the same set without an offline signer.
    expect(new Set([onA, onB, onT].map(ceremonyIdOf)).size).toBe(1);
    const allOnline = loadConfig(testEnv(0, { ...OXIDE, PEERS: `${B}@http://b.test:7100,${T}@http://t.test:7100` }));
    expect(ceremonyIdOf(allOnline)).not.toBe(ceremonyIdOf(onA));
    // The temporary machine itself: every other signer is a peer of its ceremony, and it is not online.
    expect(onlineSigners(onT)).toEqual([B, A]);
    expect(onT.peers).toHaveLength(2);
  });

  it('without an offline signer nothing changes: participants are the sorted set', () => {
    const c = loadConfig(testEnv(0));
    expect(vaultParticipants(c)).toEqual(configuredSigners(c));
    expect(onlinePeers(c)).toEqual(c.peers);
  });

  it.each([
    ['a malformed address', { OFFLINE_SIGNERS: '0x1234' }, 'OFFLINE_SIGNERS must be a comma-separated list'],
    ['an address twice', { OFFLINE_SIGNERS: `${C},${C}` }, 'OFFLINE_SIGNERS contains an address twice'],
    ['fewer machines than the threshold', { OFFLINE_SIGNERS: `${C},${B}` }, 'OFFLINE_SIGNERS leaves fewer signers online than THRESHOLD'],
    ['the wallet-RPC backend', { VAULT_BACKEND: 'wallet-rpc', WALLET_PASSWORD: 'unit-test-wallet-password', MONERO_WALLET_RPC_URL: 'http://w.test:18082', VAULT_URL: undefined, VAULT_API_TOKEN: undefined }, 'OFFLINE_SIGNERS needs VAULT_BACKEND=oxide'],
    ['a single-signer vault', { THRESHOLD: '1', PEERS: undefined }, 'OFFLINE_SIGNERS must be empty'],
    ['a set in which two of three is no longer a majority of what is configured', { THRESHOLD: '3' }, 'OFFLINE_SIGNERS leaves fewer signers online than THRESHOLD'],
  ])('refuses %s', (_name, env, message) => {
    expect(problems(twoMachines(0, env))).toContain(message);
  });

  it('the oxide backend sends the participant number of that order to the vault daemon', async () => {
    const c = loadConfig(twoMachines(0));
    const sent: Record<string, unknown>[] = [];
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return new Response(JSON.stringify({ completed: 1 }));
    }) as typeof fetch;
    const vault = new OxideVault({
      vaultUrl: 'http://vault.test:7400', apiToken: TOKEN, daemonRpcUrl: 'http://monerod.test:18081', network: 'mainnet', threshold: 2,
      signers: vaultParticipants(c), self: A, peers: c.peers.map((p) => p.address), offline: c.offlineSigners, ceremonyId: ceremonyIdOf(c), timeoutMs: 1000, fetchImpl,
    });
    // B is participant 1, A is 2, the recovery key C is 3.
    await vault.importSyncData({ [B]: 'aa', [C]: 'bb' });
    expect(sent).toEqual([{ from: 1, info: 'aa' }, { from: 3, info: 'bb' }]);
    // A ceremony cannot be run from the run-phase configuration: C's temporary machine is not a peer in it.
    await expect(vault.ceremonyStep(0, [])).rejects.toThrow(/every other signer of the set must be a configured peer/);
  });

  it('the key ceremony refuses to start when a signer of the set is not a peer with a URL', async () => {
    const bed = testBed({ i: 0, env: twoMachines(0) });
    bed.vault.keyStateResult = { started: false, ready: false, threshold: 2, total: 3 };
    await expect(runCeremony(bed.ctx, () => false)).rejects.toBeInstanceOf(FailClosed);
    expect(bed.vault.calls.filter((c) => c.startsWith('ceremony'))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------
const FEE = 3_000_000_001n;
const INPUT = output(1, { amount: 10n * XMR, minor: 0 });
function describeTx(plan: SetPlan): TransferDescription {
  const shares = feeShares(FEE, plan.withdrawals.length);
  const recipients = plan.withdrawals.map((w, i) => ({ address: w.address, amount: BigInt(w.amount) - (shares[i] as bigint) }));
  const amountOut = INPUT.amount - FEE;
  return {
    amountIn: INPUT.amount, amountOut, fee: FEE, changeAddress: VAULT_KEYS.address, changeAmount: amountOut - recipients.reduce((a, r) => a + r.amount, 0n),
    dummyOutputs: 0, extra: `01${'ab'.repeat(32)}`, paymentId: '0'.repeat(16), recipients, ringSize: 16,
    sources: [{ pubkey: INPUT.pubkey, amount: INPUT.amount, globalIndex: 0 }], unlockTime: 0n,
  };
}
interface Rig {
  bed: TestBed;
  reader: WithdrawalReader;
  processor: WithdrawalProcessor;
  handlers: Map<string, PeerHandler>;
}
function machine(i: 0 | 1): Rig {
  const bed = testBed({ i, env: twoMachines(i) });
  bed.vault.commitRound = true;
  bed.vault.outputs = [{ ...INPUT }];
  bed.vault.balance = { balance: 10n * XMR, unlocked: 10n * XMR, importNeeded: false };
  const reader = new WithdrawalReader(bed.ctx);
  const processor = new WithdrawalProcessor(bed.ctx, reader, { onSynced: () => undefined, onBadProposal: async () => undefined });
  const handlers = new Map<string, PeerHandler>();
  processor.register({ register: (m: string, h: PeerHandler) => void handlers.set(m, h) } as unknown as PeerServer);
  return { bed, reader, processor, handlers };
}
const refusal = async (p: Promise<unknown>): Promise<PeerRefusal> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof PeerRefusal) return e;
    throw e;
  }
  throw new Error('expected a refusal');
};
/** Moves the clock into the next slot led by `who`, as the machines (not the offline key) take turns. */
function slotLedBy(r: Rig, who: Address): number {
  const active = onlineSigners(r.bed.ctx.cfg);
  for (;;) {
    const slot = slotOf(r.bed.clock.t, 60);
    if (leaderOf(active, slot) === who) {
      r.bed.clock.t = slot * 60_000 + 10_000;
      r.bed.evm.chain.fetchedAt = r.bed.clock.t;
      r.bed.ctx.chain = { ...r.bed.evm.chain };
      return slot;
    }
    r.bed.clock.t += 60_000;
  }
}

describe('two machines sign day to day; the offline key is never asked', () => {
  it('the bridge holds three signers, the machines run, and only A and B lead slots', () => {
    const r = machine(0);
    const run = running(r.bed.ctx);
    expect(run?.signers).toEqual([C, B, A]);
    expect(run?.active).toEqual([B, A]);
    const leaders = new Set(Array.from({ length: 12 }, (_, s) => leaderOf(run?.active ?? [], s)));
    expect([...leaders].sort()).toEqual([B, A].sort());
  });

  it('a set on the bridge without the offline key is not this signer\'s set: nothing runs', () => {
    const r = machine(0);
    r.bed.ctx.chain = { ...r.bed.evm.chain, signers: [A, B] };
    expect(running(r.bed.ctx)).toBeNull();
  });

  it('B co-signs for A without anybody else answering: the strict mode does not wait for a signer that has no machine', async () => {
    const b = machine(1);
    const slot = slotLedBy(b, A);
    b.bed.evm.request(1n, XMR, xmrAddress(0));
    await b.reader.sync();
    const plan: SetPlan = { withdrawals: [{ id: '1', address: xmrAddress(0), amount: XMR.toString() }], selfPayments: [] };
    const d = describeTx(plan);
    b.bed.vault.descriptions.set('c0ffee', [d]);
    const v = verifyTransfer({ descriptions: [d], plan, vaultAddress: VAULT_KEYS.address, network: 'mainnet', outputs: [INPUT], maxFeePerPayout: 10_000_000_000n, maxSelfPayments: 3, minSplitAmount: XMR / 10n });
    const setId = v.ok ? v.setId : 'bad';
    const asked: string[] = [];
    b.bed.peerAnswers.set('payout/conflicts', (to) => void asked.push(to));
    expect(b.bed.ctx.cfg.requireAllPeersClear).toBe(true);
    const prepare = b.handlers.get('payout/prepare') as PeerHandler;
    expect(await prepare({ slot, setId, txSet: 'c0ffee', withdrawalIds: ['1'], selfPayments: [] }, A)).toEqual({ commitment: 'c0' });
    expect(asked).toEqual([]);
    // The offline key cannot act as a leader: a proposal under its address is refused in every slot.
    for (let s = slot; s < slot + 3; s++) {
      expect((await refusal(prepare({ slot: s, setId, txSet: 'c0ffee', withdrawalIds: ['1'], selfPayments: [] }, C))).code).toBe('not-leader');
    }
  });

  it('A leads a round with B alone: one co-signer is asked, the offline key never', async () => {
    const a = machine(0);
    slotLedBy(a, A);
    a.bed.evm.request(1n, XMR / 2n, xmrAddress(0));
    await a.reader.sync();
    const plan: SetPlan = { withdrawals: [{ id: '1', address: xmrAddress(0), amount: (XMR / 2n).toString() }], selfPayments: [] };
    const d = describeTx(plan);
    a.bed.vault.descriptions.set('c0ffee', [d]);
    a.bed.vault.proposeResult = { txSet: 'c0ffee', fee: FEE, amountsByDest: d.recipients.map((x) => x.amount), keyImages: [INPUT.keyImage] };
    const asked: string[] = [];
    const answer = (method: string, result: unknown) => a.bed.peerAnswers.set(method, (to) => {
      asked.push(`${method} ${to}`);
      return result;
    });
    answer('sync/export', { info: 'ab' });
    answer('sync/import', { outputs: 1 });
    answer('payout/prepare', { commitment: 'bb' });
    answer('payout/sign', { share: 'ee' });
    await a.processor.leaderRound();
    expect(asked).toEqual([`sync/export ${B}`, `sync/import ${B}`, `payout/prepare ${B}`, `payout/sign ${B}`]);
    expect(a.bed.vault.calls).toContain('submit:2:1');
  });

  it('both machines must name the same offline signers: a difference stops the exchange and is named', async () => {
    const b = machine(1);
    const slot = slotLedBy(b, A);
    const mine = syncSettings(b.bed.ctx.cfg);
    expect(mine.offlineSigners).toBe(C.toLowerCase());
    const e = await refusal((b.handlers.get('sync/export') as PeerHandler)({ slot, height: 100, digest: 'x', planIds: [], settings: { ...mine, offlineSigners: '' } }, A));
    expect(e.code).toBe('settings');
    expect(e.message).toContain('offlineSigners');
  });
});

// ---------------------------------------------------------------------------------------------------
describe('signed answers: a machine without a public port answers through its peer', () => {
  /** Machine A (public API) and machine B (no public port); A's peer calls reach B's handlers in memory. */
  async function pair() {
    const a = testBed({ i: 0, env: twoMachines(0) });
    const b = testBed({ i: 1, env: twoMachines(1) });
    for (const bed of [a, b]) {
      bed.ctx.store.setMeta('covered_index', '20');
      bed.ctx.store.setMeta('confirmed_next_route', '2');
    }
    const handlers = new Map<string, PeerHandler>();
    const signedB = new SignedAnswers(b.ctx, () => ({ verifiedIn: '7', signedOut: '2', available: '5' }));
    signedB.register({ register: (m: string, h: PeerHandler) => void handlers.set(m, h) } as unknown as PeerServer);
    const calls: { to: string; body: unknown }[] = [];
    let tamper: (answer: SignedAnswer) => unknown = (x) => x;
    a.peerAnswers.set('public/answer', async (to, body) => {
      calls.push({ to, body });
      return tamper((await (handlers.get('public/answer') as PeerHandler)(body, A)) as SignedAnswer);
    });
    const api = createApi({ ctx: a.ctx, peerServer: {} as PeerServer, relayer: {} as Relayer, watcher: new DepositWatcher(a.ctx), healthy: () => true });
    const get = async (path: string) => (await api.handle('GET', path, '', 'client')) as { status: number; body: { route?: number; answers?: SignedAnswer[]; error?: string } };
    return { a, b, calls, get, handlers, setTamper: (f: typeof tamper) => void (tamper = f) };
  }
  const parse = (x: SignedAnswer) => JSON.parse(x.payload) as AnswerPayload;

  it('A serves its own answer and B\'s, each signed by its author over the prefixed payload; nobody answers for the offline key', async () => {
    const { a, get, calls } = await pair();
    const res = await get('/v1/signed/routes/1');
    expect(res.status).toBe(200);
    expect(res.body.route).toBe(1);
    const answers = res.body.answers as SignedAnswer[];
    expect(answers.map((x) => x.signer)).toEqual([A, B]);
    for (const x of answers) {
      expect(await recoverMessageAddress({ message: SIGNED_PREFIX + x.payload, signature: x.signature })).toBe(x.signer);
      expect(parse(x)).toEqual({ v: 1, chainId: 31337, bridge: BRIDGE, kind: 'route', issuedAt: Math.floor(a.clock.t / 1000), body: { route: 1, registered: true, covered: true, ready: true } });
      // The same signature is not a signature over the bare payload: the prefix is part of what was signed.
      expect(await recoverMessageAddress({ message: x.payload, signature: x.signature })).not.toBe(x.signer);
    }
    expect(calls).toEqual([{ to: B, body: { kind: 'route', route: 1 } }]);
    // The signer key is in no answer.
    expect(JSON.stringify(res.body)).not.toContain(TEST_KEYS[0]?.slice(2));
    expect(JSON.stringify(res.body)).not.toContain(TEST_KEYS[1]?.slice(2));
  });

  it('each machine states its own view: B not ready is B saying so, and A cannot change it', async () => {
    const { b, get } = await pair();
    b.ctx.store.setMeta('covered_index', '0');
    const answers = (await get('/v1/signed/routes/1')).body.answers as SignedAnswer[];
    expect(answers.map((x) => [x.signer, parse(x).body.ready])).toEqual([[A, true], [B, false]]);
  });

  it.each([
    ['a changed payload', (x: SignedAnswer) => ({ ...x, payload: x.payload.replace('"ready":false', '"ready":true') })],
    ['a signature by another key', async (x: SignedAnswer) => ({ ...(await signAnswer(TEST_KEYS[3] as Hex, JSON.parse(x.payload) as AnswerPayload)), signer: B })],
    ['a malformed signature', (x: SignedAnswer) => ({ ...x, signature: '0x1234' })],
    ['no payload', (x: SignedAnswer) => ({ signature: x.signature })],
    ['an oversized payload', (x: SignedAnswer) => ({ ...x, payload: `${x.payload}${' '.repeat(5000)}` })],
  ])('a peer answer with %s is not handed on', async (_name, forge) => {
    const { b, get, setTamper } = await pair();
    b.ctx.store.setMeta('covered_index', '0');
    setTamper(forge as (x: SignedAnswer) => unknown);
    const answers = (await get('/v1/signed/routes/1')).body.answers as SignedAnswer[];
    expect(answers.map((x) => x.signer)).toEqual([A]);
  });

  it('answerSigner accepts only a signature by the named signer', async () => {
    const payload: AnswerPayload = { v: 1, chainId: 31337, bridge: BRIDGE, kind: 'route', issuedAt: 1, body: { route: 1, ready: true } };
    const good = await signAnswer(TEST_KEYS[1] as Hex, payload);
    expect(await answerSigner(good)).toBe(B);
    expect(await answerSigner({ ...good, signer: A })).toBeNull();
    expect(await answerSigner({ ...good, payload: good.payload.replace('true', 'false') })).toBeNull();
    expect(await answerSigner({ ...good, signature: '0xzz' as Hex })).toBeNull();
  });

  it('a peer is asked at most once per three seconds for the same question, and not at all for a route the bridge does not have', async () => {
    const { a, b, get, calls } = await pair();
    await get('/v1/signed/routes/1');
    await get('/v1/signed/routes/1');
    expect(calls).toHaveLength(1);
    a.clock.t += 3_001;
    b.clock.t += 3_001;
    const later = (await get('/v1/signed/routes/1')).body.answers as SignedAnswer[];
    expect(calls).toHaveLength(2);
    expect(parse(later[1] as SignedAnswer).issuedAt).toBeGreaterThan(1_700_000_000);
    // The bridge has routes below 2 only.
    for (const route of [0, 2, 7, 4_000_000_000]) {
      const res = await get(`/v1/signed/routes/${route}`);
      expect((res.body.answers as SignedAnswer[]).map((x) => [x.signer, parse(x).body.ready])).toEqual([[A, false]]);
    }
    expect(calls).toHaveLength(2);
  });

  it('a peer that does not answer leaves A\'s own answer; the request does not fail', async () => {
    const { a, get } = await pair();
    a.peerAnswers.delete('public/answer');
    const res = await get('/v1/signed/routes/1');
    expect(res.status).toBe(200);
    expect((res.body.answers as SignedAnswer[]).map((x) => x.signer)).toEqual([A]);
  });

  it('reserves: each machine signs its own figures and ledger totals, without the output list; nothing before the first audit', async () => {
    const { a, b, get } = await pair();
    expect((await get('/v1/signed/reserves')).status).toBe(503);
    for (const bed of [a, b]) {
      bed.vault.outputs = [output(1, { blockHeight: 60 })];
      bed.vault.balance = { balance: 2n * XMR, unlocked: 2n * XMR, importNeeded: false };
      await new SolvencyAuditor(bed.ctx).audit();
    }
    // B's "nothing yet" is remembered for three seconds like any other answer.
    a.clock.t += 3_001;
    const res = await get('/v1/signed/reserves');
    expect(res.status).toBe(200);
    const answers = res.body.answers as SignedAnswer[];
    expect(answers.map((x) => x.signer)).toEqual([A, B]);
    for (const x of answers) {
      expect(await answerSigner(x)).toBe(x.signer);
      const p = parse(x);
      expect(p).toMatchObject({ v: 1, chainId: 31337, bridge: BRIDGE, kind: 'reserves' });
      expect(p.body).toMatchObject({ height: 100, vaultBalance: (2n * XMR).toString(), supply: '0', pendingWithdrawals: '0', trusted: true, solvent: true });
      expect(p.body.outputs).toBeUndefined();
      expect(Object.keys(p.body.ledger as object).sort()).toEqual(['available', 'signedOut', 'verifiedIn']);
    }
    expect(parse(answers[1] as SignedAnswer).body.ledger).toEqual({ verifiedIn: '7', signedOut: '2', available: '5' });
  });

  it('the peer handler refuses a question it does not know and says when it has no answer yet', async () => {
    const { handlers } = await pair();
    const ask = handlers.get('public/answer') as PeerHandler;
    expect((await refusal(ask({ kind: 'status' }, A))).code).toBe('malformed');
    expect((await refusal(ask({ kind: 'reserves' }, A))).code).toBe('not-ready');
    await expect(ask({ kind: 'route', route: -1 }, A)).rejects.toBeInstanceOf(FailClosed);
  });
});
