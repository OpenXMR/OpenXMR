// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Golden vectors of the pure decision logic, for the Rust port (signer-rs/src/tests/golden.rs).
 *
 * Writes signer-rs/src/tests/vectors/golden-typescript.json: inputs and what THIS TypeScript code answers
 * for them. The Rust tests read the file and must give the same answers, byte for byte.
 *
 *   cd signer && npx vitest run --config test/golden/vitest.config.ts
 *
 * The file is deterministic: random inputs come from a seeded generator (mulberry32), the clock is fixed,
 * and `randomBytes` of node:crypto is replaced by a fixed sequence while the peer envelopes are made (so
 * that `seal` and `makeEnvelope` themselves run, with known nonces). Only the public Anvil test keys are
 * used. A bigint is written as a decimal string, a JavaScript number as a JSON number.
 */
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { decodeAddress, deriveSubaddress, encodeAddress, toHex, type Network } from '@xmrdex/xmr-utils';
import { getAddress, type Address, type Hex } from 'viem';
import { expect, it, vi } from 'vitest';
import { signAnswer, SIGNED_PREFIX, type AnswerPayload } from '../../src/api/signed.js';
import { ceremonyIdOf, configuredSigners, loadConfig, onlineSigners, sortAddresses, vaultParticipants, type Env } from '../../src/config.js';
import { attestChecks, beats, confirmationsOf, firstSightChecks, laneOf, routeAmountsByBlock, type LaneSettings } from '../../src/deposits/rules.js';
import { digestOf, limitsHash, recoverSigner, requestHash, requestsHash, signMessage, signersHash, type BridgeDomain, type BridgeMessage, type Limits } from '../../src/evm/eip712.js';
import { makeEnvelope, open, pairKey, publicKeyOf, seal, signingText, verifyEnvelope, type Envelope } from '../../src/peer/crypto.js';
import { Store, type PayoutSet, type SetPlan, type WithdrawalRow } from '../../src/store/store.js';
import type { TransferDescription, VaultKeys, VaultOutput } from '../../src/vault/backend.js';
import { acceptsLeader, isLeaderNow, leaderOf, secondsLeftInSlot, slotOf } from '../../src/withdrawals/leader.js';
import { addressKey, belongsToVault, decideWithdrawal, feeShares, isIntegrated, outputsDigest, planSelfPayments, selectBatch, verifyTransfer, type Payable } from '../../src/withdrawals/plan.js';
import { syncSettings } from '../../src/withdrawals/processor.js';
import { requestHashOf } from '../../src/withdrawals/reader.js';
import { BRIDGE, hex32, integratedAddress, output, TEST_ADDRESSES, TEST_KEYS, testEnv, VAULT_KEYS, XMR, xmrAddress } from '../unit/helpers.js';

// --- fixed "randomness" ------------------------------------------------------------------------------
const fixed = vi.hoisted(() => ({ next: null as ((n: number) => Uint8Array) | null }));
vi.mock('node:crypto', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:crypto')>();
  return { ...real, randomBytes: (n: number) => (fixed.next ? Buffer.from(fixed.next(n)) : real.randomBytes(n)) };
});

/** mulberry32: a small seeded generator. The same seed gives the same sequence everywhere. */
function rng(seed: number) {
  let s = seed >>> 0;
  const u32 = (): number => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };
  const int = (n: number): number => Math.floor((u32() / 4294967296) * n);
  const bytes = (n: number): Uint8Array => Uint8Array.from({ length: n }, () => u32() & 0xff);
  const hex = (n: number): string => toHex(bytes(n));
  /** A number below 2^bits. */
  const big = (bits: number): bigint => BigInt(`0x${hex(Math.ceil(bits / 8))}`) & ((1n << BigInt(bits)) - 1n);
  const pick = <T>(list: readonly T[]): T => list[int(list.length)] as T;
  return { int, bytes, hex, big, pick };
}

// --- JSON ------------------------------------------------------------------------------------------
/** bigint -> decimal string, bytes -> hex, Map -> list of pairs; everything else as it is. */
function plain(v: unknown): unknown {
  if (typeof v === 'bigint') return v.toString();
  if (v instanceof Uint8Array) return toHex(v);
  if (v instanceof Map) return [...v].map(([k, x]) => [plain(k), plain(x)]);
  if (Array.isArray(v)) return v.map(plain);
  if (v !== null && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]));
  return v;
}
/** What a call answers, or what it throws. */
function outcome(fn: () => unknown): unknown {
  try {
    return { ok: plain(fn()) };
  } catch (e) {
    return { throws: { name: (e as Error).name, message: (e as Error).message } };
  }
}
/** The root, the groups and the lists of cases are broken into lines; one case is one line. */
function lines(v: unknown, level: number): string {
  if (level > 0 && Array.isArray(v) && v.length > 0) return `[\n${v.map((x) => lines(x, level - 1)).join(',\n')}\n]`;
  if (level > 0 && v !== null && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length > 0) {
    return `{\n${Object.entries(v).map(([k, x]) => `${JSON.stringify(k)}: ${lines(x, level - 1)}`).join(',\n')}\n}`;
  }
  return JSON.stringify(v);
}
/**
 * Replaces every string of 24 characters or more that occurs twice or more in `cases` by "@<index>" into
 * the returned table (addresses and keys repeat a lot). No other string starts with "@".
 */
