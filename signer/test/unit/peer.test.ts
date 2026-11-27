// SPDX-License-Identifier: GPL-3.0-or-later
// SG-10: peer protocol - signed and sealed requests, replay protection, fixed peer list, on-chain signer set.
import type { Address, Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import type { PeerConfig } from '../../src/config.js';
import { createLogger } from '../../src/log.js';
import { makeEnvelope, PEER_WINDOW_MS, publicKeyOf, type Envelope } from '../../src/peer/crypto.js';
import { PEER_PREFIX, PeerClient, PeerRefusal, PeerServer, PeerUnreachable } from '../../src/peer/transport.js';
import { Store } from '../../src/store/store.js';
import { TEST_ADDRESSES, TEST_KEYS } from './helpers.js';

const [A, B, C, OUTSIDER] = TEST_ADDRESSES as [Address, Address, Address, Address];
const [KEY_A, KEY_B, , KEY_OUTSIDER] = TEST_KEYS as [Hex, Hex, Hex, Hex];
const URL_B = 'http://b.test';
const SECRET_MARK = 'multisig-blob-4d6f6e65726f';

interface Net {
  server: PeerServer;
  client: PeerClient;
  clock: { t: number };
  onChain: { signers: Address[] | null };
  wire: { path: string; body: string; reply: string }[];
  received: unknown[];
}

/** Signer B as server; a client for `from` (default: signer A) whose requests reach B in memory. */
function net(fromKey: Hex = KEY_A, from: Address = A, tamper?: (e: Envelope) => Envelope): Net {
  const clock = { t: 1_700_000_000_000 };
  const onChain: { signers: Address[] | null } = { signers: [A, B, C] };
  const received: unknown[] = [];
  const wire: Net['wire'] = [];
  const server = new PeerServer({
    key: KEY_B, address: B, peers: [{ address: A, url: 'http://a.test' }, { address: C, url: 'http://c.test' }],
    store: new Store(':memory:'), now: () => clock.t, log: createLogger({ level: 'error', sink: () => undefined }), onChainSigners: () => onChain.signers,
  });
  server.register('echo', async (body, sender) => {
    received.push(body);
    return { got: body, sender };
  });
  server.register('refuse', async () => {
    throw new PeerRefusal('not-leader', 'the sender is not the leader', { slot: 5 });
  });
  server.register('crash', async () => {
    throw new Error(`internal detail ${KEY_B}`);
  });
  server.register('setup/info', async () => ({ info: 'ceremony' }), true);
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    if (path === `${PEER_PREFIX}pubkey`) return new Response(JSON.stringify(server.publicKeyAnswer()));
    let body = String(init?.body);
    if (tamper) body = JSON.stringify(tamper(JSON.parse(body) as Envelope));
    const out = await server.handle(path, body);
    wire.push({ path, body, reply: out.body });
    return new Response(out.body, { status: out.status });
  }) as typeof fetch;
  const peers: PeerConfig[] = [{ address: B, url: URL_B }];
  const client = new PeerClient({ key: fromKey, address: from, peers, timeoutMs: 1000, now: () => clock.t, fetchImpl });
  return { server, client, clock, onChain, wire, received };
}

const direct = async (n: Net, edit: (e: Envelope) => Envelope, method = 'echo', ts = n.clock.t): Promise<{ status: number; body: string }> => {
  const path = `${PEER_PREFIX}${method}`;
  const { envelope } = await makeEnvelope(KEY_A, A, B, publicKeyOf(KEY_B), path, JSON.stringify({ x: 1 }), ts);
  return n.server.handle(path, JSON.stringify(edit(envelope)));
};

