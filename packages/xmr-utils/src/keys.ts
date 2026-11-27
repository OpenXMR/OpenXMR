import { ed25519 } from '@noble/curves/ed25519.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { type BytesLike, toBytes } from './bytes.js';

const Point = ed25519.Point;
/** Order of the ed25519 prime-order subgroup (l). */
export const GROUP_ORDER: bigint = Point.CURVE().n;

export function bytesToBigIntLE(b: Uint8Array): bigint {
  let n = 0n;
  for (let i = b.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(b[i]!);
  return n;
}

export function bigIntToBytesLE(n: bigint, len: number): Uint8Array {
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return out;
}

/** Monero's Hs: Keccak-256 (original Keccak) of the data, read as a little-endian integer, reduced mod l. */
export function hashToScalar(data: Uint8Array): bigint {
  return bytesToBigIntLE(keccak_256(data)) % GROUP_ORDER;
}

/** Parse and validate a private scalar: 32 bytes, 0 < s < l (little-endian). */
export function parseScalar(input: BytesLike, what: string): bigint {
  const s = bytesToBigIntLE(toBytes(input, 32, what));
  if (s === 0n || s >= GROUP_ORDER) throw new Error(`${what}: not a canonical non-zero scalar below the group order`);
  return s;
}

type EdPoint = ReturnType<typeof Point.fromBytes>;

/**
 * Parse a public key: 32 bytes, canonical encoding, on the curve, in the prime-order subgroup,
 * not the identity. (Every key a real Monero wallet produces satisfies this.)
 */
export function parsePoint(input: BytesLike, what: string): EdPoint {
  const bytes = toBytes(input, 32, what);
  let p: EdPoint;
  try {
    p = Point.fromBytes(bytes, false);
  } catch {
    throw new Error(`${what}: not a canonical point on the ed25519 curve`);
  }
  if (p.is0() || !p.isTorsionFree()) throw new Error(`${what}: not a point of the prime-order subgroup`);
  return p;
}

/** Public key (32 bytes) for a private key: `priv * G`. */
export function viewPubFromPriv(viewPriv: BytesLike): Uint8Array {
  return Point.BASE.multiply(parseScalar(viewPriv, 'viewPriv')).toBytes();
}
