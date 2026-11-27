// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * EIP-712 messages of XmrBridge v2 (contracts/bridge/CHANGELOG.md). Digests and signatures are checked
 * against contracts/bridge/test/vectors/eip712.json in test/unit/eip712.test.ts.
 *
 * Signatures are 65 bytes `r || s || v` with v 27/28 and low s, the only encoding the bridge accepts.
 * The bridge puts its own current values into every digest (epoch, nonce, pauseCount, recipient of the
 * route, attempt number, request hash): a signature over anything else recovers to another address.
 * The daemon itself signs `Mint`, `WithdrawalsPaid` and `Refund`; admin messages are signed only on an
 * explicit operator command or approval (src/cli/admin.ts).
 */
import { concat, encodeAbiParameters, encodePacked, hashTypedData, keccak256, recoverTypedDataAddress, stringToBytes, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const ADMIN = [
  { name: 'nonce', type: 'uint256' },
  { name: 'deadline', type: 'uint64' },
  { name: 'epoch', type: 'uint64' },
] as const;
const ROTATION = [{ name: 'signersHash', type: 'bytes32' }, { name: 'threshold', type: 'uint8' }, ...ADMIN] as const;

export const BRIDGE_TYPES = {
  Mint: [
    { name: 'outPubKey', type: 'bytes32' },
    { name: 'txid', type: 'bytes32' },
    { name: 'routeIndex', type: 'uint32' },
    { name: 'recipient', type: 'address' },
    { name: 'amount', type: 'uint256' },
    { name: 'attempt', type: 'uint32' },
    { name: 'epoch', type: 'uint64' },
  ],
  WithdrawalsPaid: [
    { name: 'requestsHash', type: 'bytes32' },
    { name: 'xmrTxid', type: 'bytes32' },
    { name: 'epoch', type: 'uint64' },
  ],
  Refund: [
    { name: 'id', type: 'uint256' },
    { name: 'requestHash', type: 'bytes32' },
    { name: 'epoch', type: 'uint64' },
  ],
  RotateSigners: ROTATION,
  SetVaultKeys: [{ name: 'spendPub', type: 'bytes32' }, { name: 'viewPriv', type: 'bytes32' }, ...ADMIN],
  SetLimits: [{ name: 'limitsHash', type: 'bytes32' }, ...ADMIN],
  Unpause: [{ name: 'pauseCount', type: 'uint64' }, ...ADMIN],
  RecoveryRotation: ROTATION,
  CancelRecovery: [{ name: 'id', type: 'uint256' }, ...ADMIN],
} as const;

interface Admin {
  nonce: bigint;
  /** Last second the message may be submitted. Chosen by the signers; keep it short. */
  deadline: bigint;
  epoch: bigint;
}
export type BridgeMessage =
  | { primaryType: 'Mint'; message: { outPubKey: Hex; txid: Hex; routeIndex: number; recipient: Address; amount: bigint; attempt: number; epoch: bigint } }
  | { primaryType: 'WithdrawalsPaid'; message: { requestsHash: Hex; xmrTxid: Hex; epoch: bigint } }
  | { primaryType: 'Refund'; message: { id: bigint; requestHash: Hex; epoch: bigint } }
  | { primaryType: 'RotateSigners' | 'RecoveryRotation'; message: { signersHash: Hex; threshold: number } & Admin }
  | { primaryType: 'SetVaultKeys'; message: { spendPub: Hex; viewPriv: Hex } & Admin }
  | { primaryType: 'SetLimits'; message: { limitsHash: Hex } & Admin }
  | { primaryType: 'Unpause'; message: { pauseCount: bigint } & Admin }
  | { primaryType: 'CancelRecovery'; message: { id: bigint } & Admin };

export interface Limits {
  supplyCap: bigint;
  mintWindowCap: bigint;
  mintWindow: bigint;
  instantMintMax: bigint;
  largeMintDelay: bigint;
  minDeposit: bigint;
  minWithdrawal: bigint;
}

export interface BridgeDomain {
  chainId: number;
  verifyingContract: Address;
}

const domainOf = (d: BridgeDomain) => ({ name: 'XmrBridge', version: '1', chainId: d.chainId, verifyingContract: d.verifyingContract }) as const;

type TypedData = Parameters<typeof hashTypedData>[0];
const typed = (d: BridgeDomain, m: BridgeMessage): TypedData =>
  ({ domain: domainOf(d), types: BRIDGE_TYPES, primaryType: m.primaryType, message: m.message }) as unknown as TypedData;

export interface WithdrawalRequest {
  requester: Address;
  amount: bigint;
  xmrAddress: string;
  /** Timestamp of the block that holds the WithdrawalRequested event. */
  requestedAt: bigint;
}

/** keccak256(abi.encode(requester, amount, keccak256(bytes(xmrAddress)), requestedAt)): what a Refund or a payout is about. */
export const requestHash = (r: WithdrawalRequest): Hex =>
  keccak256(
    encodeAbiParameters(
      [{ type: 'address' }, { type: 'uint256' }, { type: 'bytes32' }, { type: 'uint64' }],
      [r.requester, r.amount, keccak256(stringToBytes(r.xmrAddress)), r.requestedAt],
    ),
  );

/** keccak256 over (id, requestHash) of every paid withdrawal, 64 bytes each, in the order of the ids. */
export const requestsHash = (items: readonly { id: bigint; requestHash: Hex }[]): Hex =>
  keccak256(concat(items.map((i) => encodePacked(['uint256', 'bytes32'], [i.id, i.requestHash]))));

/** keccak256(abi.encodePacked(signers)): each address left-padded to 32 bytes. */
export const signersHash = (signers: readonly Address[]): Hex => keccak256(encodePacked(['address[]'], [signers]));

/** keccak256(abi.encode(limits)): the seven fields in declaration order. */
export const limitsHash = (l: Limits): Hex =>
  keccak256(
    encodeAbiParameters(
      [{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint64' }, { type: 'uint256' }, { type: 'uint64' }, { type: 'uint256' }, { type: 'uint256' }],
      [l.supplyCap, l.mintWindowCap, l.mintWindow, l.instantMintMax, l.largeMintDelay, l.minDeposit, l.minWithdrawal],
    ),
  );

export const digestOf = (d: BridgeDomain, m: BridgeMessage): Hex => hashTypedData(typed(d, m));

export function signMessage(key: Hex, d: BridgeDomain, m: BridgeMessage): Promise<Hex> {
  return privateKeyToAccount(key).signTypedData(typed(d, m) as never);
}

export function recoverSigner(d: BridgeDomain, m: BridgeMessage, signature: Hex): Promise<Address> {
  return recoverTypedDataAddress({ ...typed(d, m), signature } as never);
}

/** Monero hex (output key, transaction id, key) -> bytes32, hex used as-is. */
export function toBytes32(hex: string): Hex {
  const bare = hex.replace(/^0x/, '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(bare)) throw new Error('expected 32 bytes of hex');
  return `0x${bare}`;
}
