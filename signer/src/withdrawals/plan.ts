// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Payout planning and the independent check every signer runs on a transaction set before signing
 * (SPEC 5.2, tasks SG-16 to SG-18). Pure functions: no I/O.
 *
 * Rules:
 * - a batch holds at most 15 destinations in total (payouts plus self-payments); a payout to an
 *   integrated address goes alone; one payout per distinct address per batch;
 * - the network fee is paid by the payouts only, split equally: each pays floor(fee / n) and the first
 *   (fee mod n) payouts pay one piconero more (the wallet's own rule for `subtract_fee_from_outputs`).
 *   The vault never pays a fee, so its balance falls by exactly the burned amounts;
 * - the only recipients allowed are the planned Pending withdrawals with `amount - feeShare`, and the
 *   vault's own primary address for the planned self-payments; change returns to the vault.
 */
import { ed25519 } from '@noble/curves/ed25519.js';
import { decodeAddress, fromHex, toHex, validateAddress, type Network } from '@xmrdex/xmr-utils';
import type { SetInput, SetPlan } from '../store/store.js';
import { sha256Hex, sum, toJson } from '../util.js';
import type { TransferDescription, VaultKeys, VaultOutput } from '../vault/backend.js';

export const MAX_DESTINATIONS = 15;
export const RING_SIZE = 16;

export interface Payable {
  id: bigint;
  address: string;
  amount: bigint;
}

export function feeShares(fee: bigint, n: number): bigint[] {
  if (!Number.isSafeInteger(n) || n < 1 || fee < 0n) throw new Error('feeShares: bad arguments');
  const base = fee / BigInt(n);
  const rest = Number(fee % BigInt(n));
  return Array.from({ length: n }, (_, i) => base + (i < rest ? 1n : 0n));
}

/** Canonical identity of an address: two strings with the same key pay the same destination. */
export function addressKey(address: string, paymentIdOverride?: string): string {
  const d = decodeAddress(address);
  const pid = d.paymentId ? toHex(d.paymentId) : '';
  if (paymentIdOverride && d.type === 'standard') return `${d.network}|integrated|${toHex(d.spendPub)}|${toHex(d.viewPub)}|${paymentIdOverride}`;
  return `${d.network}|${d.type}|${toHex(d.spendPub)}|${toHex(d.viewPub)}|${pid}`;
}

export const isIntegrated = (address: string): boolean => decodeAddress(address).type === 'integrated';

/**
 * True when `address` belongs to the vault wallet: its primary address (also as an integrated address)
 * or any of its subaddresses. For a subaddress (D, C) of a wallet with private view key a, C = a * D.
 */
export function belongsToVault(address: string, vault: VaultKeys): boolean {
  const d = decodeAddress(address);
  if (d.type !== 'subaddress') {
    const own = decodeAddress(vault.address);
    return toHex(d.spendPub) === toHex(own.spendPub) && toHex(d.viewPub) === toHex(own.viewPub);
  }
  const a = fromHex(vault.viewPriv).reduceRight((acc, byte) => (acc << 8n) | BigInt(byte), 0n);
  return toHex(ed25519.Point.fromBytes(d.spendPub).multiply(a).toBytes()) === toHex(d.viewPub);
}

/**
 * What to do with a withdrawal request: pay it, or refund it because it cannot be paid. The address is
 * validated in full (network, checksum, keys). An address of the vault itself is not a destination: a
 * payout to it would not leave the vault, and the solvency check counts on every payout leaving it.
 */
export function decideWithdrawal(
  address: string,
  network: Network,
  vault: VaultKeys,
  amount: bigint,
  maxFeePerPayout: bigint,
): { decision: 'pay' } | { decision: 'refund'; reason: string } {
  const v = validateAddress(address, network);
  if (!v.ok) return { decision: 'refund', reason: `invalid Monero address: ${v.reason}` };
  if (belongsToVault(address, vault)) return { decision: 'refund', reason: 'the address belongs to the vault itself' };
  // The fee is taken from the payout and may be as large as MAX_FEE_PER_PAYOUT: a request that small could
  // end with nothing. The bound is the same on every signer, so all of them take the same decision.
  if (amount <= maxFeePerPayout) return { decision: 'refund', reason: 'the amount does not exceed the largest fee share a payout may carry' };
  return { decision: 'pay' };
}

/** Oldest first; an integrated address alone; one payout per address; at most `maxCount`. */
export function selectBatch(candidates: readonly Payable[], maxCount: number): Payable[] {
  const sorted = [...candidates].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const first = sorted[0];
  if (first === undefined || maxCount < 1) return [];
  if (isIntegrated(first.address)) return [first];
  const out: Payable[] = [];
  const seen = new Set<string>();
  for (const c of sorted) {
    if (out.length >= Math.min(maxCount, MAX_DESTINATIONS)) break;
    if (isIntegrated(c.address)) continue;
    const key = addressKey(c.address);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c);
  }
  return out;
}

