// Devnet-only tooling (GPL-3.0-or-later).
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { HttpError } from '../../src/errors.js';
import { createApp, type ServerDeps } from '../../src/server.js';

const deps = {
  corsOrigins: ['http://localhost:8080'],
  xmr: {
    mine: vi.fn(async (n: number) => {
      if (n > 5) throw new HttpError(400, 'blocks must be at most 5');
      return 200;
    }),
    faucet: vi.fn(async (address: unknown) => {
      if (address !== 'good') throw new HttpError(400, 'invalid Monero address: x');
      return { txid: 'abc', amount: '1' };
    }),
    miner: { enabled: true, intervalMs: 5000, running: true, blocksMined: 0, lastMinedAt: null, lastError: null },
  },
  evmFaucet: { fund: vi.fn(async (a: unknown) => ({ address: String(a), eth: '1', tokens: {} })) },
  bootstrap: { trigger: vi.fn(() => true), status: { state: 'running', startedAt: null, log: [], result: null, error: null } },
  status: async () => ({ monero: { balance: (2n ** 60n).toString() } }),
} as unknown as ServerDeps;

let base = '';
const app = createApp(deps);
beforeAll(async () => {
  await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
});
afterAll(() => void app.close());

const post = (path: string, body: unknown, raw = false) =>
  fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: raw ? (body as string) : JSON.stringify(body),
  });

describe('HTTP API', () => {
  it('GET /status', async () => {
    const r = await fetch(`${base}/status`);
    expect(r.status).toBe(200);
    expect(((await r.json()) as { monero: { balance: string } }).monero.balance).toBe('1152921504606846976');
  });
  it('POST /mine defaults to one block and reports cap errors', async () => {
    expect(await (await post('/mine', {})).json()).toMatchObject({ height: 200 });
    expect(deps.xmr.mine).toHaveBeenLastCalledWith(1);
    expect((await post('/mine', { blocks: 6 })).status).toBe(400);
    expect((await post('/mine', { blocks: '2' })).status).toBe(400);
  });
  it('POST /faucet/xmr validates through the service', async () => {
    expect(await (await post('/faucet/xmr', { address: 'good', amount: '1' })).json()).toEqual({ txid: 'abc', amount: '1' });
    expect((await post('/faucet/xmr', { address: 'bad', amount: '1' })).status).toBe(400);
  });
  it('POST /faucet/evm', async () => {
    expect((await post('/faucet/evm', { address: '0xabc' })).status).toBe(200);
  });
  it('rejects malformed JSON, arrays and unknown routes', async () => {
    expect((await post('/mine', '{nope', true)).status).toBe(400);
    expect((await post('/mine', '[1]', true)).status).toBe(400);
    expect((await fetch(`${base}/nothing`)).status).toBe(404);
  });
  it('rejects oversized bodies', async () => {
    const r = await post('/mine', 'x'.repeat(20_000), true);
    expect(r.status).toBe(413);
  });
  it('CORS: allows the configured origin only', async () => {
    const ok = await fetch(`${base}/status`, { headers: { origin: 'http://localhost:8080' } });
    expect(ok.headers.get('access-control-allow-origin')).toBe('http://localhost:8080');
    const no = await fetch(`${base}/status`, { headers: { origin: 'http://evil.example' } });
    expect(no.headers.get('access-control-allow-origin')).toBeNull();
    const pre = await fetch(`${base}/faucet/evm`, { method: 'OPTIONS', headers: { origin: 'http://localhost:8080' } });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-methods')).toMatch(/POST/);
  });
  it('POST /bootstrap answers 202 or 409', async () => {
    expect((await post('/bootstrap', {})).status).toBe(202);
    (deps.bootstrap.trigger as ReturnType<typeof vi.fn>).mockReturnValueOnce(false);
    expect((await post('/bootstrap', {})).status).toBe(409);
  });
});
