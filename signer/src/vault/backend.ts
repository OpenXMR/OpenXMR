// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * `VaultBackend`: everything the signer needs from the Monero side, behind one interface. Two backends
 * implement it:
 *
 * - `oxide.ts`: the vault daemon of `vault/` (monero-oxide, FROSTLASS threshold signatures; 1-of-1 and
 *   t-of-n). This is the backend the product runs on.
 * - `walletRpc.ts`: Monero's own M-of-N wallet multisig through `monero-wallet-rpc`.
 *
 * The interface is written for threshold signing in general, not for one of the two:
 *
 * - key ceremony: numbered stages; in each stage a signer turns the peers' messages of the stage before
 *   into its own message (`ceremonyStep`), until `keyState().ready`;
 * - sync data: what signers must exchange before the vault's books can be trusted and its outputs
 *   spent (key-image shares; wallet multisig calls it multisig info);
 * - a payout is a PROPOSAL (`txSet`) that every signer checks through `describeTransfer`, which must
 *   answer from what that signer's own backend would sign, never from the proposer's word;
 * - signing: backends with `commitRound` need every signer's commitment (`signCommit`) before any
 *   signature is made, and their signatures are independent shares that the proposer combines in
 *   `submitTransfer`. Backends without it pass one growing transaction set from signer to signer.
 */
export interface VaultKeys {
  /** Primary address of the vault (account 0, index 0). */
  address: string;
  /** Public spend key, 32 bytes hex. */
  spendPub: string;
  /** Private view key, 32 bytes hex. Public by design in this system. */
  viewPriv: string;
}

export interface Heights {
  wallet: number;
  daemon: number;
  /** Wallet and node are at the same height and the node reports itself synchronised. */
  synced: boolean;
}

export interface VaultOutput {
  /** One-time output public key: the deposit id. */
  pubkey: string;
  amount: bigint;
  txid: string;
  major: number;
  /** Subaddress index inside account 0: the route index. */
  minor: number;
  blockHeight: number;
  globalIndex: number;
  /** Empty until a sync-data exchange has covered the output. */
  keyImage: string;
  /** Only reliable after a sync-data exchange. */
  spent: boolean;
  unlocked: boolean;
  /** Not spendable: frozen in the wallet, or a repeated one-time key the backend refuses to spend. */
  frozen: boolean;
  /** From the per-transaction view; null when details were not requested or no entry was found. */
  unlockTime: bigint | null;
  /** "in" for a normal transfer, "block" for a coinbase; null as above. */
  transferType: string | null;
  doubleSpendSeen: boolean | null;
}

export interface OutputList {
  heights: Heights;
  outputs: VaultOutput[];
}

export interface PoolEntry {
  txid: string;
  major: number;
  minor: number;
  amount: bigint;
}

export interface OutgoingTransfer {
  txid: string;
  /** Block height, or null while the transaction is not in a block. */
  height: number | null;
  amount: bigint;
  fee: bigint;
}

export interface Balance {
  balance: bigint;
  unlocked: bigint;
  /** True when outputs exist that no sync-data exchange has covered: the balance cannot be trusted. */
  importNeeded: boolean;
}

export interface KeyState {
  /** A key ceremony was started on this signer (or is complete). */
  started: boolean;
  /** The vault key is complete and usable. */
  ready: boolean;
  threshold: number;
  total: number;
}

export interface Destination {
  address: string;
  amount: bigint;
}

/** Hex strings by signer address (lower case). */
export type BySigner = Record<string, string>;

export interface ProposedTransfer {
  /** The proposal: opaque hex for the signer, parsed and rebuilt by every backend that is asked to sign it. */
  txSet: string;
  fee: bigint;
  amountsByDest: bigint[];
  /** Key images of the inputs: they identify the payout before it has a transaction id. */
  keyImages: string[];
}

/** What a proposal does. The field set is the one `verifyTransfer` (withdrawals/plan.ts) checks. */
export interface TransferDescription {
  amountIn: bigint;
  amountOut: bigint;
  changeAddress: string;
  changeAmount: bigint;
  dummyOutputs: number;
  extra: string;
  fee: bigint;
  paymentId: string;
  recipients: { address: string; amount: bigint }[];
  ringSize: number;
  sources: { pubkey: string; amount: bigint; globalIndex: number }[];
  unlockTime: bigint;
}

export interface SignedTransfer {
  /** The transaction set with this signature added. Unchanged for backends with a commitment round. */
  txSet: string;
  /** This signer's signature share, for backends with a commitment round; null otherwise. */
  share: string | null;
  /** Present only when this signature completed the set. */
  txids: string[];
}

/**
 * The transaction is signed and kept by the backend, but the node did not take it. The caller records
 * the id and submits again later.
 */
export class NotBroadcast extends Error {
  constructor(
    readonly txid: string,
    reason: string,
  ) {
    super(`the signed transaction ${txid} was not accepted by the node: ${reason}`);
    this.name = 'NotBroadcast';
  }
}

export interface TxInfo {
  txid: string;
  inPool: boolean;
  blockHeight: number | null;
  blockHash: string | null;
  /** The block that contains the transaction counts as 1; 0 in the pool. */
  confirmations: number;
  keyImages: string[];
  extra: string;
  fee: bigint;
  unlockTime: bigint;
  doubleSpendSeen: boolean;
}

export interface VaultBackend {
  /**
   * True when signatures need a commitment round: every signer of an attempt commits (`signCommit`)
   * before any of them signs, and each signature is a share bound to all commitments of the attempt.
   */
  readonly commitRound: boolean;

