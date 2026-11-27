// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * What WalletRpcVault (src/vault/walletRpc.ts) sends and answers for scripted answers of the wallet RPC and the node.
 *
 * Writes signer-rs/src/tests/vectors/wallet-rpc-typescript.json for the Rust port (signer-rs).
 *   cd signer && npx vitest run --config test/golden/vitest.config.ts
 * The result is the same bytes every time: no clock, no randomness.
 */
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { encodeAddress, toHex, viewPubFromPriv } from '@xmrdex/xmr-utils';
import { it } from 'vitest';
import { WalletRpcVault } from '../../src/vault/walletRpc.js';

type Answer = string | { status: number; body: string };
type Step = [string, ...unknown[]];
interface Scenario {
  name: string;
  network?: string;
  threshold?: number;
  answers: Answer[];
  steps: Step[];
}

const hex32 = (n: number): string => n.toString(16).padStart(64, '0');
const R = (o: unknown): string => `{"id":"0","jsonrpc":"2.0","result":${typeof o === 'string' ? o : JSON.stringify(o)}}`;
const E = (code: number, message: string): string => `{"error":{"code":${code},"message":"${message}"},"id":"0"}`;
const INFO = (height: number, nettype = 'fakechain', synchronized = true): string => R({ height, nettype, synchronized, status: 'OK', untrusted: false });
const MS_NONE = R({ multisig: false, ready: false, threshold: 0, total: 0 });
const MS_HALF = R({ multisig: true, ready: false, threshold: 2, total: 3 });
const MS_READY = R({ multisig: true, ready: true, threshold: 2, total: 3 });
const OK = R({});

const scalar = (n: number): string => n.toString(16).padStart(2, '0') + '00'.repeat(31);
const VIEW = scalar(5);
const OTHER_VIEW = scalar(6);
const viewPub = toHex(viewPubFromPriv(VIEW));
const spendPub = toHex(viewPubFromPriv(scalar(9)));
const ADDR = encodeAddress({ network: 'mainnet', type: 'standard', spendPub, viewPub });
const SUB = encodeAddress({ network: 'mainnet', type: 'subaddress', spendPub, viewPub });
const TEST = encodeAddress({ network: 'testnet', type: 'standard', spendPub, viewPub });
const STAGE = encodeAddress({ network: 'stagenet', type: 'standard', spendPub, viewPub });

const out = (n: number, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  amount: 3000000000000, block_height: 674, frozen: false, global_index: 747 + n, key_image: '', pubkey: hex32(0x100 + n), spent: false,
  subaddr_index: { major: 0, minor: 2 }, tx_hash: hex32(0x200 + n), unlocked: false, ...over,
});
const tr = (n: number, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  address: '88KK', amount: 3000000000000, amounts: [3000000000000], confirmations: 1, double_spend_seen: false, fee: 2516400000, height: 674, locked: true,
  payment_id: '0000000000000000', subaddr_index: { major: 0, minor: 2 }, timestamp: 1795744041, txid: hex32(0x200 + n), type: 'in', unlock_time: 0, ...over,
});
const SET = '4d6f6e65';
const TRANSFER = (over: Record<string, unknown> = {}): string =>
  R({ amount: 2197366000000, amounts_by_dest: { amounts: [1498683000000, 698683000000] }, fee: 2634000000, multisig_txset: '4D6F6E65', spent_key_images: { key_images: [hex32(0x300)] }, tx_hash: '', tx_key: '', unsigned_txset: '', weight: 2195, ...over });
const DESC = (over: Record<string, unknown> = {}, source: Record<string, unknown> = {}): Record<string, unknown> => ({
  amount_in: 3000000000000, amount_out: 2997366000000, change_address: ADDR, change_amount: 800000000000, dummy_outputs: 0, extra: '01C66EEE', fee: 2634000000, payment_id: '',
  recipients: [{ address: SUB, amount: 698683000000 }, { address: ADDR, amount: 1498683000000 }], ring_size: 16,
  sources: [{ amount: 3000000000000, global_index: 747, rct: true, pubkey: hex32(0x101) + hex32(0xc0), ...source }], unlock_time: 0, weight: 2195, ...over,
});
const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const sub = (i: number): string => R({ address: ADDR, addresses: [{ address: `A${i}`, address_index: i, label: '', used: false }] });
const OOB = E(-15, 'Account index or address index is out of bound');
const txJson = (keyImage: string, fee: string, unlock = '0'): string =>
  `{"version":2,"unlock_time":${unlock},"vin":[{"key":{"amount":0,"key_offsets":[1,2],"k_image":"${keyImage}"}}],"vout":[],"extra":[1,198,110,255,0],"rct_signatures":{"type":6,"txnFee":${fee}}}`;
