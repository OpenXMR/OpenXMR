import { readFileSync } from 'node:fs';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { describe, expect, it } from 'vitest';
import { base58Decode, base58Encode, decodeAddress, deriveSubaddress, encodeAddress, validateAddress, viewPubFromPriv } from '../src/index.js';

const v = JSON.parse(readFileSync(new URL('./vectors/monero-0.18.5.4.json', import.meta.url), 'utf8')).networks as {
  network: 'mainnet' | 'testnet' | 'stagenet';
  standardAddress: string;
  spendPub: string;
  viewPriv: string;
  subaddresses: { address: string }[];
  integrated: { address: string }[];
}[];

describe('validateAddress', () => {
  it('rejects the wrong network with a clear reason, for every type and network pair', () => {
    for (const a of v) {
      for (const b of v) {
        if (a.network === b.network) continue;
        for (const addr of [a.standardAddress, a.subaddresses[0]!.address, a.integrated[0]!.address]) {
          expect(validateAddress(addr, b.network)).toEqual({
            ok: false,
            reason: `address is for ${a.network}, expected ${b.network}`,
          });
        }
      }
    }
  });
  it('rejects bad checksum, wrong length, junk, empty, unknown network', () => {
    const a = v[0]!.standardAddress;
    const bad = base58Decode(a);
    bad[bad.length - 1]! ^= 1;
    expect(validateAddress(base58Encode(bad), 'mainnet')).toEqual({ ok: false, reason: 'invalid checksum' });
    expect(validateAddress(a.slice(0, -1), 'mainnet').ok).toBe(false);
    expect(validateAddress(a + '1', 'mainnet').ok).toBe(false);
    expect(validateAddress('', 'mainnet').ok).toBe(false);
    expect(validateAddress('not an address', 'mainnet').ok).toBe(false);
    expect(validateAddress(a, 'regtest' as never).ok).toBe(false);
  });
  it('rejects a correctly checksummed payload with an unknown prefix byte', () => {
    const raw = base58Decode(v[0]!.standardAddress);
    const resign = (prefix: number, len = 65) => {
      const body = raw.slice(0, len);
      body[0] = prefix;
      const out = new Uint8Array(len + 4);
      out.set(body);
      out.set(keccak_256(body).slice(0, 4), len);
      return base58Encode(out);
    };
    expect(validateAddress(resign(18), 'mainnet')).toEqual({ ok: true, type: 'standard' }); // sanity: re-signing works
    expect(validateAddress(resign(99), 'mainnet')).toEqual({ ok: false, reason: 'unknown network prefix byte 99' });
    expect(validateAddress(resign(19), 'mainnet')).toEqual({ ok: false, reason: 'invalid length for integrated address' });
    expect(validateAddress(resign(18, 64), 'mainnet').ok).toBe(false); // truncated payload, valid checksum
  });
});

describe('encodeAddress input validation', () => {
  const d = decodeAddress(v[0]!.standardAddress);
  it('rejects bad network, stray or malformed payment id', () => {
    expect(() => encodeAddress({ ...d, network: 'bogus' as never })).toThrow();
    expect(() =>
      encodeAddress({ network: 'mainnet', type: 'standard', spendPub: d.spendPub, viewPub: d.viewPub, paymentId: new Uint8Array(8) }),
    ).toThrow(/paymentId/);
    expect(() =>
      encodeAddress({ network: 'mainnet', type: 'integrated', spendPub: d.spendPub, viewPub: d.viewPub, paymentId: new Uint8Array(7) }),
    ).toThrow(/paymentId/);
  });
});

describe('deriveSubaddress input validation', () => {
  const s = v[0]!;
  const base = { spendPub: s.spendPub, viewPriv: s.viewPriv, major: 1, minor: 1, network: 'mainnet' as const };
  it('rejects bad indices and accepts the uint32 maximum', () => {
    for (const bad of [-1, 1.5, 2 ** 32, NaN, Infinity]) {
      expect(() => deriveSubaddress({ ...base, major: bad })).toThrow(/major/);
      expect(() => deriveSubaddress({ ...base, minor: bad })).toThrow(/minor/);
    }
    expect(() => deriveSubaddress({ ...base, major: 2 ** 32 - 1, minor: 2 ** 32 - 1 })).not.toThrow();
  });
  it('rejects bad key lengths, hex and scalars', () => {
    expect(() => deriveSubaddress({ ...base, spendPub: s.spendPub.slice(2) })).toThrow();
    expect(() => deriveSubaddress({ ...base, spendPub: 'zz' + s.spendPub.slice(2) })).toThrow(/hex/);
    expect(() => deriveSubaddress({ ...base, viewPriv: new Uint8Array(31) })).toThrow(/32 bytes/);
    expect(() => deriveSubaddress({ ...base, viewPriv: 'ff'.repeat(32) })).toThrow(/scalar/);
    expect(() => deriveSubaddress({ ...base, viewPriv: '00'.repeat(32) })).toThrow(/scalar/);
    // the group order l itself (little-endian) is not below the order
    expect(() => viewPubFromPriv('edd3f55c1a631258d69cf7a2def9de1400000000000000000000000000000010')).toThrow(/scalar/);
  });
  it('rejects the identity, small-order and non-canonical points', () => {
    const identity = '01' + '00'.repeat(31);
    const orderTwo = 'ec' + 'ff'.repeat(30) + '7f'; // (0, -1)
    const yEqualsP = 'ed' + 'ff'.repeat(30) + '7f'; // y = p, non-canonical
    const yAboveP = 'ee' + 'ff'.repeat(30) + '7f'; // y = p + 1, non-canonical
    for (const bad of [identity, orderTwo, yEqualsP, yAboveP, 'ff'.repeat(32)]) {
      expect(() => deriveSubaddress({ ...base, spendPub: bad }), bad).toThrow();
    }
  });
});
