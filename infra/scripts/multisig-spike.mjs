#!/usr/bin/env node
// Multisig vault spike: proves the M-of-N Monero vault mechanics end to end on the
// regtest devnet, using only JSON-RPC (monerod + monero-wallet-rpc). DEVNET ONLY.
//
// Node 24, no npm dependencies. Run it inside the compose network, from the repo root:
//
//   docker compose -f infra/docker-compose.devnet.yml run --rm -T spike --threshold 2 --signers 3
//
//   docker compose -f infra/docker-compose.devnet.yml --profile signers5 up -d
//   docker compose -f infra/docker-compose.devnet.yml --profile signers5 run --rm -T spike --threshold 3 --signers 5
//
// One raw RPC call (handy when poking at the devnet):
//
//   docker compose -f infra/docker-compose.devnet.yml run --rm -T spike rpc wallet-signer1 get_version
//   docker compose -f infra/docker-compose.devnet.yml run --rm -T spike rpc monerod get_info
//   echo '{"account_index":0}' | docker compose -f infra/docker-compose.devnet.yml run --rm -T spike rpc wallet-dev get_balance -
//
// Environment (all optional):
//   MONEROD_URL            default http://monerod:18081
//   WALLET_DEV_URL         default http://wallet-dev:18082
//   WALLET_SIGNER_URL      default http://wallet-signer{n}:18082   ({n} = 1..N)
//   SPIKE_WALLET_PASSWORD  default "devnet-only-password" (a devnet-only value, not a secret)
//   SPIKE_RUN_ID           default: derived from the clock; wallet files are named spike-<id>-*
//
// Every run creates new wallet files, so it can be repeated against a running devnet.
// The transcript goes to stdout. Exit code 0 only if every expected result was observed.

import { parseArgs } from 'node:util';
import { performance } from 'node:perf_hooks';

// ----------------------------------------------------------------------------
// Configuration
// ----------------------------------------------------------------------------

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    threshold: { type: 'string', short: 'm' },
    signers: { type: 'string', short: 'n' },
    help: { type: 'boolean', short: 'h' },
  },
});

const env = process.env;
const M = Number(opt.threshold ?? env.SPIKE_THRESHOLD ?? 2);
const N = Number(opt.signers ?? env.SPIKE_SIGNERS ?? 3);
const MONEROD_URL = env.MONEROD_URL ?? 'http://monerod:18081';
const WALLET_DEV_URL = env.WALLET_DEV_URL ?? 'http://wallet-dev:18082';
const WALLET_SIGNER_URL = env.WALLET_SIGNER_URL ?? 'http://wallet-signer{n}:18082';
const PASSWORD = env.SPIKE_WALLET_PASSWORD ?? 'devnet-only-password'; // devnet only
const RUN_ID = env.SPIKE_RUN_ID ?? Date.now().toString(36);
const RPC_TIMEOUT_MS = 600_000;

const UNLOCK_BLOCKS = 10; // CRYPTONOTE_DEFAULT_TX_SPENDABLE_AGE
const COINBASE_UNLOCK_BLOCKS = 60; // CRYPTONOTE_MINED_MONEY_UNLOCK_WINDOW
const DEFAULT_LOOKAHEAD_MINOR = 200; // wallet2 SUBADDRESS_LOOKAHEAD_MINOR

// ----------------------------------------------------------------------------
// JSON without precision loss
//
// Monero amounts are unsigned 64-bit integers in atomic units (piconero).
// 2^53 piconero is only about 9007 XMR, so a plain JSON.parse silently rounds
// large balances. Responses: integers that do not fit a double are parsed from
// their source text into BigInt. Requests: BigInt is written as a bare JSON
// number (never as a string).
// ----------------------------------------------------------------------------

const parseJson = (text) =>
  JSON.parse(text, (_key, value, ctx) =>
    typeof value === 'number' && !Number.isSafeInteger(value) && /^-?\d+$/.test(ctx?.source ?? '')
      ? BigInt(ctx.source)
      : value,
  );

const toJson = (value, indent) =>
  JSON.stringify(value, (_key, v) => (typeof v === 'bigint' ? JSON.rawJSON(v.toString()) : v), indent);

const XMR = 1_000_000_000_000n;
/** "1.5" -> 1500000000000n */
const xmr = (text) => {
  const [whole, frac = ''] = String(text).split('.');
  return BigInt(whole) * XMR + BigInt((frac + '000000000000').slice(0, 12));
};
/** piconero -> "1.500000000000 XMR" */
const fmt = (amount) => {
  let a = BigInt(amount);
  const sign = a < 0n ? '-' : '';
  if (a < 0n) a = -a;
  return `${sign}${a / XMR}.${(a % XMR).toString().padStart(12, '0')} XMR`;
};
const sum = (list) => list.reduce((acc, v) => acc + BigInt(v), 0n);

// ----------------------------------------------------------------------------
// Transcript, checks, timings
// ----------------------------------------------------------------------------

const say = (line = '') => console.log(line);
const t0 = performance.now();
const results = [];
const phases = [];
const callTimes = new Map(); // method -> [ms] (signer wallets only)
let currentPhase = null;

function section(id, title) {
  const now = performance.now();
  if (currentPhase) currentPhase.ms = now - currentPhase.start;
  currentPhase = { id, title, start: now, ms: 0 };
  phases.push(currentPhase);
  say();
  say(`================================================================================`);
  say(`(${id}) ${title}`);
  say(`================================================================================`);
}
const step = (text) => say(`\n--- ${text}`);
const note = (text) => say(`  note: ${text}`);

function check(condition, text) {
  const ok = Boolean(condition);
  results.push({ ok, text, phase: currentPhase?.id ?? '-' });
  say(`  [${ok ? 'ok' : 'FAILED'}] ${text}`);
  return ok;
}

/** Shorten long blobs and long lists for the transcript. */
function short(v, maxString = 120, maxItems = 6) {
  if (typeof v === 'string') return v.length > maxString ? `${v.slice(0, 28)}...(${v.length} chars)` : v;
  if (Array.isArray(v)) {
    const head = v.slice(0, maxItems).map((x) => short(x, maxString, maxItems));
    return v.length > maxItems ? [...head, `...(+${v.length - maxItems} more)`] : head;
  }
  if (v && typeof v === 'object') {
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => [k, k === 'password' ? '<devnet-only>' : short(x, maxString, maxItems)]),
    );
  }
  return v;
}

class RpcError extends Error {
  constructor(who, method, code, message) {
    super(`${who} ${method}: RPC error ${code}: ${message}`);
    this.code = code;
    this.rpcMessage = message;
  }
}

class Rpc {
  constructor(name, url, { timed = false } = {}) {
    this.name = name;
    this.url = url;
    this.timed = timed;
    this.lastMs = 0;
  }

  /** JSON-RPC call. show: 'short' (default) | 'full' | 'none'. */
  async call(method, params = {}, { show = 'short' } = {}) {
    if (show !== 'none') say(`  -> ${this.name} ${method} ${toJson(short(params))}`);
    const started = performance.now();
    const res = await fetch(`${this.url}/json_rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: toJson({ jsonrpc: '2.0', id: '0', method, params }),
      signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
    });
    const body = parseJson(await res.text());
    const ms = performance.now() - started;
    this.lastMs = ms;
    if (this.timed) {
      if (!callTimes.has(method)) callTimes.set(method, []);
      callTimes.get(method).push(ms);
    }
    if (body.error) {
      if (show !== 'none') say(`  <- ERROR ${body.error.code}: ${body.error.message}  [${ms.toFixed(0)} ms]`);
      throw new RpcError(this.name, method, body.error.code, body.error.message);
    }
    if (show === 'full') say(`  <- [${ms.toFixed(0)} ms]\n${indent(toJson(body.result, 2), 5)}`);
    else if (show === 'short') say(`  <- ${toJson(short(body.result))}  [${ms.toFixed(0)} ms]`);
    return body.result;
  }

  /** Call that is allowed to fail: returns { ok, result } or { ok: false, code, message }. */
  async attempt(method, params = {}, options = {}) {
    try {
      return { ok: true, result: await this.call(method, params, options) };
    } catch (e) {
      if (!(e instanceof RpcError)) throw e;
      return { ok: false, code: e.code, message: e.rpcMessage };
    }
  }

  /** Non-JSON-RPC daemon endpoint such as /get_transactions. */
  async post(path, body = {}) {
    const res = await fetch(`${this.url}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: toJson(body),
      signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
    });
    return parseJson(await res.text());
  }
}

