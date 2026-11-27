/**
 * Monero base58: the input is split into 8-byte blocks, each encoded independently to 11
 * characters (big-endian, left-padded with '1'). A final partial block of k bytes encodes to
 * ENCODED_BLOCK_SIZES[k] characters. Matches src/common/base58.cpp in the Monero source.
 */
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const FULL_BLOCK = 8;
const FULL_ENCODED = 11;
const ENCODED_BLOCK_SIZES = [0, 2, 3, 5, 6, 7, 9, 10, 11];

const INDEX = new Map<string, number>([...ALPHABET].map((c, i) => [c, i]));

function encodeBlock(block: Uint8Array): string {
  let n = 0n;
  for (const b of block) n = (n << 8n) | BigInt(b);
  const size = ENCODED_BLOCK_SIZES[block.length]!;
  const chars = new Array<string>(size).fill('1');
  for (let i = size - 1; i >= 0 && n > 0n; i--) {
    chars[i] = ALPHABET[Number(n % 58n)]!;
    n /= 58n;
  }
  return chars.join('');
}

export function base58Encode(data: Uint8Array): string {
  let out = '';
  const full = Math.floor(data.length / FULL_BLOCK);
  for (let i = 0; i < full; i++) out += encodeBlock(data.subarray(i * FULL_BLOCK, (i + 1) * FULL_BLOCK));
  const rest = data.length % FULL_BLOCK;
  if (rest > 0) out += encodeBlock(data.subarray(full * FULL_BLOCK));
  return out;
}

function decodeBlock(chars: string, out: Uint8Array, offset: number): void {
  const size = ENCODED_BLOCK_SIZES.indexOf(chars.length);
  if (size < 1) throw new Error('base58: invalid block length');
  let n = 0n;
  for (const c of chars) {
    const d = INDEX.get(c);
    if (d === undefined) throw new Error('base58: invalid character');
    n = n * 58n + BigInt(d);
  }
  if (n >= 1n << BigInt(8 * size)) throw new Error('base58: block value overflows');
  for (let i = size - 1; i >= 0; i--) {
    out[offset + i] = Number(n & 0xffn);
    n >>= 8n;
  }
}

export function base58Decode(text: string): Uint8Array {
  if (typeof text !== 'string') throw new TypeError('base58: expected a string');
  const fullBlocks = Math.floor(text.length / FULL_ENCODED);
  const rest = text.length % FULL_ENCODED;
  const restSize = ENCODED_BLOCK_SIZES.indexOf(rest);
  if (restSize < 0) throw new Error('base58: invalid length');
  const out = new Uint8Array(fullBlocks * FULL_BLOCK + restSize);
  for (let i = 0; i < fullBlocks; i++) {
    decodeBlock(text.slice(i * FULL_ENCODED, (i + 1) * FULL_ENCODED), out, i * FULL_BLOCK);
  }
  if (rest > 0) decodeBlock(text.slice(fullBlocks * FULL_ENCODED), out, fullBlocks * FULL_BLOCK);
  return out;
}
