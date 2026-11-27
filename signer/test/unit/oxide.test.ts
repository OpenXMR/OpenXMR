// SPDX-License-Identifier: GPL-3.0-or-later
// The oxide backend's client side with a scripted vault daemon: what it sends, how it maps the daemon's
// answers and refusals, and that it does not take the daemon's word where it can check.
import { encodeAddress, fromHex, viewPubFromPriv } from '@xmrdex/xmr-utils';
import { describe, expect, it } from 'vitest';
import { FailClosed } from '../../src/util.js';
import { NotBroadcast } from '../../src/vault/backend.js';
import { OxideVault, VaultDaemonError, VaultTransportError } from '../../src/vault/oxide.js';
import { hex32, VAULT_KEYS } from './helpers.js';

const SIGNERS = ['0x1000000000000000000000000000000000000001', '0x2000000000000000000000000000000000000002', '0x3000000000000000000000000000000000000003'];
/** Test-only token. */
const TOKEN = 'test-only-vault-token-0123456789abcdef';

interface Sent {
  url: string;
  auth: string | null;
  body: Record<string, unknown>;
}

/** A vault backend for signer `self` whose daemon and node answer from `answers` (by URL path). */
function scripted(self: number, answers: Record<string, (body: Record<string, unknown>) => { status?: number; body: unknown } | Error>, n = 3, threshold = 2) {
  const sent: Sent[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const path = new URL(url).pathname;
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    sent.push({ url, auth: new Headers(init?.headers).get('authorization'), body });
    const answer = answers[path];
    if (!answer) return new Response('not found', { status: 404 });
    const r = answer(body);
    if (r instanceof Error) throw r;
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
  }) as typeof fetch;
  const signers = SIGNERS.slice(0, n);
  const vault = new OxideVault({
    vaultUrl: 'http://vault.test:7400', apiToken: TOKEN, daemonRpcUrl: 'http://monerod.test:18081', network: 'mainnet', threshold,
    signers, self: signers[self] as string, peers: signers.filter((_, i) => i !== self), ceremonyId: 'ceremony-1', timeoutMs: 1000, fetchImpl,
  });
  return { vault, sent };
}
const refused = (code: string, message = 'no', status = 422) => ({ status, body: { error: { code, message } } });
const keysAnswer = (over: Record<string, unknown> = {}) => ({ body: { address: VAULT_KEYS.address, spendPub: VAULT_KEYS.spendPub, viewPriv: VAULT_KEYS.viewPriv, threshold: 2, total: 3, index: 2, ...over } });

