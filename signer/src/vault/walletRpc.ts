// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * `VaultBackend` on Monero's own M-of-N multisig through `monero-wallet-rpc`. This is the only module
 * that talks to the wallet RPC. Call sequences follow infra/docs/monero-multisig-rpc.md.
 */
import { decodeAddress, toHex, viewPubFromPriv, type Network } from '@xmrdex/xmr-utils';
import { DaemonRpc } from '../monero/daemon.js';
import { JsonRpc, MoneroRpcError, type Fetch } from '../monero/rpc.js';
import { WalletRpc } from '../monero/wallet.js';
import { FailClosed, Mutex } from '../util.js';
import type {
  Balance,
  BySigner,
  Destination,
  Heights,
  KeyState,
  OutgoingTransfer,
  OutputList,
  PoolEntry,
  ProposedTransfer,
  SignedTransfer,
  TransferDescription,
  TxInfo,
  VaultBackend,
  VaultKeys,
} from './backend.js';

export interface WalletRpcVaultOptions {
  walletRpcUrl: string;
  daemonRpcUrl: string;
  walletName: string;
  /** Password of the wallet file. Secret. */
  password: string;
  network: Network;
  /** Signatures a payout needs; used by the second ceremony stage. */
  threshold: number;
  timeoutMs: number;
  fetchImpl?: Fetch;
}

const NO_WALLET_OPEN = -13;
const ADDRESS_INDEX_OUT_OF_BOUND = -15;
const CREATE_CHUNK = 500;

/** nettype reported by the node for each configured network (regtest reports "fakechain" and uses mainnet addresses). */
const NETTYPES: Record<Network, string[]> = { mainnet: ['mainnet', 'fakechain'], testnet: ['testnet'], stagenet: ['stagenet'] };

const LOST =
  'the wallet and the ceremony record disagree (a step was lost in a crash). The ceremony cannot continue: ' +
  'remove the wallet files and the data directory on EVERY signer and run setup again';

export class WalletRpcVault implements VaultBackend {
  /** Wallet multisig passes one transaction set from signer to signer; there is no commitment round. */
  readonly commitRound = false;
  private readonly wallet: WalletRpc;
  private readonly daemon: DaemonRpc;
  private readonly mutex = new Mutex();
  /** Highest subaddress index known to exist in the wallet's table. */
  private highest = 0;

