// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Peer protocol over HTTP: `POST /peer/v1/<method>` with a signed and sealed envelope (crypto.ts).
 *
 * Server-side checks, in this order: well-formed, addressed to this signer, sender in the fixed peer
 * list, timestamp inside the 60 s window, signature by the sender, method known, sender in the
 * on-chain signer set (once the bridge is known; before that only the key ceremony is served), nonce
 * not used before, body decrypts. Nothing is discovered and nothing is accepted from an unknown key.
 */
import type { Address, Hex } from 'viem';
import type { PeerConfig } from '../config.js';
import type { Logger } from '../log.js';
import type { Store } from '../store/store.js';
import { errMsg, parseJson, toJson, type Clock } from '../util.js';
import { addressOfPublicKey, makeEnvelope, open, pairKey, PEER_WINDOW_MS, publicKeyOf, seal, verifyEnvelope, type Envelope } from './crypto.js';

export const PEER_PREFIX = '/peer/v1/';

/** The peer processed the request and declined, with a reason. Its answer is authenticated. */
export class PeerRefusal extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly data: unknown = null,
  ) {
    super(message);
    this.name = 'PeerRefusal';
  }
}

/** No authenticated answer (network, timeout, rejected envelope). The peer may or may not have acted. */
export class PeerUnreachable extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PeerUnreachable';
  }
}

export type PeerHandler = (body: unknown, from: Address) => Promise<unknown>;

export interface PeerClientOptions {
  key: Hex;
  address: Address;
  /** Every peer that can be called (the key ceremony calls all of them). */
  peers: PeerConfig[];
  /** The peers of the run phase: `peers` without the offline signers. Default: all. */
  runPeers?: PeerConfig[];
  timeoutMs: number;
  now: Clock;
  fetchImpl?: typeof fetch;
}