describe('peer protocol', () => {
  it('delivers a request and its answer; bigints and nested data survive', async () => {
    const n = net();
    const res = await n.client.call<{ got: unknown; sender: string }>(B, 'echo', { blob: SECRET_MARK, amount: 2n ** 64n - 1n });
    expect(res).toEqual({ got: { blob: SECRET_MARK, amount: 2n ** 64n - 1n }, sender: A });
  });

  it('is encrypted end to end: neither request nor answer shows the payload on the wire', async () => {
    const n = net();
    await n.client.call(B, 'echo', { blob: SECRET_MARK });
    const seen = n.wire[0] as Net['wire'][number];
    expect(seen.body).not.toContain(SECRET_MARK);
    expect(seen.reply).not.toContain(SECRET_MARK);
    expect(JSON.parse(seen.body)).toMatchObject({ v: 1, from: A, to: B });
  });

  it('rejects a bad signature', async () => {
    const n = net();
    const flip = (sig: Hex): Hex => `${sig.slice(0, 20)}${sig[20] === 'a' ? 'b' : 'a'}${sig.slice(21)}` as Hex;
    expect(await direct(n, (e) => ({ ...e, sig: flip(e.sig) }))).toMatchObject({ status: 401 });
    // A valid signature by another key over the same envelope is not the sender's signature either.
    const other = await makeEnvelope(KEY_OUTSIDER, A, B, publicKeyOf(KEY_B), `${PEER_PREFIX}echo`, '{}', n.clock.t);
    expect(await n.server.handle(`${PEER_PREFIX}echo`, JSON.stringify(other.envelope))).toMatchObject({ status: 401 });
    expect(n.received).toHaveLength(0);
  });

  it('rejects a key that is not in the fixed peer list', async () => {
    const n = net(KEY_OUTSIDER, OUTSIDER);
    await expect(n.client.call(B, 'echo', {})).rejects.toBeInstanceOf(PeerUnreachable);
    expect(JSON.parse((n.wire[0] as Net['wire'][number]).reply)).toEqual({ error: 'unknown sender' });
    expect(n.received).toHaveLength(0);
  });

  it('rejects a request older (or newer) than 60 seconds', async () => {
    const n = net();
    expect(await direct(n, (e) => e, 'echo', n.clock.t - PEER_WINDOW_MS - 1)).toMatchObject({ status: 401 });
    expect(await direct(n, (e) => e, 'echo', n.clock.t + PEER_WINDOW_MS + 1)).toMatchObject({ status: 401 });
    expect(await direct(n, (e) => e, 'echo', n.clock.t - PEER_WINDOW_MS + 1000)).toMatchObject({ status: 200 });
  });

  it('rejects a reused nonce (replay of a captured request)', async () => {
    const n = net();
    await n.client.call(B, 'echo', { n: 1 });
    const captured = n.wire[0] as Net['wire'][number];
    expect(await n.server.handle(captured.path, captured.body)).toMatchObject({ status: 409 });
    expect(n.received).toHaveLength(1);
  });

  it('serves nothing to a key outside the on-chain signer set, and only the ceremony before the bridge is known', async () => {
    const n = net();
    n.onChain.signers = [B, C];
    await expect(n.client.call(B, 'echo', {})).rejects.toBeInstanceOf(PeerUnreachable);
    await expect(n.client.call(B, 'setup/info', {})).rejects.toBeInstanceOf(PeerUnreachable);
    expect(JSON.parse((n.wire[0] as Net['wire'][number]).reply)).toEqual({ error: 'sender is not in the on-chain signer set' });
    n.onChain.signers = null;
    await expect(n.client.call(B, 'echo', {})).rejects.toBeInstanceOf(PeerUnreachable);
    expect(await n.client.call(B, 'setup/info', {})).toEqual({ info: 'ceremony' });
    expect(n.received).toHaveLength(0);
  });

  it('rejects a tampered body, a request for another signer, and a moved method', async () => {
    const n = net();
    const swap = (box: string) => `${box.slice(0, 60)}${box[60] === '0' ? '1' : '0'}${box.slice(61)}`;
    expect(await direct(n, (e) => ({ ...e, box: swap(e.box) }))).toMatchObject({ status: 401 });
    expect(await direct(n, (e) => ({ ...e, to: C }))).toMatchObject({ status: 403 });
    // Signed for "echo", delivered to "refuse": the path is part of the signature.
    const { envelope } = await makeEnvelope(KEY_A, A, B, publicKeyOf(KEY_B), `${PEER_PREFIX}echo`, '{}', n.clock.t);
    expect(await n.server.handle(`${PEER_PREFIX}refuse`, JSON.stringify(envelope))).toMatchObject({ status: 401 });
    expect(await n.server.handle(`${PEER_PREFIX}echo`, 'not json')).toMatchObject({ status: 400 });
    expect(n.received).toHaveLength(0);
  });

  it('a refusal reaches the caller as PeerRefusal with code and data; a crash leaks nothing', async () => {
    const n = net();
    await expect(n.client.call(B, 'refuse', {})).rejects.toMatchObject({ name: 'PeerRefusal', code: 'not-leader', data: { slot: 5 } });
    const crash = await n.client.call(B, 'crash', {}).catch((e: unknown) => e);
    expect(crash).toMatchObject({ name: 'PeerRefusal', code: 'internal', message: 'internal error' });
    expect(n.wire.map((w) => w.reply).join()).not.toContain(KEY_B.slice(2));
  });

  it('an answer that was not sealed by the peer for this request is not accepted', async () => {
    const n = net(KEY_A, A);
    const first = n.client.call(B, 'echo', { n: 1 });
    await first;
    // Replay the first answer for a second request.
    const replayed = (n.wire[0] as Net['wire'][number]).reply;
    const fetchImpl = (async (url: string | URL | Request) =>
      new URL(String(url)).pathname === `${PEER_PREFIX}pubkey` ? new Response(JSON.stringify(n.server.publicKeyAnswer())) : new Response(replayed)) as typeof fetch;
    const client = new PeerClient({ key: KEY_A, address: A, peers: [{ address: B, url: URL_B }], timeoutMs: 1000, now: () => n.clock.t, fetchImpl });
    await expect(client.call(B, 'echo', { n: 2 })).rejects.toBeInstanceOf(PeerUnreachable);
  });

  it('a peer whose public key does not match its configured address is not talked to', async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ address: B, publicKey: publicKeyOf(KEY_OUTSIDER) }))) as typeof fetch;
    const client = new PeerClient({ key: KEY_A, address: A, peers: [{ address: B, url: URL_B }], timeoutMs: 1000, now: () => 0, fetchImpl });
    await expect(client.call(B, 'echo', { secret: SECRET_MARK })).rejects.toThrow(/does not match/);
    await expect(client.call(C, 'echo', {})).rejects.toBeInstanceOf(PeerUnreachable);
  });
});
