// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * The answers of the HTTP API (createApi(...).handle of src/api/server.ts) to a list of requests, in several
 * states of the signer.
 *
 * Writes signer-rs/src/tests/vectors/api-typescript.json for the Rust port (signer-rs).
 *   cd signer && npx vitest run --config test/golden/vitest.config.ts
 * The result is the same bytes every time: no clock, no randomness.
 */
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Address } from 'viem';
import { it } from 'vitest';
import { createApi } from '../../src/api/server.js';
import { SolvencyAuditor } from '../../src/audit/solvency.js';
import { recordObjections, recordPeer, type PendingAdmin } from '../../src/context.js';
import { DepositWatcher } from '../../src/deposits/watcher.js';
import { createLogger } from '../../src/log.js';
import { PeerServer } from '../../src/peer/transport.js';
import { Relayer } from '../../src/relayer/relayer.js';
import { hex32, output, TEST_ADDRESSES, testBed, xmrAddress, XMR, type TestBed } from '../unit/helpers.js';

const TX_KEY = 'e1'.repeat(32);
const TX_SET = 'd00d'.repeat(40);

interface Built {
  bed: TestBed;
  watcher: DepositWatcher;
  api: ReturnType<typeof createApi>;
  health: { ok: boolean };
}

function build(env: Record<string, string> = {}): Built {
  const bed = testBed({ env });
  const watcher = new DepositWatcher(bed.ctx);
  const health = { ok: true };
  const peerServer = new PeerServer({
    key: bed.ctx.cfg.signerKey, address: bed.ctx.cfg.signerAddress, peers: bed.ctx.cfg.peers, store: bed.ctx.store, now: bed.ctx.now,
    log: createLogger({ level: 'error', sink: () => undefined }), onChainSigners: () => bed.ctx.chain?.signers ?? null,
  });
  const api = createApi({ ctx: bed.ctx, peerServer, relayer: new Relayer(bed.ctx), watcher, healthy: () => health.ok });
  return { bed, watcher, api, health };
}

async function populate(b: Built): Promise<void> {
  const { bed, watcher } = b;
  const { store } = bed.ctx;
  bed.vault.outputs = [
    output(1, { blockHeight: 80 }),
    output(2, { blockHeight: 95 }),
    output(3, { blockHeight: 80, unlockTime: 99n }),
    output(4, { blockHeight: 80, minor: 0, spent: true }),
    output(5, { blockHeight: 80 }),
    output(6, { blockHeight: 80, amount: 3n * XMR }),
  ];
  for (const o of bed.vault.outputs) bed.vault.confirm(o);
  bed.vault.pool = [{ txid: hex32(0x99), major: 0, minor: 1, amount: XMR }, { txid: hex32(0x98), major: 0, minor: 2, amount: 5n }];
  bed.vault.balance = { balance: 9n * XMR, unlocked: 9n * XMR, importNeeded: false };
  await watcher.scan();
  await watcher.scan();
  store.setDepositNote((store.liveDeposit(hex32(0x1005)) as { id: number }).id, 'parked: vetoed 3 times in epoch 1');
  store.setDepositState((store.liveDeposit(hex32(0x1006)) as { id: number }).id, 'minted', null);
  store.setMeta('covered_index', '20');
  store.setMeta('confirmed_next_route', '2');
  const requester = TEST_ADDRESSES[3] as string;
  store.insertWithdrawal({ id: 1n, requester, amount: XMR, xmrAddress: xmrAddress(1), blockNumber: 5n, requestedAt: 0n, decision: 'pay', reason: null });
  store.insertWithdrawal({ id: 2n, requester, amount: XMR, xmrAddress: xmrAddress(0, 'testnet'), blockNumber: 6n, requestedAt: 0n, decision: 'refund', reason: 'invalid Monero address: address is for testnet, expected mainnet' });
  store.insertWithdrawal({ id: 3n, requester, amount: XMR, xmrAddress: xmrAddress(2), blockNumber: 7n, requestedAt: 0n, decision: 'pay', reason: null });
  store.insertWithdrawal({ id: 4n, requester, amount: 2n * XMR, xmrAddress: xmrAddress(3), blockNumber: 8n, requestedAt: 0n, decision: 'pay', reason: null });
  store.setWithdrawalStatus(3n, 'paid', hex32(0x61));
  store.recordSet({
    setId: 'set-1', role: 'leader', leader: bed.ctx.cfg.signerAddress, slot: 1, state: 'signed', plan: { withdrawals: [{ id: '1', address: xmrAddress(1), amount: XMR.toString() }], selfPayments: [] },
    inputs: [{ pubkey: hex32(0x1001), keyImage: hex32(0x3001) }], extra: '01', fee: 12345n, txset: TX_SET, complete: true, txid: hex32(0x60), txidOwn: true, txKey: TX_KEY, conflictTxid: null, note: null,
  }, XMR);
  store.recordSet({
    setId: 'set-2', role: 'cosigner', leader: TEST_ADDRESSES[1] as string, slot: 2, state: 'signing', plan: { withdrawals: [{ id: '4', address: xmrAddress(3), amount: (2n * XMR).toString() }], selfPayments: [] },
    inputs: [{ pubkey: hex32(0x1005), keyImage: hex32(0x3005) }], extra: '01', fee: 777n, txset: null, complete: false, txid: null, txidOwn: false, txKey: null, conflictTxid: null, note: null,
  }, 2n * XMR);
  store.putCeremony(0, 'MultisigxV2R1-ceremony-message');
  store.setMeta('admin_approved:0xabc', 'now');
  await new SolvencyAuditor(bed.ctx).audit();
  recordPeer(bed.ctx, TEST_ADDRESSES[1] as Address, 'failed', 'sigs/mint: timeout');
  recordPeer(bed.ctx, TEST_ADDRESSES[2] as Address, 'refused', 'no');
  recordObjections(bed.ctx, TEST_ADDRESSES[1] as Address, ['7']);
  const plain: PendingAdmin = { id: '3', kind: 'set-limits', executableAt: 1_700_000_600, approved: false, vetoAt: 1_700_000_300, stale: false };
  const recovery: PendingAdmin = { id: '4', kind: 'recovery-rotation', executableAt: 1_700_001_200, approved: false, vetoAt: null, stale: false };
  bed.ctx.admin = { pending: [plain, recovery], recoveryAlert: recovery };
}

