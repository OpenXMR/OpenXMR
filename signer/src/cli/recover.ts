// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Recovery with the offline key (README.md, "Offline recovery key"; RUNBOOK.md, section 9):
 *
 *   recover address                      the bridge (EVM) address of the recovery key; the phrase is read from stdin
 *   recover sign <kind> <json>           an admin message signed with the recovery key (phrase on stdin)
 *   recover propose <kind> <json>        signs an admin message with this signer's key, with the recovery key
 *                                        (--phrase-stdin) and/or signatures given with --sig, and submits the proposal
 *   recover sweep --to <address> --daemon <index>@<url> --daemon <index>@<url>
 *                                        moves the whole vault to another vault with `threshold` vault daemons
 *
 * The phrase is the 24-word BIP-39 phrase of the vault daemon's `recovery-export` (vault/README.md). Here
 * it is only ever read from stdin, never taken from an argument or the environment, never printed and
 * never logged. Its bridge key is the standard one of that phrase: BIP-39 seed with an empty passphrase,
 * BIP-32, path m/44'/60'/0'/0/0, as any Ethereum wallet derives it.
 */
import { readFileSync } from 'node:fs';
import { validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english';
import { validateAddress } from '@xmrdex/xmr-utils';
import { getAddress, isAddress, toHex, type Address, type Hex } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { adminMessage, APPROVED_ID } from '../audit/adminWatcher.js';
import { bridgeOf } from './admin.js';
import { loadConfig, type Env } from '../config.js';
import { sortSignatures, ViemEvm, type ChainState } from '../evm/bridge.js';
import { signersHash, type BridgeMessage } from '../evm/eip712.js';
import { Store } from '../store/store.js';
import { asArray, asBool, asHex, asInt, asObject, asString, decToBig, errMsg, parseJson, sha256Hex, sleep, toJson, type Json } from '../util.js';
import { join } from 'node:path';

type Out = (line: string) => void;

// =====================================================================================================
// The recovery key on the bridge
// =====================================================================================================

/** The words of a phrase as typed: lower case, single spaces. Nothing else is changed. */
const normalise = (phrase: string): string => phrase.trim().toLowerCase().split(/\s+/).join(' ');

/**
 * The bridge key of the recovery phrase. Refuses anything that is not 24 words of the BIP-39 English
 * list with a correct checksum. Errors never contain the phrase.
 */
export function recoveryAccount(phrase: string): { address: Address; key: Hex } {
  const words = normalise(phrase);
  if (words.split(' ').length !== 24) throw new Error('the recovery phrase has 24 words');
  if (!validateMnemonic(words, wordlist)) throw new Error('the recovery phrase is not valid: a word is not in the list or the checksum does not match');
  const account = mnemonicToAccount(words);
  const key = account.getHdKey().privateKey;
  if (!key) throw new Error('no key could be derived from the recovery phrase');
  return { address: account.address, key: toHex(key) };
}

// =====================================================================================================
// Admin messages
// =====================================================================================================

export const RECOVER_KINDS = ['set-vault-keys', 'rotate-signers', 'recovery-rotation', 'unpause', 'cancel-recovery'] as const;
export type RecoverKind = (typeof RECOVER_KINDS)[number];

const hex32 = (v: unknown, what: string): Hex => {
  if (typeof v !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(v)) throw new Error(`${what} must be 0x and 64 hex characters`);
  return v.toLowerCase() as Hex;
};

/** The admin message of `kind` for the bridge as it is now, and the call that proposes it. */
export function recoveryMessage(kind: string, input: Json, state: ChainState, deadline: bigint): { message: BridgeMessage; call: { fn: string; args: unknown[] } } {
  const admin = { nonce: state.adminNonce, deadline, epoch: state.epoch };
  if (kind === 'set-vault-keys') {
    const spendPub = hex32(input.spendPub, 'spendPub');
    const viewPriv = hex32(input.viewPriv, 'viewPriv');
    return { message: { primaryType: 'SetVaultKeys', message: { spendPub, viewPriv, ...admin } }, call: { fn: 'proposeSetVaultKeys', args: [spendPub, viewPriv] } };
  }
  if (kind === 'rotate-signers' || kind === 'recovery-rotation') {
    const list = Array.isArray(input.signers) ? input.signers : [];
    if (list.length === 0 || list.some((a) => typeof a !== 'string' || !isAddress(a, { strict: false }))) throw new Error('signers must be a list of EVM addresses');
    const signers = list.map((a) => getAddress(a as string));
    if (new Set(signers).size !== signers.length) throw new Error('signers contains an address twice');
    const threshold = input.threshold;
    if (typeof threshold !== 'number' || !Number.isSafeInteger(threshold) || threshold < 1 || threshold > signers.length) throw new Error('threshold must be between 1 and the number of signers');
    const recovery = kind === 'recovery-rotation';
    return {
      message: { primaryType: recovery ? 'RecoveryRotation' : 'RotateSigners', message: { signersHash: signersHash(signers), threshold, ...admin } },
      call: { fn: recovery ? 'proposeRecoveryRotation' : 'proposeRotateSigners', args: [signers, threshold] },
    };
  }
  if (kind === 'unpause') return { message: adminMessage('unpause', state, deadline), call: { fn: 'proposeUnpause', args: [] } };
  if (kind === 'cancel-recovery') return { message: adminMessage('cancel-recovery', state, deadline), call: { fn: 'cancelRecovery', args: [state.pendingRecoveryId] } };
  throw new Error(`kind must be one of ${RECOVER_KINDS.join(', ')}`);
}

// =====================================================================================================
// The sweep
// =====================================================================================================

export interface SweepDaemon {
  /** Participant number of the key share this daemon holds. */
  index: number;
  url: string;
  /** Secret. The daemon's API token. */
  token: string;
}
export interface SweepOptions {
  /** `threshold` daemons of the old vault; the first one proposes (use the machine that survived: it has the history). */
  daemons: SweepDaemon[];
  /** The primary address of the vault that receives everything. */
  to: string;
  network: 'mainnet' | 'testnet' | 'stagenet';
  /** The largest network fee the sweep may pay, piconero. */
  maxFee: bigint;
  /** How long to wait for the daemons to catch up with the chain. */
  waitMs: number;
  log: Out;
  fetchImpl?: typeof fetch;
  pollMs?: number;
}
export interface SweepReport {
  /** Null when there was nothing to sweep. */
  txid: string | null;
  /** What the inputs of the sweep held. */
  swept: bigint;
  /** What the new vault receives: `swept - fee`. */
  received: bigint;
  fee: bigint;
  inputs: number;
  /** Unspent outputs the old vault keeps: they can never be spent (time lock, block reward, repeated one-time key). */
  leftBehind: { pubkey: string; amount: bigint; why: string }[];
  /** Unspent outputs that are only locked for now (change of a recent payment). Zero after a complete sweep. */
  lockedNow: bigint;
  /** False when the sweep had to leave spendable XMR for another run (too many inputs for one transaction). */
  complete: boolean;
  proposalId: string;
}

interface Books {
  heights: { wallet: number; daemon: number; synced: boolean };
  outputs: { pubkey: string; amount: bigint; txid: string; blockHeight: number; spent: boolean; unlocked: boolean; duplicate: boolean; coinbase: boolean; unlockTime: bigint; keyImage: string }[];
  balance: bigint;
  unlocked: bigint;
  importNeeded: boolean;
}

class DaemonRefusal extends Error {
  constructor(readonly path: string, readonly status: number, readonly code: string, message: string) {
    super(`vault daemon ${path}: ${code}: ${message}`);
    this.name = 'DaemonRefusal';
  }
}

/**
 * Sweeps the old vault into `to` in one transaction signed by `threshold` vault daemons.
 *
 * The tool takes nothing on trust from one daemon: every signing daemon must hold the same vault, list
 * the same outputs at the same height, know every key image, and describe the proposal, from its own
 * rebuild, as exactly one payment to `to` with no change and a fee under the limit. Only then are the
 * two signing rounds run (commitments, shares, completion by the proposer). The fee is taken from the
 * swept amount, so the old vault is left with nothing but outputs that can never be spent.
 */
export async function sweepVault(o: SweepOptions): Promise<SweepReport> {
  const fetchImpl = o.fetchImpl ?? fetch;
  const pollMs = o.pollMs ?? 1_000;
  const call = async (d: SweepDaemon, path: string, body: Json = {}): Promise<Json> => {
    let status: number;
    let text: string;
    try {
      const res = await fetchImpl(`${d.url.replace(/\/+$/, '')}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${d.token}` }, body: toJson(body), signal: AbortSignal.timeout(180_000) });
      status = res.status;
      text = await res.text();
    } catch (e) {
      throw new Error(`vault daemon ${d.index} ${path}: ${e instanceof Error ? e.message : 'request failed'}`);
    }
    let parsed: Json;
    try {
      parsed = asObject(parseJson(text), 'response');
    } catch {
      throw new Error(`vault daemon ${d.index} ${path}: HTTP ${status}, not a JSON object`);
    }
    if (status !== 200 || parsed.error !== undefined) {
      const err = (parsed.error ?? {}) as { code?: unknown; message?: unknown };
      throw new DaemonRefusal(path, status, typeof err.code === 'string' ? err.code : 'unknown', typeof err.message === 'string' ? err.message : `HTTP ${status}`);
    }
    return parsed;
  };
  const books = async (d: SweepDaemon): Promise<Books> => {
    const r = await call(d, '/v1/outputs');
    const h = asObject(r.heights, 'heights');
    return {
      heights: { wallet: asInt(h.wallet, 'wallet'), daemon: asInt(h.daemon, 'daemon'), synced: asBool(h.synced, 'synced') },
      outputs: asArray(r.outputs, 'outputs').map((v) => {
        const x = asObject(v, 'output');
        return {
          pubkey: asHex(x.pubkey, 'pubkey', 32), amount: decToBig(x.amount, 'amount'), txid: asHex(x.txid, 'txid', 32), blockHeight: asInt(x.blockHeight, 'blockHeight'),
          spent: asBool(x.spent, 'spent'), unlocked: asBool(x.unlocked, 'unlocked'), duplicate: asBool(x.duplicate, 'duplicate'), coinbase: asBool(x.coinbase, 'coinbase'),
          unlockTime: decToBig(x.unlockTime, 'unlockTime'), keyImage: asString(x.keyImage, 'keyImage'),
        };
      }),
      balance: decToBig(r.balance, 'balance'), unlocked: decToBig(r.unlocked, 'unlocked'), importNeeded: asBool(r.importNeeded, 'importNeeded'),
    };
  };
  const digest = (b: Books): string => sha256Hex(b.outputs.map((x) => `${x.pubkey}:${x.amount}:${x.txid}:${x.blockHeight}`).sort().join('\n'));
  const until = async <T>(what: string, fn: () => Promise<T | null>): Promise<T> => {
    const deadline = Date.now() + o.waitMs;
    for (;;) {
      const v = await fn();
      if (v !== null) return v;
      if (Date.now() >= deadline) throw new Error(`timed out waiting for: ${what}`);
      await sleep(pollMs);
    }
  };

  // --- the daemons hold the same vault, and enough of them are here -------------------------------
  if (new Set(o.daemons.map((d) => d.index)).size !== o.daemons.length) throw new Error('two daemons are named with the same participant number');
  const keys = [];
  for (const d of o.daemons) {
    const status = await call(d, '/v1/status');
    if (asString(status.state, 'state') !== 'ready') throw new Error(`vault daemon ${d.index} holds no key (state "${String(status.state)}")`);
    const k = await call(d, '/v1/keys');
    if (asInt(k.index, 'index') !== d.index) throw new Error(`the daemon named as participant ${d.index} holds the share of participant ${String(k.index)}`);
    keys.push({ address: asString(k.address, 'address'), spendPub: asHex(k.spendPub, 'spendPub', 32), threshold: asInt(k.threshold, 'threshold'), total: asInt(k.total, 'total') });
  }
  const first = keys[0];
  if (first === undefined) throw new Error('no vault daemon was named');
  if (keys.some((k) => k.address !== first.address || k.spendPub !== first.spendPub || k.threshold !== first.threshold || k.total !== first.total)) throw new Error('the daemons do not hold shares of the same vault');
  if (o.daemons.length < first.threshold) throw new Error(`this vault needs ${first.threshold} daemons to sign; ${o.daemons.length} were named`);
  const signing = o.daemons.slice(0, first.threshold);
  const proposer = signing[0] as SweepDaemon;

  const target = validateAddress(o.to, o.network);
  if (!target.ok) throw new Error(`the destination is not a valid address: ${target.reason}`);
  if (target.type !== 'standard') throw new Error('the destination must be the primary address of the new vault (a standard address)');
  if (o.to === first.address) throw new Error('the destination is the old vault itself');
  o.log(`old vault ${first.address} (${first.threshold} of ${first.total}); signing with participants ${signing.map((d) => d.index).join(', ')}; destination ${o.to}`);

  // --- the same books on every signing daemon -----------------------------------------------------
  // A daemon restored from the phrase starts without the route addresses; it gets the survivor's count
  // before its outputs are compared, and scans the vault's blocks again when it had scanned without them.
  let highest = 0;
  for (const d of signing) highest = Math.max(highest, asInt((await call(d, '/v1/subaddresses', { upTo: 0 })).highest, 'highest'));
  for (const d of signing) await call(d, '/v1/subaddresses', { upTo: highest });
  const synced = async (): Promise<Books[] | null> => {
    const all: Books[] = [];
    for (const d of signing) all.push(await books(d));
    return all.every((b) => b.heights.synced && b.heights.wallet === all[0]?.heights.wallet) ? all : null;
  };
  let all = await until('every vault daemon at the height of its node', synced);
  if (new Set(all.map(digest)).size !== 1) {
    const from = Math.min(...all.flatMap((b) => b.outputs.map((x) => x.blockHeight)));
    const tip = (all[0] as Books).heights.wallet;
    o.log(`the daemons list different outputs; scanning blocks ${from} to ${tip} again on each`);
    for (const d of signing) await call(d, '/v1/rescan', { from, to: tip });
    all = await until('every vault daemon at the height of its node', synced);
    if (new Set(all.map(digest)).size !== 1) throw new Error(`the daemons list different vault outputs (${all.map((b) => b.outputs.length).join(' / ')} outputs); nothing was signed`);
  }
  // Key images: each daemon gets the shares of the others until none misses one.
  for (let round = 0; round < 3 && all.some((b) => b.importNeeded); round++) {
    const exported = new Map<number, string>();
    for (const d of signing) exported.set(d.index, asHex((await call(d, '/v1/keyimages/export')).info, 'info'));
    for (const d of signing) for (const [from, info] of exported) if (from !== d.index) await call(d, '/v1/keyimages/import', { from, info });
    all = await until('every vault daemon at the height of its node', synced);
  }
  if (all.some((b) => b.importNeeded)) throw new Error('a daemon still misses key images after the exchange; nothing was signed');
  if (new Set(all.map((b) => `${b.balance}:${b.unlocked}`)).size !== 1) throw new Error('the daemons report different balances; nothing was signed');
  const mine = all[0] as Books;

  const unspent = mine.outputs.filter((x) => !x.spent);
  const never = (x: Books['outputs'][number]): string | null => (x.duplicate ? 'repeated one-time key' : x.unlockTime !== 0n ? 'time-locked output' : x.coinbase ? 'block reward' : null);
  const leftBehind = unspent.flatMap((x) => {
    const why = never(x);
    return why === null ? [] : [{ pubkey: x.pubkey, amount: x.amount, why }];
  });
  const lockedNow = unspent.filter((x) => never(x) === null && !x.unlocked).reduce((a, x) => a + x.amount, 0n);
  const nothing = (): SweepReport => ({ txid: null, swept: 0n, received: 0n, fee: 0n, inputs: 0, leftBehind, lockedNow, complete: lockedNow === 0n, proposalId: '' });
  if (lockedNow > 0n) throw new Error(`${lockedNow} piconero of the vault are locked for now (change of a recent payment). Wait ten blocks and run the sweep again; nothing was signed`);
  if (mine.unlocked === 0n) {
    o.log('the old vault holds nothing that can be spent');
    return nothing();
  }

  // --- the proposal: everything to the new vault, the fee out of it, no change ---------------------
  let amount = mine.unlocked;
  let proposed: Json | null = null;
  for (let attempt = 0; attempt < 8 && proposed === null; attempt++) {
    try {
      proposed = await call(proposer, '/v1/transfer/propose', { destinations: [{ address: o.to, amount: amount.toString() }], feePayers: [0] });
    } catch (e) {
      if (!(e instanceof DaemonRefusal) || e.status !== 422 || e.code === 'reserved-input') throw e;
      o.log(`a sweep of ${amount} could not be built (${e.code}: ${e.message}); trying half of it`);
      amount /= 2n;
      if (amount === 0n) throw e;
    }
  }
  if (proposed === null) throw new Error('no sweep transaction could be built');
  const complete = amount === mine.unlocked;
  const proposal = asHex(proposed.proposal, 'proposal');
  const proposalId = sha256Hex(proposal);

  const known = new Map(unspent.map((x) => [x.pubkey, x.amount]));
  const described: string[] = [];
  let fee = 0n;
  let swept = 0n;
  let received = 0n;
  let inputs = 0;
  for (const d of signing) {
    const x = asObject((await call(d, '/v1/transfer/describe', { proposal })).description, 'description');
    const recipients = asArray(x.recipients, 'recipients').map((r) => asObject(r, 'recipient'));
    const sources = asArray(x.sources, 'sources').map((s) => asObject(s, 'source'));
    const amountIn = decToBig(x.amountIn, 'amountIn');
    const amountOut = decToBig(x.amountOut, 'amountOut');
    const change = decToBig(x.changeAmount, 'changeAmount');
    fee = decToBig(x.fee, 'fee');
    const refuse = (why: string): never => {
      throw new Error(`vault daemon ${d.index} describes the proposal differently than a sweep (${why}); nothing was signed`);
    };
    if (recipients.length !== 1 || asString(recipients[0]?.address, 'recipient.address') !== o.to) refuse('it does not pay the destination alone');
    received = decToBig(recipients[0]?.amount, 'recipient.amount');
    if (fee <= 0n || fee !== amountIn - amountOut) refuse('the fee is not inputs minus outputs');
    if (fee > o.maxFee) refuse(`the fee ${fee} is above the limit ${o.maxFee}`);
    if (received !== amount - fee || received + change !== amountOut) refuse('the amounts do not add up');
    if (complete ? change !== 0n : asString(x.changeAddress, 'changeAddress') !== first.address) refuse(complete ? 'it leaves change' : 'its change does not return to the old vault');
    if (decToBig(x.unlockTime, 'unlockTime') !== 0n) refuse('it has an unlock time');
    let sum = 0n;
    for (const s of sources) {
      const pubkey = asHex(s.pubkey, 'source.pubkey', 32);
      const have = known.get(pubkey);
      if (have === undefined || have !== decToBig(s.amount, 'source.amount')) refuse(`input ${pubkey} is not an unspent output of the vault`);
      sum += have as bigint;
    }
    if (sum !== amountIn || new Set(sources.map((s) => s.pubkey)).size !== sources.length) refuse('the inputs do not add up');
    swept = amountIn;
    inputs = sources.length;
    described.push(toJson({ recipients, sources: sources.map((s) => s.pubkey), fee: fee.toString(), change: change.toString() }));
  }
  if (new Set(described).size !== 1) throw new Error('the daemons describe the proposal differently; nothing was signed');
  o.log(`sweep of ${swept} piconero from ${inputs} inputs: ${received} to the new vault, fee ${fee}${complete ? '' : ' (PARTIAL: run the sweep again after ten blocks)'}`);

  // --- the two signing rounds ---------------------------------------------------------------------
  const commitments: Json = {};
  for (const d of signing) commitments[String(d.index)] = asHex((await call(d, '/v1/transfer/commit', { proposal })).commitment, 'commitment');
  const shares: Json = {};
  for (const d of signing.slice(1)) shares[String(d.index)] = asHex((await call(d, '/v1/transfer/share', { proposal, commitments })).share, 'share');
  const done = await call(proposer, '/v1/transfer/complete', { proposal, commitments, shares });
  const txid = asHex(done.txid, 'txid', 32);
  if (done.published !== true) {
    o.log(`the sweep ${txid} is signed but the node did not take it (${String(done.publishError)}); trying again`);
    await until('the node accepting the signed sweep', async () => {
      try {
        await call(proposer, '/v1/transfer/publish', { proposal });
        return true;
      } catch (e) {
        o.log(`not yet: ${errMsg(e)}`);
        return null;
      }
    });
  }
  o.log(`sweep broadcast: ${txid}`);
  return { txid, swept, received, fee, inputs, leftBehind, lockedNow: 0n, complete, proposalId };
}