/**
 * Self-payments that split the change so that the pool of spendable outputs grows back to
 * `minOutputs`. Returns amounts (possibly none). Sized so that one input usually still suffices.
 */
export function planSelfPayments(i: {
  spendableOutputs: number;
  unlockedBalance: bigint;
  payoutTotal: bigint;
  minOutputs: number;
  minSplitAmount: bigint;
  freeSlots: number;
}): bigint[] {
  const spare = i.unlockedBalance - i.payoutTotal;
  if (i.spendableOutputs < 1 || spare <= 0n) return [];
  for (let k = Math.min(i.minOutputs - i.spendableOutputs, i.freeSlots); k >= 1; k--) {
    const each = spare / BigInt((k + 1) * i.spendableOutputs);
    if (each >= i.minSplitAmount && each > 0n) return Array.from({ length: k }, () => each);
  }
  return [];
}

export interface VerifyInput {
  descriptions: readonly TransferDescription[];
  /** The planned payouts as THIS signer knows them (its own address and amount for each id). */
  plan: SetPlan;
  vaultAddress: string;
  network: Network;
  /** This signer's own view of the vault's outputs. */
  outputs: readonly VaultOutput[];
  maxFeePerPayout: bigint;
  maxSelfPayments: number;
  minSplitAmount: bigint;
}

export type VerifyResult =
  | { ok: true; setId: string; inputs: SetInput[]; fee: bigint; extra: string; shares: bigint[]; /** What leaves the vault: inputs minus change minus self-payments (the payouts and the fee). */ leftVault: bigint }
  /** `severe`: the transaction does something the plan does not say. Not explainable by lag or timing. */
  | { ok: false; code: string; reason: string; severe: boolean };

const bad = (code: string, reason: string, severe: boolean): VerifyResult => ({ ok: false, code, reason, severe });

