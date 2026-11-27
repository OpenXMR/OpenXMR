// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Signed answers: what a signer says about a route or about its reserves, in a form that anybody can
 * check without reaching that signer. A signer without a public port (README.md, "Two machines") is
 * asked by a peer over the peer protocol, and the peer hands the answer on unchanged.
 *
 *   payload    JSON text: {"v":1,"chainId":..,"bridge":"0x..","kind":"route"|"reserves","issuedAt":<unix s>,"body":{..}}
 *   signature  EIP-191 personal signature by the signer key over  "xmrdex-signed-answer v1\n" + payload
 *
 * The text that is signed starts with a prefix no other message of this system starts with: bridge
 * messages are EIP-712 typed data (another signature scheme prefix altogether) and peer envelopes start
 * with "xmrdex-peer v1". A signed answer is therefore never valid as anything else.
 *
 * A reader accepts an answer only when the signature recovers to a member of the bridge's signer set,
 * chain and bridge are its own, and `issuedAt` is recent (SIGNED_MAX_AGE_SECONDS). A relay can withhold
 * an answer or serve an old one inside that window; it cannot make one.
 */
import { recoverMessageAddress, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { running, type Ctx } from '../context.js';
import { PeerRefusal, type PeerServer } from '../peer/transport.js';
import { asInt, asObject, asString, errMsg } from '../util.js';

export const SIGNED_PREFIX = 'xmrdex-signed-answer v1\n';
/** Readers reject an answer older than this. */
export const SIGNED_MAX_AGE_SECONDS = 120;
/** How long a relayed answer is served from memory before the peer is asked again. */
const RELAY_CACHE_MS = 3_000;
const RELAY_TIMEOUT_MS = 4_000;

export type AnswerKind = 'route' | 'reserves';
export interface SignedAnswer {
  signer: Address;
  payload: string;
  signature: Hex;
}
export interface AnswerPayload {
  v: 1;
  chainId: number;
  bridge: Address;
  kind: AnswerKind;
  /** Unix seconds on the signer's clock. */
  issuedAt: number;
  body: Record<string, unknown>;
}

export async function signAnswer(key: Hex, payload: AnswerPayload): Promise<SignedAnswer> {
  const account = privateKeyToAccount(key);
  const text = JSON.stringify(payload);
  return { signer: account.address, payload: text, signature: await account.signMessage({ message: SIGNED_PREFIX + text }) };
}

/** The address that signed `answer`, or null when the signature is not by `answer.signer`. */
export async function answerSigner(answer: SignedAnswer): Promise<Address | null> {
  try {
    const recovered = await recoverMessageAddress({ message: SIGNED_PREFIX + answer.payload, signature: answer.signature });
    return recovered.toLowerCase() === answer.signer.toLowerCase() ? recovered : null;
  } catch {
    return null;
  }
}

/** What this signer says about route `index`: the same facts as `GET /v1/routes/:index`. */
export function routeBody(ctx: Ctx, index: number): { route: number; registered: boolean; covered: boolean; ready: boolean } {
  const covered = Number(ctx.store.getMeta('covered_index') ?? '0');
  const registered = index >= 1 && index < Number(ctx.store.getMeta('confirmed_next_route') ?? '0');
  return { route: index, registered, covered: index <= covered, ready: running(ctx) !== null && registered && index >= 1 && index <= covered };
}

export class SignedAnswers {
  private readonly cache = new Map<string, { at: number; answer: Promise<SignedAnswer | null> }>();

  constructor(
    private readonly ctx: Ctx,
    private readonly ledger: () => { verifiedIn: string; signedOut: string; available: string },
  ) {}

  /** Serves this signer's own answers to its peers. Only once the bridge is known, and only to on-chain signers. */
  register(server: PeerServer): void {
    server.register('public/answer', async (body) => {
      const b = asObject(body, 'request');
      const kind = asString(b.kind, 'kind');
      if (kind !== 'route' && kind !== 'reserves') throw new PeerRefusal('malformed', 'kind must be "route" or "reserves"');
      const own = await this.own(kind, kind === 'route' ? asInt(b.route, 'route') : 0);
      if (own === null) throw new PeerRefusal('not-ready', 'this signer has no such answer yet');
      return own;
    });
  }

  /** This signer's own answer, signed now. Null while it has nothing to say (bridge unknown, no audit yet). */
  async own(kind: AnswerKind, route: number): Promise<SignedAnswer | null> {
    const { ctx } = this;
    if (!ctx.evm) return null;
    let body: Record<string, unknown>;
    if (kind === 'route') {
      if (route > 0xffff_ffff) return null;
      body = routeBody(ctx, route);
    } else {
      if (!ctx.reserves) return null;
      const { outputs: _outputs, ...summary } = ctx.reserves;
      body = { ...summary, ledger: this.ledger() };
    }
    return signAnswer(ctx.cfg.signerKey, { v: 1, chainId: ctx.evm.chainId, bridge: ctx.evm.bridge, kind, issuedAt: Math.floor(ctx.now() / 1000), body });
  }

  /**
   * This signer's answer and the answers of its peers, each signed by its author. A peer's answer is
   * handed on only when its signature is by that peer; it is asked for at most once per RELAY_CACHE_MS.
   */
  async all(kind: AnswerKind, route: number): Promise<SignedAnswer[]> {
    const own = await this.own(kind, route);
    // A route the bridge does not have cannot be ready anywhere: no peer is asked about it, so that a
    // stranger cannot make this signer send a request to its peers for every number it names.
    if (kind === 'route' && (this.ctx.chain === null || route < 1 || route >= this.ctx.chain.nextRouteIndex)) return own === null ? [] : [own];
    const relayed = await Promise.all(this.ctx.peers.peers.map((p) => this.relayed(p.address, kind, route)));
    return [own, ...relayed].filter((a): a is SignedAnswer => a !== null);
  }

  private relayed(peer: Address, kind: AnswerKind, route: number): Promise<SignedAnswer | null> {
    const { ctx } = this;
    const key = `${peer}|${kind}|${route}`;
    const now = ctx.now();
    const hit = this.cache.get(key);
    if (hit && now - hit.at < RELAY_CACHE_MS) return hit.answer;
    const answer = (async (): Promise<SignedAnswer | null> => {
      try {
        const res = await ctx.peers.call<Partial<SignedAnswer>>(peer, 'public/answer', kind === 'route' ? { kind, route } : { kind }, Math.min(ctx.cfg.peerTimeoutMs, RELAY_TIMEOUT_MS));
        if (typeof res.payload !== 'string' || res.payload.length > 4096 || typeof res.signature !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(res.signature)) return null;
        const candidate: SignedAnswer = { signer: peer, payload: res.payload, signature: res.signature as Hex };
        return (await answerSigner(candidate)) === null ? null : candidate;
      } catch (e) {
        ctx.log.debug('a peer gave no signed answer', { peer, kind, err: errMsg(e) });
        return null;
      }
    })();
    this.cache.set(key, { at: now, answer });
    if (this.cache.size > 2_000) for (const [k, v] of this.cache) if (now - v.at >= RELAY_CACHE_MS) this.cache.delete(k);
    return answer;
  }
}
