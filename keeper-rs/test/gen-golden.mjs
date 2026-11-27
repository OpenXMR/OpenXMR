// SPDX-License-Identifier: GPL-3.0-or-later
// TEST TOOLING. Writes ../tests/golden.json: vectors made with viem 2.58.8 and the code of the TypeScript keeper
// (keeper/src), which the Rust tests (tests/golden.rs) compare byte for byte. Run: npm run golden
// Only Anvil's well-known public test keys and made-up values are used.
import { writeFileSync, mkdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import {


  decodeFunctionResult,
  encodeAbiParameters,
  encodeErrorResult,
  encodeEventTopics,
  encodeFunctionData,
  encodeFunctionResult,
  erc20Abi,
  getAddress,
  keccak256,
  maxUint256,
  parseAbi,
  toEventSelector,
  toFunctionSelector,
  toHex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const keeperSrc = resolve(import.meta.dirname, '../../keeper/src');
const load = async (path) => import(pathToFileURL(`${keeperSrc}/${path}`).href);
const abiOf = async (file) => {
  const m = await load(`abi/${file}.ts`);
  return m[Object.keys(m)[0]];
};
const { describeError } = await load('chain.ts');
// the errors must come from the copy of viem that the keeper's chain.ts uses (instanceof)
const { ContractFunctionExecutionError, ContractFunctionRevertedError } = await import(pathToFileURL(resolve(import.meta.dirname, '../../keeper/node_modules/viem/_esm/index.js')).href);
const { createLogger } = await load('log.ts');

const limitOrdersAbi = await abiOf('LimitOrders');
const swapperAbi = await abiOf('DepositSwapper');
const bridgeAbi = await abiOf('XmrBridge');
const twapAbi = await abiOf('TwapOracle');
const routerOracleAbi = await abiOf('OracleRouter');
const pairAbi = await abiOf('UniswapV2Pair');
const routerAbi = await abiOf('UniswapV2Router02');
const cdpAbi = await abiOf('CdpEngine');
const morphoAbi = await abiOf('Morpho');
const lensAbi = await abiOf('LendLens');
const morphoEventsAbi = await abiOf('MorphoEvents');
// the token ABI of the lending task (`parseAbi` there)
const tokenAbi = parseAbi([
  'function approve(address spender, uint256 amount)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function balanceOf(address owner) view returns (uint256)',
]);

// ---- helpers -----------------------------------------------------------------------------------------------
const typeOf = (i) =>
  i.type === 'tuple' ? `(${i.components.map(typeOf).join(',')})` : i.type.startsWith('tuple[') ? `(${i.components.map(typeOf).join(',')})${i.type.slice(5)}` : i.type;
const signatureOf = (abi, fn) => {
  const item = abi.find((x) => x.type === 'function' && x.name === fn);
  if (!item) throw new Error(`no ${fn}`);
  return `${fn}(${item.inputs.map(typeOf).join(',')})`;
};
const eventSig = (abi, name) => {
  const item = abi.find((x) => x.type === 'event' && x.name === name);
  return `${name}(${item.inputs.map(typeOf).join(',')})`;
};
const u = (n) => ({ t: 'uint', v: String(n) });
const a = (x) => ({ t: 'address', v: x });
const b32 = (x) => ({ t: 'bytes32', v: x });
const bool = (x) => ({ t: 'bool', v: x });
const addrs = (xs) => ({ t: 'address[]', v: xs });
const tuple = (xs) => ({ t: 'tuple', v: xs });
const bytes = (x) => ({ t: 'bytes', v: x });

const A = [
  '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
  '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC',
  '0x90F79bf6EB2c4f870365E785982E1f101E93b906',
  '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65',
  '0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc',
];
const ID32 = `0x${'ab'.repeat(32)}`;
const MARKET = [A[0], A[1], A[2], A[3], 667n * 10n ** 15n];

// ---- calls: every function the keeper calls, with the arguments the keeper uses -----------------------------
const calls = [];
const call = (id, abi, functionName, args, spec) => {
  calls.push({ id, signature: signatureOf(abi, functionName), args: spec, data: encodeFunctionData({ abi, functionName, args }) });
};
call('LO_ORDERS', limitOrdersAbi, 'orders', [7n], [u(7)]);
call('LO_ORDERS', limitOrdersAbi, 'orders', [2n ** 255n + 5n], [u(2n ** 255n + 5n)]);
call('LO_IS_EXECUTABLE', limitOrdersAbi, 'isExecutable', [123456789n], [u(123456789)]);
call('LO_EXECUTE_AGAINST_POOL', limitOrdersAbi, 'executeAgainstPool', [0n], [u(0)]);
call('ROUTER_GET_AMOUNTS_OUT', routerAbi, 'getAmountsOut', [10n ** 18n, [A[0], A[1]]], [u(10n ** 18n), addrs([A[0], A[1]])]);
call('ROUTER_GET_AMOUNTS_OUT', routerAbi, 'getAmountsOut', [5n, [A[0], A[1], A[2]]], [u(5), addrs([A[0], A[1], A[2]])]);
for (const [id, fn] of [['DS_PENDING', 'pending'], ['DS_INTENTS', 'intents'], ['DS_NOTICED_MINTED', 'noticedMinted'], ['DS_PUBLIC_EXECUTION_TIME', 'publicExecutionTime'], ['DS_NOTICE', 'notice'], ['DS_EXECUTE', 'execute']]) {
  call(id, swapperAbi, fn, [0], [u(0)]);
  call(id, swapperAbi, fn, [4294967295], [u(4294967295)]);
}
call('DS_CAN_EXECUTE', swapperAbi, 'canExecute', [3, A[0]], [u(3), a(A[0])]);
call('BRIDGE_MINTED_BY_ROUTE', bridgeAbi, 'mintedByRoute', [42], [u(42)]);
for (const [id, fn] of [['TWAP_PERIOD', 'period'], ['TWAP_PAIR', 'pair'], ['TWAP_MAX_AGE', 'maxAge'], ['TWAP_LAST_UPDATE', 'lastUpdate'], ['TWAP_PRICE', 'price'], ['TWAP_UPDATE', 'update']]) {
  call(id, twapAbi, fn, [], []);
}
call('ORACLE_ROUTER_PRIMARY', routerOracleAbi, 'primary', [], []);
call('ORACLE_ROUTER_FALLBACK', routerOracleAbi, 'fallbackOracle', [], []);
call('PAIR_GET_RESERVES', pairAbi, 'getReserves', [], []);
call('PAIR_SYNC', pairAbi, 'sync', [], []);
call('CDP_ORACLE', cdpAbi, 'oracle', [], []);
call('CDP_LIQUIDATION_BONUS_BPS', cdpAbi, 'liquidationBonusBps', [], []);
call('CDP_POSITION', cdpAbi, 'position', [A[0]], [a(A[0])]);
call('CDP_IS_LIQUIDATABLE', cdpAbi, 'isLiquidatable', [A[1]], [a(A[1])]);
call('CDP_MAX_REPAY', cdpAbi, 'maxRepay', [A[2]], [a(A[2])]);
call('CDP_LIQUIDATE', cdpAbi, 'liquidate', [A[3], maxUint256], [a(A[3]), u(maxUint256)]);
call('ERC20_BALANCE_OF', erc20Abi, 'balanceOf', [A[4]], [a(A[4])]);
call('ERC20_BALANCE_OF', tokenAbi, 'balanceOf', [A[4]], [a(A[4])]);
call('ERC20_ALLOWANCE', tokenAbi, 'allowance', [A[0], A[1]], [a(A[0]), a(A[1])]);
call('ERC20_APPROVE', tokenAbi, 'approve', [A[1], 0n], [a(A[1]), u(0)]);
call('ERC20_APPROVE', tokenAbi, 'approve', [A[1], maxUint256], [a(A[1]), u(maxUint256)]);
{
  const params = { loanToken: MARKET[0], collateralToken: MARKET[1], oracle: MARKET[2], irm: MARKET[3], lltv: MARKET[4] };
  const pspec = tuple([a(MARKET[0]), a(MARKET[1]), a(MARKET[2]), a(MARKET[3]), u(MARKET[4])]);
  call('MORPHO_LIQUIDATE', morphoAbi, 'liquidate', [params, A[4], 0n, 990n * 10n ** 24n, '0x'], [pspec, a(A[4]), u(0), u(990n * 10n ** 24n), bytes('0x')]);
  call('MORPHO_LIQUIDATE', morphoAbi, 'liquidate', [params, A[4], 10n ** 13n, 0n, '0x'], [pspec, a(A[4]), u(10n ** 13n), u(0), bytes('0x')]);
}
call('LENS_GET_MARKET', lensAbi, 'getMarket', [ID32], [b32(ID32)]);
call('LENS_GET_POSITION', lensAbi, 'getPosition', [ID32, A[0], '0x0000000000000000000000000000000000000000'], [b32(ID32), a(A[0]), a('0x0000000000000000000000000000000000000000')]);

// ---- event topics --------------------------------------------------------------------------------------------
const events = [
  { id: 'EV_ORDER_PLACED', signature: eventSig(limitOrdersAbi, 'OrderPlaced'), topic0: toEventSelector(eventSig(limitOrdersAbi, 'OrderPlaced')) },
  { id: 'EV_MINTED', signature: eventSig(bridgeAbi, 'Minted'), topic0: toEventSelector(eventSig(bridgeAbi, 'Minted')) },
  { id: 'EV_BORROWED', signature: eventSig(cdpAbi, 'Borrowed'), topic0: toEventSelector(eventSig(cdpAbi, 'Borrowed')) },
  { id: 'EV_BORROW', signature: eventSig(morphoEventsAbi, 'Borrow'), topic0: toEventSelector(eventSig(morphoEventsAbi, 'Borrow')) },
];
const mintedFilter = encodeEventTopics({ abi: bridgeAbi, eventName: 'Minted', args: { recipient: A[2] } });
const borrowFilter = encodeEventTopics({ abi: morphoEventsAbi, eventName: 'Borrow', args: { id: [ID32, `0x${'cd'.repeat(32)}`] } });
const orderPlacedTopics = encodeEventTopics({ abi: limitOrdersAbi, eventName: 'OrderPlaced', args: { id: 9n, maker: A[0], tokenIn: A[1] } });
const mintedTopics = encodeEventTopics({ abi: bridgeAbi, eventName: 'Minted', args: { outPubKey: ID32, routeIndex: 4000000000, recipient: A[2] } });
const borrowedTopics = encodeEventTopics({ abi: cdpAbi, eventName: 'Borrowed', args: { owner: A[3] } });
const borrowTopics = encodeEventTopics({ abi: morphoEventsAbi, eventName: 'Borrow', args: { id: ID32, onBehalf: A[4], receiver: A[0] } });

// ---- return data ---------------------------------------------------------------------------------------------
const results = [];
{
  const order = { maker: A[0], expiry: 1_900_000_001n, keeperFeeBps: 123, status: 1, tokenIn: A[1], tokenOut: A[2], amountIn: 11n, minAmountOut: 22n, amountInRemaining: 33n };
  const data = encodeFunctionResult({ abi: limitOrdersAbi, functionName: 'orders', result: order });
  const d = decodeFunctionResult({ abi: limitOrdersAbi, functionName: 'orders', data });
  results.push({ id: 'orders', data, expect: { expiry: String(d.expiry), keeperFeeBps: d.keeperFeeBps, status: d.status, tokenIn: d.tokenIn, tokenOut: d.tokenOut, amountInRemaining: String(d.amountInRemaining) } });
}
{
  const intent = { beneficiary: A[0], unwrapEth: true, tokenOut: A[1], minOutPerXmr: 777n, keeper: A[2], validUntil: 1_900_000_555n };
  const data = encodeFunctionResult({ abi: swapperAbi, functionName: 'intents', result: intent });
  const d = decodeFunctionResult({ abi: swapperAbi, functionName: 'intents', data });
  results.push({ id: 'intents', data, expect: { keeper: d.keeper, validUntil: String(d.validUntil) } });
}
{
  const market = {
    params: { loanToken: A[0], collateralToken: A[1], oracle: A[2], irm: A[3], lltv: 667n * 10n ** 15n },
    loanDecimals: 18, collateralDecimals: 12, totalSupplyAssets: 1001n, totalSupplyShares: 1002n, totalBorrowAssets: 1003n,
    totalBorrowShares: 1004n, liquidity: 1005n, utilization: 1006n, borrowRatePerSecond: 1007n, borrowApy: 1008n, supplyApy: 1009n,
    fee: 1010n, oraclePrice: 150n * 10n ** 42n, oracleValid: true, collateralPriceE18: 1011n, lltv: 1012n, borrowLtv: 1013n, liquidationIncentiveFactor: 1_110_987_668_036_885_000n,
  };
  const data = encodeFunctionResult({ abi: lensAbi, functionName: 'getMarket', result: market });
  const d = decodeFunctionResult({ abi: lensAbi, functionName: 'getMarket', data });
  results.push({
    id: 'getMarket', data,
    expect: { loanToken: d.params.loanToken, collateralToken: d.params.collateralToken, oracle: d.params.oracle, irm: d.params.irm, lltv: String(d.params.lltv), oraclePrice: String(d.oraclePrice), oracleValid: d.oracleValid, liquidationIncentiveFactor: String(d.liquidationIncentiveFactor) },
  });
  const pos = { supplyShares: 2001n, supplyAssets: 2002n, collateral: 2003n, borrowShares: 2004n, borrowAssets: 2005n, oracleValid: true, collateralValue: 2006n, ltv: 2007n, healthFactor: 2008n, maxBorrow: 2009n, maxBorrowAtLltv: 2010n, maxWithdrawCollateral: 2011n, liquidationPriceE18: 2012n, liquidatable: true, routerAuthorized: false };
  const pdata = encodeFunctionResult({ abi: lensAbi, functionName: 'getPosition', result: pos });
  const p = decodeFunctionResult({ abi: lensAbi, functionName: 'getPosition', data: pdata });
  results.push({ id: 'getPosition', data: pdata, expect: { collateral: String(p.collateral), borrowShares: String(p.borrowShares), borrowAssets: String(p.borrowAssets), liquidatable: p.liquidatable } });
}
{
  const data = encodeFunctionResult({ abi: routerAbi, functionName: 'getAmountsOut', result: [10n ** 18n, 5n * 10n ** 17n, 3n] });
  results.push({ id: 'getAmountsOut', data, expect: { amounts: ['1000000000000000000', '500000000000000000', '3'] } });
  const pdata = encodeFunctionResult({ abi: twapAbi, functionName: 'price', result: [150n * 10n ** 18n, true] });
  results.push({ id: 'price', data: pdata, expect: { priceE18: String(150n * 10n ** 18n), valid: true } });
  const posData = encodeFunctionResult({ abi: cdpAbi, functionName: 'position', result: [10n ** 13n, 700n * 10n ** 18n] });
  results.push({ id: 'position', data: posData, expect: { collateral: String(10n ** 13n), debt: String(700n * 10n ** 18n) } });
  const rdata = encodeFunctionResult({ abi: pairAbi, functionName: 'getReserves', result: [111n, 222n, 1_900_000_000] });
  results.push({ id: 'getReserves', data: rdata, expect: { blockTimestampLast: '1900000000' } });
}

// ---- reverts: what describeError of the TypeScript keeper says -----------------------------------------------
const reverts = [];
const addRevert = (abi, table, functionName, data) => {
  const inner = new ContractFunctionRevertedError({ abi, data, functionName });
  const info = describeError(new ContractFunctionExecutionError(inner, { abi, functionName, args: [] }));
  reverts.push({ table, functionName, data, name: info.name ?? null, message: info.message });
};
addRevert(limitOrdersAbi, 'LIMIT_ORDERS', 'executeAgainstPool', encodeErrorResult({ abi: limitOrdersAbi, errorName: 'OrderNotOpen', args: [7n] }));
addRevert(limitOrdersAbi, 'LIMIT_ORDERS', 'executeAgainstPool', encodeErrorResult({ abi: limitOrdersAbi, errorName: 'OrderExpired', args: [7n] }));
addRevert(limitOrdersAbi, 'LIMIT_ORDERS', 'executeAgainstPool', encodeErrorResult({ abi: limitOrdersAbi, errorName: 'LimitNotReached', args: [1n, 2n] }));
addRevert(limitOrdersAbi, 'LIMIT_ORDERS', 'executeAgainstPool', encodeErrorResult({ abi: limitOrdersAbi, errorName: 'ReentrancyGuardReentrantCall', args: [] }));
addRevert(swapperAbi, 'DEPOSIT_SWAPPER', 'execute', encodeErrorResult({ abi: swapperAbi, errorName: 'HeadStartActive', args: [3, 99n] }));
addRevert(swapperAbi, 'DEPOSIT_SWAPPER', 'execute', encodeErrorResult({ abi: swapperAbi, errorName: 'NothingPending', args: [3] }));
addRevert(swapperAbi, 'DEPOSIT_SWAPPER', 'execute', encodeErrorResult({ abi: swapperAbi, errorName: 'IntentExpired', args: [3, 5n] }));
addRevert(swapperAbi, 'DEPOSIT_SWAPPER', 'execute', encodeErrorResult({ abi: swapperAbi, errorName: 'UnknownRoute', args: [3] }));
addRevert(twapAbi, 'TWAP_ORACLE', 'update', encodeErrorResult({ abi: twapAbi, errorName: 'PeriodNotElapsed', args: [1n, 2n] }));
addRevert(cdpAbi, 'CDP_ENGINE', 'liquidate', encodeErrorResult({ abi: cdpAbi, errorName: 'DustRemainder', args: [] }));
addRevert(limitOrdersAbi, 'LIMIT_ORDERS', 'executeAgainstPool', encodeAbiParameters([{ type: 'string' }], ['no way']).replace(/^0x/, '0x08c379a0'));
addRevert(limitOrdersAbi, 'LIMIT_ORDERS', 'executeAgainstPool', encodeAbiParameters([{ type: 'string' }], ['']).replace(/^0x/, '0x08c379a0'));
for (const code of [0x11n, 0x12n, 0x01n, 0x99n]) {
  addRevert(limitOrdersAbi, 'LIMIT_ORDERS', 'executeAgainstPool', encodeAbiParameters([{ type: 'uint256' }], [code]).replace(/^0x/, '0x4e487b71'));
}
addRevert(limitOrdersAbi, 'LIMIT_ORDERS', 'executeAgainstPool', '0xdeadbeef');
addRevert(swapperAbi, 'DEPOSIT_SWAPPER', 'notice', '0xdeadbeef');
// a contract with no custom errors at all (pair, tokens, Morpho): only Error and Panic are known
addRevert(pairAbi, 'NONE', 'sync', encodeAbiParameters([{ type: 'string' }], ['UniswapV2: LOCKED']).replace(/^0x/, '0x08c379a0'));
addRevert(pairAbi, 'NONE', 'sync', encodeErrorResult({ abi: limitOrdersAbi, errorName: 'OrderNotOpen', args: [7n] }));

// ---- transactions: viem's signTransaction ---------------------------------------------------------------------
const KEYS = [
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
  '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a',
  '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6',
  '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a',
  '0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba',
  `0x${'00'.repeat(31)}01`,
  `0x${'7f'.repeat(16)}${'11'.repeat(16)}`,
];
const executeData = encodeFunctionData({ abi: limitOrdersAbi, functionName: 'executeAgainstPool', args: [1n] });
const txCases = [
  { chainId: 31337, nonce: 0, gas: 21000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 0n, to: A[0], data: '0x' },
  { chainId: 31337, nonce: 1, gas: 250_000n, maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n, to: A[1], data: executeData },
  { chainId: 1, nonce: 127, gas: 1_500_000n, maxFeePerGas: 100_000_000_000n, maxPriorityFeePerGas: 100_000_000_000n, to: A[2], data: executeData },
  { chainId: 1, nonce: 128, gas: 90_000n, maxFeePerGas: 2n ** 64n + 7n, maxPriorityFeePerGas: 255n, to: A[3], data: `0x${'ab'.repeat(300)}` },
  { chainId: 11155111, nonce: 256, gas: 55_555n, maxFeePerGas: 2n ** 128n, maxPriorityFeePerGas: 256n, to: A[4], data: `0x${'00'.repeat(56)}` },
  { chainId: 8453, nonce: 65535, gas: 1_000_000n, maxFeePerGas: 123_456_789_012n, maxPriorityFeePerGas: 1n, to: A[0], data: encodeFunctionData({ abi: tokenAbi, functionName: 'approve', args: [A[1], maxUint256] }) },
];
const transactions = [];
let k = 0;
for (const tx of txCases) {
  for (const key of KEYS) {
    if (k++ % 3 !== 0 && tx.chainId === 1) continue; // keep the file small, vary the combinations
    const acct = privateKeyToAccount(key);
    const raw = await acct.signTransaction({ type: 'eip1559', ...tx });
    transactions.push({
      key,
      from: acct.address,
      chainId: tx.chainId,
      nonce: tx.nonce,
      gas: String(tx.gas),
      maxFeePerGas: String(tx.maxFeePerGas),
      maxPriorityFeePerGas: String(tx.maxPriorityFeePerGas),
      to: tx.to,
      data: tx.data,
      raw,
      hash: keccak256(raw),
    });
  }
}

// ---- addresses, keccak, time, log lines -----------------------------------------------------------------------
const addresses = [
  ...A,
  '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed',
  '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359',
  '0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB',
  '0xD1220A0cf47c7B9Be7A2E6BA89F429762e7b9aDb',
  '0x0000000000000000000000000000000000000000',
  '0xffffffffffffffffffffffffffffffffffffffff',
].map((x) => ({ lower: x.toLowerCase(), checksum: getAddress(x) }));

const keccaks = ['', 'abc', 'transfer(address,uint256)', 'x'.repeat(200)].map((s) => ({ text: s, hash: keccak256(toHex(s)) }));

const isoCases = [0, 1, 999, 86_399_999, 951_782_400_000, 1_709_251_199_999, 1_780_000_123_456, 4_102_444_799_999, 253_402_300_799_999].map((ms) => ({ ms, text: new Date(ms).toISOString() }));

const logCases = [
  { level: 'info', msg: 'order executed', fields: { id: { $big: '7' }, hash: '0xabc', gasUsed: { $big: '123456' } } },
  { level: 'warn', msg: 'pair sync did not succeed', fields: { pair: A[0], outcome: 'simulation-failed' } },
  { level: 'error', msg: 'task failed', fields: { task: 'orders', message: 'quote " and \\ and \n newline and \t tab and \u0001 control and é and 日本 and \u{1F600} and  ' } },
  { level: 'info', msg: 'refusing to start', fields: { problems: ['RPC_URL is required', 'KEEPER_KEY or KEEPER_KEY_FILE is required'] } },
  { level: 'info', msg: 'keeper started', fields: { address: A[1], chainId: 31337, port: 7300, features: { orders: true, intents: true, oracle: false, liquidate: false, lendLiquidate: false } } },
  { level: 'info', msg: 'intent cannot be executed now, will retry', fields: { route: 3, pending: { $big: '1000000000000' }, reason: 'LimitNotReached', retryInMs: 10000 } },
];
const logLines = [];
const FIXED_TIME = '2026-11-27T12:34:56.789Z';
for (const c of logCases) {
  let captured = '';
  const log = createLogger((l) => (captured = l));
  const fields = Object.fromEntries(Object.entries(c.fields).map(([key, v]) => [key, v && typeof v === 'object' && '$big' in v ? BigInt(v.$big) : v]));
  log[c.level](c.msg, fields);
  const parsed = JSON.parse(captured);
  parsed.time = FIXED_TIME;
  logLines.push({ time: FIXED_TIME, level: c.level, msg: c.msg, fields: c.fields, line: JSON.stringify(parsed) });
}

mkdirSync(resolve(import.meta.dirname, '../tests'), { recursive: true });
const out = { viem: '2.58.8', signatures: calls.map((c) => c.id), calls, events, filters: { mintedFilter, borrowFilter, orderPlacedTopics, mintedTopics, borrowedTopics, borrowTopics, ids: { ID32, ID32b: `0x${'cd'.repeat(32)}` }, A }, results, reverts, transactions, addresses, keccaks, isoCases, logLines };
writeFileSync(resolve(import.meta.dirname, '../tests/golden.json'), JSON.stringify(out, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 1));
console.log(`wrote tests/golden.json: ${calls.length} calls, ${results.length} results, ${reverts.length} reverts, ${transactions.length} transactions, ${logLines.length} log lines`);