export function verifyTransfer(i: VerifyInput): VerifyResult {
  const n = i.plan.withdrawals.length;
  const selfs = i.plan.selfPayments.map((s) => BigInt(s));

  // --- the plan itself ---------------------------------------------------------------------------
  if (n < 1) return bad('empty-plan', 'a payout set needs at least one withdrawal', false);
  if (n + selfs.length > MAX_DESTINATIONS) return bad('too-many', `more than ${MAX_DESTINATIONS} destinations`, false);
  if (new Set(i.plan.withdrawals.map((w) => w.id)).size !== n) return bad('duplicate-id', 'a withdrawal id is listed twice', false);
  if (selfs.length > i.maxSelfPayments || selfs.some((a) => a < i.minSplitAmount || a <= 0n)) {
    return bad('self-payments', 'self-payments are too many or too small', false);
  }
  const vaultKey = addressKey(i.vaultAddress);
  const expected = new Map<string, bigint>();
  let integrated: string | null = null;
  for (const w of i.plan.withdrawals) {
    const v = validateAddress(w.address, i.network);
    if (!v.ok) return bad('bad-address', `withdrawal ${w.id}: ${v.reason}`, false);
    const key = addressKey(w.address);
    if (key === vaultKey || expected.has(key)) return bad('address-twice', `withdrawal ${w.id}: address is the vault or already in the batch`, false);
    if (v.type === 'integrated') integrated = toHex(decodeAddress(w.address).paymentId ?? new Uint8Array());
    expected.set(key, BigInt(w.amount));
  }
  if (integrated !== null && (n !== 1 || selfs.length !== 0)) return bad('integrated-not-alone', 'a payout to an integrated address must be alone', false);

  // --- the transaction ---------------------------------------------------------------------------
  const d = i.descriptions[0];
  if (i.descriptions.length !== 1 || d === undefined) return bad('tx-count', `the set holds ${i.descriptions.length} transactions, expected 1`, true);
  if (d.unlockTime !== 0n) return bad('unlock-time', 'the transaction has a non-zero unlock time', true);
  if (d.ringSize !== RING_SIZE || d.dummyOutputs !== 0) return bad('shape', `ring size ${d.ringSize}, dummy outputs ${d.dummyOutputs}`, true);
  if (d.amountIn < d.amountOut || d.fee !== d.amountIn - d.amountOut || d.fee <= 0n) return bad('fee-mismatch', 'fee is not inputs minus outputs', true);

  const shares = feeShares(d.fee, n);
  if (shares.some((s) => s > i.maxFeePerPayout)) return bad('fee-too-high', `fee share ${shares[0]} is above MAX_FEE_PER_PAYOUT ${i.maxFeePerPayout}`, false);
  i.plan.withdrawals.forEach((w, idx) => expected.set(addressKey(w.address), BigInt(w.amount) - (shares[idx] ?? 0n)));
  if ([...expected.values()].some((a) => a <= 0n)) return bad('fee-exceeds-amount', 'a payout would be zero or negative after the fee', false);
  if (selfs.length > 0) expected.set(vaultKey, sum(selfs));

  const zeroPid = /^0*$/.test(d.paymentId);
  if (integrated === null ? !zeroPid : !zeroPid && d.paymentId !== integrated) return bad('payment-id', 'unexpected payment id', true);
  const actual = new Map<string, bigint>();
  for (const rec of d.recipients) {
    let key: string;
    try {
      key = addressKey(rec.address, integrated !== null && !zeroPid ? d.paymentId : undefined);
    } catch {
      return bad('bad-recipient', 'a recipient address cannot be decoded', true);
    }
    actual.set(key, (actual.get(key) ?? 0n) + rec.amount);
  }
  for (const [key, amount] of actual) {
    const want = expected.get(key);
    if (want === undefined) return bad('extra-recipient', 'the transaction pays a recipient that is not in the plan', true);
    if (want !== amount) return bad('wrong-amount', `a recipient gets ${amount}, expected ${want}`, true);
  }
  for (const key of expected.keys()) if (!actual.has(key)) return bad('missing-recipient', 'a planned payout is not in the transaction', true);

  if (d.changeAmount > 0n ? d.changeAddress !== i.vaultAddress : d.changeAddress !== '' && d.changeAddress !== i.vaultAddress) {
    return bad('change-not-to-vault', 'change does not return to the vault', true);
  }
  if (sum(d.recipients.map((r) => r.amount)) + d.changeAmount !== d.amountOut) return bad('sum-mismatch', 'recipients plus change is not the output total', true);

  // --- the inputs --------------------------------------------------------------------------------
  const mine = new Map(i.outputs.map((o) => [o.pubkey, o]));
  const inputs: SetInput[] = [];
  let totalIn = 0n;
  for (const s of d.sources) {
    const o = mine.get(s.pubkey);
    if (!o || o.amount !== s.amount || o.spent || !o.unlocked || o.frozen || o.keyImage === '') {
      return bad('unknown-input', `input ${s.pubkey} is not a spendable vault output in this signer's wallet`, false);
    }
    if (inputs.some((x) => x.pubkey === s.pubkey)) return bad('input-twice', 'an input is listed twice', true);
    inputs.push({ pubkey: s.pubkey, keyImage: o.keyImage });
    totalIn += s.amount;
  }
  if (inputs.length === 0 || totalIn !== d.amountIn) return bad('input-sum', 'inputs do not add up to the input total', true);

  const setId = sha256Hex(
    toJson({
      inputs: inputs.map((x) => x.pubkey).sort(),
      extra: d.extra,
      fee: d.fee.toString(),
      change: d.changeAmount.toString(),
      recipients: [...actual].map(([k, a]) => [k, a.toString()]).sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1)),
    }),
  );
  return { ok: true, setId, inputs, fee: d.fee, extra: d.extra, shares, leftVault: d.amountIn - d.changeAmount - sum(selfs) };
}

/** Hash over the ordered output list: all signers of a round must see the same outputs in the same order. */
export function outputsDigest(outputs: readonly VaultOutput[]): string {
  return sha256Hex(outputs.map((o) => `${o.pubkey}:${o.amount}:${o.txid}:${o.globalIndex}:${o.blockHeight}`).join('\n'));
}
