// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * HTTP server: the public read API (`/v1/...`, `/health`) and the peer protocol endpoint (`/peer/v1/...`).
 *
 * The public API answers from the local store and from snapshots kept in memory. A request never
 * reaches the wallet RPC, never triggers a signature and never returns a secret (the vault's private
 * view key is public by design and is part of `/v1/status`). Shapes: README.md, "Public API".
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { getAddress, isAddress } from 'viem';
import { running, type Ctx } from '../context.js';
import { configuredSigners, type Config } from '../config.js';
import { confirmationsOf, PARKED } from '../deposits/rules.js';
import type { DepositWatcher } from '../deposits/watcher.js';
import { PEER_PREFIX, type PeerServer } from '../peer/transport.js';
import type { Relayer } from '../relayer/relayer.js';
import { errMsg } from '../util.js';
import { SignedAnswers } from './signed.js';
import { leaderOf, slotOf } from '../withdrawals/leader.js';

export const VERSION = '0.1.0';
const PUBLIC_BODY_LIMIT = 16 * 1024;
const PEER_BODY_LIMIT = 64 * 1024 * 1024;

/** Sliding-window limiter keyed by client address. */
export class RateLimiter {
  private readonly hits = new Map<string, number[]>();
  constructor(private readonly limit: number, private readonly windowMs: number, private readonly now: () => number) {}

  allow(key: string): boolean {
    const t = this.now();
    const recent = (this.hits.get(key) ?? []).filter((x) => t - x < this.windowMs);
    if (recent.length >= this.limit) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(t);
    this.hits.set(key, recent);
    if (this.hits.size > 10_000) for (const [k, v] of this.hits) if (v.every((x) => t - x >= this.windowMs)) this.hits.delete(k);
    return true;
  }
}

export interface ApiDeps {
  ctx: Ctx;
  peerServer: PeerServer;
  relayer: Relayer;
  watcher: DepositWatcher;
  /** Liveness of the background tasks. */
  healthy: () => boolean;
  /** Signed answers of this signer and its peers; created here when the caller has none. */
  signed?: SignedAnswers;
}

/** The confirmation rule as the public API states it (README.md, "Deposit confirmations"). */
export const depositLanes = (cfg: Config): { fast: { confirmations: number }; slow: { confirmations: number }; largeAmount: string; windowBlocks: number } => ({
  fast: { confirmations: cfg.depositConfirmations },
  slow: { confirmations: cfg.depositConfirmationsLarge },
  largeAmount: cfg.depositLargeAmount.toString(),
  windowBlocks: cfg.depositWindowBlocks,
});

/** The conservation ledger's totals as the public API states them. */
export const ledgerView = (store: Ctx['store']): { verifiedIn: string; signedOut: string; available: string } => {
  const t = store.ledgerTotals();
  return { verifiedIn: t.verifiedIn.toString(), signedOut: t.signedOut.toString(), available: (t.verifiedIn - t.signedOut).toString() };
};

type Reply = { status: number; body: unknown };
const ok = (body: unknown): Reply => ({ status: 200, body });
const fail = (status: number, error: string): Reply => ({ status, body: { error } });
const hex0x = (bare: string): string => `0x${bare}`;

