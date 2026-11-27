// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * What viem makes of the bridge ABI (selectors, encodings, decodings, signed transactions), and what ViemEvm
 * (src/evm/bridge.ts) sends to and reads from a scripted node.
 *
 * Writes signer-rs/src/tests/vectors/viem_abi.json and viem_client.json for the Rust port (signer-rs).
 *   cd signer && npx vitest run --config test/golden/vitest.config.ts
 * The result is the same bytes every time: no clock, no randomness.
 */
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { decodeAbiParameters, decodeErrorResult, decodeFunctionData, encodeAbiParameters, encodeErrorResult, encodeEventTopics, encodeFunctionData, encodeFunctionResult, keccak256, parseAbi, parseAbiParameters, toEventSelector, toFunctionSelector, type Abi, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, it } from 'vitest';
import { xmrBridgeAbi } from '../../src/abi/XmrBridge.js';
import { ViemEvm } from '../../src/evm/bridge.js';

const vectorFile = (name: string): string => fileURLToPath(new URL(`../../../signer-rs/src/tests/vectors/${name}`, import.meta.url));
const abi = xmrBridgeAbi as unknown as Abi;
const erc20Abi = parseAbi(['function totalSupply() view returns (uint256)']);

// PUBLIC TEST KEYS: the well-known Anvil development keys. Never use them outside tests.
const KEY0 = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const A0 = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const A1 = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const A2 = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
const BRIDGE = '0x13c03FfD55853d8B68EF5dB130FA457F35950a4b';
const OXMR = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const ZERO = '0x0000000000000000000000000000000000000000';
const ZERO32 = `0x${'00'.repeat(32)}` as Hex;
const h32 = (b: string) => `0x${b.repeat(32)}` as Hex;
const XMR = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz123456789ABCDEFGHJKLMNPQRSTUVWXYZabcd';
const LIMITS = [1000000000000000000n, 500000000000000n, 3600n, 100000000000000n, 600n, 1000000000n, 10000000000n] as const;
const SIG = (b: string) => `0x${b.repeat(64)}1b` as Hex;

const fmt = (p: { type: string; components?: readonly unknown[] }): string =>
  p.type.startsWith('tuple') ? `(${(p.components as { type: string }[]).map(fmt).join(',')})${p.type.slice(5)}` : p.type;
const custom0 = (errorName: string, args: unknown[] = []) => encodeErrorResult({ abi, errorName, args } as never);
const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x), 1);

function sample(type: string): unknown {
  if (type === 'address') return A1;
  if (type === 'bytes32') return h32('ab');
  if (type === 'string') return 'a text that is longer than thirty-two bytes, to span two words';
  if (type === 'uint8' || type === 'uint32') return 5;
  return 123456789n;
}

