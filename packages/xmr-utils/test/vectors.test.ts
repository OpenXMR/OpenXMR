import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { decodeAddress, deriveSubaddress, encodeAddress, fromHex, toHex, validateAddress, viewPubFromPriv, type Network } from '../src/index.js';

interface NetVectors {
  network: Network;
  standardAddress: string;
  spendPub: string;
  viewPriv: string;
  subaddresses: { major: number; minor: number; address: string }[];
  integrated: { paymentId: string; address: string }[];
}
const vectors = JSON.parse(
  readFileSync(new URL('./vectors/monero-0.18.5.4.json', import.meta.url), 'utf8'),
) as { networks: NetVectors[] };

describe('vectors from monero-wallet-rpc 0.18.5.4', () => {
  it('covers all three networks with many subaddresses', () => {
    expect(vectors.networks.map((n) => n.network)).toEqual(['mainnet', 'testnet', 'stagenet']);
    for (const n of vectors.networks) expect(n.subaddresses.length).toBeGreaterThanOrEqual(15);
  });

  for (const n of vectors.networks) {
    describe(n.network, () => {
      it('standard address decodes, re-encodes identically and matches the view key', () => {
        const d = decodeAddress(n.standardAddress);
        expect(d.network).toBe(n.network);
        expect(d.type).toBe('standard');
        expect(toHex(d.spendPub)).toBe(n.spendPub);
        expect(toHex(d.viewPub)).toBe(toHex(viewPubFromPriv(n.viewPriv)));
        expect(encodeAddress(d)).toBe(n.standardAddress);
        expect(validateAddress(n.standardAddress, n.network)).toEqual({ ok: true, type: 'standard' });
      });

      it('(0,0) derivation is the standard address', () => {
        const a = deriveSubaddress({ spendPub: n.spendPub, viewPriv: n.viewPriv, major: 0, minor: 0, network: n.network });
        expect(a).toBe(n.standardAddress);
      });

      it('every subaddress decodes, re-encodes and is reproduced by deriveSubaddress', () => {
        for (const s of n.subaddresses) {
          const d = decodeAddress(s.address);
          expect(d.type).toBe('subaddress');
          expect(d.network).toBe(n.network);
          expect(encodeAddress(d)).toBe(s.address);
          const derived = deriveSubaddress({
            spendPub: n.spendPub,
            viewPriv: n.viewPriv,
            major: s.major,
            minor: s.minor,
            network: n.network,
          });
          expect(derived, `(${s.major},${s.minor})`).toBe(s.address);
        }
      });

      it('accepts byte and 0x-hex inputs equally', () => {
        const s = n.subaddresses[0]!;
        const a = deriveSubaddress({
          spendPub: fromHex(n.spendPub),
          viewPriv: '0x' + n.viewPriv,
          major: s.major,
          minor: s.minor,
          network: n.network,
        });
        expect(a).toBe(s.address);
      });

      it('integrated addresses decode, carry the payment id and re-encode identically', () => {
        for (const i of n.integrated) {
          const d = decodeAddress(i.address);
          expect(d.type).toBe('integrated');
          expect(d.network).toBe(n.network);
          expect(toHex(d.paymentId!)).toBe(i.paymentId);
          expect(toHex(d.spendPub)).toBe(n.spendPub);
          expect(encodeAddress(d)).toBe(i.address);
          expect(validateAddress(i.address, n.network)).toEqual({ ok: true, type: 'integrated' });
        }
      });
    });
  }
});