const TXS = JSON.stringify({
  status: 'OK',
  txs: [
    { as_json: txJson(hex32(0x300), '2634000000'), in_pool: true, tx_hash: hex32(0x700), double_spend_seen: false, block_height: 18446744073709551615 },
    { as_json: txJson(hex32(0x301), '18446744073709551615', '5'), in_pool: false, tx_hash: hex32(0x701), double_spend_seen: true, block_height: 90 },
    { as_json: txJson(hex32(0x302), '1'), in_pool: false, tx_hash: hex32(0x702), double_spend_seen: false, block_height: 120 },
  ],
}).replace('18446744073709552000', '18446744073709551615');
const HEADER = (height: number, n: number): string => R({ block_header: { height, hash: hex32(n) }, status: 'OK' });

const scenarios: Scenario[] = [
  { name: 'open', answers: [INFO(10), OK, INFO(10, 'mainnet'), E(-1, 'Failed to open wallet'), OK], steps: [['commitRound'], ['open', false], ['open', true]] },
  { name: 'open refused', answers: [INFO(10), E(-1, 'Failed to open wallet')], steps: [['open', false]] },
  { name: 'open transport error is never a reason to create', answers: [INFO(10), { status: 500, body: 'oops' }, INFO(10), 'not json'], steps: [['open', true], ['open', true]] },
  { name: 'open create fails', answers: [INFO(10), E(-13, 'No wallet file'), E(-21, 'Cannot create wallet. Already exists.')], steps: [['open', true]] },
  { name: 'open wrong network', answers: [INFO(10, 'testnet'), INFO(10, 'stagenet'), R({ height: '10', nettype: 'mainnet', synchronized: true })], steps: [['open', true], ['open', false], ['open', false], ['open', false]] },
  { name: 'open testnet', network: 'testnet', answers: [INFO(10, 'testnet'), OK, INFO(10, 'fakechain')], steps: [['open', false], ['open', false]] },
  { name: 'open stagenet', network: 'stagenet', answers: [INFO(10, 'stagenet'), OK, INFO(10, 'mainnet')], steps: [['open', false], ['open', false]] },
  {
    name: 'ceremony',
    answers: [MS_NONE, MS_NONE, R({ multisig_info: 'MultisigxV2R1abc' }), MS_NONE, R({ multisig_info: 'MultisigxV2Rn1', address: '41fJ' }), MS_HALF, R({ multisig_info: 'm3', address: '' }), MS_READY, R({ multisig_info: 'm4', address: ADDR }), MS_READY],
    steps: [['keyState'], ['ceremonyStep', 0, []], ['ceremonyStep', 1, ['a', 'b']], ['ceremonyStep', 2, ['c', 'd']], ['ceremonyStep', 3, ['e', 'f']], ['keyState']],
  },
  {
    name: 'ceremony 3 of 5', threshold: 3,
    answers: [MS_NONE, R({ multisig_info: 'x' })],
    steps: [['ceremonyStep', 1, ['a', 'b', 'c', 'd']]],
  },
  {
    name: 'ceremony lost or mistyped',
    answers: [MS_HALF, MS_READY, MS_NONE, R({ multisig: true, ready: 'yes', threshold: 2, total: 3 }), R('{"multisig":true,"ready":true,"threshold":2.5,"total":3}'), R({ multisig: true, ready: true, threshold: 2 }), MS_NONE, R({ multisig_info: 5 }), MS_NONE, R({}), MS_HALF, R({ multisig_info: null }), MS_NONE, E(-48, 'multisig is disabled')],
    steps: [['ceremonyStep', 0, []], ['ceremonyStep', 1, ['a']], ['ceremonyStep', 2, ['a']], ['keyState'], ['keyState'], ['keyState'], ['ceremonyStep', 0, []], ['ceremonyStep', 1, ['a']], ['ceremonyStep', 7, ['a']], ['ceremonyStep', 0, []]],
  },
  {
    name: 'reopen after a restart',
    answers: [E(-13, 'No wallet file'), OK, MS_NONE, E(-13, 'No wallet file'), OK, R({ multisig_info: 'x' }), E(-13, 'No wallet file'), E(-1, 'invalid password'), E(-13, 'No wallet file'), OK, E(-13, 'No wallet file'), E(-13, 'No wallet file'), { status: 502, body: '' }],
    steps: [['ceremonyStep', 1, ['a', 'b']], ['persist'], ['persist'], ['persist']],
  },
  {
    name: 'keys',
    answers: [
      MS_READY, R({ address: ADDR, addresses: [{ address: ADDR, address_index: 0, label: 'Primary account', used: false }] }), R({ key: VIEW }),
      MS_READY, R({ address: ADDR }), R({ key: VIEW.toUpperCase() }),
      MS_HALF, MS_NONE,
      MS_READY, R({ address: SUB }), R({ key: VIEW }),
      MS_READY, R({ address: TEST }), R({ key: VIEW }),
      MS_READY, R({ address: ADDR }), R({ key: OTHER_VIEW }),
      MS_READY, R({ address: 'notanaddress' }), R({ key: VIEW }),
      MS_READY, R({ address: ADDR }), R({ key: 'ab' }),
      MS_READY, R({ address: ADDR }), R({ key: 'ff'.repeat(32) }),
      MS_READY, R({ addresses: [] }),
      MS_READY, R({ address: ADDR }), R({}),
    ],
    steps: [['getKeys'], ['getAddress'], ['getKeys'], ['getAddress'], ['getKeys'], ['getKeys'], ['getKeys'], ['getKeys'], ['getKeys'], ['getKeys'], ['getKeys'], ['getKeys']],
  },
  { name: 'keys on testnet', network: 'testnet', answers: [MS_READY, R({ address: TEST }), R({ key: VIEW }), MS_READY, R({ address: STAGE }), R({ key: VIEW })], steps: [['getKeys'], ['getKeys']] },
  {
    name: 'heights',
    answers: [OK, R({ height: 100 }), INFO(100), OK, R({ height: 99 }), INFO(100), OK, R({ height: 100 }), INFO(100, 'fakechain', false), E(-1, 'Unexpected hard fork version v16 at height 1'), OK, R('{"height":-1}'), OK, R('{"height":9007199254740993}'), OK, R({ height: 5 }), R({ height: 5, nettype: 'x' })],
    steps: [['getHeight'], ['getHeight'], ['getHeight'], ['getHeight'], ['getHeight'], ['getHeight'], ['getHeight']],
  },
  {
    name: 'incoming outputs',
    answers: [
      OK, R({ height: 702 }), INFO(702),
      R({ transfers: [out(1), out(2, { subaddr_index: { major: 0, minor: 3 }, tx_hash: hex32(0x201), key_image: 'AB'.repeat(32), spent: true, unlocked: true, frozen: true, amount: 1 }), out(3), out(4, { tx_hash: hex32(0x201) }), out(5, { tx_hash: hex32(0x205), block_height: 696 })] }),
      R(`{"in":[${JSON.stringify(tr(1))},${JSON.stringify(tr(1, { subaddr_index: { major: 0, minor: 3 }, unlock_time: 7, double_spend_seen: true }))},${JSON.stringify(tr(1, { unlock_time: 9 }))},${JSON.stringify(tr(5, { type: 'block', height: 696 })).replace('"unlock_time":0', '"unlock_time":18446744073709551615')}]}`),
      R({ height: 702 }),
      OK, R({ height: 702 }), INFO(703), R({}), R({ height: 702 }),
      OK, R({ height: 702 }), INFO(702), R({ transfers: [out(1)] }), R({}), R({ height: 703 }),
      OK, R({ height: 702 }), INFO(702), R({ transfers: [out(1)] }), R({ in: [] }), R({ height: 702 }),
      OK, R({ height: 702 }), INFO(702), R({ transfers: [] }), R({ pool: [tr(1)] }), R({ height: 702 }),
    ],
    steps: [['listIncomingOutputs', 700], ['listIncomingOutputs'], ['listIncomingOutputs', 5], ['listIncomingOutputs', 1], ['listIncomingOutputs', 0]],
  },
  {
    name: 'incoming outputs mistyped',
    answers: [
      OK, R({ height: 1 }), INFO(1), R({ transfers: null }),
      OK, R({ height: 1 }), INFO(1), R({ transfers: [out(1, { key_image: 'abc' })] }),
      OK, R({ height: 1 }), INFO(1), R({ transfers: [out(1, { pubkey: 'abcd' })] }),
      OK, R({ height: 1 }), INFO(1), R({ transfers: [out(1, { amount: '3000000000000' })] }),
      OK, R({ height: 1 }), INFO(1), R({ transfers: [out(1, { subaddr_index: undefined, amount: 'x' })] }),
      OK, R({ height: 1 }), INFO(1), R({ transfers: [out(1, { subaddr_index: { major: 0 } })] }),
      OK, R({ height: 1 }), INFO(1), R({ transfers: [7] }),
      OK, R({ height: 1 }), INFO(1), R({ transfers: [out(1, { tx_hash: 'zz'.repeat(32) })] }),
      OK, R({ height: 1 }), INFO(1), R('{"transfers":[' + JSON.stringify(out(1)).replace('"amount":3000000000000', '"amount":18446744073709551616') + ']}'),
      OK, R({ height: 1 }), INFO(1), R({ transfers: [out(1)] }), R({ in: [tr(1, { fee: undefined }), tr(2, { fee: null })] }), R({ height: 1 }),
      OK, R({ height: 1 }), INFO(1), R({ transfers: [out(1)] }), R({ in: [tr(1, { fee: '1' })] }),
      OK, R({ height: 1 }), INFO(1), R({ transfers: [out(1)] }), R({ in: [tr(1, { txid: 'ab' })] }),
      OK, R({ height: 1 }), INFO(1), R({ transfers: [out(1)] }), R({ in: [tr(1, { type: 1 })] }),
      OK, R({ height: 1 }), INFO(1), R({ transfers: [out(1)] }), R({ in: [tr(1, { height: -1 })] }),
      OK, R({ height: 1 }), INFO(1), R({ transfers: [out(1)] }), R({ in: [tr(1, { unlock_time: undefined })] }),
      OK, R({ height: 1 }), INFO(1), R({ transfers: [out(1)] }), R({ in: [tr(1, { double_spend_seen: 0 })] }),
      OK, R({ height: 1 }), INFO(1), R({ transfers: [out(1)] }), R({ in: {} }),
      OK, R({ height: 1 }), INFO(1), R({ transfers: [out(1)] }), R({ in: ['x'] }),
    ],
    steps: [[ 'listIncomingOutputs'], ['listIncomingOutputs'], ['listIncomingOutputs'], ['listIncomingOutputs'], ['listIncomingOutputs'], ['listIncomingOutputs'], ['listIncomingOutputs'], ['listIncomingOutputs'], ['listIncomingOutputs'],
      ['listIncomingOutputs', 3], ['listIncomingOutputs', 3], ['listIncomingOutputs', 3], ['listIncomingOutputs', 3], ['listIncomingOutputs', 3], ['listIncomingOutputs', 3], ['listIncomingOutputs', 3], ['listIncomingOutputs', 3], ['listIncomingOutputs', 3]],
  },
  {
    name: 'balance and sync data',
    answers: [
      R('{"balance":18446744073709551615,"unlocked_balance":9007199254740993,"multisig_import_needed":true,"blocks_to_unlock":9}'),
      R('{"balance":"5","unlocked_balance":1,"multisig_import_needed":false}'),
      R('{"balance":5,"unlocked_balance":1.5,"multisig_import_needed":false}'),
      R('{"balance":5,"unlocked_balance":1}'),
      R({ info: 'ABCDEF' }), R({ info: 'xyz' }), R({}), R({ info: '' }),
      R({ n_outputs: 4 }), OK,
      R({ n_outputs: 0 }), OK,
      R({}),
      R({ n_outputs: 2 }), E(-1, 'store failed'),
      E(-13, 'No wallet file'), OK, R({ n_outputs: 1 }), OK,
    ],
    steps: [['getBalance'], ['getBalance'], ['getBalance'], ['getBalance'], ['exportSyncData'], ['exportSyncData'], ['exportSyncData'], ['exportSyncData'],
      ['importSyncData', [['0xbb', '11'], ['0xaa', '22']]], ['importSyncData', []], ['importSyncData', [['0xaa', '22']]], ['importSyncData', [['0xaa', '22']]], ['importSyncData', [['0xcc', '33'], ['0xaa', '22'], ['0xbb', '11']]]],
  },
  {
    name: 'propose transfer',
    answers: [
      MS_READY, TRANSFER(),
      MS_READY, R('{"amounts_by_dest":{"amounts":[18446744073709551615]},"fee":9007199254740993,"multisig_txset":"aa","spent_key_images":{"key_images":["' + hex32(1) + '","' + hex32(2).toUpperCase() + '"]},"tx_hash":""}'),
      MS_HALF, MS_NONE, R({ multisig: true, ready: true, threshold: 1, total: 1 }),
      MS_READY, TRANSFER({ tx_hash: hex32(9) }),
      MS_READY, TRANSFER({ multisig_txset: '' }),
      MS_READY, TRANSFER({ amounts_by_dest: { amounts: [1] } }),
      MS_READY, TRANSFER({ spent_key_images: { key_images: [] } }),
      MS_READY, E(-37, 'not enough unlocked money'),
      MS_READY,
      MS_READY,
      MS_READY, TRANSFER({ fee: '1' }),
      MS_READY, TRANSFER({ amounts_by_dest: [1, 2] }),
      MS_READY, TRANSFER({ spent_key_images: {} }),
      MS_READY, TRANSFER({ spent_key_images: { key_images: ['ab'] } }),
      MS_READY, TRANSFER({ tx_hash: undefined }),
      MS_READY, TRANSFER({ multisig_txset: undefined }),
      MS_READY, E(-13, 'No wallet file'), OK, TRANSFER(),
    ],
    steps: [
      ['proposeTransfer', [[SUB, '1500000000000'], [ADDR, '700000000000']], [0, 1]],
      ['proposeTransfer', [[SUB, '18446744073709551615']], []],
      ['proposeTransfer', [[SUB, '1']], [0]], ['proposeTransfer', [[SUB, '1']], [0]], ['proposeTransfer', [[SUB, '1']], [0]],
      ['proposeTransfer', [[SUB, '1'], [ADDR, '2']], [0]], ['proposeTransfer', [[SUB, '1'], [ADDR, '2']], [0]], ['proposeTransfer', [[SUB, '1'], [ADDR, '2']], [0]], ['proposeTransfer', [[SUB, '1'], [ADDR, '2']], [0]],
      ['proposeTransfer', [[SUB, '1'], [ADDR, '2']], [0]],
      ['proposeTransfer', [[SUB, '1'], [ADDR, '2']], [1, -1]],
      ['proposeTransfer', [[SUB, '1'], [ADDR, '2']], [0, 9007199254740992]],
      ['proposeTransfer', [[SUB, '1'], [ADDR, '2']], [0]], ['proposeTransfer', [[SUB, '1'], [ADDR, '2']], [0]], ['proposeTransfer', [[SUB, '1'], [ADDR, '2']], [0]], ['proposeTransfer', [[SUB, '1'], [ADDR, '2']], [0]],
      ['proposeTransfer', [[SUB, '1'], [ADDR, '2']], [0]], ['proposeTransfer', [[SUB, '1'], [ADDR, '2']], [0]],
      ['proposeTransfer', [[SUB, '1'], [ADDR, '2']], [0]],
    ],
  },
  {
    name: 'describe sign submit',
    answers: [
      R({ desc: [DESC()], summary: {} }),
      R({ desc: [DESC({ recipients: undefined }), DESC({ payment_id: '0000000000000000', dummy_outputs: 1 })] }),
      R({ desc: [] }), R({}),
      R({ desc: [DESC({ sources: undefined })] }),
      R({ desc: [DESC({}, { pubkey: hex32(1) })] }),
      R({ desc: [DESC({ extra: 'abc' })] }),
      R({ desc: [DESC({ recipients: [{ address: 5, amount: 1 }] })] }),
      R({ desc: [DESC({ recipients: [{ address: 'a', amount: '1' }] })] }),
      R({ desc: [DESC({ ring_size: 16.5 })] }),
      R({ desc: [DESC({ change_address: null })] }),
      R({ desc: [DESC({}, { global_index: '1' })] }),
      R({ desc: ['x'] }),
      E(-29, 'wallet is watch-only'),
      R({ tx_data_hex: 'AA' }), R({ tx_data_hex: 'aabb', tx_hash_list: [hex32(0x700).toUpperCase()] }),
      E(-35, 'Failed to sign multisig tx: Transaction already signed by this private key'),
      R({ tx_hash_list: [hex32(0x700)] }), R({ tx_data_hex: 'aa', tx_hash_list: ['ab'] }), R({ tx_data_hex: 'aa', tx_hash_list: null }),
      R({ tx_hash_list: [hex32(0x700), hex32(0x701)] }), R({}), E(-33, 'Not enough signers signed this transaction.'), E(-36, 'Failed to submit multisig tx: transaction was rejected by daemon'), R({ tx_hash_list: ['zz'] }),
      E(-13, 'No wallet file'), OK, R({ tx_data_hex: 'cc' }),
    ],
    steps: [
      ['describeTransfer', SET], ['describeTransfer', SET], ['describeTransfer', SET], ['describeTransfer', SET], ['describeTransfer', SET], ['describeTransfer', SET], ['describeTransfer', SET], ['describeTransfer', SET],
      ['describeTransfer', SET], ['describeTransfer', SET], ['describeTransfer', SET], ['describeTransfer', SET], ['describeTransfer', SET], ['describeTransfer', SET],
      ['signCommit', SET], ['signAbort', 'c0'], ['signAbort', ''], ['releaseTransfer', SET],
      ['signTransfer', SET, []], ['signTransfer', SET, [['0xaa', 'c1']]], ['signTransfer', SET, []], ['signTransfer', SET, []], ['signTransfer', SET, []], ['signTransfer', SET, []],
      ['submitTransfer', SET, [], []], ['submitTransfer', SET, [['0xaa', 'c1']], [['0xaa', 's1']]], ['submitTransfer', SET, [], []], ['submitTransfer', SET, [], []], ['submitTransfer', SET, [], []],
      ['signTransfer', SET, []],
    ],
  },
  {
    name: 'subaddresses',
    answers: [OOB, OOB, sub(1), sub(2), R({ address: 'A3', address_index: 3, address_indices: [3, 4, 5, 6, 7], addresses: ['A3', 'A4', 'A5', 'A6', 'A7'] }), OK, sub(9), OOB, OOB, R({ address_index: 10, address_indices: [10, 11] }), OK],
    steps: [['ensureSubaddresses', -1], ['ensureSubaddresses', 4294967296], ['ensureSubaddresses', 9007199254740993], ['ensureSubaddresses', 0], ['ensureSubaddresses', 7], ['ensureSubaddresses', 5], ['ensureSubaddresses', 7], ['ensureSubaddresses', 9], ['ensureSubaddresses', 11], ['ensureSubaddresses', 11]],
  },
  {
    name: 'subaddresses in chunks',
    answers: [...range(1, 10).map(() => OOB), R({ address_index: 1, address_indices: range(1, 500) }), R({ address_index: 501, address_indices: range(501, 600) }), OK,
      ...range(1, 9).map(() => OOB), R({ address_index: 601, address_indices: range(601, 1100) }), E(-1, 'failed'), OOB, sub(1102), OOB, R({ address_index: 1103, address_indices: [1103, 1104, 1105] }), OK, sub(4294967295)],
    steps: [['ensureSubaddresses', 600], ['ensureSubaddresses', 1105], ['ensureSubaddresses', 1105], ['ensureSubaddresses', 4294967295]],
  },
  {
    name: 'subaddresses unexpected answers',
    answers: [
      OOB, R({ address_index: 2 }),
      OOB, R({ address_index: 1 }), OK,
      E(-1, 'failed'),
      R({ addresses: [{ address: 'A', address_index: 2 }] }),
      R({ addresses: [] }),
      R({ addresses: [{ address: 'A', address_index: 3 }, { address: 'B', address_index: 4 }] }),
      R({ addresses: [{ address: 5, address_index: 3 }] }),
      R({ addresses: [{ address: 'A', address_index: '3' }] }),
      R({}),
      OOB, OOB, R({ address_index: 2, address_indices: [2] }),
      OOB, OOB, R({ address_index: 2, address_indices: [2, 4] }),
      OOB, OOB, R({ address_index: 2, address_indices: [2, 3, 4] }),
      OOB, OOB, R({ address_indices: [2, 3] }),
      OOB, OOB, R({ address_index: 2, address_indices: null }),
      OOB, OOB, R({ address_index: 2, address_indices: [2, '3'] }),
      OOB, OOB, R({ address_index: 2, address_indices: [2, 3] }), E(-1, 'store failed'),
      E(-13, 'No wallet file'), OK, sub(4),
    ],
    steps: [['ensureSubaddresses', 1], ['ensureSubaddresses', 1], ['ensureSubaddresses', 3], ['ensureSubaddresses', 3], ['ensureSubaddresses', 3], ['ensureSubaddresses', 3], ['ensureSubaddresses', 3], ['ensureSubaddresses', 3], ['ensureSubaddresses', 3],
      ['ensureSubaddresses', 3], ['ensureSubaddresses', 3], ['ensureSubaddresses', 3], ['ensureSubaddresses', 3], ['ensureSubaddresses', 3], ['ensureSubaddresses', 3], ['ensureSubaddresses', 3], ['ensureSubaddresses', 2], ['ensureSubaddresses', 4]],
  },
  {
    name: 'rescan pool outgoing',
    answers: [
      OK, E(-1, 'scan failed'),
      R({ pool: [tr(1, { type: 'pool', height: 0, subaddr_index: { major: 0, minor: 3 } }), tr(2, { type: 'pool', height: 0, amount: 2000000000000 })] }), R({}), R({ in: [tr(1)] }), R({ pool: [tr(1, { amount: -1 })] }),
      R({ out: [tr(1, { type: 'out', height: 100 }), tr(2, { type: 'out', height: 101, amount: 5, fee: 7 }), tr(3, { type: 'out', height: 150 }), tr(2, { type: 'out', height: 160, amount: 6, fee: 8 })] }),
      R({ pending: [tr(3, { type: 'pending', height: 0, amount: 1 }), tr(4, { type: 'pending', height: 0, amount: 9, fee: undefined }), tr(4, { type: 'pending', height: 0, amount: 10 })] }),
      R({}), R({}),
      R({ out: [tr(1, { type: 'out', height: 1 })] }), R({ pending: [] }),
      R({ out: [tr(1, { type: 'out', height: 1 })] }), R({}),
      E(-1, 'failed'),
      R({}), R({ pending: 5 }),
    ],
    steps: [['rescanTx', hex32(0x200)], ['rescanTx', hex32(0x200)], ['listPoolIncoming'], ['listPoolIncoming'], ['listPoolIncoming'], ['listPoolIncoming'],
      ['listOutgoing', 100], ['listOutgoing', 1], ['listOutgoing', 0], ['listOutgoing', 2], ['listOutgoing', 50], ['listOutgoing', 50]],
  },
  {
    name: 'node reads and transaction keys',
    answers: [
      TXS, INFO(100), HEADER(90, 0x900), HEADER(120, 0x901),
      '{"status":"OK"}', INFO(100),
      '{"status":"BUSY"}',
      TXS, INFO(100), HEADER(91, 0x900),
      HEADER(90, 0x900), HEADER(90, 0x900).replace('"hash":"0', '"hash":"A'), R({ block_header: { height: 90, hash: 'ab' } }), E(-2, 'Requested block height: 900 greater than current top block height: 100'),
      '{"status":"OK","spent_status":[0,1,2]}', '{"status":"OK","spent_status":[0,3]}', '{"status":"OK","spent_status":[0]}',
      R({ tx_key: 'AB'.repeat(64) }), R({ tx_key: 'zz' }), E(-24, 'No tx secret key is stored for this tx'),
      R({ confirmations: 1, in_pool: false, received: 997366000000 }), R('{"confirmations":18446744073709551615,"in_pool":true,"received":18446744073709551615}'), R({ in_pool: false, received: 0 }), R({ confirmations: 3, received: 1 }), R({ confirmations: 3, in_pool: false, received: '1' }), E(-25, 'Tx key has invalid format'),
    ],
    steps: [['getTxs', []], ['getTxs', [hex32(0x700), hex32(0x701), hex32(0x702), hex32(0x7ff)]], ['getTxs', [hex32(0x7ff)]], ['getTxs', [hex32(0x7ff)]], ['getTxs', [hex32(0x700)]],
      ['blockHash', 90], ['blockHash', 90], ['blockHash', 90], ['blockHash', 900],
      ['keyImagesSpent', [hex32(1), hex32(2), hex32(3)]], ['keyImagesSpent', [hex32(1), hex32(2)]], ['keyImagesSpent', [hex32(1), hex32(2)]], ['keyImagesSpent', []],
      ['getTxKey', hex32(0x700), null], ['getTxKey', hex32(0x700), SET], ['getTxKey', hex32(0x700), null],
      ['checkTxKey', hex32(0x700), 'ab'.repeat(32), SUB], ['checkTxKey', hex32(0x700), 'ab'.repeat(32), SUB], ['checkTxKey', hex32(0x700), 'ab'.repeat(32), SUB], ['checkTxKey', hex32(0x700), 'ab'.repeat(32), SUB], ['checkTxKey', hex32(0x700), 'ab'.repeat(32), SUB], ['checkTxKey', hex32(0x700), 'ab'.repeat(32), SUB]],
  },
];

