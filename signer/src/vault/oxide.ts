// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * `VaultBackend` on the vault daemon of `vault/` (monero-oxide, FROSTLASS threshold signatures). One
 * daemon runs next to each signer and holds that signer's key share; this module is its only client.
 * The same backend serves a single signer (1-of-1) and t-of-n: only the key ceremony differs.
 *
 * What travels between signers (ceremony messages, key-image shares, commitments, signature shares) is
 * produced by the daemon as opaque hex and carried by the signer's peer protocol. The daemons never talk
 * to each other.
 *
 * Signers are numbered for the threshold scheme by their position in `vaultParticipants` (config.ts):
 * the signers with a machine sorted by address, then the offline ones. Without offline signers that is
 * the sorted signer set, the lowest address being participant 1. The numbering is fixed by the ceremony;
 * a different signer set is a different vault.
 */
import { decodeAddress, toHex, viewPubFromPriv, type Network } from '@xmrdex/xmr-utils';
import { DaemonRpc } from '../monero/daemon.js';
import { JsonRpc, type Fetch } from '../monero/rpc.js';
import { asArray, asBool, asHex, asInt, asObject, asString, decToBig, FailClosed, Mutex, parseJson, toJson, type Json } from '../util.js';
import {
  NotBroadcast,
  type Balance,
  type BySigner,
  type Destination,
  type Heights,
  type KeyState,
  type OutgoingTransfer,
  type OutputList,
  type PoolEntry,
  type ProposedTransfer,
  type SignedTransfer,
  type TransferDescription,
  type TxInfo,
  type VaultBackend,
  type VaultKeys,
  type VaultOutput,
} from './backend.js';

export interface OxideVaultOptions {
  /** URL of this signer's vault daemon (loopback or the private container network). */
  vaultUrl: string;
  /** Secret. The token the daemon expects. */
  apiToken: string;
  /** This signer's own monerod, for the reads the signer does itself. */
  daemonRpcUrl: string;
  network: Network;
  threshold: number;
  /** All signer addresses of the set in participant order (`vaultParticipants`). */
  signers: readonly string[];
  /** This signer's address. */
  self: string;
  /** The configured peers, in configuration order (the order of `ceremonyStep`'s messages). The ceremony needs all other signers here. */
  peers: readonly string[];
  /** Signers of the set without a machine (a recovery key on paper). In the run phase they need not be peers. */
  offline?: readonly string[];
  /** Identifies the ceremony: every signer of the set must use the same value. */
  ceremonyId: string;
  timeoutMs: number;
  fetchImpl?: Fetch;
}

/** The daemon answered with `{"error": {...}}`. `code` is the daemon's machine code. */
export class VaultDaemonError extends Error {
  constructor(
    readonly path: string,
    readonly status: number,
    readonly code: string,
    readonly daemonMessage: string,
  ) {
    super(`vault daemon ${path}: ${code}: ${daemonMessage}`);
    this.name = 'VaultDaemonError';
  }
}

/** No usable answer from the daemon: the outcome of the call is unknown. */
export class VaultTransportError extends Error {
  constructor(path: string, why: string) {
    super(`vault daemon ${path}: ${why}`);
    this.name = 'VaultTransportError';
  }
}

const NETTYPES: Record<Network, string[]> = { mainnet: ['mainnet', 'fakechain'], testnet: ['testnet'], stagenet: ['stagenet'] };
const ZERO_PAYMENT_ID = '0'.repeat(16);
const LOST =
  'the vault daemon has no key ceremony at the expected stage (it was restarted, or a step was lost). The ceremony ' +
  'cannot continue: remove the data directory of the signer AND of the vault daemon on EVERY signer and run setup again';

const lower = (a: string): string => a.toLowerCase();

export class OxideVault implements VaultBackend {
  /** FROST: every signer of an attempt commits to its nonces before any signature share is made. */
  readonly commitRound = true;
  private readonly daemon: DaemonRpc;
  private readonly mutex = new Mutex();
  private readonly fetchImpl: Fetch;
  /** Participant index by lower-case signer address. */
  private readonly index = new Map<string, number>();