const indent = (text, n) => text.split('\n').map((l) => ' '.repeat(n) + l).join('\n');

/** Runs a call that must fail; records the answer. */
async function expectError(rpc, method, params, what, { code, match } = {}) {
  const r = await rpc.attempt(method, params);
  if (r.ok) {
    check(false, `${what}: expected an RPC error, but the call succeeded`);
    return r;
  }
  let ok = true;
  if (code !== undefined && r.code !== code) ok = false;
  if (match && !match.test(r.message)) ok = false;
  check(ok, `${what}: refused with error ${r.code} "${r.message}"`);
  return r;
}

// ----------------------------------------------------------------------------
// Monero address decoding (base58 + Keccak-256), to read the public keys
// ----------------------------------------------------------------------------

function keccak256(bytes) {
  const RC = [
    0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
    0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
    0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
    0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
    0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
    0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
  ];
  const ROT = [0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8, 18, 2, 61, 56, 14];
  const MASK = (1n << 64n) - 1n;
  const rol = (v, n) => (n === 0 ? v : ((v << BigInt(n)) | (v >> BigInt(64 - n))) & MASK);
  const rate = 136;
  const padded = new Uint8Array(Math.ceil((bytes.length + 1) / rate) * rate);
  padded.set(bytes);
  padded[bytes.length] ^= 0x01; // original Keccak padding (not SHA-3)
  padded[padded.length - 1] ^= 0x80;
  const s = new Array(25).fill(0n);
  for (let off = 0; off < padded.length; off += rate) {
    for (let i = 0; i < rate / 8; i++) {
      let lane = 0n;
      for (let b = 7; b >= 0; b--) lane = (lane << 8n) | BigInt(padded[off + i * 8 + b]);
      s[i] ^= lane;
    }
    for (let round = 0; round < 24; round++) {
      const c = [0, 1, 2, 3, 4].map((x) => s[x] ^ s[x + 5] ^ s[x + 10] ^ s[x + 15] ^ s[x + 20]);
      for (let x = 0; x < 5; x++) {
        const d = c[(x + 4) % 5] ^ rol(c[(x + 1) % 5], 1);
        for (let y = 0; y < 25; y += 5) s[x + y] ^= d;
      }
      const b = new Array(25);
      for (let x = 0; x < 5; x++) {
        for (let y = 0; y < 5; y++) b[y + 5 * ((2 * x + 3 * y) % 5)] = rol(s[x + 5 * y], ROT[x + 5 * y]);
      }
      for (let y = 0; y < 25; y += 5) {
        for (let x = 0; x < 5; x++) s[x + y] = b[x + y] ^ (~b[((x + 1) % 5) + y] & MASK & b[((x + 2) % 5) + y]);
      }
      s[0] ^= RC[round];
    }
  }
  const out = new Uint8Array(32);
  for (let i = 0; i < 4; i++) for (let b = 0; b < 8; b++) out[i * 8 + b] = Number((s[i] >> BigInt(8 * b)) & 0xffn);
  return out;
}

const hex = (bytes) => Buffer.from(bytes).toString('hex');

const B58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const B58_ENCODED_BLOCK_SIZES = [0, 2, 3, 5, 6, 7, 9, 10, 11]; // index = decoded bytes

/** Monero base58: 8-byte blocks become 11 characters. */
function moneroBase58Decode(text) {
  const out = [];
  for (let i = 0; i < text.length; i += 11) {
    const block = text.slice(i, i + 11);
    const size = B58_ENCODED_BLOCK_SIZES.indexOf(block.length);
    if (size <= 0) throw new Error('bad base58 block length');
    let n = 0n;
    for (const ch of block) {
      const digit = B58_ALPHABET.indexOf(ch);
      if (digit < 0) throw new Error(`bad base58 character ${ch}`);
      n = n * 58n + BigInt(digit);
    }
    if (n >> BigInt(8 * size) !== 0n) throw new Error('base58 block overflow');
    for (let b = size - 1; b >= 0; b--) out.push(Number((n >> BigInt(8 * b)) & 0xffn));
  }
  return Uint8Array.from(out);
}

/** Returns { tag, spendPub, viewPub, paymentId, checksumOk } for a standard, sub- or integrated address. */
function decodeAddress(address) {
  const raw = moneroBase58Decode(address);
  const body = raw.slice(0, raw.length - 4);
  const checksum = raw.slice(raw.length - 4);
  return {
    tag: raw[0], // 18 standard, 19 integrated, 42 subaddress (mainnet and regtest)
    spendPub: hex(raw.slice(1, 33)),
    viewPub: hex(raw.slice(33, 65)),
    paymentId: raw.length === 77 ? hex(raw.slice(65, 73)) : '',
    checksumOk: hex(keccak256(body).slice(0, 4)) === hex(checksum),
  };
}

function selfTest() {
  const empty = hex(keccak256(new Uint8Array(0)));
  if (empty !== 'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470') {
    throw new Error('keccak256 self-test failed');
  }
}

// ----------------------------------------------------------------------------
// Raw RPC mode
// ----------------------------------------------------------------------------