function halt(b: Built): void {
  b.bed.ctx.phase = 'halted';
  b.bed.ctx.haltReason = 'conservation ledger mismatch';
  b.bed.ctx.solvencyAlarm = true;
  b.bed.ctx.importNeeded = true;
  b.health.ok = false;
}

function setup(b: Built): void {
  b.bed.ctx.phase = 'setup';
  b.bed.ctx.keys = null;
  b.bed.ctx.evm = null;
  b.bed.ctx.chain = null;
}

const deep = `{"txid":"zz","x":${'['.repeat(300)}${']'.repeat(300)}}`;
const REQUESTS: [string, string, string][] = [
  ['GET', '/health', ''],
  ['GET', '/v1/status', ''],
  ['GET', '/v1/status?x=1', ''],
  ['GET', '/v1/reserves', ''],
  ['GET', '/v1/deposits?route=0', ''],
  ['GET', '/v1/deposits?route=1', ''],
  ['GET', '/v1/deposits?route=2', ''],
  ['GET', '/v1/deposits?a=b&route=1&route=2', ''],
  ['GET', '/v1/deposits?route=%31', ''],
  ['GET', '/v1/deposits?route=x', ''],
  ['GET', '/v1/deposits?route=', ''],
  ['GET', '/v1/deposits?route=4294967295', ''],
  ['GET', '/v1/deposits?route=4294967296', ''],
  ['GET', '/v1/deposits?route=12345678901', ''],
  ['GET', '/v1/deposits', ''],
  ['GET', '/v1/routes/0', ''],
  ['GET', '/v1/routes/1', ''],
  ['GET', '/v1/routes/2', ''],
  ['GET', '/v1/routes/30', ''],
  ['GET', '/v1/routes/9999999999', ''],
  ['GET', '/v1/routes/12345678901', ''],
  ['GET', '/v1/routes/1/', ''],
  ['GET', '/v1/routes/', ''],
  ['GET', '/v1/withdrawals/1', ''],
  ['GET', '/v1/withdrawals/2', ''],
  ['GET', '/v1/withdrawals/3', ''],
  ['GET', '/v1/withdrawals/4', ''],
  ['GET', '/v1/withdrawals/9', ''],
  ['GET', '/v1/withdrawals/999999999999999', ''],
  ['GET', '/v1/withdrawals/1000000000000000', ''],
  ['GET', '/v1/withdrawals/abc', ''],
  ['GET', '/v1/signed/routes/1', ''],
  ['GET', '/v1/signed/routes/7', ''],
  ['GET', '/v1/signed/routes/4294967296', ''],
  ['GET', '/v1/signed/reserves', ''],
  ['GET', '/peer/v1/pubkey', ''],
  ['GET', '/peer/v1/echo', ''],
  ['GET', '/v1/nothing', ''],
  ['GET', '/', ''],
  ['GET', '/v1/../health', ''],
  ['GET', '//other.host/health', ''],
  ['GET', '/HEALTH', ''],
  ['GET', '/health/', ''],
  ['GET', '/health#x', ''],
  ['GET', '/v1/%73tatus', ''],
  ['POST', '/v1/status', '{}'],
  ['DELETE', '/v1/status', ''],
  ['HEAD', '/health', ''],
  ['PUT', '/peer/v1/echo', ''],
  ['POST', '/peer/v1/echo', '{"v":1}'],
  ['POST', '/peer/v1/echo', 'garbage'],
  ['POST', '/peer/v1/pubkey', ''],
  ['POST', '/v1/routes', `{"recipient":"${TEST_ADDRESSES[3] as string}"}`],
  ['POST', '/v1/routes', `{"recipient":"${(TEST_ADDRESSES[3] as string).toLowerCase()}"}`],
  ['POST', '/v1/routes', `{"recipient":"${(TEST_ADDRESSES[3] as string).toUpperCase().replace('0X', '0x')}"}`],
  ['POST', '/v1/routes', '{"recipient":"0x1234"}'],
  ['POST', '/v1/routes', `{"recipient":"0x${'0'.repeat(40)}"}`],
  ['POST', '/v1/routes', `{"recipient":"${TEST_ADDRESSES[3] as string}","recipient":5}`],
  ['POST', '/v1/routes', `{"recipi\\u0065nt":"${TEST_ADDRESSES[2] as string}"}`],
  ['POST', '/v1/routes', '{"recipient":"\\ud800"}'],
  ['POST', '/v1/routes', '{}'],
  ['POST', '/v1/routes', 'x'],
  ['POST', '/v1/routes', '[]'],
  ['POST', '/v1/routes', 'null'],
  ['POST', '/v1/routes', '"text"'],
  ['POST', '/v1/routes', '5'],
  ['POST', '/v1/routes', ''],
  ['POST', '/v1/routes', '{"a":1,}'],
  ['POST', '/v1/routes', '{"a":01}'],
  ['POST', '/v1/routes', "{'a':1}"],
  ['POST', '/v1/routes', '{"a":"\t"}'],
  ['POST', '/v1/routes', '{"a":1} x'],
  ['POST', '/v1/routes', '﻿{}'],
  ['POST', '/v1/routes', ' \n\t{ "a" : [ 1 , -0.5e+3 , true , false , null , "\\"\\\\\\/\\b\\f\\n\\r\\t\\u00e9" , { } , [ ] ] } \r\n'],
  ['POST', '/v1/rescan', '{"txid":"zz"}'],
  ['POST', '/v1/rescan', deep],
  ['POST', '/v1/rescan', `{"txid":"${hex32(7)}","txid":5}`],
  ['POST', '/v1/rescan', `{"txid":5,"txid":"${hex32(7)}"}`],
  ['POST', '/v1/rescan', `{"txid":"0x${hex32(0xabc).toUpperCase()}"}`],
  ['POST', '/v1/rescan', `{"txid":"0X${hex32(8)}"}`],
  ['POST', '/v1/rescan', `{"txid":"${hex32(8)}\\n"}`],
  ['POST', '/v1/rescan', '[]'],
  ['POST', '/v1/rescan/', `{"txid":"${hex32(8)}"}`],
  ['PATCH', '/v1/routes', '{}'],
  ['GET', '/v1/status', ''],
];

