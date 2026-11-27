// Devnet-only tooling (GPL-3.0-or-later). Never part of the product; refuses to run outside the devnet.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { BootstrapRunner } from './bootstrap.js';
import { HttpError } from './errors.js';
import type { EvmFaucet } from './evm.js';
import { toJsonStrings } from './json.js';
import type { MinerState } from './xmr-service.js';

const MAX_BODY_BYTES = 16 * 1024;

/** What the HTTP layer needs; real implementations are wired in main.ts, fakes in tests. */
export interface ServerDeps {
  corsOrigins: string[];
  xmr: {
    mine(blocks: number): Promise<number>;
    faucet(address: unknown, amount: unknown): Promise<{ txid: string; amount: string }>;
    miner: MinerState;
  };
  evmFaucet: Pick<EvmFaucet, 'fund'>;
  bootstrap: Pick<BootstrapRunner, 'trigger' | 'status'>;
  status(): Promise<Record<string, unknown>>;
  /** Devnet helpers used by the end-to-end tests (EVM clock, fresh receiving address). */
  tools?: {
    warp(seconds: number): Promise<{ blockNumber: string; timestamp: string }>;
    freshAddress(): Promise<{ address: string; index: number }>;
    received(index: number): Promise<{ balance: bigint; unlocked: bigint }>;
  };
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'request body too large');
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'body is not valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new HttpError(400, 'body must be a JSON object');
  return parsed as Record<string, unknown>;
}

export function createApp(deps: ServerDeps): Server {
  const send = (res: ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(toJsonStrings(body));
  };

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    const key = `${req.method} ${path}`;
    switch (key) {
      case 'GET /status':
        return send(res, 200, await deps.status());
      case 'POST /mine': {
        const body = await readJson(req);
        const blocks = body.blocks === undefined ? 1 : body.blocks;
        if (typeof blocks !== 'number') throw new HttpError(400, 'blocks must be a number');
        return send(res, 200, { height: await deps.xmr.mine(blocks), mined: blocks });
      }
      case 'POST /faucet/xmr': {
        const body = await readJson(req);
        return send(res, 200, await deps.xmr.faucet(body.address, body.amount));
      }
      case 'POST /faucet/evm': {
        const body = await readJson(req);
        return send(res, 200, await deps.evmFaucet.fund(body.address));
      }
      case 'POST /bootstrap':
        if (!deps.bootstrap.trigger()) return send(res, 409, { ...deps.bootstrap.status, error: 'bootstrap is already running' });
        return send(res, 202, deps.bootstrap.status);
      case 'POST /warp': {
        if (!deps.tools) throw new HttpError(404, 'not found');
        const body = await readJson(req);
        const seconds = body.seconds;
        if (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds < 1 || seconds > 30 * 86400) {
          throw new HttpError(400, 'seconds must be an integer between 1 and 2592000');
        }
        return send(res, 200, await deps.tools.warp(seconds));
      }
      case 'POST /address/fresh':
        if (!deps.tools) throw new HttpError(404, 'not found');
        return send(res, 200, await deps.tools.freshAddress());
      case 'GET /address/received': {
        if (!deps.tools) throw new HttpError(404, 'not found');
        const index = Number(new URL(req.url ?? '/', 'http://localhost').searchParams.get('index'));
        if (!Number.isInteger(index) || index < 1) throw new HttpError(400, 'index must be an integer >= 1');
        return send(res, 200, await deps.tools.received(index));
      }
      case 'GET /bootstrap':
        return send(res, 200, deps.bootstrap.status);
      default:
        throw new HttpError(404, 'not found');
    }
  }

  return createServer((req, res) => {
    const origin = req.headers.origin;
    if (origin && deps.corsOrigins.includes(origin)) {
      res.setHeader('access-control-allow-origin', origin);
      res.setHeader('vary', 'origin');
      res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
      res.setHeader('access-control-allow-headers', 'content-type');
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204).end();
      return;
    }
    route(req, res).catch((e: unknown) => {
      if (e instanceof HttpError) return send(res, e.status, { error: e.message });
      send(res, 500, { error: e instanceof Error ? e.message : 'internal error' });
    });
  });
}