describe('viem fixtures', () => {
  it('abi', () => {
    const items = [...abi, ...erc20Abi] as { type: string; name?: string; inputs?: { type: string; indexed?: boolean }[]; outputs?: { type: string }[] }[];
    const functions = items
      .filter((x) => x.type === 'function')
      .map((x) => ({ name: x.name, inputs: (x.inputs ?? []).map(fmt).join(','), outputs: (x.outputs ?? []).map(fmt).join(','), selector: toFunctionSelector(x as never) }));
    const events = items
      .filter((x) => x.type === 'event')
      .map((x) => ({ name: x.name, inputs: (x.inputs ?? []).map((i) => [fmt(i), i.indexed === true]), topic: toEventSelector(x as never) }));
    const solidity = parseAbi(['error Error(string)', 'error Panic(uint256)']);
    const errors = ([...items.filter((x) => x.type === 'error'), ...solidity] as { name: string; inputs: { type: string }[] }[]).map((x) => ({
      name: x.name,
      inputs: x.inputs.map(fmt).join(','),
      selector: toFunctionSelector(x as never),
      sample: encodeErrorResult({ abi: [x] as never, errorName: x.name, args: x.inputs.map((i) => sample(i.type)) } as never),
    }));
    // Calls with awkward shapes: empty lists, empty and odd-sized byte strings.
    const calls = [
      ['mint', [h32('01'), h32('02'), 7, 123456789012345678n, []]],
      ['mint', [h32('01'), h32('02'), 4294967295, 2n ** 256n - 1n, ['0x', '0x01', `0x${'22'.repeat(32)}`, `0x${'33'.repeat(33)}`, SIG('44')]]],
      ['markWithdrawalsPaid', [[], h32('03'), [SIG('55')]]],
      ['markWithdrawalsPaid', [[3n, 5n, 8n], h32('03'), [SIG('55'), SIG('66')]]],
      ['refundWithdrawal', [6n, [SIG('55'), SIG('66')]]],
      ['proposeUnpause', [2000000000n, [SIG('55'), SIG('66')]]],
      ['proposeSetVaultKeys', [h32('a5'), h32('cd'), 2000000000n, [SIG('55'), SIG('66')]]],
      ['proposeRotateSigners', [[A0, A1, A2], 2, 2000000000n, [SIG('55'), SIG('66')]]],
      ['proposeRecoveryRotation', [[A0, A1, A2], 3, 2000000000n, [SIG('77')]]],
      ['cancelRecovery', [10n, 2000000000n, [SIG('55'), SIG('66')]]],
      ['executeAdmin', [4n]],
      ['cancelAdmin', [4n]],
      ['executeQueuedMint', [h32('01')]],
      ['cancelQueuedMint', [h32('01')]],
      ['dropStaleQueuedMint', [h32('01')]],
      ['pause', []],
      ['registerRoute', [A1]],
      ['routes', [3]],
      ['depositState', [h32('01')]],
      ['adminAction', [4n]],
      ['withdrawals', [6n]],
    ].map(([functionName, args]) => ({ functionName, args, data: encodeFunctionData({ abi, functionName, args } as never) }));
    // Decoding of well-formed and malformed data: what viem gives or that it throws.
    const w = (n: bigint | number) => BigInt(n).toString(16).padStart(64, '0');
    const text = (s: string) => Buffer.from(s, 'utf8').toString('hex').padEnd(Math.ceil(s.length / 32) * 64, '0');
    const cases: [string, string][] = [
      ['uint256', ''],
      ['uint256', '01'],
      ['uint256', w(1).slice(2)],
      ['uint256', w(1)],
      ['uint256', `${w(2n ** 256n - 1n)}ff`],
      ['uint256,uint256', w(1)],
      ['', ''],
      ['', '01'],
      ['', w(1)],
      ['bool', w(0)],
      ['bool', w(1)],
      ['bool', w(2)],
      ['bool', `01${w(1).slice(2)}`],
      ['uint8', w(511)],
      ['uint32', w(2n ** 53n - 1n)],
      ['uint32', w(2n ** 53n)],
      ['uint48', w(2n ** 200n)],
      ['uint56', w(2n ** 200n)],
      ['uint64', w(2n ** 64n)],
      ['address', `ff${w(BigInt(A1)).slice(2)}`],
      ['bytes32', 'ab'.repeat(32)],
      ['bytes32', 'ab'.repeat(31)],
      ['bytes1', `0f${'00'.repeat(31)}`],
      ['bytes1', `0f${'11'.repeat(31)}`],
      ['string', w(32) + w(3) + text('abc')],
      ['string', w(32) + w(0)],
      ['string', w(32) + w(0) + w(0)],
      ['string', w(0)],
      ['string', w(32) + w(33) + text('abc')],
      ['string', w(64) + w(3) + text('abc')],
      ['string', w(2n ** 53n) + w(3) + text('abc')],
      ['string', w(32) + w(3) + 'ff'.repeat(3) + '00'.repeat(29)],
      ['string', w(32) + w(4) + 'efbbbf41' + '00'.repeat(28)],
      ['string', w(32) + w(3) + '616263'],
      ['string', w(32) + w(40) + text('a'.repeat(40))],
      ['bytes', w(32) + w(3) + '010203' + '00'.repeat(29)],
      ['bytes', w(32) + w(3) + '010203'],
      ['bytes', w(32) + w(4) + '010203'],
      ['bytes', w(32) + w(0)],
      ['bytes', w(32) + w(0) + w(0)],
      ['bytes', w(32) + w(2n ** 60n) + w(0)],
      ['address[]', w(32) + w(2) + w(BigInt(A0)) + w(BigInt(A1))],
      ['address[]', w(32) + w(3) + w(BigInt(A0)) + w(BigInt(A1))],
      ['address[]', w(32) + w(0)],
      ['address[]', w(32) + w(0) + w(0)],
      ['address[]', w(32) + w(2n ** 40n) + w(0)],
      ['address[]', w(96) + w(0) + w(0) + w(1) + w(BigInt(A2))],
      ['uint256[]', w(0) + w(0)],
      ['bytes[]', w(32) + w(2) + w(64) + w(128) + w(1) + `aa${'00'.repeat(31)}` + w(2) + `bbcc${'00'.repeat(30)}`],
      ['bytes[]', w(32) + w(2) + w(64) + w(64) + w(1) + `aa${'00'.repeat(31)}`],
      ['bytes[]', w(32) + w(2) + w(64) + w(1280) + w(1) + `aa${'00'.repeat(31)}`],
      ['bytes[]', w(32) + w(1) + w(32) + w(0)],
      ['bytes[]', w(32) + w(1) + w(32) + w(0) + w(0)],
      ['(uint8,address[])', w(32) + w(1) + w(64) + w(1) + w(BigInt(A0))],
      ['(uint8,address[])', w(32) + w(1) + w(64) + w(2) + w(BigInt(A0))],
      ['(uint8,(uint256,uint64),bytes32)', w(1) + w(2) + w(3) + 'cd'.repeat(32)],
      ['(uint8,(uint256,uint64),bytes32)', w(1) + w(2) + w(3) + 'cd'.repeat(31)],
      ['uint256,string,uint8', w(7) + w(96) + w(9) + w(2) + text('hi')],
      ['uint256,string,uint8', w(7) + w(96) + w(9)],
      ['address,uint256,uint64,uint8,bytes32,string', w(BigInt(A1)) + w(5) + w(6) + w(1) + 'ee'.repeat(32) + w(192) + w(95) + text(XMR)],
      ['address,uint256,uint64,uint8,bytes32,string', w(BigInt(A1)) + w(5) + w(6) + w(1) + 'ee'.repeat(32) + w(192) + w(95) + text(XMR).slice(0, 180)],
      ['bytes1,string,string,uint256,address,bytes32,uint256[]', `0f${'00'.repeat(31)}` + w(224) + w(288) + w(31337) + w(BigInt(BRIDGE)) + w(0) + w(352) + w(9) + text('XmrBridge') + w(1) + text('1') + w(0)],
      ['bytes1,string,string,uint256,address,bytes32,uint256[]', `0f${'00'.repeat(31)}` + w(224) + w(288) + w(31337) + w(BigInt(BRIDGE)) + w(0) + w(352) + w(9) + text('XmrBridge') + w(1) + text('1')],
    ];
    const decodings = cases.map(([types, bare]) => {
      const data = `0x${bare}` as Hex;
      try {
        return { types, data, ok: decodeAbiParameters(types === '' ? [] : parseAbiParameters(types), data) };
      } catch (e) {
        return { types, data, error: (e as Error).constructor.name };
      }
    });
    const errorDecodings = [
      custom0('BridgePaused'),
      `${custom0('BridgePaused')}ffff`,
      custom0('BridgePaused').slice(0, 9),
      custom0('BridgePaused').slice(0, 8),
      custom0('BridgePaused').toUpperCase().replace('0X', '0x'),
      custom0('SignatureExpired', [5n]),
      custom0('SignatureExpired', [5n]).slice(0, 10),
      custom0('SignatureExpired', [5n]).slice(0, 72),
      custom0('SignatureExpired', [5n]).slice(0, 73),
      `${custom0('SignatureExpired', [5n])}00`,
      custom0('StringTooLong', ['abc']),
      custom0('StringTooLong', ['abc']).slice(0, 138),
      '0xdeadbeef',
      '0x',
      '0x08c379a0',
      '0x4e487b71',
      `0x4e487b71${w(17)}`,
    ].map((data) => {
      try {
        return { data, name: decodeErrorResult({ abi, data: data as Hex }).errorName };
      } catch (e) {
        return { data, error: (e as Error).constructor.name };
      }
    });
    // Signed transactions (viem `account.signTransaction`).
    const account = privateKeyToAccount(KEY0);
    return Promise.all(
      [
        { type: 'eip1559', chainId: 31337, nonce: 0, maxPriorityFeePerGas: 0n, maxFeePerGas: 1n, gas: 21000n, to: BRIDGE, data: '0x' },
        { type: 'eip1559', chainId: 1, nonce: 5, maxPriorityFeePerGas: 1000000000n, maxFeePerGas: 2200000000n, gas: 120000n, to: BRIDGE, data: '0x8456cb59' },
        { type: 'eip1559', chainId: 11155111, nonce: 300, maxPriorityFeePerGas: 1n, maxFeePerGas: 2n ** 64n, gas: 2n ** 20n, to: BRIDGE, data: `0x${'ab'.repeat(300)}` },
        { type: 'legacy', chainId: 31337, nonce: 0, gasPrice: 2400000000n, gas: 21000n, to: BRIDGE, data: '0x00' },
        { type: 'legacy', chainId: 1, nonce: 127, gasPrice: 128n, gas: 55n, to: BRIDGE, data: '0x7f' },
        { type: 'legacy', chainId: 4294967296, nonce: 128, gasPrice: 1n, gas: 56n, to: BRIDGE, data: `0x${'80'.repeat(56)}` },
      ].map(async (tx) => ({ tx, raw: await account.signTransaction(tx as never) })),
    ).then((transactions) => {
      writeFileSync(vectorFile('viem_abi.json'), `${json({ about: 'Made by viem 2.58.8 from signer/src/abi/XmrBridge.ts. Do not edit by hand.', functions, events, errors, calls, decodings, errorDecodings, transactions })}\n`);
    });
  });

  it('client', async () => {
    const hexn = (n: bigint | number) => `0x${BigInt(n).toString(16)}`;
    const WR = (id: bigint, amount: bigint, block: number, extra: Record<string, unknown> = {}) => ({
      address: BRIDGE.toLowerCase(),
      topics: encodeEventTopics({ abi, eventName: 'WithdrawalRequested', args: { id, requester: A1 } } as never),
      data: encodeAbiParameters([{ type: 'uint256' }, { type: 'string' }], [amount, XMR]),
      blockNumber: hexn(block),
      blockHash: h32('b1'),
      transactionHash: h32('c1'),
      transactionIndex: '0x0',
      logIndex: '0x0',
      removed: false,
      ...extra,
    });
    const MQ = (block: number) => ({
      ...WR(0n, 0n, block),
      topics: encodeEventTopics({ abi, eventName: 'MintQueued', args: { outPubKey: h32('01'), routeIndex: 7 } } as never),
      data: encodeAbiParameters([{ type: 'uint256' }, { type: 'bytes32' }, { type: 'uint64' }], [5000000000000n, h32('02'), 1700003600n]),
    });
    const eventLog = (eventName: string, args: Record<string, unknown>, types: string[], values: unknown[]) => ({
      ...WR(0n, 0n, 17),
      topics: encodeEventTopics({ abi, eventName, args } as never),
      data: encodeAbiParameters(types.map((type) => ({ type })), values),
    });
    const transfer = { ...WR(0n, 0n, 17), address: OXMR.toLowerCase(), topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', h32('00'), h32('00')], data: h32('01') };

    const results: Record<string, (args: readonly unknown[]) => unknown> = {
      eip712Domain: () => ['0x0f', 'XmrBridge', '1', 31337n, BRIDGE, ZERO32, []],
      oxmr: () => OXMR,
      adminDelay: () => 86400n,
      recoveryDelay: () => 604800n,
      moneroNetwork: () => 1,
      vaultSpendPub: () => h32('a5'),
      vaultViewPriv: () => h32('cd'),
      epoch: () => 3n,
      getSigners: () => [A0, A1, A2],
      threshold: () => 2,
      paused: () => true,
      nextRouteIndex: () => 7,
      adminNonce: () => 12n,
      limits: () => LIMITS,
      pendingWithdrawalTotal: () => 3000000000000n,
      queuedTotal: () => 5000000000000n,
      pauseCount: () => 1n,
      lastUnpausedAt: () => 1700000000n,
      nextAdminActionId: () => 5n,
      pendingRecoveryId: () => 0n,
      routes: ([index]) => (index === 3 ? A2 : ZERO),
      depositState: () => 1,
      mintAttempt: () => 2,
      queuedMints: () => [7, 5000000000000n, h32('02'), 1700003600n, 3n],
      adminAction: ([id]) => ({
        kind: id === 9n ? 6 : 1,
        executableAt: 1700086400n,
        epoch: 3n,
        pauseCount: 1n,
        threshold: 2,
        signers: [A2, A1],
        spendPub: h32('a5'),
        viewPriv: h32('cd'),
        limits: { supplyCap: LIMITS[0], mintWindowCap: LIMITS[1], mintWindow: LIMITS[2], instantMintMax: LIMITS[3], largeMintDelay: LIMITS[4], minDeposit: LIMITS[5], minWithdrawal: LIMITS[6] },
      }),
      withdrawals: ([id]) => [A1, 1000000000000n, 1800259200n, id === 9n ? 4 : 1, ZERO32, XMR],
      withdrawalRequestHash: () => h32('5c'),
      // Writes, when simulated.
      proposeUnpause: () => 4n,
      proposeSetVaultKeys: () => 4n,
      proposeRotateSigners: () => 4n,
      proposeRecoveryRotation: () => 4n,
      registerRoute: () => 7,
    };

    type Reply = { result?: unknown; error?: unknown; http?: { status: number; body: string } };
    type Node = Record<string, (params: unknown[], count: number) => Reply>;
    const baseNode = (): Node => ({
      eth_chainId: () => ({ result: '0x7a69' }),
      eth_blockNumber: () => ({ result: '0x11' }),
      eth_getBlockByNumber: () => ({ result: { number: '0x10', hash: h32('b0'), timestamp: '0x6553f100', baseFeePerGas: '0x3b9aca00', transactions: [] } }),
      eth_call: ([call]) => {
        const { data, to } = call as { data: Hex; to: string };
        if (to.toLowerCase() === OXMR.toLowerCase()) return { result: encodeFunctionResult({ abi: erc20Abi, functionName: 'totalSupply', result: 8000000000000n }) };
        const { functionName, args } = decodeFunctionData({ abi, data });
        const make = results[functionName];
        if (make === undefined) return { result: '0x' };
        return { result: encodeFunctionResult({ abi, functionName, result: make(args ?? []) } as never) };
      },
      eth_getLogs: ([filter]) => {
        const f = filter as { fromBlock: string; toBlock: string; topics: unknown[] };
        const wanted = JSON.stringify(f.topics);
        const all = [WR(3n, 1000000000000n, 5), { ...WR(4n, 1n, 1999), data: '0x1234' }, WR(5n, 2000000000000n, 2000), WR(8n, 3000000000000n, 4500), MQ(4000), MQ(4001)];
        return { result: all.filter((l) => BigInt(l.blockNumber) >= BigInt(f.fromBlock) && BigInt(l.blockNumber) <= BigInt(f.toBlock) && wanted.includes(l.topics[0] as string)) };
      },
      eth_fillTransaction: () => ({ error: { code: -32601, message: 'the method eth_fillTransaction does not exist/is not available' } }),
      eth_getTransactionCount: () => ({ result: '0x5' }),
      eth_maxPriorityFeePerGas: () => ({ result: '0x3b9aca00' }),
      eth_gasPrice: () => ({ result: '0x77359400' }),
      eth_estimateGas: () => ({ result: '0x1d4c0' }),
      eth_sendRawTransaction: ([raw]) => ({ result: keccak256(raw as Hex) }),
      eth_getTransactionByHash: ([hash]) => ({ result: { hash, nonce: '0x5', from: A0.toLowerCase(), to: BRIDGE.toLowerCase(), blockNumber: null, blockHash: null, input: '0x', value: '0x0', type: '0x2' } }),
      eth_getTransactionReceipt: ([hash]) => ({ result: { transactionHash: hash, status: '0x1', blockNumber: '0x11', blockHash: h32('b1'), logs: [] } }),
    });
    const receiptWith = (logs: unknown[], status = '0x1'): Node['x'] => ([hash]) => ({ result: { transactionHash: hash, status, blockNumber: '0x11', blockHash: h32('b1'), logs } });
    const err = (code: number, message: string, data?: unknown) => () => ({ error: data === undefined ? { code, message } : { code, message, data } });
    const custom = (errorName: string, args: unknown[] = []) => encodeErrorResult({ abi, errorName, args } as never);
    const solidity = parseAbi(['error Error(string)', 'error Panic(uint256)']);

    type Step = [string, ...unknown[]];
    interface Scenario {
      name: string;
      node?: Node;
      timeoutMs?: number;
      steps: Step[];
    }
    const pause: Step = ['pause'];
    const mint: Step = ['mint', h32('01'), h32('02'), 7, 123456789012345678n, [SIG('55'), SIG('66')]];
    const scenarios: Scenario[] = [
      {
        name: 'reads',
        steps: [
          ['init'],
          ['state'],
          ['routeRecipient', 3],
          ['routeRecipient', 4, 16n],
          ['depositState', h32('01')],
          ['mintAttempt', h32('01')],
          ['queuedMintEpoch', h32('01')],
          ['adminAction', 4n],
          ['adminAction', 9n],
          ['withdrawal', 6n],
          ['withdrawal', 6n, 16n],
          ['withdrawal', 9n],
          ['withdrawalRequests', 0n, 4500n],
          ['withdrawalRequests', 2000n, 2000n],
          ['withdrawalRequests', 5n, 4n],
          ['mintQueuedEvents', 3999n, 4001n],
        ],
      },
      { name: 'state before init', steps: [['state']] },
      { name: 'wrong chain id', node: { eth_chainId: () => ({ result: '0x1' }) }, steps: [['init']] },
      {
        name: 'not the XmrBridge domain',
        node: { eth_call: () => ({ result: encodeFunctionResult({ abi, functionName: 'eip712Domain', result: ['0x0f', 'OtherBridge', '1', 31337n, BRIDGE, ZERO32, []] } as never) }) },
        steps: [['init']],
      },
      {
        name: 'domain of another contract',
        node: { eth_call: () => ({ result: encodeFunctionResult({ abi, functionName: 'eip712Domain', result: ['0x0f', 'XmrBridge', '1', 31337n, OXMR, ZERO32, []] } as never) }) },
        steps: [['init']],
      },
      { name: 'no contract at the address', node: { eth_call: () => ({ result: '0x' }) }, steps: [['init']] },
      { name: 'log without a block number', node: { eth_getLogs: () => ({ result: [WR(3n, 1n, 5, { blockNumber: null })] }) }, steps: [['withdrawalRequests', 0n, 10n]] },
      { name: 'removed log', node: { eth_getLogs: () => ({ result: [MQ(5), { ...MQ(6), removed: true }] }) }, steps: [['mintQueuedEvents', 0n, 10n]] },
      { name: 'write: node without eth_fillTransaction, twice', steps: [pause, mint] },
      {
        name: 'write: node with eth_fillTransaction',
        node: {
          eth_fillTransaction: ([call]) => ({
            result: { raw: '0x', tx: { ...(call as object), type: '0x2', chainId: '0x7a69', nonce: '0x9', gas: '0x2bf20', maxFeePerGas: '0xb2d05e01', maxPriorityFeePerGas: '0x3b9aca00', gasPrice: '0xb2d05e01', value: '0x0', input: (call as { data: string }).data, accessList: [] } },
          }),
        },
        steps: [mint, ['executeQueuedMint', h32('01')]],
      },
      {
        name: 'write: eth_fillTransaction gives a legacy transaction',
        node: { eth_fillTransaction: ([call]) => ({ result: { raw: '0x', tx: { ...(call as object), type: '0x0', chainId: '0x7a69', nonce: '0x0', gas: '0x2bf20', gasPrice: '0x77359401', value: '0x0' } } }) },
        steps: [pause],
      },
      {
        name: 'write: eth_fillTransaction leaves nonce and gas out',
        node: { eth_fillTransaction: ([call]) => ({ result: { raw: '0x', tx: { ...(call as object), type: '0x2', maxFeePerGas: '0xb2d05e00', maxPriorityFeePerGas: '0x1' } } }) },
        steps: [pause],
      },
      {
        name: 'write: eth_fillTransaction of another chain',
        node: { eth_fillTransaction: ([call]) => ({ result: { raw: '0x', tx: { ...(call as object), type: '0x2', chainId: '0x1', nonce: '0x9', gas: '0x2bf20', maxFeePerGas: '0xb2d05e00', maxPriorityFeePerGas: '0x1' } } }) },
        steps: [pause],
      },
      { name: 'write: eth_fillTransaction reverts', node: { eth_fillTransaction: err(3, 'execution reverted: custom error', custom('AlreadyPaused')) }, steps: [pause] },
      { name: 'write: eth_fillTransaction fails otherwise', node: { eth_fillTransaction: err(-32000, 'insufficient funds for gas * price + value') }, steps: [pause, pause] },
      {
        name: 'write: chain without a base fee',
        node: { eth_getBlockByNumber: () => ({ result: { number: '0x10', hash: h32('b0'), timestamp: '0x6553f100', transactions: [] } }) },
        steps: [pause, pause],
      },
      { name: 'write: node without eth_maxPriorityFeePerGas', node: { eth_maxPriorityFeePerGas: err(-32601, 'Method not found') }, steps: [pause] },
      {
        name: 'write: gas price below the base fee',
        node: { eth_maxPriorityFeePerGas: err(-32601, 'Method not found'), eth_gasPrice: () => ({ result: '0x1' }) },
        steps: [pause],
      },
      { name: 'write: base fee zero', node: { eth_getBlockByNumber: () => ({ result: { number: '0x10', timestamp: '0x6553f100', baseFeePerGas: '0x0' } }), eth_maxPriorityFeePerGas: () => ({ result: '0x0' }) }, steps: [pause] },
      { name: 'write: odd base fee', node: { eth_getBlockByNumber: () => ({ result: { number: '0x10', timestamp: '0x6553f100', baseFeePerGas: '0x7' } }), eth_maxPriorityFeePerGas: () => ({ result: '0x3' }) }, steps: [pause] },
      {
        name: 'write: receipt after one poll',
        node: { eth_getTransactionReceipt: ([hash], count) => (count === 0 ? { result: null } : { result: { transactionHash: hash, status: '0x1', blockNumber: '0x11', logs: [] } }) },
        steps: [pause],
      },
      { name: 'write: no receipt in time', timeoutMs: 1500, node: { eth_getTransactionReceipt: () => ({ result: null }) }, steps: [pause] },
      { name: 'write: reverted on chain', node: { eth_getTransactionReceipt: receiptWith([], '0x0') }, steps: [pause] },
      { name: 'simulation: custom error', node: { eth_call: err(3, 'execution reverted: custom error 0x9e87fac8', custom('BridgePaused')) }, steps: [mint] },
      { name: 'simulation: custom error with arguments', node: { eth_call: err(3, 'execution reverted', custom('NotEnoughSignatures', [1n, 2n])) }, steps: [mint] },
      { name: 'simulation: Error(string)', node: { eth_call: err(3, 'execution reverted: nope', encodeErrorResult({ abi: solidity, errorName: 'Error', args: ['nope'] })) }, steps: [pause] },
      { name: 'simulation: Panic', node: { eth_call: err(3, 'execution reverted: panic', encodeErrorResult({ abi: solidity, errorName: 'Panic', args: [17n] })) }, steps: [pause] },
      { name: 'simulation: revert without data', node: { eth_call: err(3, 'execution reverted') }, steps: [pause] },
      { name: 'simulation: revert with empty data', node: { eth_call: err(3, 'execution reverted: foo', '0x') }, steps: [pause] },
      { name: 'simulation: internal error', node: { eth_call: err(-32603, 'Internal error') }, steps: [pause] },
      { name: 'simulation: unknown selector', node: { eth_call: err(3, 'execution reverted', '0xdeadbeef00') }, steps: [pause] },
      { name: 'simulation: arguments that do not decode', node: { eth_call: err(3, 'execution reverted', custom('SignatureExpired', [5n]).slice(0, 10)) }, steps: [pause] },
      { name: 'simulation: nested data', node: { eth_call: err(-32000, 'execution reverted', { data: custom('AlreadyPaused') }) }, steps: [pause] },
      { name: 'simulation: nested data, code 3', node: { eth_call: err(3, 'execution reverted', { message: 'x', data: custom('NotPaused') }) }, steps: [pause] },
      { name: 'simulation: nested data that does not decode', node: { eth_call: err(3, 'execution reverted', { data: '0xdeadbeef' }) }, steps: [pause] },
      { name: 'simulation: -32000 with another message and data', node: { eth_call: err(-32000, 'execution reverted: x', custom('CallerNotSigner', [A1])) }, steps: [pause] },
      { name: 'simulation: -32000 with another message and unknown data', node: { eth_call: err(-32000, 'vm error', '0x0badc0de') }, steps: [pause] },
      { name: 'simulation: -32000 without data', node: { eth_call: err(-32000, 'insufficient funds') }, steps: [pause] },
      { name: 'simulation: -32000 exact message without data', node: { eth_call: err(-32000, 'execution reverted') }, steps: [pause] },
      { name: 'simulation: data null', node: { eth_call: err(3, 'execution reverted', null) }, steps: [pause] },
      { name: 'simulation: data a number', node: { eth_call: err(3, 'execution reverted', 7) }, steps: [pause] },
      { name: 'simulation: upper-case selector', node: { eth_call: err(3, 'execution reverted', custom('BridgePaused').toUpperCase().replace('0X', '0x')) }, steps: [pause] },
      { name: 'simulation: HTTP 500', node: { eth_call: () => ({ http: { status: 500, body: 'oops' } }) }, steps: [pause] },
      { name: 'simulation: HTTP 500 with an error object', node: { eth_call: () => ({ http: { status: 500, body: JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: 3, message: 'execution reverted', data: custom('ZeroAmount') } }) } }) }, steps: [pause] },
      { name: 'simulation: no return data for a function with a result', node: { eth_call: () => ({ result: '0x' }) }, steps: [['registerRoute', A1]] },
      { name: 'estimate gas: revert', node: { eth_estimateGas: err(3, 'execution reverted', custom('NotPaused')) }, steps: [pause] },
      { name: 'estimate gas: other error', node: { eth_estimateGas: err(-32000, 'gas required exceeds allowance (0)') }, steps: [pause] },
      { name: 'nonce: error', node: { eth_getTransactionCount: err(-32602, 'invalid params') }, steps: [pause] },
      { name: 'send: nonce too low', node: { eth_sendRawTransaction: err(-32000, 'nonce too low') }, steps: [pause] },
      { name: 'send: revert with data', node: { eth_sendRawTransaction: err(3, 'execution reverted', custom('SignatureExpired', [5n])) }, steps: [pause] },
      { name: 'send: -32000 with data', node: { eth_sendRawTransaction: err(-32000, 'execution reverted: custom', custom('ZeroAddress')) }, steps: [pause] },
      { name: 'send: internal error', node: { eth_sendRawTransaction: err(-32603, 'transaction underpriced') }, steps: [pause] },
      {
        name: 'proposals',
        node: {
          eth_getTransactionReceipt: (_p, count) =>
            receiptWith([
              transfer,
              [
                eventLog('UnpauseProposed', { id: 4n }, ['uint64', 'uint64'], [1n, 1700086400n]),
                eventLog('SetVaultKeysProposed', { id: 5n }, ['bytes32', 'bytes32', 'uint64'], [h32('a5'), h32('cd'), 1700086400n]),
                eventLog('RotateSignersProposed', { id: 6n }, ['address[]', 'uint8', 'uint64'], [[A0, A1, A2], 2, 1700086400n]),
                eventLog('RecoveryRotationProposed', { id: 2n ** 200n }, ['address[]', 'uint8', 'uint64'], [[A0, A1, A2], 3, 1700086400n]),
                eventLog('UnpauseProposed', { id: 8n }, ['uint64', 'uint64'], [1n, 1700086400n]),
                eventLog('RouteRegistered', { index: 7, recipient: A1, registrant: A0 }, [], []),
              ][count],
            ])(_p, count),
        },
        steps: [
          ['proposeUnpause', 2000000000n, [SIG('55'), SIG('66')]],
          ['proposeAdmin', 'proposeSetVaultKeys', [h32('a5'), h32('cd'), 2000000000n, [SIG('55'), SIG('66')]]],
          ['proposeAdmin', 'proposeRotateSigners', [[A0, A1, A2], 2, 2000000000n, [SIG('55'), SIG('66')]]],
          ['proposeAdmin', 'proposeRecoveryRotation', [[A0, A1, A2], 3, 2000000000n, [SIG('77')]]],
          ['proposeAdmin', 'proposeUnpause', [2000000000n, [SIG('55')]]],
          ['registerRoute', A1],
          ['proposeAdmin', 'setLimits', []],
        ],
      },
      { name: 'proposal without its event', node: { eth_getTransactionReceipt: receiptWith([transfer]) }, steps: [['proposeUnpause', 2000000000n, [SIG('55')]], ['registerRoute', A1], ['proposeAdmin', 'proposeRotateSigners', [[A0, A1, A2], 2, 2000000000n, [SIG('55')]]]] },
      {
        name: 'proposal with two events',
        node: { eth_getTransactionReceipt: receiptWith([eventLog('UnpauseProposed', { id: 4n }, ['uint64', 'uint64'], [1n, 2n]), eventLog('UnpauseProposed', { id: 5n }, ['uint64', 'uint64'], [1n, 2n])]) },
        steps: [['proposeUnpause', 2000000000n, [SIG('55')]]],
      },
      {
        name: 'proposal with a malformed event next to the good one',
        node: { eth_getTransactionReceipt: receiptWith([{ ...eventLog('UnpauseProposed', { id: 4n }, ['uint64', 'uint64'], [1n, 2n]), data: '0x' }, eventLog('UnpauseProposed', { id: 5n }, ['uint64', 'uint64'], [1n, 2n])]) },
        steps: [['proposeUnpause', 2000000000n, [SIG('55')]]],
      },
      {
        name: 'other writes',
        steps: [
          ['markWithdrawalsPaid', [3n, 5n, 8n], h32('03'), [SIG('55'), SIG('66')]],
          ['refundWithdrawal', 6n, [SIG('55'), SIG('66')]],
          ['cancelQueuedMint', h32('01')],
          ['executeAdmin', 4n],
          ['cancelAdmin', 4n],
          ['cancelRecovery', 10n, 2000000000n, [SIG('55'), SIG('66')]],
          ['dropStaleQueuedMint', h32('01')],
        ],
      },
    ];

    const realFetch = globalThis.fetch;
    const out: unknown[] = [];
    try {
      for (const s of scenarios) {
        const node = { ...baseNode(), ...(s.node ?? {}) };
        const counts: Record<string, number> = {};
        const exchanges: unknown[] = [];
        globalThis.fetch = (async (_url: unknown, init: { body: string }) => {
          const body = JSON.parse(init.body) as { id: number; method: string; params?: unknown[] };
          const handler = node[body.method];
          const count = counts[body.method] ?? 0;
          counts[body.method] = count + 1;
          const reply: Reply = handler === undefined ? { error: { code: -32601, message: `Method ${body.method} not found` } } : handler(body.params ?? [], count);
          const plain = JSON.parse(json(reply)) as Reply;
          exchanges.push({ method: body.method, params: body.params ?? null, reply: plain });
          if (plain.http !== undefined) return new Response(plain.http.body, { status: plain.http.status });
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, ...plain }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }) as never;
        const evm = new ViemEvm({ rpcUrl: 'http://node.invalid:8545', chainId: 31337, bridge: BRIDGE, signerKey: KEY0, timeoutMs: s.timeoutMs ?? 10_000, now: () => 1_700_000_123_456 });
        const steps: unknown[] = [];
        for (const [call, ...args] of s.steps) {
          const at = exchanges.length;
          let outcome: unknown;
          try {
            outcome = { ok: await (evm as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[call]!(...args) };
          } catch (e) {
            const error = e as Error;
            outcome = { err: { name: error.constructor.name, message: error.message.split('\n')[0] } };
          }
          // Let viem's polling of the block number stop before the next step.
          await new Promise((r) => setTimeout(r, 50));
          steps.push({ call, args, outcome, exchanges: exchanges.slice(at) });
        }
        out.push({ name: s.name, timeoutMs: s.timeoutMs ?? 10_000, steps: JSON.parse(json(steps)) });
      }
    } finally {
      globalThis.fetch = realFetch;
    }
    writeFileSync(vectorFile('viem_client.json'), `${json({ about: 'Recorded from ViemEvm (signer/src/evm/bridge.ts, viem 2.58.8) against a scripted node. Do not edit by hand.', key: KEY0, bridge: BRIDGE, chainId: 31337, now: 1_700_000_123_456, scenarios: out })}\n`);
  }, 120_000);
});
