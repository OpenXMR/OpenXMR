// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * JSON-RPC transport for `monero-wallet-rpc` and `monerod`.
 *
 * - Integers are sent as JSON numbers, never as strings (v0.18.5.4 already rejects strings for 32-bit
 *   fields, v0.19 for all). A `bigint` is written as a bare number after an unsigned 64-bit range check.
 * - Responses are parsed without precision loss (see `parseJson`).
 * - Any answer that is not a well-formed result is an error: callers never see a half-parsed value.
 */
import { asObject, parseJson, toJson, U64_MAX, type Json } from '../util.js';

/** The RPC answered with `{"error": {...}}`. */
export class MoneroRpcError extends Error {
  constructor(
    readonly who: string,
    readonly method: string,
    readonly code: number,
    readonly rpcMessage: string,
  ) {
    super(`${who} ${method}: RPC error ${code}: ${rpcMessage}`);
    this.name = 'MoneroRpcError';
  }
}

/** No usable answer: network failure, timeout, HTTP error or malformed body. The outcome is unknown. */
export class MoneroTransportError extends Error {
  constructor(who: string, method: string, why: string) {
    super(`${who} ${method}: ${why}`);
    this.name = 'MoneroTransportError';
  }
}

function checkRanges(value: unknown, path: string): void {
  if (typeof value === 'bigint') {
    if (value < 0n || value > U64_MAX) throw new RangeError(`${path}: integer outside the unsigned 64-bit range`);
  } else if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${path}: not a non-negative safe integer`);
  } else if (Array.isArray(value)) {
    value.forEach((v, i) => checkRanges(v, `${path}[${i}]`));
  } else if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) checkRanges(v, `${path}.${k}`);
  }
}

export type Fetch = typeof fetch;

export class JsonRpc {
  constructor(
    readonly name: string,
    private readonly url: string,
    private readonly timeoutMs: number,
    private readonly fetchImpl: Fetch = fetch,
  ) {}

  private async send(path: string, method: string, body: unknown): Promise<Json> {
    checkRanges(body, method);
    let text: string;
    try {
      const res = await this.fetchImpl(`${this.url}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: toJson(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
      text = await res.text();
    } catch (e) {
      throw new MoneroTransportError(this.name, method, e instanceof Error ? e.message : 'request failed');
    }
    try {
      return asObject(parseJson(text), 'response');
    } catch {
      throw new MoneroTransportError(this.name, method, 'response is not a JSON object');
    }
  }

  /** `POST /json_rpc`. Returns `result`; throws `MoneroRpcError` on an RPC error. */
  async call(method: string, params: Json = {}): Promise<Json> {
    const body = await this.send('/json_rpc', method, { jsonrpc: '2.0', id: '0', method, params });
    if (body.error !== undefined) {
      const err = body.error as { code?: unknown; message?: unknown } | null;
      throw new MoneroRpcError(this.name, method, typeof err?.code === 'number' ? err.code : 0, typeof err?.message === 'string' ? err.message : 'unknown error');
    }
    if (body.result === null || typeof body.result !== 'object' || Array.isArray(body.result)) {
      throw new MoneroTransportError(this.name, method, 'response has no result object');
    }
    return body.result as Json;
  }

  /** Daemon endpoints outside JSON-RPC, such as `/get_transactions`. `status` must be "OK". */
  async post(path: string, body: Json): Promise<Json> {
    const out = await this.send(path, path, body);
    if (out.status !== 'OK') throw new MoneroTransportError(this.name, path, `status ${typeof out.status === 'string' ? out.status : 'missing'}`);
    return out;
  }
}