  /** Runs `fn` alone: sequences on the vault (scan, exchange, sign) must not interleave. */
  exclusive<T>(fn: () => Promise<T>): Promise<T>;

  // --- lifecycle and ceremony ---------------------------------------------------------------------
  /** Connects to the key store; with `create` prepares an empty one when none exists. Needed after every restart. */
  open(create: boolean): Promise<'opened' | 'created'>;
  keyState(): Promise<KeyState>;
  /**
   * One stage of the key ceremony. `peerMessages` are the peers' messages of the stage before, in the
   * order of the configured peers (empty at stage 0). Returns this signer's message of this stage.
   * Stages are run in order until `keyState().ready`. A step that cannot continue because an earlier
   * one was lost (a crash, a restart) throws `FailClosed`.
   */
  ceremonyStep(stage: number, peerMessages: string[]): Promise<string>;
  /** Address and keys of a finished vault. */
  getKeys(): Promise<VaultKeys>;
  /** Makes everything done so far durable. */
  persist(): Promise<void>;

  // --- SPEC 5.2 ----------------------------------------------------------------------------------
  getAddress(): Promise<string>;
  /** Refreshes the vault's view of the chain, then reads its height and the node's. */
  getHeight(): Promise<Heights>;
  /**
   * Refreshes and lists every confirmed output of account 0 in a stable order. Outputs at or above
   * `detailFrom` carry `unlockTime`, `transferType` and `doubleSpendSeen`.
   */
  listIncomingOutputs(detailFrom?: number): Promise<OutputList>;
  getBalance(): Promise<Balance>;
  /**
   * This signer's sync data for its peers. On the wallet-RPC backend never call it while a transaction
   * set waits for this signer's signature: it discards older nonces.
   */
  exportSyncData(): Promise<string>;
  /** Imports the sync data of other signers (at least threshold-1 of them), by signer address; then persists. */
  importSyncData(blobs: BySigner): Promise<number>;
  /** Builds a payout; `feePayers` are indices into `destinations` that share the fee. Nothing is broadcast. */
  proposeTransfer(destinations: Destination[], feePayers: number[]): Promise<ProposedTransfer>;
  /**
   * What the proposal would do, as THIS signer's backend builds or parses it. A proposal that spends
   * something this signer cannot spend now is refused here.
   */
  describeTransfer(txSet: string): Promise<TransferDescription[]>;
  /**
   * This signer's commitment for one signing attempt of `txSet`. Its secret part stays in the backend's
   * memory and is used at most once. Backends without a commitment round return ''.
   */
  signCommit(txSet: string): Promise<string>;
  /** Ends an attempt of this signer without signing ('' and unknown commitments are ignored). */
  signAbort(commitment: string): Promise<void>;
  /**
   * Operator action, after a payout set was released by hand: makes the backend forget what it holds
   * for the proposal (the oxide daemon keeps the inputs of a proposal it gave a share for reserved).
   * Returns true when something was lifted.
   */
  releaseTransfer(txSet: string): Promise<boolean>;
  /**
   * Adds this signer's signature. With a commitment round, `commitments` holds the commitment of every
   * signer of the attempt, this signer's own included, and the answer carries a signature share.
   */
  signTransfer(txSet: string, commitments: BySigner): Promise<SignedTransfer>;
  /**
   * Broadcasts a fully signed set. With a commitment round the proposer passes the attempt's commitments
   * and the other signers' shares: the backend adds its own share, completes and verifies the transaction,
   * keeps it, and broadcasts. With empty `commitments` a transaction completed earlier for `txSet` is
   * broadcast again. Throws `NotBroadcast` when the transaction exists but the node refused it.
   */
  submitTransfer(txSet: string, commitments: BySigner, shares: BySigner): Promise<string[]>;

  // --- further operations -----------------------------------------------------------------------
  /** Makes sure subaddresses 1..upTo are watched; returns the highest index known to be covered. */
  ensureSubaddresses(upTo: number): Promise<number>;
  /** Re-processes one transaction (rescue of a deposit the scan missed). Needs a sync-data exchange afterwards. */
  rescanTx(txid: string): Promise<void>;
  /** Incoming transfers seen in the transaction pool (0 confirmations). May be empty on backends that only read blocks. */
  listPoolIncoming(): Promise<PoolEntry[]>;
  /**
   * Outgoing transactions as the vault's books have them: confirmed ones above `aboveHeight`, and, where
   * the backend sees them, those not yet in a block. `amount + fee` is what left the vault (payments to
   * the vault's own addresses and change are not part of it).
   */
  listOutgoing(aboveHeight: number): Promise<OutgoingTransfer[]>;
  /** Transactions as the signer's own node sees them; unknown ids are absent. */
  getTxs(txids: string[]): Promise<TxInfo[]>;
  blockHash(height: number): Promise<string>;
  /** Per key image: 0 unspent, 1 spent in the chain, 2 spent in the pool. */
  keyImagesSpent(keyImages: string[]): Promise<number[]>;
  /**
   * A proof of what transaction `txid` paid, for signers that did not build it: the transaction key on
   * the wallet-RPC backend, the proposal itself on the oxide backend (`txSet` is the proposal as this
   * signer recorded it).
   */
  getTxKey(txid: string, txSet: string | null): Promise<string>;
  /** What `txid` paid to `address` according to the proof (0 when the proof does not fit the transaction). */
  checkTxKey(txid: string, txKey: string, address: string): Promise<{ received: bigint; inPool: boolean; confirmations: number }>;
}

export async function getTx(vault: VaultBackend, txid: string): Promise<TxInfo | null> {
  return (await vault.getTxs([txid])).find((t) => t.txid === txid) ?? null;
}