async function readBody(req: IncomingMessage, limit: number): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) return null;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createApi(deps: ApiDeps): { server: Server; handle: (method: string, url: string, body: string, client: string) => Promise<Reply> } {
  const { ctx, relayer, watcher } = deps;
  const { cfg, store } = ctx;
  const routeLimit = new RateLimiter(cfg.routeRateLimitPerHour, 3_600_000, ctx.now);
  const rescanLimit = new RateLimiter(cfg.rescanRateLimitPerHour, 3_600_000, ctx.now);
  const rescanGlobal = new RateLimiter(cfg.rescanRateLimitPerHour * 4, 3_600_000, ctx.now);
  const signed = deps.signed ?? new SignedAnswers(ctx, () => ledgerView(store));

  const status = (): unknown => {
    const r = running(ctx);
    const chain = ctx.chain;
    const sets = store.setsInState('signing', 'signed', 'confirmed', 'conflicted');
    return {
      signer: cfg.signerAddress,
      version: VERSION,
      phase: ctx.phase,
      haltReason: ctx.haltReason,
      epoch: chain ? Number(chain.epoch) : 0,
      moneroHeight: ctx.heights?.wallet ?? 0,
      evmBlock: chain ? Number(chain.block) : 0,
      synced: r !== null && ctx.heights?.synced === true,
      threshold: cfg.threshold,
      signers: configuredSigners(cfg),
      // Signers of the set without a machine (a recovery key on paper): they never answer.
      offlineSigners: cfg.offlineSigners,
      vault: ctx.keys ? { address: ctx.keys.address, spendPub: hex0x(ctx.keys.spendPub), viewPriv: hex0x(ctx.keys.viewPriv), network: cfg.network } : null,
      bridge: ctx.evm && chain ? { address: ctx.evm.bridge, chainId: ctx.evm.chainId, paused: chain.paused, signerSetMatches: r !== null } : null,
      monero: { walletHeight: ctx.heights?.wallet ?? null, daemonHeight: ctx.heights?.daemon ?? null, importNeeded: ctx.importNeeded },
      leader: r ? { slot: slotOf(ctx.now(), cfg.slotSeconds), address: leaderOf(r.active, slotOf(ctx.now(), cfg.slotSeconds)) } : null,
      relayer: cfg.relayer,
      depositConfirmations: cfg.depositConfirmations,
      depositLanes: depositLanes(cfg),
      payoutSets: Object.fromEntries(['signing', 'signed', 'confirmed', 'conflicted'].map((s) => [s, sets.filter((x) => x.state === s).length])),
      signingFailures: Object.fromEntries([...ctx.failures].map(([peer, f]) => [peer, f])),
      solvencyAlarm: ctx.solvencyAlarm,
      // This signer's own books: XMR it verified entering the vault and XMR it signed out. It signs no payout beyond `available`.
      ledger: ledgerView(store),
      // Deposits this signer holds as valid but no longer signs in this epoch (vetoed MAX_MINT_ATTEMPTS times).
      parkedDeposits: store.depositsWithNote(PARKED).map((d) => ({ outPubKey: d.outPubkey, txid: d.txid, route: d.minor, amount: d.amount.toString(), note: d.note })),
      // Pending admin actions of the bridge. `recoveryAlert` is set while a recovery rotation is pending that
      // this signer's operator has not approved: operators must act (RUNBOOK.md).
      admin: ctx.admin,
    };
  };

  const routeStatus = (index: number): unknown => {
    const covered = Number(store.getMeta('covered_index') ?? '0');
    const registered = index >= 1 && index < Number(store.getMeta('confirmed_next_route') ?? '0');
    return { route: index, registered, covered: index <= covered, ready: running(ctx) !== null && registered && index >= 1 && index <= covered };
  };

  const deposits = (route: number): unknown => {
    const height = ctx.heights?.daemon ?? 0;
    return {
      route,
      // The fast lane's figure; each deposit carries its own `requiredConfirmations` and `lane`.
      requiredConfirmations: cfg.depositConfirmations,
      lanes: depositLanes(cfg),
      // The newest 200 of a route; a route with more is not something a wallet page needs in full.
      deposits: store.depositsByRoute(route).slice(-200).map((d) => {
        const att = d.state === 'attested' || d.state === 'minted' ? store.latestAttestation(d.outPubkey) : null;
        return {
          outPubKey: d.outPubkey,
          txid: d.txid,
          amount: d.amount.toString(),
          blockHeight: d.blockHeight,
          confirmations: confirmationsOf(height, d.blockHeight),
          // Null until this signer has decided the lane (its first scan after the deposit was recorded).
          lane: d.requiredConfirmations === null ? null : d.requiredConfirmations > cfg.depositConfirmations ? 'slow' : 'fast',
          requiredConfirmations: d.requiredConfirmations,
          windowAmount: d.windowAmount === null ? null : d.windowAmount.toString(),
          state: d.state,
          ...(d.reason !== null ? { reason: d.reason } : {}),
          ...(d.note !== null ? { note: d.note } : {}),
          ...(att ? { epoch: Number(att.epoch), signer: cfg.signerAddress, signature: att.signature } : {}),
        };
      }),
      // Transfers seen in the transaction pool: not yet in a block, so no output key is known.
      pending: ctx.pool.filter((p) => p.major === 0 && p.minor === route).map((p) => ({ txid: p.txid, amount: p.amount.toString(), confirmations: 0, state: 'seen' })),
    };
  };

  const withdrawal = (id: bigint): unknown => {
    const w = store.withdrawal(id);
    if (!w) return { id: Number(id), status: 'unknown' };
    const set = store.boundSet(id);
    return {
      id: Number(id),
      status: w.chainStatus,
      requester: w.requester,
      amount: w.amount.toString(),
      xmrAddress: w.xmrAddress,
      decision: w.decision,
      ...(w.reason !== null ? { reason: w.reason } : {}),
      ...(w.xmrTxid !== null ? { xmrTxid: w.xmrTxid } : {}),
      ...(set ? { payout: { state: set.state, ...(set.txid !== null ? { txid: set.txid } : {}), fee: set.fee.toString() } } : {}),
    };
  };

  async function handle(method: string, url: string, body: string, client: string): Promise<Reply> {
    const u = new URL(url, 'http://signer');
    const path = u.pathname;
    if (path.startsWith(PEER_PREFIX)) {
      if (method === 'GET' && path === `${PEER_PREFIX}pubkey`) return ok(deps.peerServer.publicKeyAnswer());
      if (method !== 'POST') return fail(405, 'method not allowed');
      const out = await deps.peerServer.handle(path, body);
      return { status: out.status, body: JSON.parse(out.body) as unknown };
    }
    if (method === 'GET') {
      if (path === '/health') return deps.healthy() ? ok({ ok: true, phase: ctx.phase }) : { status: 503, body: { ok: false, phase: ctx.phase, reason: ctx.haltReason ?? 'a background task is not running' } };
      if (path === '/v1/status') return ok(status());
      if (path === '/v1/reserves') return ctx.reserves ? ok({ ...ctx.reserves, ledger: ledgerView(store) }) : fail(503, 'reserves are not available yet');
      if (path === '/v1/deposits') {
        const route = u.searchParams.get('route') ?? '';
        if (!/^\d{1,10}$/.test(route) || Number(route) > 0xffff_ffff) return fail(400, 'route must be a subaddress index');
        return ok(deposits(Number(route)));
      }
      // Signed by each signer itself, this one's peers included: readers count signers, not reachable URLs.
      const signedRoute = /^\/v1\/signed\/routes\/(\d{1,10})$/.exec(path);
      if (signedRoute) return ok({ route: Number(signedRoute[1]), answers: await signed.all('route', Number(signedRoute[1])) });
      if (path === '/v1/signed/reserves') {
        const answers = await signed.all('reserves', 0);
        return answers.length > 0 ? ok({ answers }) : fail(503, 'reserves are not available yet');
      }
      const routeMatch = /^\/v1\/routes\/(\d{1,10})$/.exec(path);
      if (routeMatch) return ok(routeStatus(Number(routeMatch[1])));
      const wMatch = /^\/v1\/withdrawals\/(\d{1,15})$/.exec(path);
      if (wMatch) return ok(withdrawal(BigInt(wMatch[1] as string)));
      return fail(404, 'not found');
    }
    if (method === 'POST' && (path === '/v1/routes' || path === '/v1/rescan')) {
      let json: { recipient?: unknown; txid?: unknown };
      try {
        json = JSON.parse(body) as typeof json;
        if (json === null || typeof json !== 'object') throw new Error('not an object');
      } catch {
        return fail(400, 'body must be a JSON object');
      }
      if (path === '/v1/routes') {
        if (!cfg.relayer) return fail(503, 'this signer does not relay');
        if (typeof json.recipient !== 'string' || !isAddress(json.recipient, { strict: false }) || /^0x0{40}$/.test(json.recipient)) return fail(400, 'recipient must be a non-zero EVM address');
        if (!routeLimit.allow(client)) return fail(429, 'rate limit reached');
        try {
          const out = await relayer.registerRoute(getAddress(json.recipient));
          return ok({ txHash: out.txHash, index: out.index });
        } catch (e) {
          ctx.log.warn('route registration failed', { err: errMsg(e) });
          return fail(503, 'route registration is not available right now');
        }
      }
      if (typeof json.txid !== 'string' || !/^(0x)?[0-9a-fA-F]{64}$/.test(json.txid)) return fail(400, 'txid must be 32 bytes of hex');
      if (running(ctx) === null) return fail(503, 'not running');
      if (!rescanLimit.allow(client) || !rescanGlobal.allow('all')) return fail(429, 'rate limit reached');
      const txid = json.txid.replace(/^0x/, '').toLowerCase();
      void watcher.rescan(txid).catch((e: unknown) => ctx.log.warn('rescan failed', { txid, err: errMsg(e) }));
      return ok({ accepted: true });
    }
    return fail(405, 'method not allowed');
  }

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const send = (reply: Reply) => {
      res.writeHead(reply.status, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': 'content-type',
      });
      res.end(req.method === 'OPTIONS' ? '' : JSON.stringify(reply.body));
    };
    void (async () => {
      try {
        const method = req.method ?? 'GET';
        const url = req.url ?? '/';
        if (method === 'OPTIONS') return send({ status: 204, body: null });
        const peer = url.startsWith(PEER_PREFIX);
        const body = method === 'POST' ? await readBody(req, peer ? PEER_BODY_LIMIT : PUBLIC_BODY_LIMIT) : '';
        if (body === null) return send(fail(413, 'body too large'));
        send(await handle(method, url, body, req.socket.remoteAddress ?? 'unknown'));
      } catch (e) {
        ctx.log.error('request failed', { err: errMsg(e) });
        send(fail(500, 'internal error'));
      }
    })();
  });
  server.requestTimeout = 120_000;
  return { server, handle };
}