function intern(cases: unknown[]): { strings: string[]; cases: unknown[] } {
  const count = new Map<string, number>();
  const walk = (v: unknown, f: (s: string) => unknown): unknown => {
    if (typeof v === 'string') return f(v);
    if (Array.isArray(v)) return v.map((x) => walk(x, f));
    if (v !== null && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, f)]));
    return v;
  };
  walk(cases, (s) => {
    if (s.startsWith('@')) throw new Error('a string starts with @');
    if (s.length >= 24) count.set(s, (count.get(s) ?? 0) + 1);
    return s;
  });
  const strings = [...count].filter(([, n]) => n >= 2).map(([s]) => s);
  const index = new Map(strings.map((s, i) => [s, i]));
  return { strings, cases: walk(cases, (s) => (index.has(s) ? `@${index.get(s)}` : s)) as unknown[] };
}
const ascii = (s: string): string => s.replace(/[^\x00-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

const U64_MAX = (1n << 64n) - 1n;
const A = TEST_ADDRESSES as Address[];
const VAULT = VAULT_KEYS.address;
const vaultDecoded = decodeAddress(VAULT);
const VAULT_INTEGRATED = encodeAddress({ network: 'mainnet', type: 'integrated', spendPub: vaultDecoded.spendPub, viewPub: vaultDecoded.viewPub, paymentId: 'a1a2a3a4a5a6a7a8' });
const vaultSub = (major: number, minor: number): string => deriveSubaddress({ spendPub: VAULT_KEYS.spendPub, viewPriv: VAULT_KEYS.viewPriv, major, minor, network: 'mainnet' });
const badChecksum = (address: string): string => `${address.slice(0, -1)}${address.endsWith('1') ? '2' : '1'}`;

// =====================================================================================================
// 1. withdrawals/plan.ts
// =====================================================================================================
interface Verify {
  descriptions: TransferDescription[];
  plan: SetPlan;
  vaultAddress: string;
  network: Network;
  outputs: VaultOutput[];
  maxFeePerPayout: bigint;
  maxSelfPayments: number;
  minSplitAmount: bigint;
}
interface BaseOptions {
  seed: number;
  n: number;
  selfs?: bigint[];
  inputs?: number;
  integrated?: 'zero' | 'empty' | 'match';
  change?: 'some' | 'zero-empty' | 'zero-vault';
  /** The self-payments arrive as one output instead of one each. */
  mergeSelfs?: boolean;
  /** The first payout arrives as two outputs to the same address. */
  split?: boolean;
  reverse?: boolean;
}

/** A transfer that `verifyTransfer` accepts, with its plan and the wallet's outputs. */
function baseCase(o: BaseOptions): Verify {
  const r = rng(1000 + o.seed);
  const selfs = o.selfs ?? [];
  const withdrawals = Array.from({ length: o.n }, (_, i) => ({
    id: String(o.seed * 100 + i + 1),
    address: o.integrated ? integratedAddress(40 + o.seed) : xmrAddress(100 + o.seed * 20 + i, 'mainnet', i % 3 === 2 ? 'subaddress' : 'standard'),
    amount: (BigInt(1 + r.int(5)) * XMR + BigInt(r.int(1_000_000))).toString(),
  }));
  const fee = 30_000_000n + BigInt(r.int(1000));
  const shares = feeShares(fee, o.n);
  const recipients: { address: string; amount: bigint }[] = [];
  withdrawals.forEach((w, i) => {
    const address = o.integrated === 'match' ? xmrAddress(40 + o.seed) : w.address;
    const amount = BigInt(w.amount) - (shares[i] as bigint);
    if (o.split && i === 0) recipients.push({ address, amount: 1_000n }, { address, amount: amount - 1_000n });
    else recipients.push({ address, amount });
  });
  if (o.mergeSelfs && selfs.length > 0) recipients.push({ address: VAULT, amount: selfs.reduce((a, b) => a + b, 0n) });
  else for (const s of selfs) recipients.push({ address: VAULT, amount: s });
  if (o.reverse) recipients.reverse();
  const paid = recipients.reduce((a, x) => a + x.amount, 0n);
  const k = o.inputs ?? 1;
  const needed = paid + fee;
  const change = o.change ?? 'some';
  const inputAmounts = Array.from({ length: k }, (_, j) => (change === 'some' ? needed / BigInt(k) + XMR / 2n + BigInt(j) : j < k - 1 ? needed / BigInt(k) : needed - (needed / BigInt(k)) * BigInt(k - 1)));
  const mine = inputAmounts.map((amount, j) => output(o.seed * 10 + j, { amount }));
  const amountIn = inputAmounts.reduce((a, b) => a + b, 0n);
  const d: TransferDescription = {
    amountIn, amountOut: amountIn - fee, changeAddress: change === 'zero-empty' ? '' : VAULT, changeAmount: amountIn - needed, dummyOutputs: 0, extra: r.hex(33 + r.int(12)), fee,
    paymentId: o.integrated === 'match' ? '0102030405060708' : o.integrated === 'empty' ? '' : '0000000000000000', recipients, ringSize: 16,
    sources: mine.map((x) => ({ pubkey: x.pubkey, amount: x.amount, globalIndex: x.globalIndex })), unlockTime: 0n,
  };
  return {
    descriptions: [d], plan: { withdrawals, selfPayments: selfs.map(String) }, vaultAddress: VAULT, network: 'mainnet',
    outputs: [output(900 + o.seed, { spent: true }), ...mine, output(950 + o.seed, { amount: 7n * XMR })],
    maxFeePerPayout: 10_000_000_000n, maxSelfPayments: 7, minSplitAmount: XMR / 10n,
  };
}

/**
 * The input as JSON, with its lists in a short form: a recipient is [address, amount], a source is
 * [pubkey, amount, globalIndex], a planned withdrawal is [id, address, amount], and an output of the wallet
 * is [pubkey, amount, keyImage, spent, unlocked, frozen] (the fields the check reads).
 */
const verifyInput = (i: Verify): unknown => ({
  descriptions: i.descriptions.map((d) => ({ ...(plain(d) as object), recipients: d.recipients.map((x) => [x.address, x.amount.toString()]), sources: d.sources.map((x) => [x.pubkey, x.amount.toString(), x.globalIndex]) })),
  plan: { withdrawals: i.plan.withdrawals.map((w) => [w.id, w.address, w.amount]), selfPayments: i.plan.selfPayments },
  vaultAddress: i.vaultAddress, network: i.network, outputs: i.outputs.map((o) => [o.pubkey, o.amount.toString(), o.keyImage, o.spent, o.unlocked, o.frozen]),
  maxFeePerPayout: i.maxFeePerPayout.toString(), maxSelfPayments: i.maxSelfPayments, minSplitAmount: i.minSplitAmount.toString(),
});

type Mutation = [name: string, change: (i: Verify, d: TransferDescription) => void];
const first = <T>(list: T[]): T => list[0] as T;
const last = <T>(list: T[]): T => list[list.length - 1] as T;
const MUTATIONS: Mutation[] = [
  // the plan
  ['empty-plan: no withdrawals', (i) => (i.plan.withdrawals = [])],
  ['too-many: self-payments fill the batch', (i) => (i.plan.selfPayments = [...i.plan.selfPayments, ...Array.from({ length: 16 - i.plan.withdrawals.length - i.plan.selfPayments.length }, () => XMR.toString())])],
  ['too-many: sixteen withdrawals', (i) => { while (i.plan.withdrawals.length + i.plan.selfPayments.length < 16) i.plan.withdrawals.push({ id: String(9000 + i.plan.withdrawals.length), address: xmrAddress(700 + i.plan.withdrawals.length), amount: XMR.toString() }); }],
  ['duplicate-id: the last id is the first again', (i) => { if (i.plan.withdrawals.length === 1) i.plan.withdrawals.push({ ...first(i.plan.withdrawals), address: xmrAddress(777) }); last(i.plan.withdrawals).id = first(i.plan.withdrawals).id; }],
  ['self-payments: more than allowed', (i) => (i.maxSelfPayments = i.plan.selfPayments.length - 1)],
  ['self-payments: one more than allowed', (i) => { i.plan.selfPayments.push(XMR.toString()); i.maxSelfPayments = i.plan.selfPayments.length - 1; }],
  ['self-payments: one below the smallest split', (i) => i.plan.selfPayments.push((i.minSplitAmount - 1n).toString())],
  ['self-payments: zero with no smallest split', (i) => { i.minSplitAmount = 0n; i.plan.selfPayments.push('0'); }],
  ['bad-address: testnet address', (i) => (first(i.plan.withdrawals).address = xmrAddress(5, 'testnet'))],
  ['bad-address: stagenet subaddress', (i) => (last(i.plan.withdrawals).address = xmrAddress(6, 'stagenet', 'subaddress'))],
  ['bad-address: wrong checksum', (i) => (first(i.plan.withdrawals).address = badChecksum(first(i.plan.withdrawals).address))],
  ['bad-address: garbage', (i) => (last(i.plan.withdrawals).address = 'not a monero address')],
  ['bad-address: empty', (i) => (first(i.plan.withdrawals).address = '')],
  ['bad-address: the signer runs on stagenet', (i) => (i.network = 'stagenet')],
  ['address-twice: the vault itself', (i) => (first(i.plan.withdrawals).address = VAULT)],
  ['address-twice: the same address again', (i) => { if (i.plan.withdrawals.length === 1) i.plan.withdrawals.push({ id: '9999', address: '', amount: XMR.toString() }); last(i.plan.withdrawals).address = first(i.plan.withdrawals).address; }],
  ['plan: a subaddress of the vault', (i) => (first(i.plan.withdrawals).address = vaultSub(0, 3))],
  ['plan: the vault as an integrated address', (i) => (first(i.plan.withdrawals).address = VAULT_INTEGRATED)],
  ['integrated-not-alone: with another payout', (i) => { i.plan.withdrawals.push({ id: '9998', address: integratedAddress(55), amount: (2n * XMR).toString() }); }],
  ['integrated-not-alone: first of the batch', (i) => { i.plan.withdrawals.unshift({ id: '9997', address: integratedAddress(56), amount: (2n * XMR).toString() }); }],
  ['integrated-not-alone: with a self-payment', (i) => { i.plan.withdrawals = [{ id: '9996', address: integratedAddress(57), amount: (2n * XMR).toString() }]; i.plan.selfPayments = [XMR.toString()]; }],
  // the transaction
  ['tx-count: no transaction', (i) => (i.descriptions = [])],
  ['tx-count: two transactions', (i, d) => (i.descriptions = [d, structuredClone(d)])],
  ['unlock-time: 1', (_i, d) => (d.unlockTime = 1n)],
  ['unlock-time: a height far away', (_i, d) => (d.unlockTime = 4_000_000n)],
  ['shape: ring size 11', (_i, d) => (d.ringSize = 11)],
  ['shape: ring size 17', (_i, d) => (d.ringSize = 17)],
  ['shape: one dummy output', (_i, d) => (d.dummyOutputs = 1)],
  ['fee-mismatch: fee one more', (_i, d) => (d.fee += 1n)],
  ['fee-mismatch: fee one less', (_i, d) => (d.fee -= 1n)],
  ['fee-mismatch: no fee', (_i, d) => { d.amountOut = d.amountIn; d.fee = 0n; }],
  ['fee-mismatch: outputs above inputs', (_i, d) => (d.amountOut = d.amountIn + 1n)],
  ['fee-too-high: bound one below the share', (i, d) => (i.maxFeePerPayout = first(feeShares(d.fee, Math.max(1, i.plan.withdrawals.length))) - 1n)],
  ['fee at the bound exactly', (i, d) => (i.maxFeePerPayout = first(feeShares(d.fee, Math.max(1, i.plan.withdrawals.length))))],
  ['fee-exceeds-amount: a payout as large as its share', (i, d) => (last(i.plan.withdrawals).amount = last(feeShares(d.fee, i.plan.withdrawals.length)).toString())],
  ['fee-exceeds-amount: a payout of 1', (i) => (first(i.plan.withdrawals).amount = '1')],
  ['payment-id: set', (_i, d) => (d.paymentId = '1122334455667788')],
  ['payment-id: another one', (_i, d) => (d.paymentId = '0102030405060709')],
  ['accepted: empty payment id', (_i, d) => (d.paymentId = '')],
  ['accepted: payment id of zeros of another length', (_i, d) => (d.paymentId = '0'.repeat(64))],
  ['bad-recipient: garbage', (_i, d) => (last(d.recipients).address = 'zzzz')],
  ['bad-recipient: wrong checksum', (_i, d) => (first(d.recipients).address = badChecksum(first(d.recipients).address))],
  ['extra-recipient: a stranger', (_i, d) => d.recipients.push({ address: xmrAddress(888), amount: 5n })],
  ['extra-recipient: a stranger instead of the first', (_i, d) => (first(d.recipients).address = xmrAddress(889))],
  ['extra-recipient: the same keys on testnet', (_i, d) => { const a = decodeAddress(first(d.recipients).address); first(d.recipients).address = encodeAddress({ network: 'testnet', type: a.type === 'integrated' ? 'standard' : a.type, spendPub: a.spendPub, viewPub: a.viewPub }); }],
  ['extra-recipient or wrong-amount: one more output to the vault', (_i, d) => d.recipients.push({ address: VAULT, amount: XMR })],
  ['extra-recipient: a subaddress of the vault', (_i, d) => d.recipients.push({ address: vaultSub(0, 1), amount: XMR })],
  ['wrong-amount: one piconero more', (_i, d) => (first(d.recipients).amount += 1n)],
  ['wrong-amount: one piconero less', (_i, d) => (last(d.recipients).amount -= 1n)],
  ['wrong-amount: the first is paid twice', (_i, d) => d.recipients.push({ ...first(d.recipients) })],
  ['wrong-amount: nothing', (_i, d) => (first(d.recipients).amount = 0n)],
  ['missing-recipient: the first is gone', (_i, d) => d.recipients.shift()],
  ['missing-recipient: the last is gone', (_i, d) => d.recipients.pop()],
  ['missing-recipient: nobody is paid', (_i, d) => (d.recipients = [])],
  ['missing-recipient: a planned self-payment is not made', (i) => i.plan.selfPayments.push((3n * XMR).toString())],
  ['change-not-to-vault: a stranger', (_i, d) => (d.changeAddress = xmrAddress(890))],
  ['change-not-to-vault: a subaddress of the vault', (_i, d) => (d.changeAddress = vaultSub(0, 1))],
  ['change address empty', (_i, d) => (d.changeAddress = '')],
  ['change address is the vault as an integrated address', (_i, d) => (d.changeAddress = VAULT_INTEGRATED)],
  ['sum-mismatch: output total one more', (_i, d) => { d.amountOut += 1n; d.amountIn += 1n; }],
  ['sum-mismatch: change one more', (_i, d) => (d.changeAmount += 1n)],
  ['sum-mismatch: change claimed although there is none', (_i, d) => (d.changeAmount = d.changeAmount === 0n ? 5n : 0n)],
  // the inputs
  ['unknown-input: unknown key', (_i, d) => (first(d.sources).pubkey = hex32(0xdead))],
  ['unknown-input: another amount in the wallet', (i, d) => { for (const o of i.outputs) if (o.pubkey === first(d.sources).pubkey) o.amount += 1n; }],
  ['unknown-input: spent', (i, d) => { for (const o of i.outputs) if (o.pubkey === last(d.sources).pubkey) o.spent = true; }],
  ['unknown-input: locked', (i, d) => { for (const o of i.outputs) if (o.pubkey === first(d.sources).pubkey) o.unlocked = false; }],
  ['unknown-input: frozen', (i, d) => { for (const o of i.outputs) if (o.pubkey === last(d.sources).pubkey) o.frozen = true; }],
  ['unknown-input: no key image', (i, d) => { for (const o of i.outputs) if (o.pubkey === first(d.sources).pubkey) o.keyImage = ''; }],
  ['unknown-input: the wallet has no outputs', (i) => (i.outputs = [])],
  ['unknown-input: the last entry of the wallet for this key is spent', (i, d) => i.outputs.push({ ...(i.outputs.find((o) => o.pubkey === first(d.sources).pubkey) as VaultOutput), spent: true })],
  ['a spent older entry of the wallet for this key', (i, d) => i.outputs.unshift({ ...(i.outputs.find((o) => o.pubkey === first(d.sources).pubkey) as VaultOutput), spent: true })],
  ['input-twice: the first input again', (_i, d) => d.sources.push({ ...first(d.sources) })],
  ['input-sum: no inputs', (_i, d) => (d.sources = [])],
  ['input-sum: totals one more than the inputs', (_i, d) => { d.amountIn += 1n; d.amountOut += 1n; d.changeAmount += 1n; }],
  ['input-sum: an input is missing', (i, d) => { const extra = output(990, { amount: 3n * XMR }); i.outputs.push(extra); d.amountIn += extra.amount; d.amountOut += extra.amount; d.changeAmount += extra.amount; }],
  // still accepted
  ['accepted: one more input', (i, d) => { const extra = output(991, { amount: 3n * XMR }); i.outputs.push(extra); d.sources.push({ pubkey: extra.pubkey, amount: extra.amount, globalIndex: extra.globalIndex }); d.amountIn += extra.amount; d.amountOut += extra.amount; d.changeAmount += extra.amount; d.changeAddress = VAULT; }],
  ['accepted: recipients in reverse order', (_i, d) => d.recipients.reverse()],
  ['accepted: inputs in reverse order', (_i, d) => d.sources.reverse()],
  ['accepted: another extra', (_i, d) => (d.extra = `01${'ab'.repeat(32)}`)],
  ['accepted: empty extra', (_i, d) => (d.extra = '')],
  ['accepted: another global index', (_i, d) => (first(d.sources).globalIndex += 1)],
];

function planGroup(): Record<string, unknown> {
  const r = rng(11);

  const fees = [0n, 1n, 2n, 14n, 15n, 16n, 17n, 29n, 30n, 31n, 1_000_007n, 30_000_123n, 1n << 63n, U64_MAX - 1n, U64_MAX, U64_MAX + 1n, -1n];
  const counts = [1, 2, 3, 7, 15, 16, 0, -1, 1.5];
  const feeSharesCases = fees.flatMap((fee) => counts.map((n) => ({ fee: fee.toString(), n, result: outcome(() => feeShares(fee, n)) })));
  for (const fee of [0n, 99n, 100n, 101n, 30_000_123n]) feeSharesCases.push({ fee: fee.toString(), n: 100, result: outcome(() => feeShares(fee, 100)) });

  const otherVault: VaultKeys = { address: xmrAddress(300), spendPub: toHex(decodeAddress(xmrAddress(300)).spendPub), viewPriv: `${'0'.repeat(62)}09` };
  const addresses = [
    xmrAddress(1), xmrAddress(1, 'testnet'), xmrAddress(1, 'stagenet'), xmrAddress(2, 'mainnet', 'subaddress'), xmrAddress(2, 'testnet', 'subaddress'), xmrAddress(2, 'stagenet', 'subaddress'),
    integratedAddress(1), integratedAddress(3), xmrAddress(3), VAULT, VAULT_INTEGRATED, vaultSub(0, 1), vaultSub(0, 2), vaultSub(1, 0), vaultSub(3, 7), vaultSub(0, 4294967295),
    deriveSubaddress({ spendPub: VAULT_KEYS.spendPub, viewPriv: VAULT_KEYS.viewPriv, major: 0, minor: 1, network: 'stagenet' }),
    encodeAddress({ network: 'testnet', type: 'standard', spendPub: vaultDecoded.spendPub, viewPub: vaultDecoded.viewPub }),
    deriveSubaddress({ spendPub: otherVault.spendPub, viewPriv: otherVault.viewPriv, major: 0, minor: 1, network: 'mainnet' }),
    badChecksum(xmrAddress(1)), badChecksum(integratedAddress(1)), xmrAddress(1).slice(0, -1), `${xmrAddress(1)}1`, xmrAddress(1).replace('4', 'O'), '', 'garbage', ' ', `${xmrAddress(1)} `, xmrAddress(1).toLowerCase(), '4'.repeat(95), '1'.repeat(95),
    '0x13c03FfD55853d8B68EF5dB130FA457F35950a4b', `4${'é'.repeat(94)}`,
  ];
  const addressKeyCases = addresses.flatMap((address) => [undefined, '', '0102030405060708', '0000000000000000'].map((override) => ({ address, override: override ?? null, result: outcome(() => addressKey(address, override)) })));
  const isIntegratedCases = addresses.map((address) => ({ address, result: outcome(() => isIntegrated(address)) }));
  const vaults: VaultKeys[] = [VAULT_KEYS, otherVault, { ...VAULT_KEYS, viewPriv: `${'0'.repeat(62)}09` }, { ...VAULT_KEYS, address: xmrAddress(1) }];
  const belongsCases = vaults.flatMap((vault, vi) => addresses.map((address) => ({ address, vault: vi, result: outcome(() => belongsToVault(address, vault)) })));
  // Vault keys a real vault cannot have: what happens is recorded all the same.
  const oddVaults: VaultKeys[] = [{ ...VAULT_KEYS, viewPriv: '0'.repeat(64) }, { ...VAULT_KEYS, viewPriv: 'ff'.repeat(32) }, { ...VAULT_KEYS, viewPriv: '07' }, { ...VAULT_KEYS, address: 'garbage' }];
  const belongsOddCases = oddVaults.flatMap((vault) => [xmrAddress(1), VAULT, vaultSub(0, 1)].map((address) => ({ address, vault, result: outcome(() => belongsToVault(address, vault)) })));

  const maxFee = 10_000_000_000n;
  const decideCases = addresses.flatMap((address) => (['mainnet', 'stagenet'] as Network[]).map((network) => ({ address, network, vault: 0, amount: (2n * XMR).toString(), maxFeePerPayout: maxFee.toString(), result: outcome(() => decideWithdrawal(address, network, VAULT_KEYS, 2n * XMR, maxFee)) })));
  for (const address of [xmrAddress(1), xmrAddress(2, 'mainnet', 'subaddress'), integratedAddress(1), VAULT, 'garbage']) {
    for (const [amount, bound] of [[0n, 0n], [1n, 0n], [0n, maxFee], [maxFee - 1n, maxFee], [maxFee, maxFee], [maxFee + 1n, maxFee], [U64_MAX, U64_MAX], [U64_MAX + 1n, U64_MAX], [(1n << 256n) - 1n, maxFee], [5n, 4n], [5n, 5n]] as [bigint, bigint][]) {
      decideCases.push({ address, network: 'mainnet', vault: 0, amount: amount.toString(), maxFeePerPayout: bound.toString(), result: outcome(() => decideWithdrawal(address, 'mainnet', VAULT_KEYS, amount, bound)) });
    }
  }
  decideCases.push({ address: vaultSub(0, 1), network: 'mainnet', vault: 1, amount: (2n * XMR).toString(), maxFeePerPayout: maxFee.toString(), result: outcome(() => decideWithdrawal(vaultSub(0, 1), 'mainnet', otherVault, 2n * XMR, maxFee)) });

  // selectBatch: addresses by their index in `selectBatchAddresses`; a candidate is [id, address index, amount].
  const pool = [...Array.from({ length: 20 }, (_, i) => xmrAddress(400 + i, 'mainnet', i % 4 === 3 ? 'subaddress' : 'standard')), integratedAddress(400), integratedAddress(401), integratedAddress(425), xmrAddress(400, 'testnet'), 'garbage'];
  const selectCases: unknown[] = [];
  const select = (candidates: [bigint, number, bigint][], maxCount: number): void => {
    const list: (Payable & { index: number })[] = candidates.map(([id, index, amount]) => ({ id, address: pool[index] as string, amount, index }));
    selectCases.push({ candidates: plain(candidates), maxCount, result: outcome(() => (selectBatch(list, maxCount) as typeof list).map((p) => [p.id, p.index, p.amount])) });
  };
  select([], 15);
  for (let c = 0; c < 50; c++) {
    const size = r.pick([1, 2, 3, 5, 8, 14, 15, 16, 17, 22, 30]);
    const style = r.int(6);
    const candidates: [bigint, number, bigint][] = Array.from({ length: size }, () => {
      const index = style === 0 ? r.int(pool.length) : style === 1 ? r.int(3) : style === 2 ? r.pick([...Array.from({ length: 20 }, (_, i) => i), 20, 21, 22]) : r.int(20);
      const id = style === 3 ? BigInt(r.int(6)) : r.int(8) === 0 ? r.big(256) : BigInt(r.int(1000));
      return [id, index, BigInt(1 + r.int(9)) * XMR];
    });
    if (style === 4) candidates.unshift([0n, 20 + r.int(3), XMR]);
    select(candidates, r.pick([0, 1, 2, 5, 14, 15, 15, 15, 16, 100]));
  }

  // planSelfPayments: [spendableOutputs, unlockedBalance, payoutTotal, minOutputs, minSplitAmount, freeSlots, how many, each].
  const selfCases: unknown[] = [];
  const selfPay = (spendableOutputs: number, unlockedBalance: bigint, payoutTotal: bigint, minOutputs: number, minSplitAmount: bigint, freeSlots: number): void => {
    const out = planSelfPayments({ spendableOutputs, unlockedBalance, payoutTotal, minOutputs, minSplitAmount, freeSlots });
    if (out.some((x) => x !== out[0])) throw new Error('self-payments differ');
    selfCases.push([spendableOutputs, unlockedBalance.toString(), payoutTotal.toString(), minOutputs, minSplitAmount.toString(), freeSlots, out.length, (out[0] ?? 0n).toString()]);
  };
  for (let c = 0; c < 500; c++) {
    selfPay(
      r.pick([-1, 0, 1, 1, 2, 3, 5, 8]), r.pick([0n, 1n, 2n, XMR / 2n, XMR, 3n * XMR + 1n, 10n * XMR, 123_456_789_012_345n, U64_MAX]), r.pick([0n, 0n, 1n, XMR, 3n * XMR, 3n * XMR + 1n, 10n * XMR, U64_MAX, U64_MAX + 1n]),
      r.pick([0, 1, 4, 8, 8]), r.pick([0n, 1n, XMR / 10n, XMR, U64_MAX]), r.pick([-1, 0, 1, 3, 14]),
    );
  }

  const digestCases = Array.from({ length: 12 }, (_, c) => {
    const outputs = Array.from({ length: c === 0 ? 0 : 1 + r.int(6) }, () => output(r.int(500), { amount: r.pick([0n, 1n, XMR, r.big(64), U64_MAX]), blockHeight: r.int(4_000_000), globalIndex: r.int(200_000_000), txid: r.hex(32), minor: r.int(50) }));
    return { outputs: plain(outputs), result: outputsDigest(outputs) };
  });

  // verifyTransfer
  const verifyCases: unknown[] = [];
  const seen = new Set<string>();
  const verify = (name: string, input: Verify): void => {
    const result = verifyTransfer(input);
    seen.add(result.ok ? 'ok' : result.code);
    verifyCases.push({ name, input: verifyInput(input), result: plain(result) });
  };
  // Accepted: 1 to 15 payouts, with and without self-payments, change or none, one or several inputs.
  for (let n = 1; n <= 15; n++) {
    verify(`accepted: ${n} payouts`, baseCase({ seed: n, n, inputs: 1 + (n % 3) }));
    const room = 15 - n;
    if (room > 0) verify(`accepted: ${n} payouts and ${Math.min(room, 3)} self-payments`, baseCase({ seed: 20 + n, n, selfs: Array.from({ length: Math.min(room, 3) }, (_, j) => XMR / 10n + BigInt(j)), mergeSelfs: n % 2 === 0, inputs: 2 }));
    verify(`accepted: ${n} payouts, no change, empty change address`, baseCase({ seed: 40 + n, n, change: 'zero-empty', inputs: 1 + (n % 2), reverse: true }));
    verify(`accepted: ${n} payouts, no change, change address of the vault`, baseCase({ seed: 60 + n, n, change: 'zero-vault', split: n % 2 === 1 }));
  }
  verify('accepted: 8 payouts and 7 self-payments', baseCase({ seed: 81, n: 8, selfs: Array.from({ length: 7 }, () => XMR), inputs: 5 }));
  verify('accepted: 8 payouts and 7 self-payments as one output', baseCase({ seed: 82, n: 8, selfs: Array.from({ length: 7 }, () => XMR), mergeSelfs: true, inputs: 5 }));
  for (const integrated of ['zero', 'empty', 'match'] as const) {
    verify(`accepted: integrated address, payment id ${integrated}`, baseCase({ seed: 83, n: 1, integrated }));
    verify(`accepted: integrated address, payment id ${integrated}, no change, two inputs`, baseCase({ seed: 84, n: 1, integrated, change: 'zero-empty', inputs: 2 }));
    verify(`accepted: integrated address, payment id ${integrated}, paid in two outputs`, baseCase({ seed: 85, n: 1, integrated, split: true, change: 'zero-vault' }));
  }
  // Every mutation on several accepted transfers.
  const bases: [string, BaseOptions][] = [
    ['1 payout', { seed: 91, n: 1 }],
    ['3 payouts, 2 self-payments, 3 inputs', { seed: 93, n: 3, selfs: [XMR / 10n, XMR], inputs: 3 }],
    ['4 payouts, no change, 2 inputs', { seed: 94, n: 4, change: 'zero-empty', split: true, inputs: 2 }],
    ['integrated, payment id zero', { seed: 95, n: 1, integrated: 'zero' }],
    ['integrated, payment id in the transaction', { seed: 96, n: 1, integrated: 'match', inputs: 2 }],
  ];
  for (const [baseName, options] of bases) {
    for (const [name, change] of MUTATIONS) {
      const input = baseCase(options);
      change(input, first(input.descriptions));
      verify(`${baseName} | ${name}`, input);
    }
  }
  // The mutation must hit the check it names on a plain transfer (first base).
  const firstBase = (verifyCases as unknown[]).filter((c) => (c as { name: string }).name.startsWith('1 payout | ')) as { name: string; result: { ok: boolean; code?: string } }[];
  for (const c of firstBase) {
    const want = /\| ([a-z-]+): /.exec(c.name)?.[1];
    if (want === 'accepted') expect(c.result.ok, c.name).toBe(true);
    else if (want !== undefined && want !== 'plan') expect(c.result.code, c.name).toBe(want);
  }
  for (const code of ['ok', 'empty-plan', 'too-many', 'duplicate-id', 'self-payments', 'bad-address', 'address-twice', 'integrated-not-alone', 'tx-count', 'unlock-time', 'shape', 'fee-mismatch', 'fee-too-high', 'fee-exceeds-amount',
    'payment-id', 'bad-recipient', 'extra-recipient', 'wrong-amount', 'missing-recipient', 'change-not-to-vault', 'sum-mismatch', 'unknown-input', 'input-twice', 'input-sum']) expect(seen, code).toContain(code);
  expect(verifyCases.length).toBeGreaterThanOrEqual(300);

  // Inputs the daemon never makes (the plan comes from its own store, the vault address from its own wallet).
  const oddCases: unknown[] = [];
  const odd = (name: string, change: (i: Verify, d: TransferDescription) => void): void => {
    const input = baseCase({ seed: 97, n: 2, selfs: [XMR] });
    change(input, first(input.descriptions));
    oddCases.push({ name, input: verifyInput(input), result: outcome(() => verifyTransfer(input)) });
  };
  for (const text of ['abc', '-1', '', ' 5 ', '0x10', '1e3', '1.5', '007', '+5', (XMR * 2n).toString().padStart(30, '0'), ` ${XMR} `, `0x${XMR.toString(16)}`]) {
    odd(`self-payment written as ${JSON.stringify(text)}`, (i) => (i.plan.selfPayments = [text]));
    odd(`withdrawal amount written as ${JSON.stringify(text)}`, (i) => (first(i.plan.withdrawals).amount = text));
  }
  odd('self-payment above 2^127', (i) => (i.plan.selfPayments = [(1n << 127n).toString()]));
  odd('withdrawal amount of 2^127', (i) => (first(i.plan.withdrawals).amount = (1n << 127n).toString()));
  odd('withdrawal amount of 2^128', (i) => (first(i.plan.withdrawals).amount = (1n << 128n).toString()));
  odd('withdrawal amount of 2^256', (i) => (last(i.plan.withdrawals).amount = (1n << 256n).toString()));
  odd('vault address is garbage', (i) => (i.vaultAddress = 'garbage'));
  odd('vault address is empty', (i) => (i.vaultAddress = ''));
  odd('vault address on testnet', (i) => (i.vaultAddress = encodeAddress({ network: 'testnet', type: 'standard', spendPub: vaultDecoded.spendPub, viewPub: vaultDecoded.viewPub })));
  odd('empty plan and a self-payment that is no number', (i) => { i.plan.withdrawals = []; i.plan.selfPayments = ['abc']; });
  odd('negative limit of self-payments', (i) => (i.maxSelfPayments = -1));
  odd('ids that differ only as text', (i) => { first(i.plan.withdrawals).id = '7'; last(i.plan.withdrawals).id = '07'; });
  // Self-payments come from the slot leader as decimal text of up to 78 digits (`amountList` in processor.ts):
  // a leader can name any of these. Withdrawal amounts come from the bridge.
  odd('self-payment of 2^64', (i) => (i.plan.selfPayments = [(1n << 64n).toString()]));
  odd('self-payment of 2^127 - 1', (i) => (i.plan.selfPayments = [((1n << 127n) - 1n).toString()]));
  odd('self-payment of 78 nines', (i) => (i.plan.selfPayments = ['9'.repeat(78)]));
  odd('two self-payments of 2^127 - 1', (i) => (i.plan.selfPayments = [((1n << 127n) - 1n).toString(), ((1n << 127n) - 1n).toString()]));
  odd('self-payments of 1 XMR and of 2^127 - 1', (i) => (i.plan.selfPayments = [XMR.toString(), ((1n << 127n) - 1n).toString()]));
  odd('withdrawal amount of 2^64', (i) => (first(i.plan.withdrawals).amount = (1n << 64n).toString()));
  odd('withdrawal amount of 2^127 - 1', (i) => (first(i.plan.withdrawals).amount = ((1n << 127n) - 1n).toString()));
  odd('a self-payment above 2^127 and too many of them', (i) => { i.plan.selfPayments = [(1n << 127n).toString(), XMR.toString()]; i.maxSelfPayments = 1; });
  odd('a self-payment above 2^127 in a batch that is too large', (i) => (i.plan.selfPayments = [(1n << 127n).toString(), ...Array.from({ length: 14 }, () => XMR.toString())]));

  const interned = intern([...verifyCases, ...oddCases]);
  return {
    vaults,
    feeShares: feeSharesCases, addressKey: addressKeyCases, isIntegrated: isIntegratedCases, belongsToVault: belongsCases, belongsToVaultOddKeys: belongsOddCases, decideWithdrawal: decideCases,
    selectBatchAddresses: pool, selectBatch: selectCases, planSelfPayments: selfCases, outputsDigest: digestCases,
    verifyTransferStrings: interned.strings, verifyTransfer: interned.cases.slice(0, verifyCases.length), verifyTransferOddInputs: interned.cases.slice(verifyCases.length),
  };
}

// =====================================================================================================
// 2. withdrawals/leader.ts
// =====================================================================================================
function leaderGroup(): Record<string, unknown> {
  const sorted = sortAddresses(A.slice(0, 3));
  const sets: Address[][] = [sorted, sortAddresses(A).map((a) => a.toLowerCase() as Address), [A[1] as Address], []];
  const T = 1_700_000_040_000; // a slot boundary for 5 s and 60 s slots
  const times = [0, 1, 999, 1000, 4999, 5000, 59_999, 60_000, 60_001, 119_500, T - 1, T, T + 1, 1_700_000_029_999, 1_700_000_030_000, -1, -60_000, -60_001, 8_999_999_999_999_999, Number.MAX_SAFE_INTEGER];
  const slotLengths = [1, 5, 60, 61, 3600, 86_400];
  const bits = (x: number): string => new BigUint64Array(new Float64Array([x]).buffer)[0]!.toString(16).padStart(16, '0');

  const slotOfCases = times.flatMap((t) => slotLengths.map((s) => [t, s, slotOf(t, s)]));
  const leftCases = times.flatMap((t) => slotLengths.map((s) => [t, s, secondsLeftInSlot(t, s), bits(secondsLeftInSlot(t, s))]));
  const slots = [0, 1, 2, 3, 4, 5, 7, 28_333_334, 28_333_335, 340_000_008, Number.MAX_SAFE_INTEGER, -1, -3];
  const leaderOfCases = sets.flatMap((set, si) => slots.map((slot) => [si, slot, outcome(() => leaderOf(set, slot))]));
  const isLeaderCases = sets.flatMap((set, si) => [0, 59_999, 60_000, 120_000, T, T + 60_000, T + 120_000, -1].flatMap((t) => [5, 60].flatMap((s) => [...set.map((a) => a.toUpperCase().replace('0X', '0x')), A[3] as string].map((me) => [si, me, t, s, outcome(() => isLeaderNow(set, me as Address, t, s))]))));

  /** true, false, or the message of the error. */
  const answer = (fn: () => boolean): boolean | string => { try { return fn(); } catch (e) { return (e as Error).message; } };
  // [set, sender (index into `senders`), slot, now, slot seconds, skew seconds, answer]
  const accepts: unknown[] = [];
  const senders: string[] = [];
  const senderIndex = (a: string): number => (senders.includes(a) ? senders.indexOf(a) : senders.push(a) - 1);
  for (const [si, set] of sets.entries()) {
    if (set.length === 1) continue;
    for (const t of [T - 30_001, T - 2001, T - 2000, T - 1, T, T + 1999, T + 2000]) {
      for (const s of [5, 60]) {
        for (const skew of [0, 2, 30]) {
          const now = slotOf(t, s);
          for (const slot of [now - 7, now - 2, now - 1, now, now + 1, now + 2, now + 6]) {
            const leader = set.length > 0 && slot >= 0 ? (leaderOf(set, slot) as string) : (A[0] as string);
            const other = set.length > 1 ? (set[(Math.abs(slot) + 1) % set.length] as string) : (A[3] as string);
            for (const sender of [slot % 2 === 0 ? leader.toLowerCase() : leader, other]) accepts.push([si, senderIndex(sender), slot, t, s, skew, answer(() => acceptsLeader(set, sender as Address, slot, t, s, skew))]);
          }
        }
      }
    }
  }
  for (const slot of [-1, 1.5, 2 ** 53, Number.MAX_SAFE_INTEGER]) accepts.push([0, senderIndex(sorted[0] as string), slot, T, 60, 2, answer(() => acceptsLeader(sorted, sorted[0] as Address, slot, T, 60, 2))]);
  for (const t of [T, T + 1]) accepts.push([2, senderIndex(A[1] as string), slotOf(t, 60), t, 60, 2, answer(() => acceptsLeader(sets[2] as Address[], A[1] as Address, slotOf(t, 60), t, 60, 2))]);
  return { sets, senders, slotOf: slotOfCases, secondsLeftInSlot: leftCases, leaderOf: leaderOfCases, isLeaderNow: isLeaderCases, acceptsLeader: accepts };
}

// =====================================================================================================
// 3. deposits/rules.ts
// =====================================================================================================
function rulesGroup(): Record<string, unknown> {
  const r = rng(33);
  // [major, minor, amount, frozen, unlockTime, transferType, doubleSpendSeen, verdict]
  const firstSight = Array.from({ length: 260 }, () => {
    const o = output(r.int(100), {
      major: r.pick([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 2]), minor: r.pick([0, 1, 1, 1, 2, 2, 7, 7, 9, 4_000_000]), amount: r.pick([0n, 1n, XMR, XMR, XMR, U64_MAX]), frozen: r.pick([false, false, false, false, true]),
      unlockTime: r.pick([null, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 1n, 500n, U64_MAX]), transferType: r.pick([null, 'in', 'in', 'in', 'in', 'in', 'in', 'in', 'in', 'block', 'out', '', 'IN']), doubleSpendSeen: r.pick([null, false, false, false, false, false, false, true]),
    });
    return [o.major, o.minor, o.amount.toString(), o.frozen, o.unlockTime === null ? null : o.unlockTime.toString(), o.transferType, o.doubleSpendSeen, firstSightChecks(o)];
  });
  // [amount, minDeposit, blockHeight, route first seen or null, verdict]
  const attest = Array.from({ length: 160 }, () => {
    const amount = r.pick([0n, 1n, XMR / 1000n - 1n, XMR / 1000n, XMR / 1000n + 1n, XMR, U64_MAX]);
    const minDeposit = r.pick([0n, 1n, XMR / 1000n, XMR, U64_MAX, U64_MAX + 1n, (1n << 256n) - 1n]);
    const blockHeight = r.pick([0, 49, 50, 51, 90, 3_000_000]);
    const route = r.pick([null, 0, 49, 50, 51, 90, 91, 3_000_001]);
    return [amount.toString(), minDeposit.toString(), blockHeight, route, attestChecks({ amount, minDeposit, blockHeight, route: route === null ? null : { firstSeenHeight: route } })];
  });
  const heights = [0, 1, 89, 90, 91, 3_000_000];
  const indexes = [0, 1, 699, 700, 701, 200_000_000];
  const beatsCases = Array.from({ length: 120 }, () => {
    const a = { blockHeight: r.pick(heights), globalIndex: r.pick(indexes) };
    const b = { blockHeight: r.pick(heights), globalIndex: r.pick(indexes) };
    return [[a.blockHeight, a.globalIndex], [b.blockHeight, b.globalIndex], beats(a, b)];
  });
  const confirmations = [0, 1, 89, 90, 91, 100, 3_000_000, Number.MAX_SAFE_INTEGER].flatMap((daemon) => [0, 1, 90, 91, 100, 3_000_001].map((block) => [daemon, block, confirmationsOf(daemon, block)]));

  const lanes = Array.from({ length: 40 }, (_, c) => {
    const base = 1000 + r.int(50);
    const span = r.pick([3, 8, 20, 40]);
    // [major, minor, amount, blockHeight]
    const rows = Array.from({ length: c === 0 ? 0 : 1 + r.int(40) }, () => [r.pick([0, 0, 0, 0, 0, 1]), r.pick([0, 1, 1, 2, 3, 9]), r.pick([1n, XMR / 2n, XMR, 3n * XMR, 10n * XMR, 49n * XMR, U64_MAX]), base + r.int(span)] as [number, number, bigint, number]);
    const settings: LaneSettings = { fastConfirmations: r.pick([10, 12, 20]), slowConfirmations: r.pick([20, 60, 720]), largeAmount: r.pick([0n, 1n, XMR, 10n * XMR, 50n * XMR, 100n * XMR, U64_MAX]), windowBlocks: r.pick([0, 1, 2, 3, 5, 10, 12]) };
    const byBlock = routeAmountsByBlock(rows.map(([major, minor, amount, blockHeight]) => ({ major, minor, amount, blockHeight })));
    const asked = [...new Set([base - 13, base - 1, base, base + 1, base + 2, base + span - 1, base + span, base + span + 11, ...rows.slice(0, 6).map((x) => x[3])])].sort((a, b) => a - b);
    return {
      outputs: plain(rows), settings: plain(settings), byBlock: plain([...byBlock].sort((a, b) => a[0] - b[0])),
      lanes: asked.map((h) => { const v = laneOf(h, byBlock, settings); return [h, v.lane, v.required, v.windowAmount.toString()]; }),
    };
  });
  return { firstSightChecks: firstSight, attestChecks: attest, beats: beatsCases, confirmationsOf: confirmations, lanes };
}

// =====================================================================================================
// 4. evm/eip712.ts
// =====================================================================================================
async function eip712Group(): Promise<Record<string, unknown>> {
  const r = rng(44);
  const U256_MAX = (1n << 256n) - 1n;
  const bytes32 = (): Hex => `0x${r.hex(32)}`;
  const address = (): Address => getAddress(`0x${r.hex(20)}`);
  const domains: BridgeDomain[] = [{ chainId: 31337, verifyingContract: BRIDGE }, { chainId: 1, verifyingContract: getAddress('0x00000000219ab540356cbb839cbe05303d7705fa') }];
  // style 0: random, 1: random, 2: the largest values, 3: the smallest values
  const u = (bits: number, style: number): bigint => (style === 2 ? (1n << BigInt(bits)) - 1n : style === 3 ? 0n : r.big(r.pick([bits, bits, 16, 40])) & ((1n << BigInt(bits)) - 1n));
  const admin = (style: number) => ({ nonce: u(256, style), deadline: u(64, style), epoch: u(64, style) });
  const zero32: Hex = `0x${'0'.repeat(64)}`;
  const max32: Hex = `0x${'f'.repeat(64)}`;
  const b32 = (style: number): Hex => (style === 2 ? max32 : style === 3 ? zero32 : bytes32());
  const makers: ((style: number) => BridgeMessage)[] = [
    (s) => ({ primaryType: 'Mint', message: { outPubKey: b32(s), txid: b32(s), routeIndex: Number(u(32, s)), recipient: s === 3 ? '0x0000000000000000000000000000000000000000' : address(), amount: u(256, s), attempt: Number(u(32, s)), epoch: u(64, s) } }),
    (s) => ({ primaryType: 'WithdrawalsPaid', message: { requestsHash: b32(s), xmrTxid: b32(s), epoch: u(64, s) } }),
    (s) => ({ primaryType: 'Refund', message: { id: u(256, s), requestHash: b32(s), epoch: u(64, s) } }),
    (s) => ({ primaryType: 'RotateSigners', message: { signersHash: b32(s), threshold: Number(u(8, s)), ...admin(s) } }),
    (s) => ({ primaryType: 'RecoveryRotation', message: { signersHash: b32(s), threshold: Number(u(8, s)), ...admin(s) } }),
    (s) => ({ primaryType: 'SetVaultKeys', message: { spendPub: b32(s), viewPriv: b32(s), ...admin(s) } }),
    (s) => ({ primaryType: 'SetLimits', message: { limitsHash: b32(s), ...admin(s) } }),
    (s) => ({ primaryType: 'Unpause', message: { pauseCount: u(64, s), ...admin(s) } }),
    (s) => ({ primaryType: 'CancelRecovery', message: { id: u(256, s), ...admin(s) } }),
  ];
  const messages: unknown[] = [];
  for (const make of makers) {
    for (let style = 0; style < 4; style++) {
      const m = make(style);
      for (const [di, d] of domains.entries()) {
        const signatures: Hex[] = [];
        for (const key of TEST_KEYS.slice(0, 3)) {
          const signature = await signMessage(key, d, m);
          expect(await recoverSigner(d, m, signature)).toBe(privateAddress(key));
          signatures.push(signature);
        }
        // What a signature made for the other domain recovers to under this one: some other address.
        const foreign = await signMessage(TEST_KEYS[0] as Hex, domains[1 - di] as BridgeDomain, m);
        messages.push({ domain: di, primaryType: m.primaryType, message: plain(m.message), digest: digestOf(d, m), signatures, foreignSignature: foreign, foreignRecovers: await recoverSigner(d, m, foreign) });
      }
    }
  }
  const xmrTexts = [xmrAddress(1), integratedAddress(2), xmrAddress(3, 'stagenet', 'subaddress'), '', 'garbage', 'café ☃', ' 4 ', 'a'.repeat(300)];
  const requestHashCases = Array.from({ length: 24 }, (_, c) => {
    const req = { requester: c % 5 === 4 ? (address().toLowerCase() as Address) : address(), amount: c === 0 ? 0n : c === 1 ? U256_MAX : r.big(r.pick([64, 256, 40])), xmrAddress: xmrTexts[c % xmrTexts.length] as string, requestedAt: c === 0 ? 0n : c === 1 ? U64_MAX : r.big(r.pick([32, 64])) };
    return { ...(plain(req) as object), result: requestHash(req) };
  });
  const requestsHashCases = [0, 1, 2, 3, 6, 15].map((n) => {
    const items = Array.from({ length: n }, () => ({ id: r.pick([0n, BigInt(r.int(1000)), r.big(256), U256_MAX]), requestHash: bytes32() }));
    return { items: plain(items), result: requestsHash(items) };
  });
  const signersHashCases = [[], [A[0]], A.slice(0, 3), sortAddresses(A), [...A].reverse(), A.map((a) => a.toLowerCase() as Address), [A[1], A[1]], Array.from({ length: 16 }, address)].map((signers) => ({ signers, result: signersHash(signers as Address[]) }));
  const limitsList: Limits[] = [
    { supplyCap: 10_000n * XMR, mintWindowCap: 500n * XMR, mintWindow: 3600n, instantMintMax: 100n * XMR, largeMintDelay: 600n, minDeposit: XMR / 1000n, minWithdrawal: XMR / 100n },
    { supplyCap: 0n, mintWindowCap: 0n, mintWindow: 0n, instantMintMax: 0n, largeMintDelay: 0n, minDeposit: 0n, minWithdrawal: 0n },
    { supplyCap: U256_MAX, mintWindowCap: U256_MAX, mintWindow: U64_MAX, instantMintMax: U256_MAX, largeMintDelay: U64_MAX, minDeposit: U256_MAX, minWithdrawal: U256_MAX },
    ...Array.from({ length: 5 }, () => ({ supplyCap: r.big(256), mintWindowCap: r.big(128), mintWindow: r.big(64), instantMintMax: r.big(96), largeMintDelay: r.big(32), minDeposit: r.big(64), minWithdrawal: r.big(256) })),
  ];
  const limitsHashCases = limitsList.map((limits) => ({ limits: plain(limits), result: limitsHash(limits) }));
  return { domains, messages, requestHash: requestHashCases, requestsHash: requestsHashCases, signersHash: signersHashCases, limitsHash: limitsHashCases };
}
const privateAddress = (key: Hex): Address => A[TEST_KEYS.indexOf(key)] as Address;

// =====================================================================================================
// 5. peer/crypto.ts
// =====================================================================================================
async function peerGroup(): Promise<Record<string, unknown>> {
  const r = rng(55);
  const publicKeys = TEST_KEYS.map(publicKeyOf);
  const pairKeys: unknown[] = [];
  for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) if (i !== j) pairKeys.push({ key: i, peer: j, result: toHex(pairKey(TEST_KEYS[i] as Hex, publicKeys[j] as Hex)) });

  const texts = ['{}', '{"slot":28333334,"height":100}', 'x', '', 'café ☃ 😀', JSON.stringify({ info: 'ab'.repeat(90) }), '﻿{"bom":true}', 'line\nbreak\ttab"quote\\'];
  const paths = ['sync/export', 'payout/sign', 'public/answer', 'a|b', ''];
  // From here on `randomBytes` gives the bytes of the seeded generator: `seal` and `makeEnvelope` run as they are.
  fixed.next = (n) => r.bytes(n);
  try {
    const boxes: unknown[] = [];
    const openErrors: unknown[] = [];
    let c = 0;
    for (let i = 0; i < 4; i++) {
      for (let j = 0; j < 4; j++) {
        if (i === j) continue;
        for (const direction of ['req', 'res'] as const) {
          const routing = { from: c % 3 === 0 ? (A[i] as string).toLowerCase() as Address : (A[i] as Address), to: A[j] as Address, ts: [1_700_000_000_000, 0, 1, -5, Number.MAX_SAFE_INTEGER][c % 5] as number, nonce: r.hex(16) };
          const path = paths[c % paths.length] as string;
          const plaintext = texts[c % texts.length] as string;
          const key = pairKey(TEST_KEYS[i] as Hex, publicKeys[j] as Hex);
          // `seal` itself runs; the one `randomBytes(24)` it makes answers this nonce.
          const expectedNonce = toHex(r.bytes(24));
          const box = sealWithNonce(expectedNonce, () => seal(key, direction, path, routing, plaintext));
          expect(box.startsWith(expectedNonce)).toBe(true);
          const theirs = pairKey(TEST_KEYS[j] as Hex, publicKeys[i] as Hex);
          const opened = outcome(() => open(theirs, direction, path, routing, box));
          boxes.push({ key: i, peer: j, direction, path, routing, plaintext, nonce: expectedNonce, box, opened });
          if (c % 4 === 0) {
            const other = direction === 'req' ? 'res' : 'req';
            const flipped = `${box.slice(0, -1)}${box.endsWith('0') ? '1' : '0'}`;
            const third = (j + 1) % 4 === i ? (j + 2) % 4 : (j + 1) % 4;
            // What is opened differs from box number `of` in the fields given here; `peer` names another pair key.
            const tries: [string, { direction?: 'req' | 'res'; path?: string; routing?: typeof routing; box?: string; peer?: number }][] = [
              ['the other direction', { direction: other }],
              ['another path', { path: `${path}x` }],
              ['another time', { routing: { ...routing, ts: routing.ts - 1 } }],
              ['another nonce', { routing: { ...routing, nonce: '00'.repeat(16) } }],
              ['sender and receiver swapped', { routing: { ...routing, from: routing.to, to: routing.from } }],
              ['sender in another case', { routing: { ...routing, from: (routing.from === routing.from.toLowerCase() ? routing.from.toUpperCase().replace('0X', '0x') : routing.from.toLowerCase()) as Address } }],
              ['the key of another pair', { peer: third }],
              ['last character changed', { box: flipped }],
              ['upper case', { box: box.toUpperCase() }],
              ['one character short', { box: box.slice(0, -1) }],
              ['only nonce and tag', { box: box.slice(0, 80) }],
              ['41 bytes', { box: box.slice(0, 82) }],
              ['empty', { box: '' }],
              ['with 0x', { box: `0x${box}` }],
            ];
            for (const [what, over] of tries) {
              const k = over.peer === undefined ? theirs : pairKey(TEST_KEYS[i] as Hex, publicKeys[over.peer] as Hex);
              openErrors.push({ of: boxes.length - 1, what, ...over, result: outcome(() => open(k, over.direction ?? direction, over.path ?? path, over.routing ?? routing, over.box ?? box)) });
            }
          }
          c++;
        }
      }
    }

    const signingTexts = Array.from({ length: 6 }, (_, k) => {
      const e = { from: A[k % 4] as Address, to: (k % 2 === 0 ? (A[(k + 1) % 4] as string).toLowerCase() : A[(k + 1) % 4]) as Address, ts: [1_700_000_000_000, 0, -1, 1, 1e15, 42][k] as number, nonce: r.hex(16), box: r.hex(41 + k * 7) };
      const path = paths[k % paths.length] as string;
      return { path, ...e, result: signingText(path, e) };
    });

    const envelopes: unknown[] = [];
    c = 0;
    for (let i = 0; i < 4; i++) {
      for (let j = 0; j < 4; j++) {
        if (i === j) continue;
        const path = paths[c % 3] as string;
        const plaintext = texts[(c * 3 + 1) % texts.length] as string;
        const now = 1_700_000_000_000 + c * 977;
        const { envelope, key } = await makeEnvelope(TEST_KEYS[i] as Hex, A[i] as Address, A[j] as Address, publicKeys[j] as Hex, path, plaintext, now);
        const sender = await verifyEnvelope(path, envelope);
        expect(sender).toBe(publicKeys[i]);
        const theirs = pairKey(TEST_KEYS[j] as Hex, sender as Hex);
        const opened = outcome(() => open(theirs, 'req', path, envelope, envelope.box));
        // The answer of the receiver, sealed with the same key and bound to the request.
        const answerText = JSON.stringify({ ok: true, n: c });
        const answer = seal(theirs, 'res', path, envelope, answerText);
        expect(open(key, 'res', path, envelope, answer)).toBe(answerText);
        // The envelope with the fields given here changed, and what `verifyEnvelope` says to it.
        const bad: [string, Partial<Envelope>][] = [
          ['another sender', { from: A[j] as Address }],
          ['another receiver', { to: A[i] as Address }],
          ['a later time', { ts: envelope.ts + 1 }],
          ['another nonce', { nonce: '11'.repeat(16) }],
          ['another body', { box: `${envelope.box.slice(0, -2)}${envelope.box.endsWith('00') ? '01' : '00'}` }],
          ['the other recovery value', { sig: `${envelope.sig.slice(0, -2)}${envelope.sig.endsWith('1b') ? '1c' : '1b'}` as Hex }],
          ['recovery value 0', { sig: `${envelope.sig.slice(0, -2)}00` as Hex }],
          ['recovery value 1', { sig: `${envelope.sig.slice(0, -2)}01` as Hex }],
          ['signature of zeros', { sig: `0x${'00'.repeat(65)}` }],
          ['signature of 64 bytes', { sig: envelope.sig.slice(0, -2) as Hex }],
          ['sender in lower case', { from: envelope.from.toLowerCase() as Address }],
          ['receiver in lower case', { to: envelope.to.toLowerCase() as Address }],
        ];
        const rejected: unknown[] = [];
        for (const [what, over] of bad) rejected.push({ what, ...over, verified: await verifyEnvelope(path, { ...envelope, ...over }) });
        const otherPath = await verifyEnvelope(`${path}/x`, envelope);
        envelopes.push({ key: i, peer: j, path, plaintext, now, envelope, pairKey: toHex(key), verified: sender, opened, answerText, answer, otherPath, variants: rejected });
        c++;
      }
    }
    return { publicKeys, pairKeys, boxes, openErrors, signingText: signingTexts, envelopes };
  } finally {
    fixed.next = null;
  }
}
/** Runs `fn` while `randomBytes` answers the given 24-byte nonce (asked for exactly once). */
function sealWithNonce(nonceHex: string, fn: () => string): string {
  const before = fixed.next;
  let asked = 0;
  fixed.next = (n) => {
    asked++;
    if (n !== 24) throw new Error('expected a 24-byte nonce');
    return Uint8Array.from(Buffer.from(nonceHex, 'hex'));
  };
  try {
    const out = fn();
    if (asked !== 1) throw new Error('randomBytes was not replaced');
    return out;
  } finally {
    fixed.next = before;
  }
}

// =====================================================================================================
// 6. settings every signer must share, the signer set, request hashes
// =====================================================================================================
function settingsGroup(): Record<string, unknown> {
  const r = rng(66);
  const peer = (j: number): string => `${A[j]}@http://signer${j + 1}.test:7100`;
  const oxide: Env = { VAULT_BACKEND: 'oxide', VAULT_URL: 'http://vault.test:7200', VAULT_API_TOKEN: 'k'.repeat(32), WALLET_PASSWORD: undefined, MONERO_WALLET_RPC_URL: undefined };
  const stranger = '0x00000000000000000000000000000000000000aa';
  const environments: [string, Env][] = [
    ['signer 0', testEnv(0)],
    ['signer 1', testEnv(1)],
    ['signer 2', testEnv(2)],
    ['signer 0, oxide', testEnv(0, oxide)],
    ['signer 0, oxide, signer 2 offline', testEnv(0, { ...oxide, OFFLINE_SIGNERS: (A[2] as string).toLowerCase() })],
    ['signer 1, oxide, signer 2 offline', testEnv(1, { ...oxide, OFFLINE_SIGNERS: A[2] })],
    ['signer 0, oxide, an offline signer that is no peer', testEnv(0, { ...oxide, PEERS: peer(1), OFFLINE_SIGNERS: A[3] })],
    ['signer 0, oxide, two offline of five', testEnv(0, { ...oxide, PEERS: `${peer(1)},${peer(2)}`, OFFLINE_SIGNERS: `${A[3]}, ${stranger}`, THRESHOLD: '3' })],
    ['signer 2, oxide, two offline of five, one of them a peer', testEnv(2, { ...oxide, PEERS: `${peer(0)},${peer(1)},${peer(3)}`, OFFLINE_SIGNERS: `${stranger},${(A[3] as string).toLowerCase()}`, THRESHOLD: '3' })],
    ['signer 3 with four peers, threshold 3', testEnv(0, { SIGNER_EVM_KEY: TEST_KEYS[3], PEERS: `${peer(0)},${peer(1)},${peer(2)},${stranger}@http://s5.test`, THRESHOLD: '3' })],
    ['single signer, oxide', testEnv(0, { ...oxide, THRESHOLD: '1', PEERS: undefined })],
    ['stagenet, other lanes', testEnv(0, { MONERO_NETWORK: 'stagenet', DEPOSIT_CONFIRMATIONS: '12', DEPOSIT_CONFIRMATIONS_LARGE: '720', DEPOSIT_LARGE_AMOUNT: '50000000000000', DEPOSIT_WINDOW_BLOCKS: '12' })],
    ['testnet, other payout settings', testEnv(0, { MONERO_NETWORK: 'testnet', SLOT_SECONDS: '5', EVM_CONFIRMATIONS: '0', PAYOUT_CONFIRMATIONS: '10000', MAX_FEE_PER_PAYOUT: '18446744073709551615', MIN_UNLOCKED_OUTPUTS: '8', MIN_SPLIT_AMOUNT: '0' })],
    ['defaults', testEnv(0, { EVM_CONFIRMATIONS: undefined, DEPOSIT_CONFIRMATIONS: undefined, PAYOUT_CONFIRMATIONS: undefined, SLOT_SECONDS: undefined })],
    ['large amount at its maximum', testEnv(2, { DEPOSIT_LARGE_AMOUNT: '18446744073709551615', MAX_FEE_PER_PAYOUT: '1', MIN_SPLIT_AMOUNT: '18446744073709551615' })],
  ];
  const configs = environments.map(([name, env]) => {
    const cfg = loadConfig(env, () => { throw new Error('no files'); });
    const set: Record<string, string> = {};
    for (const [k, v] of Object.entries(env)) if (v !== undefined) set[k] = v;
    return { name, env: set, syncSettings: Object.entries(syncSettings(cfg)), ceremonyId: ceremonyIdOf(cfg), vaultParticipants: vaultParticipants(cfg), configuredSigners: configuredSigners(cfg), onlineSigners: onlineSigners(cfg) };
  });
  const requesters = [A[3] as string, (A[3] as string).toLowerCase(), A[0] as string, getAddress(`0x${r.hex(20)}`), '0x0000000000000000000000000000000000000000'];
  const rows = Array.from({ length: 20 }, (_, c): WithdrawalRow => ({
    id: BigInt(c + 1), requester: requesters[c % requesters.length] as string, amount: c === 0 ? 0n : c === 1 ? (1n << 256n) - 1n : r.big(r.pick([40, 64, 200])),
    xmrAddress: [xmrAddress(c), integratedAddress(c), 'garbage', '', xmrAddress(c, 'stagenet', 'subaddress')][c % 5] as string, blockNumber: BigInt(900 + c), requestedAt: c === 2 ? U64_MAX : 1_700_000_000n + BigInt(c),
    decision: c % 3 === 0 ? 'refund' : 'pay', reason: c % 3 === 0 ? 'some reason' : null, chainStatus: 'pending', xmrTxid: null,
  }));
  const hashes = rows.map((w) => ({ id: w.id.toString(), requester: w.requester, amount: w.amount.toString(), xmrAddress: w.xmrAddress, blockNumber: w.blockNumber.toString(), requestedAt: w.requestedAt.toString(), decision: w.decision, reason: w.reason, result: outcome(() => requestHashOf(w)) }));
  // A requester in mixed case with a wrong checksum: viem refuses it.
  const wrong: WithdrawalRow = { ...(rows[0] as WithdrawalRow), requester: (A[3] as string).replace(/[a-f]/, (ch) => ch.toUpperCase()).replace(/[A-F](?=[^A-F]*$)/, (ch) => ch.toLowerCase()) };
  hashes.push({ id: '21', requester: wrong.requester, amount: wrong.amount.toString(), xmrAddress: wrong.xmrAddress, blockNumber: wrong.blockNumber.toString(), requestedAt: wrong.requestedAt.toString(), decision: wrong.decision, reason: wrong.reason, result: outcome(() => requestHashOf(wrong)) });
  return { configs, requestHashOf: hashes };
}

// =====================================================================================================
// 7. the conservation ledger and the payout bindings of the store
// =====================================================================================================
type Step =
  | { op: 'ledgerDeposit'; outPubkey: string; amount: bigint; note: string | null }
  | { op: 'ledgerVoidDeposit'; outPubkey: string; note: string }
  | { op: 'ledgerFunding'; ref: string; amount: bigint; note: string }
  | { op: 'ledgerFact'; kind: 'observed' | 'rebuilt-out' | 'sweep'; ref: string; amount: bigint; note: string | null }
  | { op: 'recordSet'; set: Omit<PayoutSet, 'created' | 'updated'>; leftVault: bigint }
  | { op: 'rearmSet'; setId: string; slot: number }
  | { op: 'releaseSet'; setId: string; state: 'failed' | 'released'; note: string }
  | { op: 'lockWithdrawal'; id: bigint; kind: 'payout' | 'refund' };

// Short names instead of 64 hex characters: the store takes any text, and the file stays small.
const SET_IDS = Array.from({ length: 6 }, (_, i) => `set-${i}`);
const WITHDRAWAL_IDS = [1n, 2n, 3n, 4n, 5n, 6n];
const payoutSet = (setId: string, role: PayoutSet['role'], ids: bigint[], amounts: bigint[], slot = 100): Omit<PayoutSet, 'created' | 'updated'> => ({
  setId, role, leader: (role === 'leader' ? A[0] : A[1]) as string, slot, state: role === 'observer' ? 'confirmed' : 'signing',
  plan: { withdrawals: ids.map((id, i) => ({ id: id.toString(), address: xmrAddress(Number(id)), amount: (amounts[i] as bigint).toString() })), selfPayments: [] },
  inputs: [{ pubkey: hex32(0x1000 + Number(ids[0])), keyImage: hex32(0x3000 + Number(ids[0])) }], extra: '01ab', fee: 30_000_000n, txset: role === 'observer' ? null : 'd00d', complete: role === 'observer',
  txid: role === 'observer' ? hex32(0x7000 + Number(ids[0])) : null, txidOwn: false, txKey: null, conflictTxid: null, note: null,
});

/** A step as JSON. A payout set is written as the arguments of `payoutSet` (see `exampleSets` for what that makes). */
function stepJson(step: Step): unknown {
  if (step.op !== 'recordSet') return plain(step);
  const s = step.set;
  return { op: step.op, set: SET_IDS.indexOf(s.setId), role: s.role, ids: s.plan.withdrawals.map((w) => w.id), amounts: s.plan.withdrawals.map((w) => w.amount), slot: s.slot, leftVault: step.leftVault.toString() };
}

/** Runs a script on a new store. Answers [summary, step, step, ...]: one line of the file each. */
function runLedger(name: string, script: (store: Store, r: ReturnType<typeof rng>) => Generator<Step>, seed: number): unknown[] {
  const clock = { t: 1_700_000_000_000 };
  const store = new Store(':memory:', () => clock.t);
  let known = 0;
  let before = '';
  const steps: unknown[] = [];
  for (const step of script(store, rng(seed))) {
    clock.t += 1000;
    let result: unknown;
    try {
      let value: unknown;
      if (step.op === 'ledgerDeposit') value = store.ledgerDeposit(step.outPubkey, step.amount, step.note);
      else if (step.op === 'ledgerVoidDeposit') value = store.ledgerVoidDeposit(step.outPubkey, step.note);
      else if (step.op === 'ledgerFunding') value = store.ledgerFunding(step.ref, step.amount, step.note);
      else if (step.op === 'ledgerFact') value = store.ledgerFact(step.kind, step.ref, step.amount, step.note);
      else if (step.op === 'recordSet') value = store.recordSet(step.set, step.leftVault);
      else if (step.op === 'rearmSet') value = store.rearmSet(step.setId, step.slot);
      else if (step.op === 'releaseSet') value = store.releaseSet(step.setId, step.state, step.note);
      else value = store.lockWithdrawal(step.id, step.kind);
      result = { ok: value === undefined ? null : value };
    } catch (e) {
      result = { throws: { name: (e as Error).name, message: (e as Error).message } };
    }
    const entries = store.ledgerEntries();
    const sets = SET_IDS.map((id) => { const s = store.getSet(id); return s === null ? null : [s.role, s.state, s.slot, s.note, s.created, s.updated]; });
    // sets: per set id [role, state, slot, note, created, updated] or null; bound: per withdrawal id the number of its set or null;
    // locks: per withdrawal id what it is committed to. Written only when it differs from the step before.
    const state = { sets, bound: WITHDRAWAL_IDS.map((id) => { const s = store.boundSet(id); return s === null ? null : SET_IDS.indexOf(s.setId); }), locks: WITHDRAWAL_IDS.map((id) => store.withdrawalLock(id)) };
    const stateText = JSON.stringify(state);
    steps.push({ step: stepJson(step), result, totals: plain(store.ledgerTotals()), added: plain(entries.slice(known)), ...(stateText === before ? {} : { state }) });
    before = stateText;
    known = entries.length;
  }
  const out = { name, entries: plain(store.ledgerEntries()), depositAmounts: [0, 1, 2, 3].map((n) => plain(store.ledgerDepositAmount(`out-${n}`))), empty: store.ledgerIsEmpty() };
  store.close();
  return [out, ...steps];
}

function ledgerGroup(): Record<string, unknown> {
  const scenarios: unknown[][] = [];
  const key = (n: number): string => `out-${n}`;

  scenarios.push(runLedger('by hand: deposits, payouts up to the limit, refusals, release and signing again', function* () {
    yield { op: 'recordSet', set: payoutSet(SET_IDS[0] as string, 'leader', [1n], [XMR]), leftVault: XMR };
    yield { op: 'ledgerDeposit', outPubkey: key(0), amount: 2n * XMR, note: null };
    yield { op: 'ledgerDeposit', outPubkey: key(0), amount: 3n * XMR, note: 'again' };
    yield { op: 'ledgerDeposit', outPubkey: key(1), amount: XMR, note: 'second' };
    yield { op: 'ledgerFunding', ref: 'fund:1', amount: XMR, note: 'top-up' };
    yield { op: 'ledgerFunding', ref: 'fund:1', amount: XMR, note: 'top-up again' };
    yield { op: 'recordSet', set: payoutSet(SET_IDS[0] as string, 'leader', [1n, 2n], [XMR, XMR]), leftVault: 0n };
    yield { op: 'recordSet', set: payoutSet(SET_IDS[0] as string, 'leader', [1n, 2n], [XMR, XMR]), leftVault: 4n * XMR + 1n };
    yield { op: 'recordSet', set: payoutSet(SET_IDS[0] as string, 'leader', [1n, 2n], [XMR, XMR]), leftVault: 2n * XMR };
    yield { op: 'recordSet', set: payoutSet(SET_IDS[0] as string, 'leader', [1n, 2n], [XMR, XMR]), leftVault: 2n * XMR };
    yield { op: 'recordSet', set: payoutSet(SET_IDS[1] as string, 'cosigner', [2n, 3n], [XMR, XMR]), leftVault: 2n * XMR };
    yield { op: 'recordSet', set: payoutSet(SET_IDS[1] as string, 'cosigner', [3n], [2n * XMR]), leftVault: 2n * XMR + 1n };
    yield { op: 'recordSet', set: payoutSet(SET_IDS[1] as string, 'cosigner', [3n], [2n * XMR]), leftVault: 2n * XMR };
    yield { op: 'recordSet', set: payoutSet(SET_IDS[2] as string, 'cosigner', [4n], [XMR]), leftVault: 1n };
    yield { op: 'lockWithdrawal', id: 5n, kind: 'refund' };
    yield { op: 'lockWithdrawal', id: 5n, kind: 'refund' };
    yield { op: 'lockWithdrawal', id: 5n, kind: 'payout' };
    yield { op: 'lockWithdrawal', id: 1n, kind: 'refund' };
    yield { op: 'recordSet', set: payoutSet(SET_IDS[3] as string, 'observer', [5n], [XMR]), leftVault: 9n * XMR };
    yield { op: 'recordSet', set: payoutSet(SET_IDS[3] as string, 'observer', [5n], [XMR]), leftVault: 9n * XMR };
    yield { op: 'ledgerVoidDeposit', outPubkey: key(1), note: 'reorganised' };
    yield { op: 'ledgerVoidDeposit', outPubkey: key(1), note: 'reorganised again' };
    yield { op: 'ledgerVoidDeposit', outPubkey: key(3), note: 'never counted' };
    yield { op: 'releaseSet', setId: SET_IDS[1] as string, state: 'failed', note: 'no share left the process' };
    yield { op: 'releaseSet', setId: SET_IDS[1] as string, state: 'failed', note: 'twice' };
    yield { op: 'releaseSet', setId: SET_IDS[5] as string, state: 'released', note: 'unknown set' };
    yield { op: 'recordSet', set: payoutSet(SET_IDS[4] as string, 'cosigner', [3n], [2n * XMR]), leftVault: 2n * XMR };
    yield { op: 'rearmSet', setId: SET_IDS[1] as string, slot: 107 };
    yield { op: 'releaseSet', setId: SET_IDS[4] as string, state: 'failed', note: 'gave way' };
    yield { op: 'rearmSet', setId: SET_IDS[1] as string, slot: 108 };
    yield { op: 'rearmSet', setId: SET_IDS[1] as string, slot: 109 };
    yield { op: 'rearmSet', setId: SET_IDS[0] as string, slot: 110 };
    yield { op: 'rearmSet', setId: SET_IDS[5] as string, slot: 110 };
    yield { op: 'rearmSet', setId: SET_IDS[3] as string, slot: 110 };
    yield { op: 'releaseSet', setId: SET_IDS[0] as string, state: 'released', note: 'operator: can never be mined' };
    yield { op: 'rearmSet', setId: SET_IDS[0] as string, slot: 111 };
    yield { op: 'ledgerFact', kind: 'sweep', ref: 'sweep:1', amount: 100n * XMR, note: null };
    yield { op: 'ledgerFact', kind: 'sweep', ref: 'sweep:1', amount: 100n * XMR, note: null };
    yield { op: 'ledgerFact', kind: 'rebuilt-out', ref: 'rebuilt', amount: 0n, note: 'nothing had left' };
    yield { op: 'recordSet', set: payoutSet(SET_IDS[2] as string, 'leader', [6n], [XMR]), leftVault: 1n };
    yield { op: 'ledgerDeposit', outPubkey: key(1), amount: 7n * XMR, note: 'back on the chain, other amount' };
    yield { op: 'ledgerDeposit', outPubkey: key(2), amount: -1n, note: 'negative' };
    yield { op: 'ledgerFunding', ref: 'fund:2', amount: -5n, note: 'negative' };
    yield { op: 'ledgerDeposit', outPubkey: key(2), amount: (1n << 64n) * 3n, note: 'more than 64 bits' };
  }, 0));

  scenarios.push(runLedger('by hand: a withdrawal that is to be refunded cannot be bound to a payout', function* () {
    yield { op: 'ledgerFunding', ref: 'opening', amount: 10n * XMR, note: 'opening' };
    yield { op: 'recordSet', set: payoutSet(SET_IDS[5] as string, 'cosigner', [6n], [XMR]), leftVault: -1n };
    yield { op: 'recordSet', set: payoutSet(SET_IDS[5] as string, 'observer', [6n], [XMR]), leftVault: -1n };
    yield { op: 'lockWithdrawal', id: 2n, kind: 'refund' };
    yield { op: 'recordSet', set: payoutSet(SET_IDS[0] as string, 'cosigner', [1n, 2n], [XMR, XMR]), leftVault: 2n * XMR };
    yield { op: 'recordSet', set: payoutSet(SET_IDS[0] as string, 'observer', [1n, 2n], [XMR, XMR]), leftVault: 2n * XMR };
    yield { op: 'recordSet', set: payoutSet(SET_IDS[1] as string, 'leader', [1n], [XMR]), leftVault: XMR };
    yield { op: 'releaseSet', setId: SET_IDS[0] as string, state: 'released', note: 'observer set released' };
    yield { op: 'recordSet', set: payoutSet(SET_IDS[1] as string, 'leader', [1n], [XMR]), leftVault: XMR };
    yield { op: 'recordSet', set: payoutSet(SET_IDS[2] as string, 'cosigner', [3n, 4n], [XMR, 3n * XMR]), leftVault: 4n * XMR + 30_000_000n };
    yield { op: 'releaseSet', setId: SET_IDS[2] as string, state: 'failed', note: 'failed' };
    yield { op: 'ledgerFact', kind: 'observed', ref: 'someone-else', amount: 5n * XMR, note: 'seen on the chain' };
    yield { op: 'rearmSet', setId: SET_IDS[2] as string, slot: 5 };
    yield { op: 'ledgerDeposit', outPubkey: key(0), amount: 1n, note: null };
    yield { op: 'rearmSet', setId: SET_IDS[2] as string, slot: 6 };
    yield { op: 'ledgerDeposit', outPubkey: key(1), amount: 2n * XMR, note: null };
    yield { op: 'rearmSet', setId: SET_IDS[2] as string, slot: 7 };
    yield { op: 'rearmSet', setId: SET_IDS[2] as string, slot: 8 };
  }, 0));

  for (let s = 0; s < 11; s++) {
    scenarios.push(runLedger(`random ${s}`, function* (store, r) {
      const amount = (): bigint => r.pick([1n, XMR / 2n, XMR, XMR, 2n * XMR, 5n * XMR]);
      const used = (): string[] => SET_IDS.filter((id) => store.getSet(id) !== null);
      for (let step = 0; step < 50; step++) {
        const totals = store.ledgerTotals();
        const room = totals.verifiedIn - totals.signedOut;
        const what = r.int(20);
        if (what < 3) yield { op: 'ledgerDeposit', outPubkey: key(r.int(4)), amount: amount(), note: r.pick([null, 'note']) };
        else if (what < 5) yield { op: 'ledgerVoidDeposit', outPubkey: key(r.int(4)), note: `void ${step}` };
        else if (what < 6) yield { op: 'ledgerFunding', ref: `fund:${r.int(3)}`, amount: amount(), note: `funding ${step}` };
        else if (what < 7) yield { op: 'ledgerFact', kind: r.pick(['observed', 'rebuilt-out', 'sweep']), ref: r.pick([...SET_IDS, 'rebuilt', 'sweep:a']), amount: amount(), note: r.pick([null, 'fact']) };
        else if (what < 13) {
          const count = 1 + r.int(2);
          const ids: bigint[] = [];
          while (ids.length < count) { const id = r.pick(WITHDRAWAL_IDS); if (!ids.includes(id)) ids.push(id); }
          const amounts = ids.map(() => r.pick([XMR / 2n, XMR, 2n * XMR]));
          const total = amounts.reduce((a, b) => a + b, 0n);
          const leftVault = r.pick([total, total, total, total + 30_000_000n, room > 0n ? room : total, room >= 0n ? room + 1n : total, 0n]);
          const unused = SET_IDS.filter((id) => store.getSet(id) === null);
          yield { op: 'recordSet', set: payoutSet(unused.length > 0 && r.int(8) > 0 ? r.pick(unused) : r.pick(SET_IDS), r.pick(['leader', 'cosigner', 'cosigner', 'cosigner', 'observer']), ids, amounts, 100 + step), leftVault };
        } else if (what < 16) yield { op: 'releaseSet', setId: r.pick(used().length > 0 && r.int(6) > 0 ? used() : SET_IDS), state: r.pick(['failed', 'failed', 'failed', 'released']), note: `released ${step}` };
        else if (what < 19) yield { op: 'rearmSet', setId: r.pick(used().length > 0 && r.int(6) > 0 ? used() : SET_IDS), slot: 200 + step };
        else yield { op: 'lockWithdrawal', id: r.pick(WITHDRAWAL_IDS), kind: r.pick(['payout', 'refund']) };
      }
    }, 700 + s));
  }
  const names = new Set(scenarios.flatMap((s) => (s.slice(1) as { result: { throws?: { name: string } } }[]).map((x) => x.result.throws?.name ?? 'ok')));
  for (const n of ['ok', 'LedgerRefusal', 'AlreadyBound', 'FailClosed']) expect(names, n).toContain(n);
  const example = { set: 3, role: 'observer', ids: ['2', '3'], amounts: [XMR.toString(), (2n * XMR).toString()], slot: 100, made: plain(payoutSet(SET_IDS[3] as string, 'observer', [2n, 3n], [XMR, 2n * XMR], 100)) };
  const example2 = { set: 0, role: 'leader', ids: ['6'], amounts: ['5'], slot: 7, made: plain(payoutSet(SET_IDS[0] as string, 'leader', [6n], [5n], 7)) };
  return { setIds: SET_IDS, withdrawalIds: WITHDRAWAL_IDS.map(String), depositKeys: [0, 1, 2, 3].map(key), exampleSets: [example, example2], ...Object.fromEntries(scenarios.map((s, i) => [`scenario${i}`, s])) };
}

// =====================================================================================================
// 8. api/signed.ts
// =====================================================================================================
async function signedGroup(): Promise<Record<string, unknown>> {
  const bodies: [AnswerPayload['kind'], Record<string, unknown>][] = [
    ['route', { route: 1, registered: true, covered: true, ready: true }],
    ['route', { route: 4294967295, registered: false, covered: false, ready: false }],
    ['reserves', { at: 1_700_000_000, height: 3_000_000, balance: '123456789012345', unlocked: '0', ledger: { verifiedIn: '1000000000000000000', signedOut: '5', available: '999999999999999995' } }],
    ['reserves', {}],
    ['reserves', { text: 'café ☃ 😀 "quoted" back\\slash\nline\ttab   \u007f \u0001', list: [1, 'two', null, true, { three: [] }], fraction: 0.5, negative: -7, nothing: null }],
    ['route', { route: 0, registered: false, covered: true, ready: false }],
  ];
  const answers: unknown[] = [];
  for (const [k, [kind, body]] of bodies.entries()) {
    for (const [i, key] of TEST_KEYS.entries()) {
      const payload: AnswerPayload = { v: 1, chainId: [31337, 1, Number.MAX_SAFE_INTEGER][(k + i) % 3] as number, bridge: i % 2 === 0 ? BRIDGE : (A[2] as Address), kind, issuedAt: [1_700_000_000, 0, 4_102_444_800][(k + 2 * i) % 3] as number, body };
      const answer = await signAnswer(key, payload);
      expect(answer.payload).toBe(JSON.stringify(payload));
      answers.push({ key: i, chainId: payload.chainId, bridge: payload.bridge, kind, issuedAt: payload.issuedAt, body, signer: answer.signer, payload: answer.payload, signature: answer.signature });
    }
  }
  return { prefix: SIGNED_PREFIX, signAnswer: answers };
}

// =====================================================================================================
it('writes signer-rs/src/tests/vectors/golden-typescript.json', async () => {
  const root = {
    note: 'Made by the TypeScript signer (signer/test/golden/export.golden.ts): inputs and what the TypeScript code answers for them. Do not edit by hand; run the exporter. A bigint is a decimal string. { ok } is a returned value, { throws } an error. Keys are the public Anvil test keys.',
    keys: TEST_KEYS,
    addresses: A,
    vault: VAULT_KEYS,
    plan: planGroup(),
    leader: leaderGroup(),
    rules: rulesGroup(),
    eip712: await eip712Group(),
    peer: await peerGroup(),
    settings: settingsGroup(),
    ledger: ledgerGroup(),
    signed: await signedGroup(),
  };
  const text = `${ascii(lines(root, 3))}\n`;
  expect(text.length).toBeLessThan(1_500_000);
  writeFileSync(fileURLToPath(new URL('../../../signer-rs/src/tests/vectors/golden-typescript.json', import.meta.url)), text);
});
