import { describe, expect, it } from 'vitest';
import { base58Decode, base58Encode } from '../src/index.js';

describe('monero base58', () => {
  it('encodes 8 bytes to 11 characters and partial blocks to the standard sizes', () => {
    const sizes = [0, 2, 3, 5, 6, 7, 9, 10, 11];
    for (let len = 0; len <= 20; len++) {
      const enc = base58Encode(new Uint8Array(len).fill(0xff));
      expect(enc.length).toBe(Math.floor(len / 8) * 11 + sizes[len % 8]!);
    }
  });
  it('known values', () => {
    expect(base58Encode(new Uint8Array([0]))).toBe('11');
    expect(base58Encode(new Uint8Array(8))).toBe('11111111111');
    expect(base58Decode('jpXCZedGfVQ')).toEqual(new Uint8Array(8).fill(0xff));
  });
  it('round-trips', () => {
    for (let len = 0; len < 40; len++) {
      const b = Uint8Array.from({ length: len }, (_, i) => (i * 37 + len) & 0xff);
      expect(base58Decode(base58Encode(b))).toEqual(b);
    }
  });
  it('rejects invalid characters', () => {
    expect(() => base58Decode('0' + '1'.repeat(10))).toThrow(/character/);
    expect(() => base58Decode('O' + '1'.repeat(10))).toThrow(/character/);
    expect(() => base58Decode('1'.repeat(10) + ' ')).toThrow(/character/);
  });
  it('rejects invalid block lengths', () => {
    for (const n of [1, 4, 8, 12, 15, 19]) expect(() => base58Decode('1'.repeat(n))).toThrow(/length/);
  });
  it('rejects overflowing blocks', () => {
    expect(() => base58Decode('zzzzzzzzzzz')).toThrow(/overflow/);
    expect(() => base58Decode('zz')).toThrow(/overflow/);
    expect(() => base58Decode('5R')).toThrow(/overflow/); // 256 does not fit in one byte
  });
});