describe('oxide vault backend: client side', () => {
  it('sends the token with every request and numbers the signers by their place in the sorted set', async () => {
    const { vault, sent } = scripted(1, { '/v1/keyimages/import': () => ({ body: { completed: 1 } }), '/v1/transfer/share': () => ({ body: { share: 'ee' } }) });
    expect(vault.commitRound).toBe(true);
    expect(await vault.importSyncData({ [SIGNERS[0] as string]: 'aa', [(SIGNERS[2] as string).toUpperCase().replace('0X', '0x')]: 'bb' })).toBe(2);
    expect(sent.map((s) => s.body)).toEqual([{ from: 1, info: 'aa' }, { from: 3, info: 'bb' }]);
    expect(sent.every((s) => s.auth === `Bearer ${TOKEN}`)).toBe(true);
    expect(await vault.signTransfer('c0ffee', { [SIGNERS[0] as string]: 'a1', [SIGNERS[1] as string]: 'a2' })).toEqual({ txSet: 'c0ffee', share: 'ee', txids: [] });
    expect(sent[2]?.body).toEqual({ proposal: 'c0ffee', commitments: { '1': 'a1', '2': 'a2' } });
    // Data from an address outside the set never reaches the daemon.
    await expect(vault.importSyncData({ '0x9000000000000000000000000000000000000009': 'aa' })).rejects.toBeInstanceOf(FailClosed);
    await expect(vault.signTransfer('c0ffee', { '0x9000000000000000000000000000000000000009': 'aa' })).rejects.toBeInstanceOf(FailClosed);
    expect(sent).toHaveLength(3);
  });

  it('one signer\'s refused key-image shares do not stop the import of the others; too few accepted is the daemon\'s refusal', async () => {
    const answers = { '/v1/keyimages/import': (b: Record<string, unknown>) => (b.from === 2 ? refused('keyimage-proof', 'a key-image share of participant 2 does not verify') : { body: { completed: 3 } }) };
    // 2-of-3: the shares of one other signer are enough.
    const a = scripted(0, answers);
    expect(await a.vault.importSyncData({ [SIGNERS[1] as string]: 'aa', [SIGNERS[2] as string]: 'bb' })).toBe(3);
    expect(a.sent.map((s) => s.body.from)).toEqual([2, 3]);
    await expect(a.vault.importSyncData({ [SIGNERS[1] as string]: 'aa' })).rejects.toMatchObject({ code: 'keyimage-proof' });
    // A daemon that does not answer is not a refusal: the outcome is unknown and the call fails.
    const b = scripted(0, { '/v1/keyimages/import': () => new Error('down') });
    await expect(b.vault.importSyncData({ [SIGNERS[1] as string]: 'aa', [SIGNERS[2] as string]: 'bb' })).rejects.toBeInstanceOf(VaultTransportError);
  });

  it('refuses an inconsistent signer set at construction', () => {
    const make = (over: Record<string, unknown>) =>
      new OxideVault({ vaultUrl: 'http://v', apiToken: TOKEN, daemonRpcUrl: 'http://d', network: 'mainnet', threshold: 2, signers: SIGNERS, self: SIGNERS[0] as string, peers: SIGNERS.slice(1), ceremonyId: 'c', timeoutMs: 1, ...over });
    expect(() => make({ self: '0x9000000000000000000000000000000000000009' })).toThrow(FailClosed);
    expect(() => make({ peers: [SIGNERS[1]] })).toThrow(FailClosed);
    expect(() => make({ threshold: 4 })).toThrow(FailClosed);
    expect(() => make({ threshold: 0 })).toThrow(FailClosed);
  });

  it('maps a daemon refusal to its code, and a broken answer or no answer to a transport error', async () => {
    const { vault } = scripted(0, {
      '/v1/transfer/commit': () => refused('reserved-input', 'input x is reserved'),
      '/v1/transfer/describe': () => ({ body: 'not an object' }),
      '/v1/height': () => new Error('connection refused'),
    });
    const e = await vault.signCommit('c0ffee').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(VaultDaemonError);
    expect(e).toMatchObject({ code: 'reserved-input', status: 422, daemonMessage: 'input x is reserved' });
    await expect(vault.describeTransfer('c0ffee')).rejects.toBeInstanceOf(VaultTransportError);
    await expect(vault.getHeight()).rejects.toBeInstanceOf(VaultTransportError);
    await expect(vault.exportSyncData()).rejects.toBeInstanceOf(VaultTransportError); // 404, not JSON
  });

  it('does not accept vault keys whose address does not belong to them, or a key share for another set', async () => {
    const good = scripted(1, { '/v1/keys': () => keysAnswer() });
    expect(await good.vault.getKeys()).toEqual(VAULT_KEYS);
    // The address everybody else derives from the two public values is the address the daemon reports.
    expect(encodeAddress({ network: 'mainnet', type: 'standard', spendPub: fromHex(VAULT_KEYS.spendPub), viewPub: viewPubFromPriv(VAULT_KEYS.viewPriv) })).toBe(VAULT_KEYS.address);
    for (const over of [{ spendPub: hex32(5) }, { viewPriv: hex32(9) }, { threshold: 3 }, { total: 5 }, { index: 1 }]) {
      await expect(scripted(1, { '/v1/keys': () => keysAnswer(over) }).vault.getKeys()).rejects.toBeInstanceOf(FailClosed);
    }
    const stagenet = encodeAddress({ network: 'stagenet', type: 'standard', spendPub: fromHex(VAULT_KEYS.spendPub), viewPub: viewPubFromPriv(VAULT_KEYS.viewPriv) });
    await expect(scripted(1, { '/v1/keys': () => keysAnswer({ address: stagenet }) }).vault.getKeys()).rejects.toBeInstanceOf(FailClosed);
  });

  it('key ceremony, three signers: each stage sends the peers\' messages under their participant numbers', async () => {
    const { vault, sent } = scripted(1, {
      '/v1/keygen/start': () => ({ body: { message: 'c1' } }),
      '/v1/keygen/shares': () => ({ body: { shares: { '1': 'f1', '3': 'f3' } } }),
      '/v1/keygen/finish': () => ({ body: { digest: 'dd'.repeat(32) } }),
      '/v1/keygen/confirm': () => keysAnswer(),
    });
    expect(await vault.ceremonyStep(0, [])).toBe('c1');
    expect(sent[0]?.body).toEqual({ threshold: 2, total: 3, index: 2, ceremonyId: 'ceremony-1' });
    // Peers in configuration order are signers 1 and 3.
    expect(JSON.parse(await vault.ceremonyStep(1, ['a1', 'a3']))).toEqual({ '1': 'f1', '3': 'f3' });
    expect(sent[1]?.body).toEqual({ commitments: { '1': 'a1', '3': 'a3' } });
    // Stage 2: from each peer's map, the entry made for this signer (participant 2).
    expect(await vault.ceremonyStep(2, ['{"2":"b1","3":"x"}', '{"1":"y","2":"b3"}'])).toBe('dd'.repeat(32));
    expect(sent[2]?.body).toEqual({ shares: { '1': 'b1', '3': 'b3' } });
    expect(await vault.ceremonyStep(3, ['dd'.repeat(32), 'dd'.repeat(32)])).toBe('confirmed');
    expect(sent[3]?.body).toEqual({ digests: ['dd'.repeat(32), 'dd'.repeat(32)] });
    // A peer that sent nothing for this signer, a missing message, an unknown stage.
    await expect(vault.ceremonyStep(2, ['{"3":"x"}', '{"2":"b3"}'])).rejects.toBeInstanceOf(FailClosed);
    await expect(vault.ceremonyStep(2, ['not json', '{"2":"b3"}'])).rejects.toBeInstanceOf(FailClosed);
    await expect(vault.ceremonyStep(1, ['a1'])).rejects.toBeInstanceOf(FailClosed);
    await expect(vault.ceremonyStep(4, ['x', 'y'])).rejects.toBeInstanceOf(FailClosed);
    expect(sent).toHaveLength(4);
  });

  it('key ceremony: a daemon that lost the ceremony, a refused message and a digest mismatch stop it for good', async () => {
    for (const code of ['ceremony-state', 'ceremony', 'ceremony-digest']) {
      const { vault } = scripted(0, { '/v1/keygen/shares': () => refused(code), '/v1/keygen/confirm': () => refused(code) });
      await expect(vault.ceremonyStep(1, ['a', 'b'])).rejects.toBeInstanceOf(FailClosed);
      await expect(vault.ceremonyStep(3, ['a', 'b'])).rejects.toBeInstanceOf(FailClosed);
    }
    // Anything else (the daemon is down, ...) is not final: the caller may try the step again.
    const { vault } = scripted(0, { '/v1/keygen/start': () => new Error('down') });
    await expect(vault.ceremonyStep(0, [])).rejects.toBeInstanceOf(VaultTransportError);
  });

  it('key ceremony, one signer: a single local step', async () => {
    const { vault, sent } = scripted(0, { '/v1/keygen/single': () => keysAnswer({ threshold: 1, total: 1, index: 1 }), '/v1/status': () => ({ body: { state: 'ready', network: 'mainnet', threshold: 1, total: 1 } }) }, 1, 1);
    expect(await vault.ceremonyStep(0, [])).toBe('single');
    expect(sent[0]?.url).toBe('http://vault.test:7400/v1/keygen/single');
    await expect(vault.ceremonyStep(1, [])).rejects.toBeInstanceOf(FailClosed);
    expect(await vault.keyState()).toEqual({ started: true, ready: true, threshold: 1, total: 1 });
  });

  it('a completed transaction the node refused is NotBroadcast with its id; a refused completion is the daemon\'s refusal', async () => {
    const txid = hex32(0x99);
    const a = scripted(0, { '/v1/transfer/complete': () => ({ body: { txid, tx: 'ab', keyImages: [], published: false, publishError: 'node down' } }) });
    const e = await a.vault.submitTransfer('c0ffee', { [SIGNERS[0] as string]: 'a1' }, {}).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(NotBroadcast);
    expect((e as NotBroadcast).txid).toBe(txid);
    const b = scripted(0, { '/v1/transfer/complete': () => refused('share', 'bad share'), '/v1/transfer/publish': () => ({ body: { txid } }) });
    await expect(b.vault.submitTransfer('c0ffee', { [SIGNERS[0] as string]: 'a1', [SIGNERS[1] as string]: 'a2' }, { [SIGNERS[1] as string]: 'ee' })).rejects.toMatchObject({ code: 'share' });
    expect(b.sent[0]?.body).toEqual({ proposal: 'c0ffee', commitments: { '1': 'a1', '2': 'a2' }, shares: { '2': 'ee' } });
    // Without commitments: broadcast again what the daemon completed earlier.
    expect(await b.vault.submitTransfer('c0ffee', {}, {})).toEqual([txid]);
    expect(b.sent[1]).toMatchObject({ url: 'http://vault.test:7400/v1/transfer/publish', body: { proposal: 'c0ffee' } });
  });

  it('refuses a proposal answer of an unexpected shape and a subaddress index out of range', async () => {
    const description = { proposalId: hex32(1), amountIn: '10', amountOut: '9', fee: '1', changeAmount: '4', changeAddress: VAULT_KEYS.address, ringSize: 16, unlockTime: '0', extra: '01', recipients: [{ address: VAULT_KEYS.address, amount: '5' }], sources: [{ pubkey: hex32(2), amount: '10', keyImage: '' }] };
    const { vault } = scripted(0, { '/v1/transfer/propose': () => ({ body: { proposal: 'c0ffee', amountsByDest: ['5'], description } }), '/v1/transfer/describe': () => ({ body: { description } }) });
    // A proposal whose input has no key image is not something to sign.
    await expect(vault.proposeTransfer([{ address: VAULT_KEYS.address, amount: 6n }], [0])).rejects.toBeInstanceOf(FailClosed);
    const d = (await vault.describeTransfer('c0ffee'))[0];
    expect(d).toMatchObject({ amountIn: 10n, amountOut: 9n, fee: 1n, changeAmount: 4n, dummyOutputs: 0, ringSize: 16, unlockTime: 0n, paymentId: '0'.repeat(16) });
    expect(d).not.toHaveProperty('keyImages');
    await expect(vault.ensureSubaddresses(-1)).rejects.toBeInstanceOf(FailClosed);
    await expect(vault.ensureSubaddresses(2 ** 32)).rejects.toBeInstanceOf(FailClosed);
  });
});
