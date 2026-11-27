// SPDX-License-Identifier: GPL-3.0-or-later
// Bridge v2 admin flow: the admin watcher (cancels what the operator did not approve, raises the alarm on
// a recovery rotation) and the `admin/sign` handler (Unpause and CancelRecovery on operator approval only).
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Address, Hex } from 'viem';
import { afterEach, describe, expect, it } from 'vitest';
import { App } from '../../src/app.js';
import { AdminWatcher, APPROVED_DIGEST, APPROVED_ID, signedUnpauseKey } from '../../src/audit/adminWatcher.js';
import { loadConfig } from '../../src/config.js';
import type { AdminAction } from '../../src/evm/bridge.js';
import type { BridgeMessage } from '../../src/evm/eip712.js';
import { createLogger } from '../../src/log.js';
import { PEER_PREFIX, PeerClient, type PeerRefusal } from '../../src/peer/transport.js';
import { FakeEvm, hex32, MockVault, refreshChain, TEST_ADDRESSES, TEST_KEYS, testBed, testEnv, VAULT_KEYS } from './helpers.js';

const apps: App[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.stop();
});

/** Signer 2 as a daemon in the run phase (never started: no network), and signer 1 as the asking peer. */
function scene(env: Record<string, string> = {}) {
  const clock = { t: 1_700_000_000_000 };
  const cfg = loadConfig(testEnv(1, { DATA_DIR: mkdtempSync(join(tmpdir(), 'sg-admin-')), ...env }));
  const app = new App(cfg, { now: () => clock.t, vault: new MockVault(), log: createLogger({ level: 'error', sink: () => undefined }) });
  apps.push(app);
  const evm = new FakeEvm(cfg.signerKey, () => clock.t);
  Object.assign(app.ctx, { phase: 'run', evm, keys: VAULT_KEYS, chain: { ...evm.chain }, bridgeStatic: evm.staticInfo });
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    if (path === `${PEER_PREFIX}pubkey`) return new Response(JSON.stringify(app.peerServer.publicKeyAnswer()));
    const out = await app.peerServer.handle(path, String(init?.body));
    return new Response(out.body, { status: out.status });
  }) as typeof fetch;
  const peer = new PeerClient({
    key: TEST_KEYS[0] as Hex, address: TEST_ADDRESSES[0] as Address, peers: [{ address: cfg.signerAddress, url: 'http://signer2.test' }],
    timeoutMs: 1000, now: () => clock.t, fetchImpl,
  });
  const deadline = BigInt(evm.chain.blockTime + 600);
  const unpause = (over: Partial<{ pauseCount: bigint; nonce: bigint; deadline: bigint }> = {}): BridgeMessage => ({ primaryType: 'Unpause', message: { pauseCount: 1n, nonce: 0n, deadline, epoch: 1n, ...over } });
  const ask = (kind: string, message: BridgeMessage, d = deadline) => peer.call<{ signature: Hex }>(cfg.signerAddress, 'admin/sign', { kind, deadline: d.toString(), digest: evm.digest(message) });
  const pause = () => {
    evm.chain.paused = true;
    evm.chain.pauseCount = 1n;
  };
  return { app, evm, peer, unpause, ask, pause, deadline, to: cfg.signerAddress, approve: (m: BridgeMessage) => app.ctx.store.setMeta(`${APPROVED_DIGEST}${evm.digest(m).toLowerCase()}`, 'now') };
}
const code = async (p: Promise<unknown>) => ((await p.catch((e: unknown) => e)) as PeerRefusal).code;