async function record(b: Built): Promise<{ method: string; url: string; body: string; status: number; json: string }[]> {
  const out = [];
  for (const [method, url, body] of REQUESTS) {
    const reply = await b.api.handle(method, url, body, '10.0.0.1');
    await new Promise((r) => setTimeout(r, 2));
    out.push({ method, url, body, status: reply.status, json: JSON.stringify(reply.body) });
  }
  return out;
}

it('records the TypeScript API', async () => {
  const states: Record<string, unknown> = {};
  let b = build();
  states.fresh = await record(b);
  b = build();
  await populate(b);
  states.populated = await record(b);
  halt(b);
  states.halted = await record(b);
  b = build();
  setup(b);
  states.setup = await record(b);
  b = build({ RELAYER_ENABLED: 'true', ROUTE_RATE_LIMIT_PER_HOUR: '3', RESCAN_RATE_LIMIT_PER_HOUR: '2' });
  await populate(b);
  states.relayer = await record(b);
  writeFileSync(fileURLToPath(new URL('../../../signer-rs/src/tests/vectors/api-typescript.json', import.meta.url)), `${JSON.stringify({ comment: 'Answers of the TypeScript signer API (createApi(...).handle) for the states built in api.rs; json is JSON.stringify of the reply body.', states }, null, 1)}\n`);
});