// =====================================================================================================
// Command line
// =====================================================================================================

const USAGE = [
  'usage: recover address                                     (phrase on stdin)',
  '       recover sign <kind> <json> [--deadline unix]         (phrase on stdin; needs EVM_RPC_URL, EVM_CHAIN_ID, BRIDGE_ADDRESS)',
  '       recover propose <kind> <json> [--phrase-stdin] [--sig 0x..]... [--deadline unix]   (the signer\'s environment)',
  '       recover sweep --to <address> --daemon <index>@<url> --daemon <index>@<url> [--max-fee piconero] [--wait-seconds n] [--record]',
  `       kinds: ${RECOVER_KINDS.join(', ')}`,
  '       sweep: the API token of daemon <index> is read from RECOVER_VAULT_TOKEN_<index> or the file in RECOVER_VAULT_TOKEN_FILE_<index>',
].join('\n');

const values = (rest: string[], name: string): string[] => rest.flatMap((a, i) => (a === name && rest[i + 1] !== undefined ? [rest[i + 1] as string] : []));
const stringify = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? x.toString() : x), 2);

export async function recover(args: string[], env: Env, out: Out, readStdin: () => string = () => readFileSync(0, 'utf8')): Promise<number> {
  const [command, ...rest] = args;
  if (command === 'address') {
    out(recoveryAccount(readStdin()).address);
    return 0;
  }

  if (command === 'sign' || command === 'propose') {
    const kind = rest[0] ?? '';
    const input = asObject(JSON.parse(rest[1] ?? '{}') as unknown, 'the json argument');
    const fromPhrase = command === 'sign' || rest.includes('--phrase-stdin');
    const recovery = fromPhrase ? recoveryAccount(readStdin()) : null;
    const rpcUrl = env.EVM_RPC_URL ?? '';
    const chainId = Number(env.EVM_CHAIN_ID ?? '');
    const timeoutMs = 120_000;

    if (command === 'sign') {
      const bridge = env.BRIDGE_ADDRESS ?? '';
      if (rpcUrl === '' || !Number.isSafeInteger(chainId) || !isAddress(bridge, { strict: false }) || recovery === null) throw new Error('recover sign needs EVM_RPC_URL, EVM_CHAIN_ID and BRIDGE_ADDRESS');
      const evm = new ViemEvm({ rpcUrl, chainId, bridge: getAddress(bridge), signerKey: recovery.key, timeoutMs });
      await evm.init();
      const state = await evm.state();
      const deadline = BigInt(values(rest, '--deadline')[0] ?? state.blockTime + 3_600);
      const { message } = recoveryMessage(kind, input, state, deadline);
      out(stringify({ kind, digest: evm.digest(message), deadline, signer: recovery.address, signature: await evm.sign(message) }));
      return 0;
    }

    const cfg = loadConfig(env);
    // As the other operator commands: BRIDGE_ADDRESS, or the address in DEPLOYMENTS_FILE.
    const bridge = bridgeOf(cfg);
    const evm = new ViemEvm({ rpcUrl: cfg.evmRpcUrl, chainId: cfg.chainId, bridge, signerKey: cfg.signerKey, timeoutMs: cfg.rpcTimeoutMs });
    const info = await evm.init();
    const state = await evm.state();
    const deadline = BigInt(values(rest, '--deadline')[0] ?? state.blockTime + cfg.adminSignatureSeconds);
    const { message, call } = recoveryMessage(kind, input, state, deadline);
    const onChain = new Set(state.signers.map((a) => a.toLowerCase()));
    const sigs = new Map<string, { signer: Address; signature: Hex }>();
    const add = async (signature: Hex, what: string): Promise<void> => {
      const signer = await evm.recover(message, signature);
      if (!onChain.has(signer.toLowerCase())) throw new Error(`${what} is not by a signer of the bridge (it recovers to ${signer}); was it made for this nonce, epoch and deadline?`);
      sigs.set(signer.toLowerCase(), { signer, signature });
    };
    if (onChain.has(cfg.signerAddress.toLowerCase())) await add(await evm.sign(message), "this signer's own signature");
    if (recovery !== null) {
      const asRecovery = new ViemEvm({ rpcUrl: cfg.evmRpcUrl, chainId: cfg.chainId, bridge, signerKey: recovery.key, timeoutMs: cfg.rpcTimeoutMs });
      await add(await asRecovery.sign(message), 'the signature of the recovery key');
    }
    for (const s of values(rest, '--sig')) {
      if (!/^0x[0-9a-fA-F]{130}$/.test(s)) throw new Error('--sig needs a 65-byte signature in hex');
      await add(s as Hex, 'a signature given with --sig');
    }
    out(`${message.primaryType}: digest ${evm.digest(message)}, deadline ${deadline}, signed by ${[...sigs.values()].map((s) => s.signer).join(', ') || 'nobody'}`);
    if (sigs.size < state.threshold) {
      out(`only ${sigs.size} of ${state.threshold} signatures; nothing was submitted`);
      return 2;
    }
    const sorted = sortSignatures([...sigs.values()]);
    if (kind === 'cancel-recovery') {
      out(`recovery rotation cancelled; transaction ${await evm.cancelRecovery(state.pendingRecoveryId, deadline, sorted)}`);
      return 0;
    }
    const { txHash, id } = await evm.proposeAdmin(call.fn, [...call.args, deadline, sorted]);
    // The operator who proposes it has approved it: this signer's own watcher must not cancel it.
    const store = new Store(join(cfg.dataDir, 'signer.sqlite'));
    try {
      store.setMeta(`${APPROVED_ID}${id}`, new Date().toISOString());
    } finally {
      store.close();
    }
    const action = await evm.adminAction(id);
    out(`proposed as admin action ${id}; transaction ${txHash}`);
    out(`executable from ${new Date(action.executableAt * 1000).toISOString()} (${kind === 'recovery-rotation' ? `recoveryDelay ${info.recoveryDelay}` : `adminDelay ${info.adminDelay}`} s) with: admin execute ${id}`);
    return 0;
  }

  if (command === 'sweep') {
    const to = values(rest, '--to')[0] ?? '';
    const daemons: SweepDaemon[] = values(rest, '--daemon').map((spec) => {
      const m = /^(\d{1,2})@(https?:\/\/.+)$/.exec(spec);
      if (!m) throw new Error('--daemon needs <participant number>@<http url>');
      const index = Number(m[1]);
      const file = env[`RECOVER_VAULT_TOKEN_FILE_${index}`];
      const token = (env[`RECOVER_VAULT_TOKEN_${index}`] ?? (file ? readFileSync(file, 'utf8') : '')).trim();
      if (token.length < 32) throw new Error(`the API token of daemon ${index} is missing (RECOVER_VAULT_TOKEN_${index} or RECOVER_VAULT_TOKEN_FILE_${index})`);
      return { index, url: m[2] as string, token };
    });
    const network = env.MONERO_NETWORK ?? '';
    if (network !== 'mainnet' && network !== 'testnet' && network !== 'stagenet') throw new Error('MONERO_NETWORK must be mainnet, testnet or stagenet (regtest uses mainnet)');
    const maxFee = BigInt(values(rest, '--max-fee')[0] ?? '50000000000');
    const report = await sweepVault({ daemons, to, network, maxFee, waitMs: Number(values(rest, '--wait-seconds')[0] ?? '600') * 1000, log: (line) => process.stderr.write(`${line}\n`) });
    // With --record the sweep is entered in this signer's conservation ledger (its store is in DATA_DIR).
    if (rest.includes('--record') && report.txid !== null) {
      const store = new Store(join(env.DATA_DIR ?? './data', 'signer.sqlite'));
      try {
        store.ledgerFact('sweep', report.txid, report.swept, `recovery sweep to ${to}`);
      } finally {
        store.close();
      }
    }
    out(stringify(report));
    return report.complete ? 0 : 3;
  }

  out(USAGE);
  return command === undefined || command === 'help' || command === '--help' ? 0 : 1;
}