describe('admin signatures for a peer (admin/sign)', () => {
  it('Unpause is not signed while the bridge is not paused, whatever was approved', async () => {
    const s = scene({ AUTO_APPROVE_ADMIN: '1' });
    s.approve(s.unpause());
    expect(await code(s.ask('unpause', s.unpause()))).toBe('not-paused');
    expect(s.evm.signedMessages).toHaveLength(0);
  });

  it('Unpause is not signed without this operator\'s approval of exactly that digest; the request is noted', async () => {
    const s = scene();
    s.pause();
    expect(await code(s.ask('unpause', s.unpause()))).toBe('not-approved');
    expect(s.app.ctx.store.metaWithPrefix('admin_requested:')).toHaveLength(1);
    // Another pause count, nonce or deadline is another message.
    s.approve(s.unpause());
    expect(await code(s.ask('unpause', s.unpause({ pauseCount: 2n })))).toBe('digest');
    expect(await code(s.ask('unpause', s.unpause({ nonce: 1n })))).toBe('digest');
    expect(await code(s.ask('unpause', s.unpause({ deadline: s.deadline + 1n }), s.deadline + 1n))).toBe('not-approved');
    expect(s.evm.signedMessages).toHaveLength(0);
  });

  it('Unpause is signed after `admin approve <digest>`; the resulting proposal then counts as approved by this signer', async () => {
    const s = scene();
    s.pause();
    s.approve(s.unpause());
    const { signature } = await s.ask('unpause', s.unpause());
    expect(await s.evm.recover(s.unpause(), signature)).toBe(TEST_ADDRESSES[1]);
    expect(s.app.ctx.store.getMeta(signedUnpauseKey(1n, 1n))).not.toBeNull();
    // The approval does not carry over to the next pause.
    s.evm.chain.pauseCount = 2n;
    expect(await code(s.ask('unpause', s.unpause()))).toBe('digest');
  });

  it('only a short deadline is signed', async () => {
    const s = scene({ AUTO_APPROVE_ADMIN: '1', ADMIN_SIGNATURE_SECONDS: '600' });
    s.pause();
    const far = BigInt(s.evm.chain.blockTime + 601);
    expect(await code(s.ask('unpause', s.unpause({ deadline: far }), far))).toBe('deadline');
    const past = BigInt(s.evm.chain.blockTime);
    expect(await code(s.ask('unpause', s.unpause({ deadline: past }), past))).toBe('deadline');
    expect((await s.ask('unpause', s.unpause())).signature).toMatch(/^0x[0-9a-f]{130}$/);
  });

  it('CancelRecovery is signed for the pending recovery rotation on approval; nothing else is signed for a peer', async () => {
    const s = scene();
    const cancel: BridgeMessage = { primaryType: 'CancelRecovery', message: { id: 7n, nonce: 0n, deadline: s.deadline, epoch: 1n } };
    expect(await code(s.ask('cancel-recovery', cancel))).toBe('no-recovery');
    s.evm.chain.pendingRecoveryId = 7n;
    expect(await code(s.ask('cancel-recovery', cancel))).toBe('not-approved');
    s.approve(cancel);
    expect(await s.evm.recover(cancel, (await s.ask('cancel-recovery', cancel)).signature)).toBe(TEST_ADDRESSES[1]);
    expect(await code(s.ask('rotate-signers', cancel))).toBe('kind');
    expect(await code(s.ask('set-limits', cancel))).toBe('kind');
  });

  it('nothing is signed for a peer when this signer is not running or its signer set differs', async () => {
    const s = scene({ AUTO_APPROVE_ADMIN: '1' });
    s.pause();
    s.app.ctx.chain = { ...s.evm.chain, threshold: 3 };
    expect(await code(s.ask('unpause', s.unpause()))).toBe('not-ready');
  });

  it('a relayer gets the stored Mint signature of a deposit for one epoch and attempt, or nothing', async () => {
    const s = scene();
    s.app.ctx.store.putAttestation(hex32(7), 1n, 1, '0xsignature');
    expect(await s.peer.call(s.to, 'sigs/mint', { outPubKey: hex32(7), epoch: '1', attempt: 1 })).toEqual({ signature: '0xsignature' });
    expect(await s.peer.call(s.to, 'sigs/mint', { outPubKey: hex32(7), epoch: '1', attempt: 0 })).toEqual({ signature: null });
    expect(await code(s.peer.call(s.to, 'sigs/mint', { outPubKey: 'zz', epoch: '1', attempt: 0 }))).toBe('malformed');
  });
});