  constructor(private readonly options: OxideVaultOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.daemon = new DaemonRpc(new JsonRpc('monerod', options.daemonRpcUrl, options.timeoutMs, options.fetchImpl));
    options.signers.forEach((address, i) => this.index.set(lower(address), i + 1));
    if (this.index.size !== options.signers.length || !this.index.has(lower(options.self))) throw new FailClosed('oxide vault: the signer set is inconsistent');
    // Every other signer of the set is a peer, or is declared to have no machine.
    const reachable = new Set([lower(options.self), ...options.peers.map(lower), ...(options.offline ?? []).map(lower)]);
    if (options.peers.some((p) => !this.index.has(lower(p))) || (options.offline ?? []).some((p) => !this.index.has(lower(p))) || new Set(options.peers.map(lower)).size !== options.peers.length || options.signers.some((s) => !reachable.has(lower(s)))) {
      throw new FailClosed('oxide vault: peers and signer set differ');
    }
    if (options.threshold < 1 || options.threshold > options.signers.length) throw new FailClosed('oxide vault: threshold out of range');
  }

  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    return this.mutex.run(fn);
  }

  // --- transport ------------------------------------------------------------------------------------

  private async call(path: string, body: Json = {}): Promise<Json> {
    let status: number;
    let text: string;
    try {
      const res = await this.fetchImpl(`${this.options.vaultUrl}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.options.apiToken}` },
        body: toJson(body),
        signal: AbortSignal.timeout(this.options.timeoutMs),
      });
      status = res.status;
      text = await res.text();
    } catch (e) {
      throw new VaultTransportError(path, e instanceof Error ? e.message : 'request failed');
    }
    let parsed: Json;
    try {
      parsed = asObject(parseJson(text), 'response');
    } catch {
      throw new VaultTransportError(path, `HTTP ${status}: response is not a JSON object`);
    }
    if (status !== 200 || parsed.error !== undefined) {
      const err = (parsed.error ?? {}) as { code?: unknown; message?: unknown };
      throw new VaultDaemonError(path, status, typeof err.code === 'string' ? err.code : 'unknown', typeof err.message === 'string' ? err.message : `HTTP ${status}`);
    }
    return parsed;
  }

  private participant(address: string): number {
    const i = this.index.get(lower(address));
    if (i === undefined) throw new FailClosed(`oxide vault: ${address} is not a signer of this vault`);
    return i;
  }
  private get me(): number {
    return this.participant(this.options.self);
  }
  private get total(): number {
    return this.options.signers.length;
  }
  /** `{address: hex}` as the daemon wants it: `{"<participant index>": hex}`. */
  private byIndex(values: BySigner): Json {
    const out: Json = {};
    for (const [address, value] of Object.entries(values)) out[String(this.participant(address))] = value;
    return out;
  }

  // --- lifecycle and ceremony -----------------------------------------------------------------------

  async open(create: boolean): Promise<'opened' | 'created'> {
    const info = await this.daemon.getInfo();
    if (!NETTYPES[this.options.network].includes(info.nettype)) {
      throw new FailClosed(`the node is on network "${info.nettype}", configured is ${this.options.network}`);
    }
    const status = await this.call('/v1/status');
    if (asString(status.network, 'network') !== this.options.network) throw new FailClosed('the vault daemon is configured for another network');
    if (asString(status.state, 'state') === 'ready') return 'opened';
    if (!create) throw new FailClosed('the vault daemon has no key, but this signer has finished a key ceremony: the daemon lost its data directory');
    return 'created';
  }

  async keyState(): Promise<KeyState> {
    const status = await this.call('/v1/status');
    const state = asString(status.state, 'state');
    if (state !== 'ready') return { started: state !== 'empty', ready: false, threshold: this.options.threshold, total: this.total };
    return { started: true, ready: true, threshold: asInt(status.threshold, 'threshold'), total: asInt(status.total, 'total') };
  }

  /**
   * One signer: stage 0 generates the key in the daemon and is the whole ceremony.
   * More signers (PedPoP): stage 0 commitments; stage 1 one encrypted secret share per peer (a JSON map
   * by participant index, each entry readable only by its recipient); stage 2 the digest of the finished
   * key; stage 3 confirmation, which writes the key share once every peer reported the same digest.
   */
  async ceremonyStep(stage: number, peerMessages: string[]): Promise<string> {
    if (this.options.peers.length !== this.total - 1) throw new FailClosed('key ceremony: every other signer of the set must be a configured peer');
    const peerIndex = this.options.peers.map((p) => this.participant(p));
    const fromPeers = (pick: (message: string, i: number) => string): Json => {
      if (peerMessages.length !== peerIndex.length) throw new FailClosed('key ceremony: a peer message is missing');
      const out: Json = {};
      peerMessages.forEach((m, i) => (out[String(peerIndex[i])] = pick(m, i)));
      return out;
    };
    try {
      if (this.total === 1) {
        if (stage !== 0) throw new FailClosed('key ceremony: a single-signer vault has one stage');
        await this.call('/v1/keygen/single');
        return 'single';
      }
      if (stage === 0) {
        // `paper`: this signer is one without a machine. Its vault daemon then marks the share as a recovery
        // key, the only kind it ever shows as a phrase (vault/README.md, "Recovery key on paper").
        const paper = (this.options.offline ?? []).some((a) => lower(a) === lower(this.options.self));
        const r = await this.call('/v1/keygen/start', { threshold: this.options.threshold, total: this.total, index: this.me, ceremonyId: this.options.ceremonyId, ...(paper ? { paper: true } : {}) });
        return asHex(r.message, 'message');
      }
      if (stage === 1) {
        const r = await this.call('/v1/keygen/shares', { commitments: fromPeers((m) => m) });
        return toJson(asObject(r.shares, 'shares'));
      }
      if (stage === 2) {
        const shares = fromPeers((m, i) => {
          let mine: unknown;
          try {
            mine = asObject(parseJson(m), 'shares')[String(this.me)];
          } catch {
            mine = undefined;
          }
          if (typeof mine !== 'string') throw new FailClosed(`key ceremony: peer ${this.options.peers[i]} sent no secret share for this signer`);
          return mine;
        });
        return asHex((await this.call('/v1/keygen/finish', { shares })).digest, 'digest', 32);
      }
      if (stage === 3) {
        if (peerMessages.length !== peerIndex.length) throw new FailClosed('key ceremony: a peer message is missing');
        await this.call('/v1/keygen/confirm', { digests: peerMessages });
        return 'confirmed';
      }
      throw new FailClosed('key ceremony: no such stage');
    } catch (e) {
      if (e instanceof VaultDaemonError && e.code === 'ceremony-state') throw new FailClosed(LOST);
      if (e instanceof VaultDaemonError && (e.code === 'ceremony' || e.code === 'ceremony-digest')) {
        throw new FailClosed(`key ceremony failed: ${e.daemonMessage}. Remove the data directories of signer and vault daemon on EVERY signer and run setup again`);
      }
      throw e;
    }
  }

  async getKeys(): Promise<VaultKeys> {
    const r = await this.call('/v1/keys');
    const address = asString(r.address, 'address');
    const spendPub = asHex(r.spendPub, 'spendPub', 32);
    const viewPriv = asHex(r.viewPriv, 'viewPriv', 32);
    if (asInt(r.threshold, 'threshold') !== this.options.threshold || asInt(r.total, 'total') !== this.total || asInt(r.index, 'index') !== this.me) {
      throw new FailClosed('the vault daemon holds a key share for another signer set, threshold or position');
    }
    // The address the daemon reports must be the address everybody else derives from the two public values.
    const decoded = decodeAddress(address);
    if (decoded.network !== this.options.network || decoded.type !== 'standard') throw new FailClosed('vault address has an unexpected network or type');
    if (toHex(decoded.spendPub) !== spendPub || toHex(viewPubFromPriv(viewPriv)) !== toHex(decoded.viewPub)) throw new FailClosed('the vault address does not belong to the vault keys');
    return { address, spendPub, viewPriv };
  }

  /** The daemon writes every change before it answers. */
  async persist(): Promise<void> {}

  // --- books ----------------------------------------------------------------------------------------

  async getAddress(): Promise<string> {
    return (await this.getKeys()).address;
  }

  private heights(v: unknown): Heights {
    const h = asObject(v, 'heights');
    return { wallet: asInt(h.wallet, 'heights.wallet'), daemon: asInt(h.daemon, 'heights.daemon'), synced: asBool(h.synced, 'heights.synced') };
  }

  async getHeight(): Promise<Heights> {
    return this.heights((await this.call('/v1/height')).heights);
  }

  private async books(): Promise<{ list: OutputList; balance: Balance }> {
    const r = await this.call('/v1/outputs');
    const outputs: VaultOutput[] = asArray(r.outputs, 'outputs').map((v) => {
      const o = asObject(v, 'output');
      const globalIndex = Number(decToBig(o.globalIndex, 'globalIndex'));
      if (!Number.isSafeInteger(globalIndex)) throw new FailClosed('global output index out of range');
      const keyImage = asString(o.keyImage, 'keyImage');
      return {
        pubkey: asHex(o.pubkey, 'pubkey', 32),
        amount: decToBig(o.amount, 'amount'),
        txid: asHex(o.txid, 'txid', 32),
        major: asInt(o.major, 'major'),
        minor: asInt(o.minor, 'minor'),
        blockHeight: asInt(o.blockHeight, 'blockHeight'),
        globalIndex,
        keyImage: keyImage === '' ? '' : asHex(keyImage, 'keyImage', 32),
        spent: asBool(o.spent, 'spent'),
        unlocked: asBool(o.unlocked, 'unlocked'),
        // A repeated one-time key (burning bug) is never spent by the daemon.
        frozen: asBool(o.duplicate, 'duplicate'),
        unlockTime: decToBig(o.unlockTime, 'unlockTime'),
        transferType: asBool(o.coinbase, 'coinbase') ? 'block' : 'in',
        // Only outputs in blocks are listed; a conflicting spend of their inputs cannot be pending.
        doubleSpendSeen: false,
      };
    });
    outputs.sort((a, b) => a.blockHeight - b.blockHeight || a.globalIndex - b.globalIndex);
    return {
      list: { heights: this.heights(r.heights), outputs },
      balance: { balance: decToBig(r.balance, 'balance'), unlocked: decToBig(r.unlocked, 'unlocked'), importNeeded: asBool(r.importNeeded, 'importNeeded') },
    };
  }

  /** Every output carries its details; `_detailFrom` is not needed. */
  async listIncomingOutputs(_detailFrom?: number): Promise<OutputList> {
    return (await this.books()).list;
  }

  async getBalance(): Promise<Balance> {
    return (await this.books()).balance;
  }

  async exportSyncData(): Promise<string> {
    return asHex((await this.call('/v1/keyimages/export')).info, 'info');
  }

  /**
   * Hands each signer's key-image shares to the daemon, which verifies every share against that signer's
   * public verification share. Shares the daemon refuses (a failed proof, a wrong sender) are left out:
   * one faulty signer must not keep the others from learning the key images. The call fails only when
   * fewer than threshold-1 signers' shares were accepted, with the daemon's first refusal.
   */
  async importSyncData(blobs: BySigner): Promise<number> {
    let completed = 0;
    let accepted = 0;
    let refusal: VaultDaemonError | null = null;
    for (const [address, info] of Object.entries(blobs)) {
      const from = this.participant(address);
      try {
        completed += asInt((await this.call('/v1/keyimages/import', { from, info })).completed, 'completed');
        accepted += 1;
      } catch (e) {
        if (!(e instanceof VaultDaemonError) || e.status !== 422) throw e;
        refusal ??= e;
      }
    }
    if (refusal !== null && accepted < this.options.threshold - 1) throw refusal;
    return completed;
  }

  // --- payouts --------------------------------------------------------------------------------------

  private description(v: unknown): TransferDescription & { keyImages: string[] } {
    const d = asObject(v, 'description');
    const sources = asArray(d.sources, 'sources').map((s) => asObject(s, 'source'));
    return {
      amountIn: decToBig(d.amountIn, 'amountIn'),
      amountOut: decToBig(d.amountOut, 'amountOut'),
      changeAddress: asString(d.changeAddress, 'changeAddress'),
      changeAmount: decToBig(d.changeAmount, 'changeAmount'),
      // The daemon builds the transaction itself: it has no outputs other than the listed payments and the change.
      dummyOutputs: 0,
      extra: asHex(d.extra, 'extra'),
      fee: decToBig(d.fee, 'fee'),
      // A payment id exists only inside an integrated address, which is listed as the recipient itself.
      paymentId: ZERO_PAYMENT_ID,
      recipients: asArray(d.recipients, 'recipients').map((r) => {
        const o = asObject(r, 'recipient');
        return { address: asString(o.address, 'recipient.address'), amount: decToBig(o.amount, 'recipient.amount') };
      }),
      ringSize: asInt(d.ringSize, 'ringSize'),
      sources: sources.map((s) => ({ pubkey: asHex(s.pubkey, 'source.pubkey', 32), amount: decToBig(s.amount, 'source.amount'), globalIndex: 0 })),
      unlockTime: decToBig(d.unlockTime, 'unlockTime'),
      // Empty for an input whose key image this signer does not know (possible when checking a past payout).
      keyImages: sources.map((s) => asString(s.keyImage, 'source.keyImage')),
    };
  }

  async proposeTransfer(destinations: Destination[], feePayers: number[]): Promise<ProposedTransfer> {
    const r = await this.call('/v1/transfer/propose', {
      destinations: destinations.map((d) => ({ address: d.address, amount: d.amount.toString() })),
      feePayers,
    });
    const d = this.description(r.description);
    const amountsByDest = asArray(r.amountsByDest, 'amountsByDest').map((a) => decToBig(a, 'amountsByDest[]'));
    if (amountsByDest.length !== destinations.length || d.keyImages.length === 0 || d.keyImages.some((k) => !/^[0-9a-f]{64}$/.test(k))) throw new FailClosed('the vault daemon answered a proposal of an unexpected shape');
    return { txSet: asHex(r.proposal, 'proposal'), fee: d.fee, amountsByDest, keyImages: d.keyImages };
  }

  async describeTransfer(txSet: string): Promise<TransferDescription[]> {
    const { keyImages: _keyImages, ...d } = this.description((await this.call('/v1/transfer/describe', { proposal: txSet })).description);
    return [d];
  }

  async signCommit(txSet: string): Promise<string> {
    return asHex((await this.call('/v1/transfer/commit', { proposal: txSet })).commitment, 'commitment');
  }

  async signAbort(commitment: string): Promise<void> {
    if (commitment !== '') await this.call('/v1/transfer/abort', { commitment });
  }

  async releaseTransfer(txSet: string): Promise<boolean> {
    return (await this.call('/v1/transfer/release', { proposal: txSet })).released === true;
  }

  async signTransfer(txSet: string, commitments: BySigner): Promise<SignedTransfer> {
    const r = await this.call('/v1/transfer/share', { proposal: txSet, commitments: this.byIndex(commitments) });
    return { txSet, share: asHex(r.share, 'share'), txids: [] };
  }

  async submitTransfer(txSet: string, commitments: BySigner, shares: BySigner): Promise<string[]> {
    if (Object.keys(commitments).length === 0) {
      return [asHex((await this.call('/v1/transfer/publish', { proposal: txSet })).txid, 'txid', 32)];
    }
    const r = await this.call('/v1/transfer/complete', { proposal: txSet, commitments: this.byIndex(commitments), shares: this.byIndex(shares) });
    const txid = asHex(r.txid, 'txid', 32);
    if (r.published !== true) throw new NotBroadcast(txid, typeof r.publishError === 'string' ? r.publishError : 'unknown reason');
    return [txid];
  }

  // --- further operations ---------------------------------------------------------------------------

  async ensureSubaddresses(upTo: number): Promise<number> {
    if (!Number.isSafeInteger(upTo) || upTo < 0 || upTo > 0xffff_ffff) throw new FailClosed('subaddress index out of range');
    return asInt((await this.call('/v1/subaddresses', { upTo })).highest, 'highest');
  }

  /** Scans the block of the transaction again (for a deposit to a subaddress that was registered late). */
  async rescanTx(txid: string): Promise<void> {
    const tx = (await this.daemon.getTransactions([txid])).find((t) => t.txid === txid);
    if (!tx || tx.blockHeight === null) return;
    await this.call('/v1/rescan', { from: tx.blockHeight, to: tx.blockHeight });
  }

  /** The daemon reads blocks only: a deposit is first seen with one confirmation. */
  async listPoolIncoming(): Promise<PoolEntry[]> {
    return [];
  }

  async listOutgoing(aboveHeight: number): Promise<OutgoingTransfer[]> {
    const r = await this.call('/v1/outgoing', { aboveHeight });
    return asArray(r.transfers, 'transfers').map((v) => {
      const t = asObject(v, 'transfer');
      return { txid: asHex(t.txid, 'txid', 32), height: asInt(t.height, 'height'), amount: decToBig(t.amount, 'amount'), fee: decToBig(t.fee, 'fee') };
    });
  }

  async getTxs(txids: string[]): Promise<TxInfo[]> {
    if (txids.length === 0) return [];
    const txs = await this.daemon.getTransactions(txids);
    const info = await this.daemon.getInfo();
    const out: TxInfo[] = [];
    for (const t of txs) {
      const blockHash = t.blockHeight === null ? null : await this.daemon.getBlockHash(t.blockHeight);
      out.push({ ...t, blockHash, confirmations: t.blockHeight === null ? 0 : Math.max(0, info.height - t.blockHeight) });
    }
    return out;
  }

  blockHash(height: number): Promise<string> {
    return this.daemon.getBlockHash(height);
  }
  keyImagesSpent(keyImages: string[]): Promise<number[]> {
    return this.daemon.isKeyImageSpent(keyImages);
  }

  /** The proof is the proposal: any signer can rebuild its transaction and compare it with the one on chain. */
  async getTxKey(txid: string, txSet: string | null): Promise<string> {
    if (txSet !== null && txSet !== '') return txSet;
    const stored = (await this.call('/v1/transfer/stored', { txid })).proposal;
    if (typeof stored !== 'string') throw new FailClosed('no proposal is on record for this transaction');
    return stored;
  }

  async checkTxKey(txid: string, txKey: string, address: string): Promise<{ received: bigint; inPool: boolean; confirmations: number }> {
    const tx = (await this.getTxs([txid])).find((t) => t.txid === txid);
    if (!tx) throw new FailClosed('the node does not know the transaction');
    const r = await this.call('/v1/payment/check', { proposal: txKey, txid });
    let received = 0n;
    if (r.matches === true) {
      const want = decodeAddress(address);
      const same = (other: string): boolean => {
        const d = decodeAddress(other);
        return (
          d.network === want.network && d.type === want.type && toHex(d.spendPub) === toHex(want.spendPub) && toHex(d.viewPub) === toHex(want.viewPub) &&
          toHex(d.paymentId ?? new Uint8Array()) === toHex(want.paymentId ?? new Uint8Array())
        );
      };
      for (const rec of this.description(r.description).recipients) if (same(rec.address)) received += rec.amount;
    }
    return { received, inPool: tx.inPool, confirmations: tx.confirmations };
  }
}
