import { keccak_256 } from '@noble/hashes/sha3.js';
import { base58Decode, base58Encode } from './base58.js';
import { type BytesLike, concat, toBytes } from './bytes.js';
import { parsePoint } from './keys.js';

/** The local regtest network uses the mainnet address format, so use 'mainnet' for it. */
export type Network = 'mainnet' | 'testnet' | 'stagenet';
export type AddressType = 'standard' | 'subaddress' | 'integrated';

/**
 * Address prefix bytes, from the Monero source, src/cryptonote_config.h (v0.18.x):
 *   mainnet : CRYPTONOTE_PUBLIC_ADDRESS_BASE58_PREFIX 18, INTEGRATED 19, SUBADDRESS 42
 *   testnet : namespace config::testnet   53, 54, 63
 *   stagenet: namespace config::stagenet  24, 25, 36
 * All are below 128, so the varint prefix is a single byte.
 */
const PREFIXES: Record<Network, Record<AddressType, number>> = {
  mainnet: { standard: 18, integrated: 19, subaddress: 42 },
  testnet: { standard: 53, integrated: 54, subaddress: 63 },
  stagenet: { standard: 24, integrated: 25, subaddress: 36 },
};

const NETWORKS = Object.keys(PREFIXES) as Network[];
const CHECKSUM_LEN = 4;

export interface DecodedAddress {
  network: Network;
  type: AddressType;
  spendPub: Uint8Array;
  viewPub: Uint8Array;
  /** 8 bytes, only for integrated addresses. */
  paymentId?: Uint8Array;
}

/** Input to encodeAddress. paymentId is required for 'integrated' and forbidden otherwise. */
export interface AddressParts {
  network: Network;
  type: AddressType;
  spendPub: BytesLike;
  viewPub: BytesLike;
  paymentId?: BytesLike | undefined;
}

export type ValidationResult = { ok: true; type: AddressType } | { ok: false; reason: string };

function checksum(data: Uint8Array): Uint8Array {
  return keccak_256(data).slice(0, CHECKSUM_LEN);
}

function prefixOf(network: Network, type: AddressType): number {
  const p = PREFIXES[network as Network]?.[type];
  if (p === undefined) throw new Error(`unknown network or address type: ${String(network)} / ${String(type)}`);
  return p;
}

/** Build an address string. Keys must be canonical subgroup points (see README); throws otherwise. */
export function encodeAddress(parts: AddressParts): string {
  const prefix = prefixOf(parts.network, parts.type);
  const spend = parsePoint(parts.spendPub, 'spendPub').toBytes();
  const view = parsePoint(parts.viewPub, 'viewPub').toBytes();
  const body = [new Uint8Array([prefix]), spend, view];
  if (parts.type === 'integrated') {
    if (parts.paymentId === undefined) throw new Error('paymentId is required for integrated addresses');
    body.push(toBytes(parts.paymentId, 8, 'paymentId'));
  } else if (parts.paymentId !== undefined) {
    throw new Error('paymentId is only allowed for integrated addresses');
  }
  const data = concat(...body);
  return base58Encode(concat(data, checksum(data)));
}

/** Decode and fully validate an address (base58, length, checksum, known prefix, canonical keys). Throws on failure. */
export function decodeAddress(address: string): DecodedAddress {
  if (typeof address !== 'string') throw new TypeError('address must be a string');
  const raw = base58Decode(address);
  if (raw.length !== 69 && raw.length !== 77) throw new Error(`invalid address length (${raw.length} bytes decoded)`);
  const data = raw.subarray(0, raw.length - CHECKSUM_LEN);
  const sum = raw.subarray(raw.length - CHECKSUM_LEN);
  const expected = checksum(data);
  if (!sum.every((b, i) => b === expected[i])) throw new Error('invalid checksum');

  let found: { network: Network; type: AddressType } | undefined;
  for (const network of NETWORKS) {
    for (const type of ['standard', 'subaddress', 'integrated'] as const) {
      if (PREFIXES[network][type] === data[0]) found = { network, type };
    }
  }
  if (!found) throw new Error(`unknown network prefix byte ${data[0]}`);
  const wantLen = found.type === 'integrated' ? 77 : 69;
  if (raw.length !== wantLen) throw new Error(`invalid length for ${found.type} address`);

  const spendPub = data.slice(1, 33);
  const viewPub = data.slice(33, 65);
  parsePoint(spendPub, 'spendPub');
  parsePoint(viewPub, 'viewPub');
  const out: DecodedAddress = { ...found, spendPub, viewPub };
  if (found.type === 'integrated') out.paymentId = data.slice(65, 73);
  return out;
}

/** Validate an address for a network. Never throws. */
export function validateAddress(address: string, network: Network): ValidationResult {
  if (!NETWORKS.includes(network)) return { ok: false, reason: `unknown network: ${String(network)}` };
  let d: DecodedAddress;
  try {
    d = decodeAddress(address);
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : 'invalid address' };
  }
  if (d.network !== network) return { ok: false, reason: `address is for ${d.network}, expected ${network}` };
  return { ok: true, type: d.type };
}
