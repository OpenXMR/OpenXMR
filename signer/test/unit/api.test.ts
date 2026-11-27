// SPDX-License-Identifier: GPL-3.0-or-later
// SG-12 (route endpoint, rate limit), SG-23 (public API shapes, no secret in any response).
import type { Address } from 'viem';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApi, RateLimiter } from '../../src/api/server.js';
import { SolvencyAuditor } from '../../src/audit/solvency.js';
import { DepositWatcher } from '../../src/deposits/watcher.js';
import { createLogger } from '../../src/log.js';
import { PeerServer } from '../../src/peer/transport.js';
import { Relayer } from '../../src/relayer/relayer.js';
import { hex32, output, TEST_ADDRESSES, TEST_KEYS, TEST_PASSWORD, testBed, VAULT_KEYS, xmrAddress, XMR, type TestBed } from './helpers.js';

const TX_KEY = 'e1'.repeat(32);
const TX_SET = 'd00d'.repeat(40);

let bed: TestBed;
let watcher: DepositWatcher;
let handle: ReturnType<typeof createApi>['handle'];
let healthy = true;
const bodies: string[] = [];

/** Calls the API and remembers the raw response text for the secret scan. */
async function get<T = Record<string, unknown>>(path: string, method = 'GET', body = '', client = '10.0.0.1'): Promise<{ status: number; json: T }> {
  const reply = await handle(method, path, body, client);
  bodies.push(JSON.stringify(reply.body));
  return { status: reply.status, json: reply.body as T };
}

function build(env: Record<string, string> = {}): void {
  bed = testBed({ env });
  watcher = new DepositWatcher(bed.ctx);
  const peerServer = new PeerServer({
    key: bed.ctx.cfg.signerKey, address: bed.ctx.cfg.signerAddress, peers: bed.ctx.cfg.peers, store: bed.ctx.store, now: bed.ctx.now,
    log: createLogger({ level: 'error', sink: () => undefined }), onChainSigners: () => bed.ctx.chain?.signers ?? null,
  });
  handle = createApi({ ctx: bed.ctx, peerServer, relayer: new Relayer(bed.ctx), watcher, healthy: () => healthy }).handle;
}

/** A store with deposits in every state, withdrawals, a payout set holding a transaction key, and a reserve snapshot. */
async function populate(): Promise<void> {
  const { store } = bed.ctx;
  bed.vault.outputs = [
    output(1, { blockHeight: 80 }),
    output(2, { blockHeight: 95 }),
    output(3, { blockHeight: 80, unlockTime: 99n }),
    output(4, { blockHeight: 80, minor: 0, spent: true }),
  ];
  for (const o of bed.vault.outputs) bed.vault.confirm(o);
  bed.vault.pool = [{ txid: hex32(0x99), major: 0, minor: 1, amount: XMR }];
  bed.vault.balance = { balance: 4n * XMR, unlocked: 4n * XMR, importNeeded: false };
  await watcher.scan();
  await watcher.scan();
  store.setMeta('covered_index', '20');
  store.setMeta('confirmed_next_route', '2');
  store.insertWithdrawal({ id: 1n, requester: TEST_ADDRESSES[3] as string, amount: XMR, xmrAddress: xmrAddress(1), blockNumber: 5n, requestedAt: 0n, decision: 'pay', reason: null });
  store.insertWithdrawal({ id: 2n, requester: TEST_ADDRESSES[3] as string, amount: XMR, xmrAddress: xmrAddress(0, 'testnet'), blockNumber: 6n, requestedAt: 0n, decision: 'refund', reason: 'invalid Monero address: address is for testnet, expected mainnet' });
  store.insertWithdrawal({ id: 3n, requester: TEST_ADDRESSES[3] as string, amount: XMR, xmrAddress: xmrAddress(2), blockNumber: 7n, requestedAt: 0n, decision: 'pay', reason: null });
  store.setWithdrawalStatus(3n, 'paid', hex32(0x61));
  store.recordSet({
    setId: 'set-1', role: 'leader', leader: bed.ctx.cfg.signerAddress, slot: 1, state: 'signed', plan: { withdrawals: [{ id: '1', address: xmrAddress(1), amount: XMR.toString() }], selfPayments: [] },
    inputs: [{ pubkey: hex32(0x1001), keyImage: hex32(0x3001) }], extra: '01', fee: 12345n, txset: TX_SET, complete: true, txid: hex32(0x60), txidOwn: true, txKey: TX_KEY, conflictTxid: null, note: null,
  }, XMR);
  store.putCeremony(0, 'MultisigxV2R1-ceremony-message');
  store.setMeta('admin_approved:0xabc', 'now');
  await new SolvencyAuditor(bed.ctx).audit();
}