describe('admin watcher', () => {
  const action = (id: bigint, kind: AdminAction['kind'], executableAt: number, over: Partial<AdminAction> = {}): AdminAction => ({
    id, kind, executableAt, epoch: 1n, pauseCount: 1n, threshold: 2, signers: [], spendPub: `0x${'0'.repeat(64)}`, viewPriv: `0x${'0'.repeat(64)}`, ...over,
  });
  function watched(env: Record<string, string> = {}) {
    const bed = testBed({ env });
    const t0 = bed.evm.chain.blockTime;
    const propose = (id: bigint, kind: AdminAction['kind'], over: Partial<AdminAction> = {}) => {
      bed.evm.adminActions.set(id, action(id, kind, t0 + (kind === 'recovery-rotation' ? 1200 : 600), over));
      bed.evm.chain.nextAdminActionId = id + 1n;
    };
    const at = async (seconds: number) => {
      bed.evm.chain.blockTime = t0 + seconds;
      await refreshChain(bed);
      await new AdminWatcher(bed.ctx).run();
    };
    return { bed, propose, at, sent: () => bed.evm.sent.map((x) => `${x.fn}:${String(x.args[0])}`) };
  }

  it('cancels a proposal the operator has not approved once half of the delay has passed, not before', async () => {
    const w = watched();
    w.propose(1n, 'set-limits');
    await w.at(0);
    await w.at(299);
    expect(w.sent()).toEqual([]);
    expect(w.bed.ctx.admin.pending).toEqual([{ id: '1', kind: 'set-limits', executableAt: w.bed.evm.chain.blockTime - 299 + 600, approved: false, vetoAt: w.bed.evm.chain.blockTime - 299 + 300, stale: false }]);
    await w.at(300);
    expect(w.sent()).toEqual(['cancelAdmin:1']);
    expect(w.bed.logs.filter((l) => l.level === 'error' && String(l.msg).includes('not approved by this operator'))).toHaveLength(1);
    await w.at(400);
    expect(w.sent()).toEqual(['cancelAdmin:1']);
    expect(w.bed.ctx.admin.pending).toEqual([]);
    expect(w.bed.ctx.store.getMeta('admin_cursor')).toBe('2');
  });

  it('ADMIN_VETO_AFTER moves the moment of the veto', async () => {
    const w = watched({ ADMIN_VETO_AFTER: '0.25' });
    w.propose(1n, 'rotate-signers');
    await w.at(149);
    expect(w.sent()).toEqual([]);
    await w.at(150);
    expect(w.sent()).toEqual(['cancelAdmin:1']);
  });

  it('leaves a proposal alone that the operator approved, that this signer signed itself, or under AUTO_APPROVE_ADMIN', async () => {
    const w = watched();
    w.propose(1n, 'set-vault-keys');
    w.propose(2n, 'unpause', { pauseCount: 4n });
    w.propose(3n, 'unpause', { pauseCount: 5n });
    w.bed.ctx.store.setMeta(`${APPROVED_ID}1`, 'now');
    w.bed.ctx.store.setMeta(signedUnpauseKey(4n, 1n), 'digest');
    await w.at(599);
    expect(w.sent()).toEqual(['cancelAdmin:3']);
    expect(w.bed.ctx.admin.pending.map((p) => [p.id, p.approved])).toEqual([['1', true], ['2', true], ['3', false]]);

    const auto = watched({ AUTO_APPROVE_ADMIN: 'true' });
    auto.propose(1n, 'rotate-signers');
    await auto.at(599);
    expect(auto.sent()).toEqual([]);
  });

  it('a proposal of an earlier epoch can no longer execute and is ignored', async () => {
    const w = watched();
    w.propose(1n, 'set-limits', { epoch: 0n });
    await w.at(599);
    expect(w.sent()).toEqual([]);
    expect(w.bed.ctx.admin.pending).toMatchObject([{ id: '1', stale: true, vetoAt: null }]);
  });

  it('a recovery rotation the operator has not approved is an alarm on every pass and in the status; it is never cancelled by one signer', async () => {
    const w = watched();
    w.propose(1n, 'recovery-rotation', { signers: [TEST_ADDRESSES[3] as Address], threshold: 1 });
    await w.at(0);
    await w.at(700);
    await w.at(1100);
    expect(w.sent()).toEqual([]);
    expect(w.bed.logs.filter((l) => l.level === 'error' && String(l.msg).startsWith('RECOVERY ROTATION'))).toHaveLength(3);
    expect(w.bed.ctx.admin.recoveryAlert).toMatchObject({ id: '1', kind: 'recovery-rotation', approved: false });
    w.bed.ctx.store.setMeta(`${APPROVED_ID}1`, 'now');
    await w.at(1150);
    expect(w.bed.ctx.admin.recoveryAlert).toBeNull();
    expect(w.bed.logs.filter((l) => String(l.msg).startsWith('RECOVERY ROTATION'))).toHaveLength(3);
  });
});
