// SPDX-License-Identifier: GPL-3.0-or-later
// SG-06: every digest and signature of contracts/bridge/test/vectors/eip712.json (bridge v2) is reproduced.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Address, Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { sortSignatures } from '../../src/evm/bridge.js';
import { digestOf, limitsHash, recoverSigner, requestHash, requestsHash, signersHash, signMessage, toBytes32, type BridgeMessage, type Limits } from '../../src/evm/eip712.js';

interface Request {
  id: string;
  requester: Address;
  amount: string;
  xmrAddress: string;
  requestedAt: string;
  requestHash: Hex;
}
interface Vector {
  primaryType: BridgeMessage['primaryType'];
  message: Record<string, string>;
  inputs?: { requests?: Request[]; request?: Request; newSigners?: Address[]; limits?: Record<string, string> };
  digest: Hex;
  signatures: { signer: Address; signature: Hex }[];
}
const here = dirname(fileURLToPath(import.meta.url));
const copy = readFileSync(join(here, '../vectors/eip712.json'), 'utf8');
const vectors = JSON.parse(copy) as {
  domain: { chainId: number; verifyingContract: Address };
  signers: { privateKey: Hex; address: Address }[];
  signersAscending: Address[];
  messages: Vector[];
};
const domain = { chainId: vectors.domain.chainId, verifyingContract: vectors.domain.verifyingContract };

function toMessage(v: Vector): BridgeMessage {
  const m = v.message;
  const big = (k: string) => BigInt(m[k] as string);
  const admin = () => ({ nonce: big('nonce'), deadline: big('deadline'), epoch: big('epoch') });
  switch (v.primaryType) {
    case 'Mint':
      return {
        primaryType: 'Mint',
        message: { outPubKey: m.outPubKey as Hex, txid: m.txid as Hex, routeIndex: Number(m.routeIndex), recipient: m.recipient as Address, amount: big('amount'), attempt: Number(m.attempt), epoch: big('epoch') },
      };
    case 'WithdrawalsPaid':
      return { primaryType: 'WithdrawalsPaid', message: { requestsHash: m.requestsHash as Hex, xmrTxid: m.xmrTxid as Hex, epoch: big('epoch') } };
    case 'Refund':
      return { primaryType: 'Refund', message: { id: big('id'), requestHash: m.requestHash as Hex, epoch: big('epoch') } };
    case 'RotateSigners':
    case 'RecoveryRotation':
      return { primaryType: v.primaryType, message: { signersHash: m.signersHash as Hex, threshold: Number(m.threshold), ...admin() } };
    case 'SetVaultKeys':
      return { primaryType: 'SetVaultKeys', message: { spendPub: m.spendPub as Hex, viewPriv: m.viewPriv as Hex, ...admin() } };
    case 'SetLimits':
      return { primaryType: 'SetLimits', message: { limitsHash: m.limitsHash as Hex, ...admin() } };
    case 'Unpause':
      return { primaryType: 'Unpause', message: { pauseCount: big('pauseCount'), ...admin() } };
    case 'CancelRecovery':
      return { primaryType: 'CancelRecovery', message: { id: big('id'), ...admin() } };
  }
}
const find = (type: string): Vector => vectors.messages.find((m) => m.primaryType === type) as Vector;
const hashOf = (r: Request): Hex => requestHash({ requester: r.requester, amount: BigInt(r.amount), xmrAddress: r.xmrAddress, requestedAt: BigInt(r.requestedAt) });

describe('EIP-712 against the bridge v2 vectors', () => {
  it('the copy in test/vectors is the file of the bridge project and holds 9 messages with 27 signatures', () => {
    const source = join(here, '../../../contracts/bridge/test/vectors/eip712.json');
    if (existsSync(source)) expect(copy).toBe(readFileSync(source, 'utf8'));
    expect(vectors.messages.map((m) => m.primaryType)).toEqual(['Mint', 'WithdrawalsPaid', 'Refund', 'RotateSigners', 'SetVaultKeys', 'SetLimits', 'Unpause', 'RecoveryRotation', 'CancelRecovery']);
    expect(vectors.messages.flatMap((m) => m.signatures)).toHaveLength(27);
  });

  it.each(vectors.messages.map((v) => [v.primaryType, v] as const))('%s: digest, three signatures, recovery, submission order', async (_name, v) => {
    const message = toMessage(v);
    expect(digestOf(domain, message)).toBe(v.digest);
    for (const s of v.signatures) {
      const key = vectors.signers.find((k) => k.address === s.signer)?.privateKey as Hex;
      expect(await signMessage(key, domain, message)).toBe(s.signature);
      expect(await recoverSigner(domain, message, s.signature)).toBe(s.signer);
      expect(s.signature).toMatch(/^0x[0-9a-f]{128}(1b|1c)$/);
    }
    expect(sortSignatures(v.signatures)).toEqual(vectors.signersAscending.map((a) => v.signatures.find((s) => s.signer === a)?.signature));
  });

  it('request hash, requests hash, signers hash and limits hash equal the values in the messages', () => {
    const refund = find('Refund');
    expect(hashOf(refund.inputs?.request as Request)).toBe(refund.message.requestHash);
    const paid = find('WithdrawalsPaid');
    const requests = paid.inputs?.requests as Request[];
    for (const r of requests) expect(hashOf(r)).toBe(r.requestHash);
    expect(requestsHash(requests.map((r) => ({ id: BigInt(r.id), requestHash: hashOf(r) })))).toBe(paid.message.requestsHash);
    for (const type of ['RotateSigners', 'RecoveryRotation']) expect(signersHash(find(type).inputs?.newSigners as Address[])).toBe(find(type).message.signersHash);
    const l = Object.fromEntries(Object.entries(find('SetLimits').inputs?.limits ?? {}).map(([k, x]) => [k, BigInt(x)])) as unknown as Limits;
    expect(limitsHash(l)).toBe(find('SetLimits').message.limitsHash);
  });

  it('a signature for another epoch, attempt, recipient or chain recovers to somebody else', async () => {
    const v = find('Mint');
    const message = toMessage(v) as Extract<BridgeMessage, { primaryType: 'Mint' }>;
    const first = v.signatures[0] as Vector['signatures'][number];
    for (const changed of [{ epoch: message.message.epoch + 1n }, { attempt: message.message.attempt + 1 }, { recipient: first.signer }, { amount: message.message.amount + 1n }]) {
      expect(await recoverSigner(domain, { ...message, message: { ...message.message, ...changed } }, first.signature)).not.toBe(first.signer);
    }
    expect(await recoverSigner({ ...domain, chainId: 1 }, message, first.signature)).not.toBe(first.signer);
  });

  it('Monero hex is used as-is for bytes32', () => {
    expect(toBytes32('AB'.repeat(32))).toBe(`0x${'ab'.repeat(32)}`);
    expect(() => toBytes32('abcd')).toThrow();
  });
});