const plain = (v: unknown): unknown => {
  if (typeof v === 'bigint') return v.toString();
  if (Array.isArray(v)) return v.map(plain);
  if (v !== null && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]));
  return v === undefined ? null : v;
};
const pairs = (v: unknown): Record<string, string> => Object.fromEntries(v as [string, string][]);

it('writes the wallet RPC vectors', async () => {
  const result: unknown[] = [];
  for (const s of scenarios) {
    const answers = [...s.answers];
    const sent: { url: string; body: string }[] = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      sent.push({ url: String(url), body: String(init?.body) });
      const next = answers.shift();
      if (next === undefined) throw new Error('connection refused');
      return typeof next === 'string' ? new Response(next, { status: 200 }) : new Response(next.body, { status: next.status });
    }) as typeof fetch;
    const vault = new WalletRpcVault({ walletRpcUrl: 'http://w', daemonRpcUrl: 'http://d', walletName: 'vault', password: 'pw-for-test', network: (s.network ?? 'mainnet') as 'mainnet', threshold: s.threshold ?? 2, timeoutMs: 1000, fetchImpl });
    const steps: unknown[] = [];
    for (const [call, ...args] of s.steps) {
      const before = sent.length;
      let outcome: Record<string, unknown>;
      try {
        let value: unknown;
        if (call === 'commitRound') value = vault.commitRound;
        else if (call === 'importSyncData') value = await vault.importSyncData(pairs(args[0]));
        else if (call === 'proposeTransfer') value = await vault.proposeTransfer((args[0] as [string, string][]).map(([address, amount]) => ({ address, amount: BigInt(amount) })), args[1] as number[]);
        else if (call === 'signTransfer') value = await vault.signTransfer(args[0] as string, pairs(args[1]));
        else if (call === 'submitTransfer') value = await vault.submitTransfer(args[0] as string, pairs(args[1]), pairs(args[2]));
        else value = await (vault as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[call]!(...args);
        outcome = { ok: plain(value) };
      } catch (e) {
        outcome = { err: { name: (e as Error).name, message: (e as Error).message } };
      }
      steps.push({ call, args, requests: sent.length - before, ...outcome });
    }
    result.push({ name: s.name, network: s.network ?? 'mainnet', threshold: s.threshold ?? 2, answers: s.answers.map((a) => (typeof a === 'string' ? { status: 200, body: a } : a)), steps, sent, unused: answers.length });
  }
  const comment = 'Made by the TypeScript signer (WalletRpcVault of signer/src/vault/walletRpc.ts) with scripted wallet RPC and node answers: what it sent and what it answered. Amounts in "ok" are decimal strings.';
  writeFileSync(fileURLToPath(new URL('../../../signer-rs/src/tests/vectors/wallet-rpc-typescript.json', import.meta.url)), `{"comment":${JSON.stringify(comment)},"scenarios":[\n${result.map((s) => JSON.stringify(s)).join(',\n')}\n]}\n`);
});