function urlFor(target) {
  if (/^https?:\/\//.test(target)) return target;
  if (target === 'monerod') return MONEROD_URL;
  if (target === 'wallet-dev') return WALLET_DEV_URL;
  const m = /^wallet-signer(\d+)$/.exec(target);
  if (m) return WALLET_SIGNER_URL.replace('{n}', m[1]);
  throw new Error(`unknown target ${target} (monerod | wallet-dev | wallet-signer<N> | http://...)`);
}

async function rawRpc([target, method, paramsJson]) {
  if (!target || !method) throw new Error('usage: rpc <monerod|wallet-dev|wallet-signer<N>|url> <method> [json-params]');
  const rpc = new Rpc(target, urlFor(target));
  if (paramsJson === '-') paramsJson = await new Response(process.stdin).text(); // large params: pipe them in
  const r = await rpc.attempt(method, paramsJson ? parseJson(paramsJson) : {}, { show: 'none' });
  console.log(toJson(r.ok ? r.result : { error: { code: r.code, message: r.message } }, 2));
  process.exitCode = r.ok ? 0 : 1;
}

// ----------------------------------------------------------------------------
// The spike
// ----------------------------------------------------------------------------

async function spike() {
  if (!Number.isInteger(M) || !Number.isInteger(N) || M < 2 || N < M || N > 16) {
    throw new Error(`need 2 <= threshold <= signers <= 16, got ${M}-of-${N}`);
  }
  selfTest();

  const daemon = new Rpc('monerod', MONEROD_URL);
  const dev = new Rpc('wallet-dev', WALLET_DEV_URL);
  const signers = Array.from(
    { length: N },
    (_, i) => new Rpc(`signer${i + 1}`, WALLET_SIGNER_URL.replace('{n}', String(i + 1)), { timed: true }),
  );
  const names = {
    dev: `spike-${RUN_ID}-dev`,
    recipient: `spike-${RUN_ID}-recipient`,
    view: `spike-${RUN_ID}-view`,
    signer: (i) => `spike-${RUN_ID}-signer${i + 1}`,
    noflag: (i) => `spike-${RUN_ID}-noflag${i + 1}`,
  };
  const others = (list, i) => list.filter((_, j) => j !== i);

  say(`Monero multisig vault spike: ${M}-of-${N}, run id ${RUN_ID}`);
  say(`monerod ${MONEROD_URL}, dev wallet ${WALLET_DEV_URL}, signer wallets ${WALLET_SIGNER_URL}`);
  say(`All integers are sent as JSON numbers. Amounts are piconero (1 XMR = 1e12).`);

  // -- helpers that need the handles -----------------------------------------

  let devAddress = '';
  async function mine(blocks, toAddress = devAddress) {
    const started = performance.now();
    const r = await daemon.call(
      'generateblocks',
      { amount_of_blocks: blocks, wallet_address: toAddress, starting_nonce: 0 },
      { show: 'none' },
    );
    const ms = performance.now() - started;
    say(`  mined ${blocks} block(s) -> chain height ${r.height + 1} (top block ${r.height})  [${ms.toFixed(0)} ms]`);
    return Number(r.height);
  }
  const chainHeight = async () => Number((await daemon.call('get_info', {}, { show: 'none' })).height);

  /** refresh + check the wallet is at the daemon's height */
  async function sync(wallets, { show = 'none' } = {}) {
    const height = await chainHeight();
    for (const w of wallets) {
      await w.call('refresh', {}, { show });
      const h = Number((await w.call('get_height', {}, { show: 'none' })).height);
      if (h !== height) check(false, `${w.name} is at height ${h}, daemon at ${height}`);
    }
    return height;
  }

  const balanceOf = (w, show = 'none') => w.call('get_balance', { account_index: 0 }, { show });
  const outputsOf = async (w, show = 'none') =>
    (await w.call('incoming_transfers', { transfer_type: 'all', account_index: 0 }, { show })).transfers ?? [];

  /** One export/import round among the given signers. */
  async function exchangeMultisigInfo(group, label) {
    step(`multisig info exchange (${label}): ${group.map((s) => s.name).join(', ')}`);
    const started = performance.now();
    const infos = [];
    for (const s of group) infos.push((await s.call('export_multisig_info')).info);
    for (let i = 0; i < group.length; i++) {
      await group[i].call('import_multisig_info', { info: others(infos, i) });
    }
    // The nonces made by export_multisig_info live in memory until the wallet file is stored:
    // without this, a wallet-rpc that is killed before its next store cannot co-sign.
    for (const s of group) await s.call('store', {}, { show: 'none' });
    const ms = performance.now() - started;
    say(`  exchange round took ${ms.toFixed(0)} ms in total`);
    return ms;
  }

  /** Co-sign with the given signers in order. Returns the final response. */
  async function coSign(txset, cosigners) {
    let current = txset;
    let last = null;
    for (const s of cosigners) {
      last = await s.call('sign_multisig', { tx_data_hex: current });
      current = last.tx_data_hex;
    }
    return { txset: current, txids: last?.tx_hash_list ?? [] };
  }

  async function txOnChain(txid) {
    const r = await daemon.post('/get_transactions', { txs_hashes: [txid], decode_as_json: true });
    const tx = r.txs?.[0];
    if (!tx) return null;
    const json = parseJson(tx.as_json);
    return {
      inPool: tx.in_pool,
      blockHeight: tx.in_pool ? null : Number(tx.block_height),
      fee: BigInt(json.rct_signatures.txnFee),
      keyImages: json.vin.map((v) => v.key.k_image),
      outputKeys: json.vout.map((o) => o.target.tagged_key?.key ?? o.target.key),
      unlockTime: json.unlock_time,
      doubleSpendSeen: tx.double_spend_seen,
    };
  }

  // ===========================================================================
  section('0', 'Preflight');
  // ===========================================================================

  const info = await daemon.call('get_info', {}, { show: 'none' });
  say(`  monerod: version ${info.version}, nettype ${info.nettype}, height ${info.height}, offline ${info.offline}`);
  if (info.nettype !== 'fakechain') {
    throw new Error(`refusing to run: monerod is not a regtest node (nettype ${info.nettype})`);
  }
  check(true, 'monerod is a regtest node (nettype "fakechain")');
  for (const w of [dev, ...signers]) {
    const v = await w.call('get_version', {}, { show: 'none' });
    say(`  ${w.name}: wallet RPC version ${v.version} (${v.version >> 16}.${v.version & 0xffff}), release ${v.release}`);
  }

  // ===========================================================================
  section('a', 'Dev wallet, regtest coins, decoy outputs');
  // ===========================================================================

  step('an external recipient wallet (used later as a payout target)');
  await dev.call('create_wallet', { filename: names.recipient, password: PASSWORD, language: 'English' });
  const recipientAddress = (await dev.call('get_address', { account_index: 0 })).address;
  const recipientIntegrated = (await dev.call('make_integrated_address', {})).integrated_address;
  await dev.call('close_wallet');

  step('the dev (faucet) wallet');
  await dev.call('create_wallet', { filename: names.dev, password: PASSWORD, language: 'English' });
  devAddress = (await dev.call('get_address', { account_index: 0 })).address;
  const devSub = (await dev.call('create_address', { account_index: 0, label: 'spike payout target' })).address;
  const devIntegrated = (await dev.call('make_integrated_address', {})).integrated_address;

  step('mine: coinbase outputs unlock after 60 blocks; ring size 16 needs unlocked outputs to pick decoys from');
  const startHeight = await chainHeight();
  const toMine = Math.max(COINBASE_UNLOCK_BLOCKS + 10, 130 - startHeight);
  await mine(toMine);
  await sync([dev]);
  const devBalance = await balanceOf(dev, 'short');
  check(
    BigInt(devBalance.unlocked_balance) >= xmr('50'),
    `dev wallet has spendable coins: unlocked ${fmt(devBalance.unlocked_balance)} of ${fmt(devBalance.balance)}`,
  );
  note(
    `balances are 64-bit integers; ${typeof devBalance.balance === 'bigint' ? 'this one is already above 2^53 and was parsed as BigInt' : 'this one still fits a double, larger ones do not (2^53 piconero = 9007.199254740992 XMR)'}`,
  );

  step('integers sent as strings: this release is inconsistent, v0.19 rejects them all - always send numbers');
  const string32 = await dev.attempt('get_balance', { account_index: '0' });
  check(!string32.ok && string32.code === -32602, `a 32-bit field as a string (account_index "0") is rejected: ${string32.code} "${string32.message}"`);
  const string64 = await dev.attempt('refresh', { start_height: '0' });
  check(string64.ok, 'a 64-bit field as a string (start_height "0") is still accepted by this release');

  // ===========================================================================
  section('b', `Key ceremony: ${M}-of-${N}`);
  // ===========================================================================

  step('pitfall first: the experimental switch must be given to prepare_multisig (2 throwaway wallets)');
  {
    const pair = signers.slice(0, 2);
    const first = [];
    for (let i = 0; i < 2; i++) {
      await pair[i].call('create_wallet', { filename: names.noflag(i), password: PASSWORD, language: 'English' }, { show: 'none' });
      first.push((await pair[i].call('prepare_multisig', {})).multisig_info); // no enable_multisig_experimental
    }
    const second = [];
    let failedAt = '';
    for (let i = 0; i < 2 && !failedAt; i++) {
      const r = await pair[i].attempt('make_multisig', { multisig_info: others(first, i), threshold: 2, password: PASSWORD });
      if (r.ok) second.push(r.result.multisig_info);
      else failedAt = `make_multisig (${r.code})`;
    }
    if (!failedAt) {
      const r = await pair[0].attempt('exchange_multisig_keys', { multisig_info: [second[1]], password: PASSWORD });
      if (!r.ok) failedAt = `exchange_multisig_keys (${r.code}: ${r.message.slice(0, 60)}...)`;
    }
    check(failedAt !== '', `without enable_multisig_experimental the ceremony is refused at: ${failedAt || 'nowhere (it completed)'}`);
    if (failedAt.startsWith('exchange')) {
      const again = await pair[0].attempt('prepare_multisig', { enable_multisig_experimental: true });
      note(
        again.ok
          ? 'the switch can still be set afterwards with prepare_multisig'
          : `the wallet is now multisig with the switch off, and prepare_multisig refuses it (${again.code} "${again.message}"): no RPC is left to turn the switch on; start again with new wallets`,
      );
    }
    for (const s of pair) await s.call('close_wallet', {}, { show: 'none' });
  }

  step('create one fresh wallet per signer');
  for (let i = 0; i < N; i++) {
    await signers[i].call('create_wallet', { filename: names.signer(i), password: PASSWORD, language: 'English' });
  }

  const ceremonyStart = performance.now();
  step('round 1a: prepare_multisig on every signer (this is where the experimental switch is set)');
  const prepared = [];
  for (const s of signers) {
    prepared.push((await s.call('prepare_multisig', { enable_multisig_experimental: true })).multisig_info);
  }

  step(`round 1b: make_multisig with the ${N - 1} other messages and the threshold`);
  let messages = [];
  const interimAddresses = [];
  for (let i = 0; i < N; i++) {
    const r = await signers[i].call('make_multisig', {
      multisig_info: others(prepared, i),
      threshold: M,
      password: PASSWORD,
    });
    messages.push(r.multisig_info);
    interimAddresses.push(r.address);
  }

  let exchangeRounds = 0;
  for (;;) {
    const states = [];
    for (const s of signers) states.push(await s.call('is_multisig', {}, { show: 'none' }));
    if (states.every((st) => st.ready)) break;
    if (exchangeRounds >= 12) throw new Error('key exchange did not finish');
    exchangeRounds++;
    step(`exchange_multisig_keys round ${exchangeRounds}: every signer gets the ${N - 1} messages of the previous round`);
    const next = [];
    for (let i = 0; i < N; i++) {
      const r = await signers[i].call('exchange_multisig_keys', {
        multisig_info: others(messages, i),
        password: PASSWORD,
      });
      next.push(r.multisig_info);
    }
    messages = next;
  }
  const ceremonyMs = performance.now() - ceremonyStart;

  step('result');
  const addresses = [];
  for (const s of signers) {
    const st = await s.call('is_multisig');
    check(
      st.multisig === true && st.ready === true && st.threshold === M && st.total === N,
      `${s.name}: is_multisig = multisig ${st.multisig}, ready ${st.ready}, threshold ${st.threshold}, total ${st.total}`,
    );
    addresses.push((await s.call('get_address', { account_index: 0 }, { show: 'none' })).address);
  }
  const vaultAddress = addresses[0];
  check(addresses.every((a) => a === vaultAddress), `all ${N} signers report the same vault address: ${vaultAddress}`);
  check(
    exchangeRounds === N - M + 1,
    `key exchange needed make_multisig + ${exchangeRounds} exchange_multisig_keys round(s) (expected N-M+1 = ${N - M + 1}); the last one is a verification round`,
  );
  note(
    `make_multisig already returned an address (${interimAddresses[0].slice(0, 12)}...); it ${interimAddresses[0] === vaultAddress ? 'equals' : 'is NOT'} the final vault address - only trust the address once is_multisig says ready`,
  );
  say(`  ceremony took ${ceremonyMs.toFixed(0)} ms (${N} wallets, sequential calls)`);

  // ===========================================================================
  section('c', 'Vault keys; a view-only wallet from address + private view key');
  // ===========================================================================

  step('private view key (the same secret in every signer wallet; public by design in this system)');
  const viewKeys = [];
  for (const s of signers) viewKeys.push((await s.call('query_key', { key_type: 'view_key' }, { show: 'none' })).key);
  const vaultViewPriv = viewKeys[0];
  check(viewKeys.every((k) => k === vaultViewPriv) && /^[0-9a-f]{64}$/.test(vaultViewPriv), `all signers return the same private view key: ${vaultViewPriv}`);

  step('public spend key: the wallet RPC has no call for it; it is bytes 1..32 of the decoded address');
  const decoded = decodeAddress(vaultAddress);
  check(decoded.checksumOk && decoded.tag === 18, `vault address decodes (tag ${decoded.tag}, checksum ok ${decoded.checksumOk})`);
  say(`  vaultSpendPub (bytes32) = 0x${decoded.spendPub}`);
  say(`  vaultViewPriv (bytes32) = 0x${vaultViewPriv}`);
  say(`  vault public view key   = 0x${decoded.viewPub}`);

  // ===========================================================================
  section('d', 'Subaddresses, deposits, and how incoming outputs are reported');
  // ===========================================================================

  step('subaddresses (account 0, index 1 and 2): created on signer 1');
  const created = await signers[0].call('create_address', { account_index: 0, count: 2, label: 'route' });
  const sub1 = created.addresses[0];
  const sub2 = created.addresses[1];
  check(created.address_indices[0] === 1 && created.address_indices[1] === 2, 'create_address returned index 1 and 2');

  step('another signer has not "created" them yet: get_address refuses, get_address_index resolves (lookahead table)');
  await expectError(signers[1], 'get_address', { account_index: 0, address_index: [1, 2] }, 'signer2 get_address for an index it has not created', { code: -15 });
  const resolved = await signers[1].call('get_address_index', { address: sub2 });
  check(resolved.index.major === 0 && resolved.index.minor === 2, 'signer2 get_address_index maps the subaddress to (0, 2) without creating it');
  for (let i = 1; i < N; i++) {
    const r = await signers[i].call('create_address', { account_index: 0, count: 2, label: 'route' }, { show: i === 1 ? 'short' : 'none' });
    check(r.addresses[0] === sub1 && r.addresses[1] === sub2, `${signers[i].name} derives the same subaddresses 1 and 2`);
  }

  step('deposits from the dev wallet: A = 5 XMR to index 1; B = 3 XMR to index 2; C = one tx with two outputs (2 + 1 XMR) to index 2');
  const depositA = await dev.call('transfer', { destinations: [{ address: sub1, amount: xmr('5') }], account_index: 0, priority: 0 });
  const depositB = await dev.call('transfer', { destinations: [{ address: sub2, amount: xmr('3') }], account_index: 0, priority: 0 });
  const depositC = await dev.call('transfer', {
    destinations: [
      { address: sub2, amount: xmr('2') },
      { address: sub2, amount: xmr('1') },
    ],
    account_index: 0,
    priority: 0,
  });
  const depositTxids = [depositA.tx_hash, depositB.tx_hash, depositC.tx_hash];
  let vaultExpected = xmr('11');

  step('0 confirmations: get_transfers with pool:true shows them (per transaction and subaddress); incoming_transfers does not');
  await sync([signers[0]]);
  const pooled = await signers[0].call('get_transfers', { in: true, pool: true, account_index: 0 }, { show: 'full' });
  check((pooled.pool ?? []).length === 3 && !(pooled.in ?? []).length, 'signer1 sees 3 pool entries and no confirmed entry');
  check((await outputsOf(signers[0])).length === 0, 'incoming_transfers is empty while the deposits are unconfirmed');

  step('1 confirmation: every field of incoming_transfers (one entry per output)');
  const depositHeight = await mine(1);
  await sync(signers);
  const outs1 = await outputsOf(signers[0], 'full');
  check(outs1.length === 4, `signer1 lists 4 outputs (deposit C has two): amounts ${outs1.map((o) => fmt(o.amount)).join(', ')}`);
  check(
    outs1.every((o) => /^[0-9a-f]{64}$/.test(o.pubkey) && o.block_height === depositHeight && o.unlocked === false && o.spent === false && o.frozen === false),
    'each output has pubkey (one-time output key), block_height, unlocked=false (below 10 confirmations), spent=false, frozen=false',
  );
  check(new Set(outs1.map((o) => o.pubkey)).size === 4, 'the 4 one-time output keys are distinct');
  check(
    outs1.every((o) => o.key_image === ''),
    'key_image is "" for every output: a multisig wallet does not know key images before the info exchange',
  );
  const bySub = (list, minor) => list.filter((o) => o.subaddr_index.major === 0 && o.subaddr_index.minor === minor);
  check(
    sum(bySub(outs1, 1).map((o) => o.amount)) === xmr('5') && sum(bySub(outs1, 2).map((o) => o.amount)) === xmr('6'),
    'subaddr_index maps the outputs to the right subaddress: 5 XMR on index 1, 6 XMR on index 2',
  );
  for (let i = 1; i < N; i++) {
    const o = await outputsOf(signers[i]);
    check(
      toJson(o.map((x) => [x.pubkey, x.amount, x.subaddr_index.minor])) === toJson(outs1.map((x) => [x.pubkey, x.amount, x.subaddr_index.minor])),
      `${signers[i].name} lists the same outputs in the same order`,
    );
  }

  step('get_transfers (in): one entry per transaction and subaddress - unlock_time, locked and confirmations live here');
  const transfers1 = await signers[0].call('get_transfers', { in: true, account_index: 0 }, { show: 'full' });
  const ins1 = transfers1.in ?? [];
  check(ins1.length === 3, 'get_transfers lists 3 entries for the 4 outputs');
  const entryC = ins1.find((t) => t.txid === depositC.tx_hash);
  check(
    entryC && BigInt(entryC.amount) === xmr('3') && entryC.amounts.length === 2,
    `deposit C is one entry: amount ${entryC ? fmt(entryC.amount) : '?'}, amounts [${entryC ? entryC.amounts.map(fmt).join(', ') : ''}]`,
  );
  check(
    ins1.every((t) => t.unlock_time === 0 && t.locked === true && t.confirmations === 1 && t.height === depositHeight && t.type === 'in'),
    'entries carry unlock_time 0, locked true, confirmations 1, height, type "in"',
  );

  step('the join a deposit watcher needs: output key and amount from incoming_transfers, lock data from get_transfers, block hash from the daemon');
  const header = (await daemon.call('get_block_header_by_height', { height: depositHeight }, { show: 'none' })).block_header;
  for (const o of outs1) {
    const t = ins1.find((x) => x.txid === o.tx_hash && x.subaddr_index.minor === o.subaddr_index.minor);
    say(
      `  out_pub_key=${o.pubkey} amount=${o.amount} txid=${o.tx_hash.slice(0, 16)}... subaddr=(${o.subaddr_index.major},${o.subaddr_index.minor}) height=${o.block_height} block_hash=${header.hash.slice(0, 16)}... confirmations=${t.confirmations} unlock_time=${t.unlock_time} locked=${t.locked} unlocked=${o.unlocked}`,
    );
  }

  step('view-only wallet from address + private view key (on the dev wallet RPC)');
  await dev.call('close_wallet', {}, { show: 'none' });
  const gen = await dev.call('generate_from_keys', {
    filename: names.view,
    address: vaultAddress,
    viewkey: vaultViewPriv,
    password: PASSWORD,
    restore_height: startHeight,
  });
  check(gen.address === vaultAddress, `generate_from_keys accepted the key pair: "${gen.info}"`);
  await sync([dev]);
  const viewOuts1 = await outputsOf(dev, 'short');
  check(
    toJson(viewOuts1.map((x) => [x.pubkey, x.amount, x.subaddr_index.minor])) === toJson(outs1.map((x) => [x.pubkey, x.amount, x.subaddr_index.minor])),
    'the view-only wallet sees the same 4 deposit outputs (keys, amounts, subaddresses) without creating any subaddress',
  );
  const viewBal1 = await balanceOf(dev, 'short');
  check(BigInt(viewBal1.balance) === xmr('11'), `view-only balance ${fmt(viewBal1.balance)}`);
  await expectError(dev, 'describe_transfer', { multisig_txset: '00' }, 'describe_transfer on a view-only wallet', { code: -29 });
  await dev.call('close_wallet', {}, { show: 'none' });
  await dev.call('open_wallet', { filename: names.dev, password: PASSWORD }, { show: 'none' });

  step('lock boundary: 9 confirmations');
  await mine(UNLOCK_BLOCKS - 2);
  await sync(signers);
  const bal9 = await balanceOf(signers[0], 'short');
  const tr9 = (await signers[0].call('get_transfers', { in: true, account_index: 0 }, { show: 'none' })).in;
  check(
    BigInt(bal9.balance) === xmr('11') && BigInt(bal9.unlocked_balance) === 0n && bal9.blocks_to_unlock === 1 && tr9.every((t) => t.confirmations === 9 && t.locked),
    `at 9 confirmations: balance ${fmt(bal9.balance)}, unlocked 0, blocks_to_unlock ${bal9.blocks_to_unlock}, locked true`,
  );
  step('lock boundary: 10 confirmations');
  await mine(1);
  await sync([dev, ...signers]);
  const bal10 = await balanceOf(signers[0], 'short');
  const tr10 = (await signers[0].call('get_transfers', { in: true, account_index: 0 }, { show: 'none' })).in;
  const outs10 = await outputsOf(signers[0]);
  check(
    BigInt(bal10.unlocked_balance) === xmr('11') && bal10.blocks_to_unlock === 0 && tr10.every((t) => t.confirmations === 10 && !t.locked) && outs10.every((o) => o.unlocked),
    'at 10 confirmations: unlocked_balance = balance, blocks_to_unlock 0, locked false, incoming_transfers unlocked true',
  );
  check(bal10.multisig_import_needed === true, 'get_balance says multisig_import_needed: true (new outputs, no info exchange yet)');

  // ===========================================================================
  section('e', 'Info exchange, payout 1 (two recipients), inspection before signing');
  // ===========================================================================

  const payees1 = [
    { address: recipientAddress, amount: xmr('1.5') },
    { address: devSub, amount: xmr('0.7') },
  ];

  step('(g3a) stale info: building a transfer before any info exchange');
  const stale1 = await expectError(
    signers[0],
    'transfer',
    { destinations: payees1, account_index: 0, priority: 0 },
    'transfer before the first import_multisig_info',
  );

  await exchangeMultisigInfo(signers, 'round 1, all signers');
  const balE = await balanceOf(signers[0], 'short');
  check(balE.multisig_import_needed === false, 'after the exchange get_balance says multisig_import_needed: false');
  const outsE = await outputsOf(signers[0], 'short');
  check(outsE.every((o) => /^[0-9a-f]{64}$/.test(o.key_image)), 'incoming_transfers now shows a key image for every output');
  for (let i = 1; i < N; i++) {
    const o = await outputsOf(signers[i]);
    check(toJson(o.map((x) => x.key_image)) === toJson(outsE.map((x) => x.key_image)), `${signers[i].name} computed the same key images`);
  }

  step('signer 1 builds payout 1: 1.5 XMR to a standard address, 0.7 XMR to a subaddress, fee taken from both payouts');
  const p1 = await signers[0].call('transfer', {
    destinations: payees1,
    account_index: 0,
    subtract_fee_from_outputs: [0, 1],
    priority: 0,
  });
  const fee1 = BigInt(p1.fee);
  const share = [fee1 / 2n + (fee1 % 2n), fee1 / 2n];
  const paid1 = [payees1[0].amount - share[0], payees1[1].amount - share[1]];
  check(p1.multisig_txset.length > 0 && p1.unsigned_txset === '', `transfer on a multisig wallet returns multisig_txset (${p1.multisig_txset.length} hex chars) and broadcasts nothing`);
  check(
    BigInt(p1.amounts_by_dest.amounts[0]) === paid1[0] && BigInt(p1.amounts_by_dest.amounts[1]) === paid1[1],
    `fee ${fee1} is split floor(fee/n) per payout, remainder one piconero each to the first payouts: recipients get ${paid1[0]} and ${paid1[1]}`,
  );
  check((await daemon.post('/get_transaction_pool_hashes')).tx_hashes === undefined, 'nothing is in the pool yet');

  step('(g2) submitting with too few signatures');
  await expectError(signers[0], 'submit_multisig', { tx_data_hex: p1.multisig_txset }, `submit_multisig with 1 of ${M} signatures`, { code: -33 });

  step('(g1) the proposer signing its own transaction set again');
  await expectError(signers[0], 'sign_multisig', { tx_data_hex: p1.multisig_txset }, 'sign_multisig by the signer that built the set', { code: -35 });

  step('signer 2 inspects the set BEFORE signing: describe_transfer with multisig_txset');
  const d1 = await signers[1].call('describe_transfer', { multisig_txset: p1.multisig_txset }, { show: 'full' });
  const desc1 = d1.desc[0];
  const want1 = new Map([[recipientAddress, paid1[0]], [devSub, paid1[1]]]);
  check(d1.desc.length === 1, 'one transaction in the set');
  check(
    desc1.recipients.length === 2 && desc1.recipients.every((r) => want1.get(r.address) === BigInt(r.amount)),
    'recipients are exactly the two payout addresses with amount - fee share',
  );
  check(desc1.change_address === vaultAddress, 'change_address is the vault primary address');
  check(
    BigInt(desc1.fee) === fee1 && BigInt(desc1.amount_in) - BigInt(desc1.amount_out) === fee1,
    `fee ${desc1.fee} = amount_in - amount_out (amount_out includes the change)`,
  );
  check(
    sum(desc1.recipients.map((r) => r.amount)) + BigInt(desc1.change_amount) === BigInt(desc1.amount_out),
    `recipients + change_amount (${fmt(desc1.change_amount)}) = amount_out`,
  );
  check(desc1.unlock_time === 0 && desc1.ring_size === 16 && desc1.dummy_outputs === 0, 'unlock_time 0, ring_size 16, dummy_outputs 0');
  const knownKeys = new Map(outsE.map((o) => [o.pubkey, o]));
  // sources[].pubkey is 128 hex characters: the one-time output key followed by the amount commitment
  const sourceKey = (s) => s.pubkey.slice(0, 64);
  check(
    desc1.sources.length > 0 &&
      desc1.sources.every((s) => s.pubkey.length === 128 && knownKeys.has(sourceKey(s)) && BigInt(knownKeys.get(sourceKey(s)).amount) === BigInt(s.amount)),
    `sources lists the ${desc1.sources.length} vault output(s) being spent; the first 64 hex chars of sources[].pubkey are the one-time output key (the other 64 are the amount commitment): ${desc1.sources.map((s) => `${sourceKey(s).slice(0, 12)}...=${fmt(s.amount)}`).join(', ')}`,
  );
  check(toJson(d1.summary.recipients.map((r) => r.address).sort()) === toJson([...want1.keys()].sort()), 'summary repeats recipients, change and fee for the whole set');

  step(`co-signing until ${M} signatures`);
  let set1 = p1.multisig_txset;
  let final1 = null;
  let partialSet = null; // the set with M-1 signatures, kept for the experiments below
  for (let k = 1; k < M; k++) {
    if (k === M - 1) partialSet = set1;
    const r = await signers[k].call('sign_multisig', { tx_data_hex: set1 });
    set1 = r.tx_data_hex;
    const isLast = k === M - 1;
    check(
      isLast ? (r.tx_hash_list ?? []).length === 1 : (r.tx_hash_list ?? []).length === 0,
      `${signers[k].name} sign_multisig: tx_hash_list ${isLast ? `has the final txid ${r.tx_hash_list?.[0]}` : 'is empty (not yet fully signed)'}`,
    );
    if (!isLast) {
      await expectError(signers[0], 'submit_multisig', { tx_data_hex: set1 }, `submit_multisig with ${k + 1} of ${M} signatures`, { code: -33 });
    }
    final1 = r;
  }
  const txid1 = final1.tx_hash_list[0];
  check(
    p1.tx_hash === '',
    `transfer on a multisig wallet returns an empty tx_hash: the transaction id (${txid1.slice(0, 16)}...) only exists after the last signature`,
  );

  step('(g1) signing the same set twice');
  const lastSigner = signers[M - 1];
  await expectError(lastSigner, 'sign_multisig', { tx_data_hex: set1 }, `${lastSigner.name} signing the set it has just completed`, { code: -35 });
  await expectError(lastSigner, 'sign_multisig', { tx_data_hex: partialSet }, `${lastSigner.name} signing the earlier (M-1 signature) set a second time`, { code: -35 });

  let altSet = null;
  if (N > M) {
    step(`another signer (${signers[M].name}) completes the same proposal independently`);
    const alt = await signers[M].call('sign_multisig', { tx_data_hex: partialSet });
    altSet = alt.tx_data_hex;
    check(
      alt.tx_hash_list?.[0] && alt.tx_hash_list[0] !== txid1,
      `a different final signer yields a different valid transaction id (${alt.tx_hash_list?.[0]?.slice(0, 16)}...) for the same inputs and outputs`,
    );
  }

  step('submit (any signer wallet can do it; here the proposer)');
  const sub1res = await signers[0].call('submit_multisig', { tx_data_hex: set1 });
  check(sub1res.tx_hash_list[0] === txid1, 'submit_multisig returns the same final txid');
  const pool1 = await txOnChain(txid1);
  check(pool1?.inPool === true && pool1.fee === fee1, `monerod has the transaction in its pool, fee ${pool1?.fee}`);
  check(
    toJson([...pool1.keyImages].sort()) === toJson([...p1.spent_key_images.key_images].sort()),
    'its key images are the spent_key_images that transfer reported to the proposer',
  );
  if (altSet) {
    step('submitting the alternative version while the first is in the pool');
    await expectError(signers[0], 'submit_multisig', { tx_data_hex: altSet }, 'second version of the same payout', { code: -36 });
  }

  step('mine 1 block and verify');
  const h1 = await mine(1);
  await sync([dev, ...signers]);
  const chain1 = await txOnChain(txid1);
  check(chain1.inPool === false && chain1.blockHeight === h1, `payout 1 is in block ${h1}`);
  const devIn1 = await dev.call('get_transfer_by_txid', { txid: txid1 });
  const devEntry1 = devIn1.transfers.find((t) => t.address === devSub);
  check(devEntry1 && BigInt(devEntry1.amount) === paid1[1], `the dev wallet subaddress received exactly ${fmt(paid1[1])}`);
  vaultExpected -= paid1[0] + paid1[1] + fee1;
  for (const s of signers) {
    const b = await balanceOf(s);
    check(BigInt(b.balance) === vaultExpected, `${s.name}: vault balance ${fmt(b.balance)} = 11 - payouts - fee`);
  }

  // ===========================================================================
  section('f', 'Payout 2 right after payout 1: the 10-block lock on change');
  // ===========================================================================

  step('what the wallet reports one block after payout 1');
  const balF = await balanceOf(signers[0], 'full');
  const outsF = await outputsOf(signers[0], 'full');
  const change1 = outsF.find((o) => o.tx_hash === txid1);
  check(
    change1 && change1.subaddr_index.major === 0 && change1.subaddr_index.minor === 0 && change1.unlocked === false && BigInt(change1.amount) === BigInt(desc1.change_amount),
    `the change (${fmt(change1?.amount ?? 0)}) came back to subaddress (0,0) and is locked`,
  );
  check(change1?.key_image === '', 'the change output has no key image yet (it arrived after the info exchange)');
  check(balF.multisig_import_needed === true, 'multisig_import_needed is true again');
  const spendable = outsF.filter((o) => !o.spent && o.unlocked && o.key_image !== '');
  const spendableTotal = sum(spendable.map((o) => o.amount));
  check(
    BigInt(balF.unlocked_balance) === spendableTotal && balF.blocks_to_unlock === UNLOCK_BLOCKS - 1,
    `unlocked_balance ${fmt(balF.unlocked_balance)} = the ${spendable.length} older output(s); balance ${fmt(balF.balance)}; blocks_to_unlock ${balF.blocks_to_unlock}`,
  );

  step('(g3b) asking for more than the unlocked balance while the change is locked');
  await expectError(
    signers[0],
    'transfer',
    { destinations: [{ address: devAddress, amount: spendableTotal + 1n }], account_index: 0, priority: 0 },
    'transfer above unlocked_balance',
    { code: -37 },
  );

  step('two integrated addresses in one transaction');
  await expectError(
    signers[0],
    'transfer',
    { destinations: [{ address: recipientIntegrated, amount: xmr('0.1') }, { address: devIntegrated, amount: xmr('0.1') }], account_index: 0, priority: 0 },
    'transfer to two integrated addresses',
    { code: -5 },
  );

  step('an integrated address together with any other payout');
  await expectError(
    signers[0],
    'transfer',
    { destinations: [{ address: recipientIntegrated, amount: xmr('0.1') }, { address: devAddress, amount: xmr('0.1') }], account_index: 0, priority: 0 },
    'transfer to an integrated address plus a second recipient',
    { code: -4 },
  );
  note('wallet source (multisig_tx_builder_ringct.cpp, set_tx_extra): "Destinations have to have exactly one output to support encrypted payment ids" - an integrated-address payout must be alone in its transaction.');

  step('payout 2 without a new info exchange: one integrated address, inputs restricted with subaddr_indices');
  const perSub = new Map();
  for (const o of spendable) perSub.set(o.subaddr_index.minor, (perSub.get(o.subaddr_index.minor) ?? 0n) + BigInt(o.amount));
  const [fromMinor, fromTotal] = [...perSub.entries()].sort((a, b) => (a[1] < b[1] ? 1 : -1))[0];
  const payees2 = [{ address: recipientIntegrated, amount: (fromTotal * 25n) / 100n }];
  const p2 = await signers[0].call('transfer', {
    destinations: payees2,
    account_index: 0,
    subaddr_indices: [fromMinor],
    priority: 0,
  });
  const fee2 = BigInt(p2.fee);
  const d2 = await signers[1].call('describe_transfer', { multisig_txset: p2.multisig_txset }, { show: 'full' });
  const desc2 = d2.desc[0];
  check(
    desc2.sources.every((s) => knownKeys.get(sourceKey(s))?.subaddr_index.minor === fromMinor),
    `all inputs come from subaddress index ${fromMinor}, as requested with subaddr_indices`,
  );
  check(
    desc2.recipients.length === 1 && desc2.recipients[0].address === recipientIntegrated && BigInt(desc2.recipients[0].amount) === payees2[0].amount,
    'the recipient is shown as the integrated address with the full amount (fee paid from the change this time)',
  );
  check(desc2.payment_id === decodeAddress(recipientIntegrated).paymentId, `describe_transfer payment_id ${desc2.payment_id} is the one inside the integrated address`);
  check(desc2.change_address === vaultAddress && BigInt(desc2.fee) === fee2, 'change to the vault, fee as reported by transfer');
  const signed2 = await coSign(p2.multisig_txset, signers.slice(1, M));
  const txid2 = signed2.txids[0];
  check(Boolean(txid2), `payout 2 was fully signed with the nonces of round 1 (inputs not used before): txid ${txid2}`);
  await signers[0].call('submit_multisig', { tx_data_hex: signed2.txset });
  const h2 = await mine(1);
  await sync([dev, ...signers]);
  check((await txOnChain(txid2))?.blockHeight === h2, `payout 2 is in block ${h2}, one block after payout 1`);
  vaultExpected -= payees2[0].amount + fee2;
  const balF2 = await balanceOf(signers[0], 'short');
  check(BigInt(balF2.balance) === vaultExpected, `vault balance ${fmt(balF2.balance)} as expected`);

  step('waiting for the change: payout 1 change unlocks at 10 confirmations, payout 2 change one block later');
  await mine(UNLOCK_BLOCKS - 2);
  await sync(signers);
  const balF3 = await balanceOf(signers[0], 'short');
  check(balF3.blocks_to_unlock === 1, `payout 1 change has 10 confirmations, payout 2 change 9: blocks_to_unlock ${balF3.blocks_to_unlock}`);
  await mine(1);
  await sync([dev, ...signers]);
  const balF4 = await balanceOf(signers[0], 'short');
  check(
    BigInt(balF4.unlocked_balance) === vaultExpected && balF4.blocks_to_unlock === 0 && balF4.multisig_import_needed === true,
    `everything is unlocked by height: unlocked_balance ${fmt(balF4.unlocked_balance)} = balance, but multisig_import_needed is still true`,
  );

  // ===========================================================================
  section('g', 'Failure cases: stale info, replacement transactions, restart, time locks, far subaddresses');
  // ===========================================================================

  const outsG = await outputsOf(signers[0]);
  const syncedTotal = sum(outsG.filter((o) => !o.spent && o.unlocked && o.key_image !== '').map((o) => o.amount));
  step(`(g3c) stale info: unlocked_balance says ${fmt(balF4.unlocked_balance)}, but only ${fmt(syncedTotal)} has a known key image`);
  const stale3 = await expectError(
    signers[0],
    'transfer',
    { destinations: [{ address: devAddress, amount: syncedTotal + xmr('0.5') }], account_index: 0, priority: 0 },
    'transfer that needs the not-yet-exchanged change outputs',
  );

  const online = signers.slice(0, M);
  const offline = signers.slice(M);
  await exchangeMultisigInfo(online, `round 2, only ${M} signers online`);
  const balG = await balanceOf(signers[0], 'short');
  check(balG.multisig_import_needed === false && BigInt(balG.unlocked_balance) === vaultExpected, 'the online signers can spend everything again');

  step('wallet reopened between info exchange and signing (what a graceful wallet-rpc restart does)');
  for (const s of online) {
    await s.call('close_wallet', {}, { show: 'none' });
    await s.call('open_wallet', { filename: names.signer(signers.indexOf(s)), password: PASSWORD }, { show: 'none' });
  }
  await sync(online);

  step('payout 3, attempt A: 90% of the vault, co-signed but NOT submitted');
  const unlockedG = BigInt(balG.unlocked_balance);
  const payees3 = [
    { address: devAddress, amount: (unlockedG * 60n) / 100n },
    { address: recipientAddress, amount: (unlockedG * 30n) / 100n },
  ];
  const p3a = await signers[0].call('transfer', { destinations: payees3, account_index: 0, priority: 0 });
  const signed3a = await coSign(p3a.multisig_txset, online.slice(1));
  const txid3 = signed3a.txids[0];
  check(Boolean(txid3), `attempt A is fully signed after close_wallet/open_wallet: the nonces survive in the wallet file (txid ${txid3})`);

  step('(g3d) attempt B: the proposer builds a replacement that spends the same outputs');
  const p3b = await signers[0].attempt('transfer', { destinations: payees3, account_index: 0, priority: 0 });
  check(p3b.ok, 'the proposer can build a replacement (nothing marks the inputs as used until a set is submitted)');
  if (p3b.ok) {
    const overlap = p3b.result.spent_key_images.key_images.some((k) => p3a.spent_key_images.key_images.includes(k));
    check(overlap, 'attempt B spends at least one output of attempt A');
    await expectError(signers[1], 'sign_multisig', { tx_data_hex: p3b.result.multisig_txset }, `${signers[1].name} asked to co-sign the replacement after it signed attempt A`, { code: -35 });
  }

  step('attempt A is still valid: submit it');
  await signers[0].call('submit_multisig', { tx_data_hex: signed3a.txset });
  const h3 = await mine(1);
  await sync([dev, ...signers]);
  const fee3 = BigInt(p3a.fee);
  check((await txOnChain(txid3))?.blockHeight === h3, `payout 3 is in block ${h3}`);
  vaultExpected -= payees3[0].amount + payees3[1].amount + fee3;
  const balG2 = await balanceOf(signers[0], 'short');
  check(BigInt(balG2.balance) === vaultExpected, `online signer: vault balance ${fmt(balG2.balance)} as expected`);

  if (offline.length) {
    step(`a signer that missed round 2 (${offline[0].name}) has a wrong picture until it imports again`);
    const b = await balanceOf(offline[0], 'short');
    check(
      b.multisig_import_needed === true && BigInt(b.balance) !== vaultExpected,
      `${offline[0].name} reports balance ${fmt(b.balance)} instead of ${fmt(vaultExpected)} and multisig_import_needed true: it cannot see spends of outputs whose key image it never computed`,
    );
  }
  await exchangeMultisigInfo(signers, 'round 3, all signers');
  for (const s of signers) {
    const b = await balanceOf(s);
    check(BigInt(b.balance) === vaultExpected && b.multisig_import_needed === false, `${s.name}: balance ${fmt(b.balance)}, import needed false`);
  }

  step('(g4) a deposit with unlock_time: this release refuses to create one');
  await expectError(
    dev,
    'transfer',
    { destinations: [{ address: sub1, amount: xmr('0.3') }], account_index: 0, priority: 0, unlock_time: 20 },
    'transfer with unlock_time 20 from the dev wallet',
    { code: -50 },
  );
  note('monerod also refuses to relay such a transaction (tx_pool.cpp: "transaction unlock time is not zero"); only a miner that bypasses the pool can put one in a block.');

  step('(g4) the only time-locked output this release lets us make: a coinbase paid to the vault primary address');
  const hCoinbase = await mine(1, vaultAddress);
  await sync([dev, ...signers]);
  const coinbaseHeader = (await daemon.call('get_block_header_by_height', { height: hCoinbase }, { show: 'none' })).block_header;
  const reward = BigInt(coinbaseHeader.reward);
  vaultExpected += reward;
  const trG = await signers[0].call('get_transfers', { in: true, account_index: 0, filter_by_height: true, min_height: hCoinbase - 1 }, { show: 'full' });
  const coinbaseEntry = (trG.in ?? []).find((t) => t.txid === coinbaseHeader.miner_tx_hash);
  check(
    coinbaseEntry && coinbaseEntry.type === 'block' && coinbaseEntry.unlock_time === hCoinbase + COINBASE_UNLOCK_BLOCKS && coinbaseEntry.locked === true,
    `get_transfers shows it with type "block", unlock_time ${coinbaseEntry?.unlock_time} (a block height: mined at ${hCoinbase} + 60), locked true`,
  );
  const outsCoinbase = (await outputsOf(signers[0])).filter((o) => o.tx_hash === coinbaseHeader.miner_tx_hash);
  say(`  incoming_transfers entry: ${toJson(outsCoinbase[0])}`);
  check(
    outsCoinbase.length === 1 && outsCoinbase[0].unlocked === false && !('unlock_time' in outsCoinbase[0]),
    'incoming_transfers has no unlock_time field: a time-locked output only shows as unlocked=false, the same as any output below 10 confirmations',
  );
  await mine(UNLOCK_BLOCKS);
  await sync([dev, ...signers]);
  const lockedLater = (await outputsOf(signers[0])).find((o) => o.tx_hash === coinbaseHeader.miner_tx_hash);
  const entryLater = (await signers[0].call('get_transfer_by_txid', { txid: coinbaseHeader.miner_tx_hash }, { show: 'none' })).transfer;
  const balLocked = await balanceOf(signers[0], 'short');
  check(
    lockedLater.unlocked === false && entryLater.locked === true && entryLater.confirmations === UNLOCK_BLOCKS + 1 && balLocked.blocks_to_unlock === COINBASE_UNLOCK_BLOCKS - UNLOCK_BLOCKS - 1,
    `after ${UNLOCK_BLOCKS + 1} confirmations it is still locked (unlocked=false, locked=true), blocks_to_unlock ${balLocked.blocks_to_unlock}; it counts in balance (${fmt(balLocked.balance)}) but not in unlocked_balance (${fmt(balLocked.unlocked_balance)})`,
  );
  check(BigInt(balLocked.balance) === vaultExpected, 'balance includes the locked coinbase');

  step('(g5) a deposit to a subaddress beyond the wallet lookahead window');
  const farIndex = 2 + DEFAULT_LOOKAHEAD_MINOR + 50; // highest created index is 2; the table covers 2 + 200 - 1
  await dev.call('close_wallet', {}, { show: 'none' });
  await dev.call('open_wallet', { filename: names.view, password: PASSWORD }, { show: 'none' });
  await sync([dev]);
  const firstNew = await dev.call('create_address', { account_index: 0 }, { show: 'none' });
  const more = await dev.call('create_address', { account_index: 0, count: farIndex - firstNew.address_index }, { show: 'short' });
  const farAddress = more.addresses.at(-1);
  check(more.address_indices.at(-1) === farIndex, `the view-only wallet derived subaddress (0,${farIndex})`);
  await dev.call('close_wallet', {}, { show: 'none' });
  await dev.call('open_wallet', { filename: names.dev, password: PASSWORD }, { show: 'none' });
  await sync([dev]);
  const far = await dev.call('transfer', { destinations: [{ address: farAddress, amount: xmr('0.25') }], account_index: 0, priority: 0 });
  await mine(1);
  await sync([dev, ...signers]);
  for (const s of signers) {
    const o = await outputsOf(s);
    const b = await balanceOf(s);
    check(
      !o.some((x) => x.tx_hash === far.tx_hash) && BigInt(b.balance) === vaultExpected,
      `${s.name} does NOT see the deposit to index ${farIndex}: balance unchanged, no output listed`,
    );
  }
  step('(g5) recovery on every signer: create the subaddresses up to that index, then scan_tx');
  for (const s of signers) {
    const have = (await s.call('get_address', { account_index: 0 }, { show: 'none' })).addresses.length; // indices 0..have-1
    await s.call('create_address', { account_index: 0, count: farIndex - have + 1 }, { show: 'none' });
    await s.call('scan_tx', { txids: [far.tx_hash] });
  }
  await sync(signers);
  vaultExpected += xmr('0.25');
  for (const s of signers) {
    const o = (await outputsOf(s)).find((x) => x.tx_hash === far.tx_hash);
    const b = await balanceOf(s);
    check(
      o && o.subaddr_index.minor === farIndex && BigInt(b.balance) === vaultExpected,
      `${s.name} now lists the output on subaddress (0,${farIndex}); balance ${fmt(b.balance)}`,
    );
  }
  await exchangeMultisigInfo(signers, 'round 4, after scan_tx');
  const listG5 = [];
  for (const s of signers) {
    const o = await outputsOf(s);
    const b = await balanceOf(s);
    listG5.push(toJson(o.map((x) => [x.pubkey, x.key_image, x.spent])));
    check(b.multisig_import_needed === false && BigInt(b.balance) === vaultExpected, `${s.name}: consistent after the exchange, balance ${fmt(b.balance)}`);
  }
  check(listG5.every((l) => l === listG5[0]), 'all signers agree on outputs, key images and spent flags');

  // ===========================================================================
  section('end', 'Recipients, the view-only wallet after the spends, summary');
  // ===========================================================================

  step('recipient wallet');
  await dev.call('close_wallet', {}, { show: 'none' });
  await dev.call('open_wallet', { filename: names.recipient, password: PASSWORD }, { show: 'none' });
  await sync([dev]);
  const recIn = (await dev.call('get_transfers', { in: true, account_index: 0 }, { show: 'short' })).in ?? [];
  const recGot = (txid) => sum(recIn.filter((t) => t.txid === txid).map((t) => t.amount));
  check(recGot(txid1) === paid1[0], `payout 1: the recipient wallet received exactly ${fmt(paid1[0])}`);
  check(recGot(txid2) === payees2[0].amount, `payout 2 (integrated address): received ${fmt(payees2[0].amount)}, payment id ${recIn.find((t) => t.txid === txid2)?.payment_id}`);
  check(recGot(txid3) === payees3[1].amount, `payout 3: received ${fmt(payees3[1].amount)}`);
  await dev.call('close_wallet', {}, { show: 'none' });

  step('view-only wallet: it sees every incoming output (deposits and change) and no spend');
  await dev.call('open_wallet', { filename: names.view, password: PASSWORD }, { show: 'none' });
  await sync([dev]);
  const viewBal = await balanceOf(dev, 'short');
  const viewOuts = await outputsOf(dev);
  const trueOuts = await outputsOf(signers[0]);
  check(
    viewOuts.length === trueOuts.length && viewOuts.every((o) => o.spent === false) && trueOuts.some((o) => o.spent),
    `it lists the same ${viewOuts.length} outputs as a signer, all with spent=false (the signer marks ${trueOuts.filter((o) => o.spent).length} as spent)`,
  );
  check(
    BigInt(viewBal.balance) > vaultExpected,
    `so its balance (${fmt(viewBal.balance)}) overstates the real vault balance (${fmt(vaultExpected)})`,
  );
  await dev.call('close_wallet', {}, { show: 'none' });
  await dev.call('open_wallet', { filename: names.dev, password: PASSWORD }, { show: 'none' });

  step('final vault state');
  await balanceOf(signers[0], 'full');
  say(`  outputs:`);
  for (const o of trueOuts) {
    say(`    ${o.pubkey} ${fmt(o.amount).padStart(22)} subaddr (0,${o.subaddr_index.minor}) height ${o.block_height} spent ${o.spent} unlocked ${o.unlocked}`);
  }

  for (const w of [dev, ...signers]) await w.call('close_wallet', {}, { show: 'none' });

  return { stale1, stale3 };
}

// ----------------------------------------------------------------------------
// Entry point
// ----------------------------------------------------------------------------

function summary(error) {
  if (currentPhase) currentPhase.ms = performance.now() - currentPhase.start;
  say();
  say(`================================================================================`);
  say(`SUMMARY: ${M}-of-${N}, run id ${RUN_ID}`);
  say(`================================================================================`);
  say(`  time per phase:`);
  for (const p of phases) say(`    (${p.id}) ${p.title}: ${(p.ms / 1000).toFixed(1)} s`);
  say(`  signer wallet RPC call times (ms): count / average / max`);
  for (const [method, list] of [...callTimes.entries()].sort()) {
    const avg = list.reduce((a, b) => a + b, 0) / list.length;
    say(`    ${method.padEnd(24)} ${String(list.length).padStart(4)} / ${avg.toFixed(0).padStart(6)} / ${Math.max(...list).toFixed(0).padStart(6)}`);
  }
  const failed = results.filter((r) => !r.ok);
  say(`  checks: ${results.length - failed.length} ok, ${failed.length} failed`);
  for (const f of failed) say(`    FAILED (${f.phase}) ${f.text}`);
  if (error) say(`  ABORTED: ${error.stack ?? error}`);
  say(`  total time: ${((performance.now() - t0) / 1000).toFixed(1)} s`);
  const ok = !error && failed.length === 0;
  say(`RESULT: ${ok ? 'PASS' : 'FAIL'}`);
  return ok;
}

if (opt.help) {
  say('usage: multisig-spike.mjs [--threshold M] [--signers N]   |   multisig-spike.mjs rpc <target> <method> [json-params]');
} else if (positionals[0] === 'rpc') {
  await rawRpc(positionals.slice(1));
} else {
  let error = null;
  try {
    await spike();
  } catch (e) {
    error = e;
  }
  process.exitCode = summary(error) ? 0 : 1;
}
