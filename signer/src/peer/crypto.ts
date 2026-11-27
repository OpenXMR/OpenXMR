// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Envelope of the peer protocol. Every request is
 * - signed with the sender's signer key (EIP-191 over method, path, sender, receiver, timestamp,
 *   nonce and the hash of the sealed body), and
 * - sealed for the receiver: ECDH on secp256k1 between the two signer keys, HKDF-SHA256, then
 *   XChaCha20-Poly1305 with a random 24-byte nonce.
 *
 * Multisig blobs and transaction sets are otherwise protected only by the vault's view key, which is
 * public in this system. The response is sealed with the same pairwise key and bound to the request.
 */
import { randomBytes } from 'node:crypto';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { hashMessage, recoverPublicKey, type Address, type Hex } from 'viem';
import { privateKeyToAccount, publicKeyToAddress } from 'viem/accounts';
import { sha256Hex } from '../util.js';

/** Requests older or newer than this are rejected. */
export const PEER_WINDOW_MS = 60_000;
const PROTOCOL = 'xmrdex-peer v1';

export interface Envelope {
  v: 1;
  from: Address;
  to: Address;
  /** Sender's clock, milliseconds. */
  ts: number;
  /** 16 random bytes, hex. Accepted once per sender. */
  nonce: string;
  /** hex(nonce24 || ciphertext || tag) */
  box: string;
  sig: Hex;
}

type Routing = Pick<Envelope, 'from' | 'to' | 'ts' | 'nonce'>;

export function pairKey(myKey: Hex, peerPublicKey: Hex): Uint8Array {
  const shared = secp256k1.getSharedSecret(hexToBytes(myKey.slice(2)), hexToBytes(peerPublicKey.slice(2)), true);
  return hkdf(sha256, shared.slice(1), utf8ToBytes(PROTOCOL), utf8ToBytes('aead key'), 32);
}

const aad = (direction: 'req' | 'res', path: string, r: Routing): Uint8Array =>
  utf8ToBytes([PROTOCOL, direction, path, r.from.toLowerCase(), r.to.toLowerCase(), String(r.ts), r.nonce].join('|'));

export function seal(key: Uint8Array, direction: 'req' | 'res', path: string, r: Routing, plaintext: string): string {
  const nonce = randomBytes(24);
  const ct = xchacha20poly1305(key, nonce, aad(direction, path, r)).encrypt(utf8ToBytes(plaintext));
  return bytesToHex(nonce) + bytesToHex(ct);
}

/** Throws when the box was not made with this key for exactly this request. */
export function open(key: Uint8Array, direction: 'req' | 'res', path: string, r: Routing, box: string): string {
  if (!/^([0-9a-f]{2}){41,}$/.test(box)) throw new Error('malformed box');
  const bytes = hexToBytes(box);
  const pt = xchacha20poly1305(key, bytes.slice(0, 24), aad(direction, path, r)).decrypt(bytes.slice(24));
  return new TextDecoder('utf-8', { fatal: true }).decode(pt);
}

export function signingText(path: string, e: Omit<Envelope, 'sig' | 'v'>): string {
  return [PROTOCOL, `POST ${path}`, `from:${e.from.toLowerCase()}`, `to:${e.to.toLowerCase()}`, `ts:${e.ts}`, `nonce:${e.nonce}`, `body:${sha256Hex(e.box)}`].join('\n');
}

export async function makeEnvelope(key: Hex, from: Address, to: Address, peerPublicKey: Hex, path: string, plaintext: string, now: number): Promise<{ envelope: Envelope; key: Uint8Array }> {
  const routing: Routing = { from, to, ts: now, nonce: randomBytes(16).toString('hex') };
  const k = pairKey(key, peerPublicKey);
  const box = seal(k, 'req', path, routing, plaintext);
  const sig = await privateKeyToAccount(key).signMessage({ message: signingText(path, { ...routing, box }) });
  return { envelope: { v: 1, ...routing, box, sig }, key: k };
}

/** Returns the sender's public key when the signature is by `envelope.from`, else null. */
export async function verifyEnvelope(path: string, e: Envelope): Promise<Hex | null> {
  try {
    const publicKey = await recoverPublicKey({ hash: hashMessage(signingText(path, e)), signature: e.sig });
    return publicKeyToAddress(publicKey).toLowerCase() === e.from.toLowerCase() ? publicKey : null;
  } catch {
    return null;
  }
}

export const publicKeyOf = (key: Hex): Hex => privateKeyToAccount(key).publicKey;
export const addressOfPublicKey = (publicKey: Hex): Address => publicKeyToAddress(publicKey);
