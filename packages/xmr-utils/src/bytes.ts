/** Bytes accepted by the public API: a Uint8Array, or a hex string with or without a `0x` prefix. */
export type BytesLike = Uint8Array | string;

/** Parse hex (optional `0x`, either case, even length) into bytes. Throws on anything else. */
export function fromHex(hex: string): Uint8Array {
  if (typeof hex !== 'string') throw new TypeError('hex must be a string');
  const h = hex.startsWith('0x') || hex.startsWith('0X') ? hex.slice(2) : hex;
  if (h.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(h)) throw new Error('invalid hex string');
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(2 * i, 2 * i + 2), 16);
  return out;
}

/** Lowercase hex without prefix. */
export function toHex(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s;
}

/** Normalise a BytesLike to a fresh Uint8Array of exactly `len` bytes. `what` names the field in errors. */
export function toBytes(input: BytesLike, len: number, what: string): Uint8Array {
  let b: Uint8Array;
  if (typeof input === 'string') {
    try {
      b = fromHex(input);
    } catch {
      throw new Error(`${what}: invalid hex string`);
    }
  } else if (input instanceof Uint8Array) {
    b = Uint8Array.from(input);
  } else {
    throw new TypeError(`${what}: expected Uint8Array or hex string`);
  }
  if (b.length !== len) throw new Error(`${what}: expected ${len} bytes, got ${b.length}`);
  return b;
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
