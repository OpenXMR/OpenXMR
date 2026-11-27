import { ed25519 } from '@noble/curves/ed25519.js';
import { describe, expect, it } from 'vitest';
import {
  decodeAddress,
  deriveSubaddress,
  encodeAddress,
  toHex,
  validateAddress,
  viewPubFromPriv,
  type AddressType,
  type Network,
} from '../src/index.js';

// Deterministic PRNG (mulberry32) so a failure is reproducible.
function rng(seed: number) {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    int: (n: number) => Math.floor(next() * n),
    bytes: (n: number) => Uint8Array.from({ length: n }, () => Math.floor(next() * 256)),
  };
}
const r = rng(12345);
const NETS: Network[] = ['mainnet', 'testnet', 'stagenet'];
const TYPES: AddressType[] = ['standard', 'subaddress', 'integrated'];
const randPoint = () => ed25519.Point.BASE.multiply(1n + (BigInt('0x' + toHex(r.bytes(31))) % 2n ** 248n)).toBytes();

function randomAddress() {
  const network = NETS[r.int(3)]!;
  const type = TYPES[r.int(3)]!;
  const spendPub = randPoint();
  const viewPub = randPoint();
  const paymentId = r.bytes(8);
  const address = encodeAddress(
    type === 'integrated' ? { network, type, spendPub, viewPub, paymentId } : { network, type, spendPub, viewPub },
  );
  return { network, type, spendPub, viewPub, paymentId, address };
}

describe('properties', () => {
  it('encode/decode round trip (1000 random addresses, all nine combinations)', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      const a = randomAddress();
      seen.add(`${a.network}/${a.type}`);
      const d = decodeAddress(a.address);
      expect(d.network).toBe(a.network);
      expect(d.type).toBe(a.type);
      expect(d.spendPub).toEqual(a.spendPub);
      expect(d.viewPub).toEqual(a.viewPub);
      if (a.type === 'integrated') expect(d.paymentId).toEqual(a.paymentId);
      else expect(d.paymentId).toBeUndefined();
      expect(encodeAddress(d)).toBe(a.address);
      expect(validateAddress(a.address, a.network)).toEqual({ ok: true, type: a.type });
    }
    expect(seen.size).toBe(9);
  });

  it('any single-character change is rejected (3000+ mutations)', () => {
    const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
    let n = 0;
    for (let i = 0; i < 40; i++) {
      const a = randomAddress();
      for (let pos = 0; pos < a.address.length; pos++) {
        let c = alphabet[r.int(58)]!;
        if (c === a.address[pos]) c = alphabet[(alphabet.indexOf(c) + 1) % 58]!;
        const mutated = a.address.slice(0, pos) + c + a.address.slice(pos + 1);
        expect(validateAddress(mutated, a.network).ok, mutated).toBe(false);
        n++;
      }
    }
    expect(n).toBeGreaterThanOrEqual(3000);
  });

  it('wrong network fails with a clear reason (1000 random addresses)', () => {
    for (let i = 0; i < 1000; i++) {
      const a = randomAddress();
      const other = NETS.filter((x) => x !== a.network)[r.int(2)]!;
      expect(validateAddress(a.address, other)).toEqual({
        ok: false,
        reason: `address is for ${a.network}, expected ${other}`,
      });
    }
  });

  it('random 32-byte strings that are not valid points are rejected', () => {
    const good = randPoint();
    const viewPriv = toHex(r.bytes(31)) + '00';
    let rejected = 0;
    for (let i = 0; i < 3000; i++) {
      const b = r.bytes(32);
      let valid: boolean;
      try {
        const p = ed25519.Point.fromBytes(b, false);
        valid = !p.is0() && p.isTorsionFree();
      } catch {
        valid = false;
      }
      if (valid) continue;
      rejected++;
      expect(() => encodeAddress({ network: 'mainnet', type: 'standard', spendPub: b, viewPub: good })).toThrow();
      expect(() => encodeAddress({ network: 'mainnet', type: 'standard', spendPub: good, viewPub: b })).toThrow();
      expect(() => deriveSubaddress({ spendPub: b, viewPriv, major: 1, minor: 1, network: 'mainnet' })).toThrow();
    }
    expect(rejected).toBeGreaterThan(1000);
  });

  it('subaddresses are deterministic, distinct per index, and (0,0) is the standard address', () => {
    const viewPriv = r.bytes(32);
    viewPriv[31] = 0;
    const spendPub = randPoint();
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const major = r.int(2 ** 32);
      const minor = r.int(2 ** 32);
      const a = deriveSubaddress({ spendPub, viewPriv, major, minor, network: 'stagenet' });
      expect(deriveSubaddress({ spendPub: toHex(spendPub), viewPriv: toHex(viewPriv), major, minor, network: 'stagenet' })).toBe(a);
      expect(decodeAddress(a).type).toBe('subaddress');
      seen.add(a);
    }
    expect(seen.size).toBe(200);
    const std = decodeAddress(deriveSubaddress({ spendPub, viewPriv, major: 0, minor: 0, network: 'mainnet' }));
    expect(std.type).toBe('standard');
    expect(std.viewPub).toEqual(viewPubFromPriv(viewPriv));
  });
});