beforeEach(() => {
  bodies.length = 0;
  healthy = true;
  build();
});

describe('public read API (SG-23)', () => {
  it('GET /v1/status: signer, heights, epoch, and the vault keys the deployer needs (32 bytes of hex each)', async () => {
    await populate();
    const { status, json } = await get('/v1/status');
    expect(status).toBe(200);
    expect(json).toMatchObject({
      signer: TEST_ADDRESSES[0], phase: 'run', epoch: 1, moneroHeight: 100, evmBlock: 1000, synced: true, threshold: 2, relayer: false,
      vault: { address: VAULT_KEYS.address, spendPub: `0x${VAULT_KEYS.spendPub}`, viewPriv: `0x${VAULT_KEYS.viewPriv}`, network: 'mainnet' },
      bridge: { chainId: 31337, paused: false, signerSetMatches: true },
      payoutSets: { signed: 1, conflicted: 0 },
      solvencyAlarm: false,
      admin: { pending: [], recoveryAlert: null },
    });
    const vault = json.vault as { spendPub: string; viewPriv: string };
    expect(vault.spendPub).toMatch(/^0x[0-9a-f]{64}$/);
    expect(vault.viewPriv).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it('GET /v1/status before setup is complete and before the bridge is known', async () => {
    bed.ctx.phase = 'setup';
    bed.ctx.keys = null;
    bed.ctx.evm = null;
    bed.ctx.chain = null;
    expect((await get('/v1/status')).json).toMatchObject({ phase: 'setup', vault: null, bridge: null, epoch: 0, evmBlock: 0, moneroHeight: 0, synced: false, leader: null });
    bed.ctx.phase = 'waiting-for-bridge';
    bed.ctx.keys = VAULT_KEYS;
    expect((await get('/v1/status')).json).toMatchObject({ phase: 'waiting-for-bridge', vault: { spendPub: `0x${VAULT_KEYS.spendPub}` }, bridge: null });
  });

  it('GET /v1/deposits?route=: every deposit with confirmations and state; pool transfers as "seen"', async () => {
    await populate();
    const { json } = await get<{ route: number; deposits: Record<string, unknown>[]; pending: unknown[] }>('/v1/deposits?route=1');
    expect(json.route).toBe(1);
    expect(json.deposits).toMatchObject([
      { outPubKey: hex32(0x1001), txid: hex32(0x2001), amount: (2n * XMR).toString(), confirmations: 20, state: 'attested', epoch: 1, signer: TEST_ADDRESSES[0] },
      { outPubKey: hex32(0x1002), confirmations: 5, state: 'confirming' },
      { outPubKey: hex32(0x1003), state: 'rejected', reason: expect.stringContaining('unlock time') as string },
    ]);
    expect(json.deposits[0]?.signature).toMatch(/^0x[0-9a-f]{130}$/);
    expect(json.deposits[1]).not.toHaveProperty('reason');
    expect(json.pending).toEqual([{ txid: hex32(0x99), amount: XMR.toString(), confirmations: 0, state: 'seen' }]);
    expect((await get<{ deposits: unknown[] }>('/v1/deposits?route=0')).json.deposits).toHaveLength(1);
    expect((await get('/v1/deposits?route=x')).status).toBe(400);
    expect((await get('/v1/deposits')).status).toBe(400);
  });

  it('GET /v1/withdrawals/:id: unknown, pending with its payout, refund decision, paid with the Monero txid', async () => {
    await populate();
    expect((await get('/v1/withdrawals/9')).json).toEqual({ id: 9, status: 'unknown' });
    expect((await get('/v1/withdrawals/1')).json).toEqual({
      id: 1, status: 'pending', requester: TEST_ADDRESSES[3], amount: XMR.toString(), xmrAddress: xmrAddress(1), decision: 'pay',
      payout: { state: 'signed', txid: hex32(0x60), fee: '12345' },
    });
    expect((await get('/v1/withdrawals/2')).json).toMatchObject({ status: 'pending', decision: 'refund', reason: expect.stringContaining('testnet') as string });
    expect((await get('/v1/withdrawals/3')).json).toMatchObject({ status: 'paid', xmrTxid: hex32(0x61) });
    expect((await get('/v1/withdrawals/abc')).status).toBe(404);
  });

  it('GET /v1/routes/:index: ready only when the route is registered at confirmed depth and covered by the wallet', async () => {
    await populate();
    expect((await get('/v1/routes/1')).json).toEqual({ route: 1, registered: true, covered: true, ready: true });
    expect((await get('/v1/routes/2')).json).toEqual({ route: 2, registered: false, covered: true, ready: false });
    expect((await get('/v1/routes/0')).json).toMatchObject({ ready: false });
    bed.ctx.store.setMeta('confirmed_next_route', '40');
    expect((await get('/v1/routes/30')).json).toEqual({ route: 30, registered: true, covered: false, ready: false });
    bed.clock.t += 10 * 60_000; // stale view of the bridge: not ready
    expect((await get('/v1/routes/1')).json).toMatchObject({ ready: false });
  });

  it('GET /v1/reserves: balance, supply, pending, and every vault output', async () => {
    expect((await get('/v1/reserves')).status).toBe(503);
    await populate();
    const { json } = await get<{ outputs: unknown[] }>('/v1/reserves');
    expect(json).toMatchObject({ height: 100, vaultBalance: (4n * XMR).toString(), supply: '0', pendingWithdrawals: '0', trusted: true, solvent: true });
    expect(json.outputs).toHaveLength(4);
    expect(json.outputs[0]).toEqual({ outputKey: hex32(0x1001), amount: (2n * XMR).toString(), height: 80, txid: hex32(0x2001), route: 1, isSpent: false, spent: null });
  });

  it('GET /health, unknown paths, wrong methods', async () => {
    expect(await get('/health')).toEqual({ status: 200, json: { ok: true, phase: 'run' } });
    healthy = false;
    expect((await get('/health')).status).toBe(503);
    expect((await get('/v1/nothing')).status).toBe(404);
    expect((await get('/v1/status', 'POST', '{}')).status).toBe(405);
    expect((await get('/v1/status', 'DELETE')).status).toBe(405);
  });

  it('returns no secret in any response: not the signer key, not the wallet password, not a transaction key or set', async () => {
    await populate();
    for (const path of ['/health', '/v1/status', '/v1/reserves', '/v1/deposits?route=0', '/v1/deposits?route=1', '/v1/routes/1', '/v1/withdrawals/1', '/v1/withdrawals/2', '/v1/withdrawals/3', '/v1/withdrawals/9', '/peer/v1/pubkey', '/v1/unknown']) {
      await get(path);
    }
    await get('/v1/routes', 'POST', JSON.stringify({ recipient: TEST_ADDRESSES[3] }));
    await get('/v1/rescan', 'POST', JSON.stringify({ txid: hex32(5) }));
    await get('/peer/v1/echo', 'POST', '{"v":1}');
    await get('/peer/v1/echo', 'POST', 'garbage');
    const all = bodies.join('\n').toLowerCase();
    expect(bodies.length).toBeGreaterThanOrEqual(16);
    const key = (TEST_KEYS[0] as string).slice(2).toLowerCase();
    for (const secret of [key, TEST_PASSWORD.toLowerCase(), TX_KEY, TX_SET, 'multisigxv2r1', 'admin_approved']) expect(all).not.toContain(secret);
    // The private view key of the vault is public by design and is the one key that is returned.
    expect(all).toContain(VAULT_KEYS.viewPriv);
    // The peer endpoint hands out the public key only.
    const pub = (await get<{ address: string; publicKey: string }>('/peer/v1/pubkey')).json;
    expect(pub.address).toBe(TEST_ADDRESSES[0]);
    expect(pub.publicKey).toMatch(/^0x04[0-9a-f]{128}$/);
  });
});

describe('POST /v1/routes and /v1/rescan (SG-12)', () => {
  it('registers a route through the relayer, with a per-client rate limit', async () => {
    build({ RELAYER_ENABLED: 'true', ROUTE_RATE_LIMIT_PER_HOUR: '2' });
    const body = JSON.stringify({ recipient: TEST_ADDRESSES[3] });
    const first = await get<{ txHash: string; index: number }>('/v1/routes', 'POST', body);
    expect(first).toMatchObject({ status: 200, json: { index: 2 } });
    expect(first.json.txHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect((await get('/v1/routes', 'POST', body)).status).toBe(200);
    expect((await get('/v1/routes', 'POST', body)).status).toBe(429);
    expect((await get('/v1/routes', 'POST', body, '10.0.0.2')).status).toBe(200);
    expect(bed.evm.sent.filter((s) => s.fn === 'registerRoute')).toHaveLength(3);
    bed.clock.t += 3_600_001;
    bed.ctx.chain = await bed.evm.state();
    expect((await get('/v1/routes', 'POST', body)).status).toBe(200);
  });

  it('refuses a malformed recipient, and is off unless the relayer is enabled', async () => {
    build({ RELAYER_ENABLED: 'true' });
    for (const bad of ['{"recipient":"0x1234"}', `{"recipient":"0x${'0'.repeat(40)}"}`, '{}', 'x', '[]']) expect((await get('/v1/routes', 'POST', bad)).status).toBe(400);
    expect(bed.evm.sent).toEqual([]);
    build();
    expect((await get('/v1/routes', 'POST', JSON.stringify({ recipient: TEST_ADDRESSES[3] }))).status).toBe(503);
  });

  it('POST /v1/rescan re-processes a transaction, rate-limited per client and overall', async () => {
    build({ RESCAN_RATE_LIMIT_PER_HOUR: '1' });
    const body = (n: number) => JSON.stringify({ txid: `0x${hex32(n)}` });
    expect(await get('/v1/rescan', 'POST', body(1))).toEqual({ status: 200, json: { accepted: true } });
    expect((await get('/v1/rescan', 'POST', body(2))).status).toBe(429);
    await new Promise((r) => setTimeout(r, 5));
    expect(bed.vault.calls.filter((c) => c.startsWith('rescan'))).toEqual([`rescan:${hex32(1)}`]);
    for (const client of ['a', 'b', 'c']) expect((await get('/v1/rescan', 'POST', body(3), client)).status).toBe(200);
    expect((await get('/v1/rescan', 'POST', body(4), 'd')).status).toBe(429);
    expect((await get('/v1/rescan', 'POST', '{"txid":"zz"}', 'e')).status).toBe(400);
  });

  it('rate limiter: a sliding window per key', () => {
    let t = 0;
    const limiter = new RateLimiter(2, 1000, () => t);
    expect([limiter.allow('a'), limiter.allow('a'), limiter.allow('a'), limiter.allow('b')]).toEqual([true, true, false, true]);
    t = 1001;
    expect(limiter.allow('a')).toBe(true);
  });
});

describe('address of the route recipient', () => {
  it('is checksummed before it reaches the bridge', async () => {
    build({ RELAYER_ENABLED: 'true' });
    await get('/v1/routes', 'POST', JSON.stringify({ recipient: (TEST_ADDRESSES[3] as Address).toLowerCase() }));
    expect(bed.evm.sent[0]?.args).toEqual([TEST_ADDRESSES[3]]);
  });
});
