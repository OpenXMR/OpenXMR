import { ed25519 } from '@noble/curves/ed25519.js';
import { encodeAddress, type Network } from './address.js';
import { type BytesLike, concat, toBytes } from './bytes.js';
import { bigIntToBytesLE, hashToScalar, parsePoint, parseScalar, viewPubFromPriv } from './keys.js';

/**
 * Domain separator HASH_KEY_SUBADDRESS = "SubAddr", declared as a `const char[]` in
 * src/cryptonote_config.h; device_default.cpp hashes sizeof() of it, so the terminating NUL is
 * part of the data: 8 bytes in total.
 */
const HASH_KEY_SUBADDRESS = new Uint8Array([0x53, 0x75, 0x62, 0x41, 0x64, 0x64, 0x72, 0x00]);

function uint32(n: number, what: string): number {
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw new Error(`${what}: must be an integer in 0..4294967295`);
  return n;
}

export interface DeriveSubaddressParams {
  spendPub: BytesLike;
  viewPriv: BytesLike;
  major: number;
  minor: number;
  network: Network;
}

/**
 * Subaddress for account `major`, index `minor`, following device_default::get_subaddress in
 * src/device/device_default.cpp (and get_subaddress_secret_key there):
 *   m = Hs("SubAddr\0" || viewPriv || major_le32 || minor_le32)
 *   D = spendPub + m*G ;  C = viewPriv * D ; address = (spend = D, view = C)
 * Index (0, 0) is the main standard address (D = spendPub, C = viewPriv*G), not a subaddress.
 * Index layout (two uint32, major then minor): src/cryptonote_basic/subaddress_index.h.
 */
export function deriveSubaddress(p: DeriveSubaddressParams): string {
  const major = uint32(p.major, 'major');
  const minor = uint32(p.minor, 'minor');
  const spend = parsePoint(p.spendPub, 'spendPub');
  const a = parseScalar(p.viewPriv, 'viewPriv');
  const viewPriv = toBytes(p.viewPriv, 32, 'viewPriv');

  if (major === 0 && minor === 0) {
    return encodeAddress({
      network: p.network,
      type: 'standard',
      spendPub: spend.toBytes(),
      viewPub: viewPubFromPriv(viewPriv),
    });
  }
  const m = hashToScalar(
    concat(HASH_KEY_SUBADDRESS, viewPriv, bigIntToBytesLE(BigInt(major), 4), bigIntToBytesLE(BigInt(minor), 4)),
  );
  if (m === 0n) throw new Error('degenerate subaddress secret (m = 0)');
  const D = spend.add(ed25519.Point.BASE.multiply(m));
  const C = D.multiply(a);
  return encodeAddress({ network: p.network, type: 'subaddress', spendPub: D.toBytes(), viewPub: C.toBytes() });
}