export class PeerClient {
  private readonly publicKeys = new Map<string, Hex>();
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly o: PeerClientOptions) {
    this.fetchImpl = o.fetchImpl ?? fetch;
  }

  /** The peers of the run phase. Signers without a machine are not among them. */
  get peers(): PeerConfig[] {
    return this.o.runPeers ?? this.o.peers;
  }

  private async publicKey(peer: PeerConfig): Promise<Hex> {
    const cached = this.publicKeys.get(peer.address);
    if (cached) return cached;
    const res = await this.fetchImpl(`${peer.url}${PEER_PREFIX}pubkey`, { signal: AbortSignal.timeout(this.o.timeoutMs) });
    const body = (await res.json()) as { publicKey?: unknown };
    const key = body.publicKey;
    // Self-certifying: the key is only used if it hashes to the configured address.
    if (typeof key !== 'string' || !/^0x04[0-9a-fA-F]{128}$/.test(key) || addressOfPublicKey(key as Hex) !== peer.address) {
      throw new Error('peer returned a public key that does not match its address');
    }
    this.publicKeys.set(peer.address, key as Hex);
    return key as Hex;
  }

  /** Calls `method` on a peer. Resolves with its result, or throws `PeerRefusal` / `PeerUnreachable`. */
  async call<T>(to: Address, method: string, body: unknown, timeoutMs = this.o.timeoutMs): Promise<T> {
    const peer = this.o.peers.find((p) => p.address === to);
    if (!peer) throw new PeerUnreachable(`${to} is not a configured peer`);
    const path = `${PEER_PREFIX}${method}`;
    let answer: { ok?: unknown; result?: unknown; code?: unknown; message?: unknown; data?: unknown };
    try {
      const publicKey = await this.publicKey(peer);
      const { envelope, key } = await makeEnvelope(this.o.key, this.o.address, to, publicKey, path, toJson(body), this.o.now());
      const res = await this.fetchImpl(`${peer.url}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(envelope),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const reply = (await res.json()) as { box?: unknown; error?: unknown };
      if (res.status !== 200 || typeof reply.box !== 'string') {
        throw new Error(`HTTP ${res.status}: ${typeof reply.error === 'string' ? reply.error : 'no sealed answer'}`);
      }
      answer = parseJson(open(key, 'res', path, envelope, reply.box)) as typeof answer;
    } catch (e) {
      throw new PeerUnreachable(`${method} to ${to}: ${errMsg(e)}`);
    }
    if (answer.ok === true) return answer.result as T;
    throw new PeerRefusal(typeof answer.code === 'string' ? answer.code : 'refused', typeof answer.message === 'string' ? answer.message : 'refused', answer.data ?? null);
  }
}

export interface PeerServerOptions {
  key: Hex;
  address: Address;
  peers: PeerConfig[];
  store: Store;
  now: Clock;
  log: Logger;
  /** Current on-chain signer set, or null while the bridge is not known. */
  onChainSigners: () => Address[] | null;
}

export class PeerServer {
  private readonly handlers = new Map<string, { handler: PeerHandler; beforeBridge: boolean }>();

  constructor(private readonly o: PeerServerOptions) {}

  /** `beforeBridge`: the method is served while the bridge address is not known (key ceremony only). */
  register(method: string, handler: PeerHandler, beforeBridge = false): void {
    this.handlers.set(method, { handler, beforeBridge });
  }

  publicKeyAnswer(): { address: Address; publicKey: Hex } {
    return { address: this.o.address, publicKey: publicKeyOf(this.o.key) };
  }

  private static isEnvelope(v: unknown): v is Envelope {
    const e = v as Partial<Envelope> | null;
    return (
      e !== null && typeof e === 'object' && e.v === 1 &&
      typeof e.from === 'string' && /^0x[0-9a-fA-F]{40}$/.test(e.from) &&
      typeof e.to === 'string' && /^0x[0-9a-fA-F]{40}$/.test(e.to) &&
      typeof e.ts === 'number' && Number.isSafeInteger(e.ts) &&
      typeof e.nonce === 'string' && /^[0-9a-f]{32}$/.test(e.nonce) &&
      typeof e.box === 'string' && typeof e.sig === 'string' && /^0x[0-9a-fA-F]{130}$/.test(e.sig)
    );
  }

  async handle(path: string, rawBody: string): Promise<{ status: number; body: string }> {
    const fail = (status: number, error: string) => ({ status, body: JSON.stringify({ error }) });
    let e: unknown;
    try {
      e = JSON.parse(rawBody);
    } catch {
      return fail(400, 'malformed request');
    }
    if (!PeerServer.isEnvelope(e)) return fail(400, 'malformed request');
    if (e.to.toLowerCase() !== this.o.address.toLowerCase()) return fail(403, 'not addressed to this signer');
    const peer = this.o.peers.find((p) => p.address.toLowerCase() === e.from.toLowerCase());
    if (!peer) return fail(403, 'unknown sender');
    const now = this.o.now();
    if (Math.abs(now - e.ts) > PEER_WINDOW_MS) return fail(401, 'timestamp outside the accepted window');
    const senderKey = await verifyEnvelope(path, e);
    if (!senderKey) return fail(401, 'bad signature');
    const method = path.startsWith(PEER_PREFIX) ? path.slice(PEER_PREFIX.length) : '';
    const entry = this.handlers.get(method);
    if (!entry) return fail(404, 'unknown method');
    const onChain = this.o.onChainSigners();
    if (onChain === null ? !entry.beforeBridge : !onChain.some((a) => a.toLowerCase() === peer.address.toLowerCase())) {
      return fail(403, onChain === null ? 'bridge not known yet' : 'sender is not in the on-chain signer set');
    }
    this.o.store.pruneNonces(now - 2 * PEER_WINDOW_MS);
    if (!this.o.store.useNonce(peer.address, e.nonce, e.ts)) return fail(409, 'nonce already used');

    const key = pairKey(this.o.key, senderKey);
    let body: unknown;
    try {
      body = parseJson(open(key, 'req', path, e, e.box));
    } catch {
      return fail(400, 'body cannot be opened');
    }
    let answer: unknown;
    try {
      answer = { ok: true, result: await entry.handler(body, peer.address) };
    } catch (err) {
      if (err instanceof PeerRefusal) {
        answer = { ok: false, code: err.code, message: err.message, data: err.data };
      } else {
        this.o.log.error('peer handler failed', { method, from: peer.address, err });
        answer = { ok: false, code: 'internal', message: 'internal error' };
      }
    }
    return { status: 200, body: JSON.stringify({ box: seal(key, 'res', path, e, toJson(answer)) }) };
  }
}