  constructor(private readonly options: WalletRpcVaultOptions) {
    this.wallet = new WalletRpc(new JsonRpc('wallet-rpc', options.walletRpcUrl, options.timeoutMs, options.fetchImpl));
    this.daemon = new DaemonRpc(new JsonRpc('monerod', options.daemonRpcUrl, options.timeoutMs, options.fetchImpl));
  }

  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    return this.mutex.run(fn);
  }

  /**
   * A wallet RPC that was restarted has no wallet open and answers -13 to everything. That answer
   * means the call did nothing, so the wallet is opened and the call repeated once.
   */
  private async w<T>(fn: (wallet: WalletRpc) => Promise<T>): Promise<T> {
    try {
      return await fn(this.wallet);
    } catch (e) {
      if (!(e instanceof MoneroRpcError) || e.code !== NO_WALLET_OPEN) throw e;
      await this.wallet.openWallet(this.options.walletName, this.options.password);
      return fn(this.wallet);
    }
  }

  async open(create: boolean): Promise<'opened' | 'created'> {
    const info = await this.daemon.getInfo();
    if (!NETTYPES[this.options.network].includes(info.nettype)) {
      throw new FailClosed(`the node is on network "${info.nettype}", configured is ${this.options.network}`);
    }
    try {
      await this.wallet.openWallet(this.options.walletName, this.options.password);
      return 'opened';
    } catch (e) {
      if (!create || !(e instanceof MoneroRpcError)) throw e;
      // create_wallet refuses to overwrite an existing file, so a wallet that merely failed to open is never replaced.
      await this.wallet.createWallet(this.options.walletName, this.options.password);
      return 'created';
    }
  }

  async keyState(): Promise<KeyState> {
    const s = await this.w((w) => w.isMultisig());
    return { started: s.multisig, ready: s.ready, threshold: s.threshold, total: s.total };
  }

  /** Stage 0: prepare_multisig. Stage 1: make_multisig. Later stages: exchange_multisig_keys. */
  async ceremonyStep(stage: number, peerMessages: string[]): Promise<string> {
    const state = await this.keyState();
    // The wallet becomes a multisig wallet in stage 1: any other combination means a step was lost.
    if ((stage <= 1 && state.started) || (stage >= 2 && !state.started)) throw new FailClosed(LOST);
    if (stage === 0) return this.w((w) => w.prepareMultisig());
    if (stage === 1) return this.w((w) => w.makeMultisig(peerMessages, this.options.threshold, this.options.password));
    return this.w((w) => w.exchangeMultisigKeys(peerMessages, this.options.password));
  }

  async getKeys(): Promise<VaultKeys> {
    const state = await this.keyState();
    if (!state.started || !state.ready) throw new FailClosed('the wallet is not a finished multisig wallet');
    const address = await this.w((w) => w.getPrimaryAddress());
    const viewPriv = await this.w((w) => w.queryViewKey());
    const decoded = decodeAddress(address);
    if (decoded.network !== this.options.network || decoded.type !== 'standard') throw new FailClosed('vault address has an unexpected network or type');
    if (toHex(viewPubFromPriv(viewPriv)) !== toHex(decoded.viewPub)) throw new FailClosed('view key does not belong to the vault address');
    return { address, spendPub: toHex(decoded.spendPub), viewPriv };
  }

  persist(): Promise<void> {
    return this.w((w) => w.store());
  }

  async getAddress(): Promise<string> {
    return (await this.getKeys()).address;
  }

  async getHeight(): Promise<Heights> {
    await this.w((w) => w.refresh());
    const wallet = await this.w((w) => w.getHeight());
    const info = await this.daemon.getInfo();
    return { wallet, daemon: info.height, synced: wallet === info.height && info.synchronized };
  }

  async listIncomingOutputs(detailFrom?: number): Promise<OutputList> {
    const heights = await this.getHeight();
    const outputs = await this.w((w) => w.incomingTransfers());
    const details = new Map<string, { unlockTime: bigint; type: string; doubleSpendSeen: boolean }>();
    if (detailFrom !== undefined) {
      // The height filter is exclusive at its lower end; two blocks of margin cost nothing.
      for (const t of await this.w((w) => w.getTransfers('in', Math.max(0, detailFrom - 2)))) {
        details.set(`${t.txid}:${t.major}:${t.minor}`, { unlockTime: t.unlockTime, type: t.type, doubleSpendSeen: t.doubleSpendSeen });
      }
    }
    // A block may have arrived between the two calls: the list must belong to the heights returned.
    const after = await this.w((w) => w.getHeight());
    if (after !== heights.wallet) throw new FailClosed('wallet height changed while listing outputs');
    return {
      heights,
      outputs: outputs.map((o) => {
        const d = details.get(`${o.txid}:${o.major}:${o.minor}`);
        return { ...o, unlockTime: d?.unlockTime ?? null, transferType: d?.type ?? null, doubleSpendSeen: d?.doubleSpendSeen ?? null };
      }),
    };
  }

  getBalance(): Promise<Balance> {
    return this.w((w) => w.getBalance());
  }

  exportSyncData(): Promise<string> {
    return this.w((w) => w.exportMultisigInfo());
  }

  async importSyncData(blobs: BySigner): Promise<number> {
    const n = await this.w((w) => w.importMultisigInfo(Object.values(blobs)));
    // Not optional: without it a wallet RPC that is killed before its next store cannot co-sign.
    await this.persist();
    return n;
  }

  async proposeTransfer(destinations: Destination[], feePayers: number[]): Promise<ProposedTransfer> {
    // On a wallet that is not a ready multisig wallet `transfer` would send money on its own.
    const state = await this.keyState();
    if (!state.started || !state.ready || state.threshold < 2) throw new FailClosed('refusing to build a transfer: wallet is not a ready multisig wallet');
    const r = await this.w((w) => w.transfer(destinations, feePayers));
    if (r.txHash !== '' || r.txSet === '') throw new FailClosed('transfer did not answer with an unsigned multisig transaction set');
    if (r.amountsByDest.length !== destinations.length || r.keyImages.length === 0) throw new FailClosed('transfer answered with an unexpected shape');
    return { txSet: r.txSet, fee: r.fee, amountsByDest: r.amountsByDest, keyImages: r.keyImages };
  }

  describeTransfer(txSet: string): Promise<TransferDescription[]> {
    return this.w((w) => w.describeTransfer(txSet));
  }
  /** No commitment round: the builder's signature is already in the set it proposes. */
  async signCommit(_txSet: string): Promise<string> {
    return '';
  }
  async signAbort(_commitment: string): Promise<void> {}
  /** The wallet keeps nothing per proposal. */
  async releaseTransfer(_txSet: string): Promise<boolean> {
    return false;
  }
  async signTransfer(txSet: string, _commitments: BySigner = {}): Promise<SignedTransfer> {
    const signed = await this.w((w) => w.signMultisig(txSet));
    return { txSet: signed.txSet, share: null, txids: signed.txids };
  }
  submitTransfer(txSet: string, _commitments: BySigner = {}, _shares: BySigner = {}): Promise<string[]> {
    return this.w((w) => w.submitMultisig(txSet));
  }

  private async exists(index: number): Promise<boolean> {
    try {
      await this.w((w) => w.getSubaddress(index));
      return true;
    } catch (e) {
      if (e instanceof MoneroRpcError && e.code === ADDRESS_INDEX_OUT_OF_BOUND) return false;
      throw e;
    }
  }

  async ensureSubaddresses(upTo: number): Promise<number> {
    if (!Number.isSafeInteger(upTo) || upTo < 0 || upTo > 0xffff_ffff) throw new FailClosed('subaddress index out of range');
    if (this.highest >= upTo) return this.highest;
    if (await this.exists(upTo)) {
      this.highest = upTo;
      return this.highest;
    }
    // Indices are handed out in order: find the highest one that exists by bisection.
    let lo = this.highest; // exists (index 0 always does)
    let hi = upTo; // does not exist
    while (hi - lo > 1) {
      const mid = lo + Math.floor((hi - lo) / 2);
      if (await this.exists(mid)) lo = mid;
      else hi = mid;
    }
    this.highest = lo;
    while (this.highest < upTo) {
      const count = Math.min(CREATE_CHUNK, upTo - this.highest);
      const created = await this.w((w) => w.createAddresses(count));
      if (created.length !== count || created.some((idx, i) => idx !== this.highest + 1 + i)) {
        throw new FailClosed('create_address did not return the next consecutive indices');
      }
      this.highest += count;
    }
    await this.persist();
    return this.highest;
  }

  rescanTx(txid: string): Promise<void> {
    return this.w((w) => w.scanTx(txid));
  }

  async listPoolIncoming(): Promise<PoolEntry[]> {
    return (await this.w((w) => w.getTransfers('pool'))).map((t) => ({ txid: t.txid, major: t.major, minor: t.minor, amount: t.amount }));
  }

  async listOutgoing(aboveHeight: number): Promise<OutgoingTransfer[]> {
    // The height filter is exclusive at its lower end; ask a little lower and filter here.
    const confirmed = await this.w((w) => w.getTransfers('out', Math.max(0, aboveHeight - 2)));
    const pending = await this.w((w) => w.getTransfers('pending'));
    const byId = new Map<string, OutgoingTransfer>();
    for (const t of confirmed) if (t.height > aboveHeight) byId.set(t.txid, { txid: t.txid, height: t.height, amount: t.amount, fee: t.fee });
    for (const t of pending) if (!byId.has(t.txid)) byId.set(t.txid, { txid: t.txid, height: null, amount: t.amount, fee: t.fee });
    return [...byId.values()];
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
  getTxKey(txid: string, _txSet: string | null = null): Promise<string> {
    return this.w((w) => w.getTxKey(txid));
  }
  checkTxKey(txid: string, txKey: string, address: string): Promise<{ received: bigint; inPool: boolean; confirmations: number }> {
    return this.w((w) => w.checkTxKey(txid, txKey, address));
  }
}
