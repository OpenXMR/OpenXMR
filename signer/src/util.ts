// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Shared helpers: JSON that keeps 64-bit amounts exact, strict readers for untrusted JSON, a mutex.
 *
 * Monero amounts are unsigned 64-bit piconero. 2^53 piconero is about 9007 XMR, so a plain
 * `JSON.parse` silently rounds large balances. `parseJson` reads every integer that does not fit a
 * double from its source text into a `bigint`; `toJson` writes a `bigint` as a bare JSON number.
 */
import { createHash } from 'node:crypto';

/** Thrown when an answer in a money path is not exactly what was expected. Nothing is signed after it. */
export class FailClosed extends Error {
  constructor(
    message: string,
    readonly detail: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'FailClosed';
  }
}

type Reviver = (key: string, value: unknown, context?: { source?: string }) => unknown;
const parseWith = JSON.parse as (text: string, reviver: Reviver) => unknown;
const rawJSON = (JSON as unknown as { rawJSON(text: string): unknown }).rawJSON;

export const U64_MAX = (1n << 64n) - 1n;

export function parseJson(text: string): unknown {
  return parseWith(text, (_key, value, context) =>
    typeof value === 'number' && !Number.isSafeInteger(value) && /^-?\d+$/.test(context?.source ?? '')
      ? BigInt(context?.source ?? '')
      : value,
  );
}

export function toJson(value: unknown, indent?: number): string {
  return JSON.stringify(value, (_key, v: unknown) => (typeof v === 'bigint' ? rawJSON(v.toString()) : v), indent);
}

export type Json = Record<string, unknown>;

export function asObject(v: unknown, what: string): Json {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new FailClosed(`${what}: expected an object`);
  return v as Json;
}

export function asString(v: unknown, what: string): string {
  if (typeof v !== 'string') throw new FailClosed(`${what}: expected a string`);
  return v;
}

export function asBool(v: unknown, what: string): boolean {
  if (typeof v !== 'boolean') throw new FailClosed(`${what}: expected a boolean`);
  return v;
}

/** A non-negative integer that fits a double exactly (heights, indices, counts). */
export function asInt(v: unknown, what: string): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) {
    throw new FailClosed(`${what}: expected a non-negative integer`);
  }
  return v;
}

/** An unsigned 64-bit amount; accepts a safe integer or a bigint, never a string or a fraction. */
export function asAmount(v: unknown, what: string): bigint {
  let n: bigint;
  if (typeof v === 'bigint') n = v;
  else if (typeof v === 'number' && Number.isSafeInteger(v)) n = BigInt(v);
  else throw new FailClosed(`${what}: expected an integer amount`);
  if (n < 0n || n > U64_MAX) throw new FailClosed(`${what}: amount out of the unsigned 64-bit range`);
  return n;
}

export function asArray(v: unknown, what: string): unknown[] {
  if (!Array.isArray(v)) throw new FailClosed(`${what}: expected an array`);
  return v;
}

/** Monero omits empty lists: `undefined` reads as an empty array. */
export function optArray(v: unknown, what: string): unknown[] {
  return v === undefined ? [] : asArray(v, what);
}

/** Lower-case hex without `0x`, optionally of an exact byte length. */
export function asHex(v: unknown, what: string, bytes?: number): string {
  const s = asString(v, what);
  if (!/^[0-9a-fA-F]*$/.test(s) || s.length % 2 !== 0 || (bytes !== undefined && s.length !== bytes * 2)) {
    throw new FailClosed(`${what}: expected ${bytes === undefined ? '' : `${bytes}-byte `}hex`);
  }
  return s.toLowerCase();
}

/** Decimal string -> bigint for values that crossed a JSON or SQL boundary as text. */
export function decToBig(v: unknown, what: string): bigint {
  if (typeof v !== 'string' || !/^\d{1,78}$/.test(v)) throw new FailClosed(`${what}: expected a decimal string`);
  return BigInt(v);
}

export const sum = (list: readonly bigint[]): bigint => list.reduce((a, b) => a + b, 0n);

export const sha256Hex = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');

export const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Serialises asynchronous sections: `run` calls execute one after another, in call order. */
export class Mutex {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn);
    this.tail = result.catch(() => undefined);
    return result;
  }
}

/** Wall clock in milliseconds; replaced by a fake in unit tests. */
export type Clock = () => number;
export const systemClock: Clock = () => Date.now();
