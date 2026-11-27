// SPDX-License-Identifier: GPL-3.0-or-later
//! `VaultBackend`: everything the signer needs from the Monero side, behind one interface
//! (port of `signer/src/vault/backend.ts`; the comments there describe each call in full).
//!
//! Two backends implement it: `oxide.rs` (the vault daemon of `vault/`, FROSTLASS threshold signatures,
//! 1-of-1 and t-of-n) and `wallet_rpc.rs` (Monero's own wallet multisig through `monero-wallet-rpc`).
//!
//! Numbers: heights, indices and counts are `i64` (JavaScript numbers in the TypeScript signer); Monero
//! amounts are `u64` piconero.

use crate::error::Result;
use crate::rt::FifoLock;
use indexmap::IndexMap;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VaultKeys {
  /// Primary address of the vault (account 0, index 0).
  pub address: String,
  /// Public spend key, 32 bytes hex.
  pub spend_pub: String,
  /// Private view key, 32 bytes hex. Public by design in this system.
  pub view_priv: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Heights {
  pub wallet: i64,
  pub daemon: i64,
  /// Wallet and node are at the same height and the node reports itself synchronised.
  pub synced: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VaultOutput {
  /// One-time output public key: the deposit id.
  pub pubkey: String,
  pub amount: u64,
  pub txid: String,
  pub major: i64,
  /// Subaddress index inside account 0: the route index.
  pub minor: i64,
  pub block_height: i64,
  pub global_index: i64,
  /// Empty until a sync-data exchange has covered the output.
  pub key_image: String,
  /// Only reliable after a sync-data exchange.
  pub spent: bool,
  pub unlocked: bool,
  /// Not spendable: frozen in the wallet, or a repeated one-time key the backend refuses to spend.
  pub frozen: bool,
  /// From the per-transaction view; `None` when details were not requested or no entry was found.
  pub unlock_time: Option<u64>,
  /// "in" for a normal transfer, "block" for a coinbase; `None` as above.
  pub transfer_type: Option<String>,
  pub double_spend_seen: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutputList {
  pub heights: Heights,
  pub outputs: Vec<VaultOutput>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PoolEntry {
  pub txid: String,
  pub major: i64,
  pub minor: i64,
  pub amount: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutgoingTransfer {
  pub txid: String,
  /// Block height, or `None` while the transaction is not in a block.
  pub height: Option<i64>,
  pub amount: u64,
  pub fee: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Balance {
  pub balance: u64,
  pub unlocked: u64,
  /// True when outputs exist that no sync-data exchange has covered: the balance cannot be trusted.
  pub import_needed: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct KeyState {
  /// A key ceremony was started on this signer (or is complete).
  pub started: bool,
  /// The vault key is complete and usable.
  pub ready: bool,
  pub threshold: i64,
  pub total: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Destination {
  pub address: String,
  pub amount: u64,
}

/// Hex strings by signer address (lower case), in insertion order.
pub type BySigner = IndexMap<String, String>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProposedTransfer {
  /// The proposal: opaque hex for the signer, parsed and rebuilt by every backend that is asked to sign it.
  pub tx_set: String,
  pub fee: u64,
  pub amounts_by_dest: Vec<u64>,
  /// Key images of the inputs: they identify the payout before it has a transaction id.
  pub key_images: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Recipient {
  pub address: String,
  pub amount: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Source {
  pub pubkey: String,
  pub amount: u64,
  pub global_index: i64,
}

/// What a proposal does. The field set is the one `verify_transfer` (withdrawals/plan.rs) checks.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransferDescription {
  pub amount_in: u64,
  pub amount_out: u64,
  pub change_address: String,
  pub change_amount: u64,
  pub dummy_outputs: i64,
  pub extra: String,
  pub fee: u64,
  pub payment_id: String,
  pub recipients: Vec<Recipient>,
  pub ring_size: i64,
  pub sources: Vec<Source>,
  pub unlock_time: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignedTransfer {
  /// The transaction set with this signature added. Unchanged for backends with a commitment round.
  pub tx_set: String,
  /// This signer's signature share, for backends with a commitment round; `None` otherwise.
  pub share: Option<String>,
  /// Present only when this signature completed the set.
  pub txids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TxInfo {
  pub txid: String,
  pub in_pool: bool,
  pub block_height: Option<i64>,
  pub block_hash: Option<String>,
  /// The block that contains the transaction counts as 1; 0 in the pool.
  pub confirmations: i64,
  pub key_images: Vec<String>,
  pub extra: String,
  pub fee: u64,
  pub unlock_time: u64,
  pub double_spend_seen: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Opened {
  Opened,
  Created,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TxKeyCheck {
  pub received: u64,
  pub in_pool: bool,
  pub confirmations: i64,
}

pub trait VaultBackend: Send + Sync {
  /// True when signatures need a commitment round (FROST): every signer of an attempt commits
  /// (`sign_commit`) before any of them signs, and each signature is a share.
  fn commit_round(&self) -> bool;

  /// The lock behind `exclusive`: sequences on the vault (scan, exchange, sign) must not interleave.
  fn lock(&self) -> &FifoLock;

  // --- lifecycle and ceremony ---------------------------------------------------------------------
  /// Connects to the key store; with `create` prepares an empty one when none exists.
  fn open(&self, create: bool) -> Result<Opened>;
  fn key_state(&self) -> Result<KeyState>;
  /// One stage of the key ceremony. `peer_messages` are the peers' messages of the stage before, in the
  /// order of the configured peers (empty at stage 0). Returns this signer's message of this stage.
  fn ceremony_step(&self, stage: i64, peer_messages: &[String]) -> Result<String>;
  /// Address and keys of a finished vault.
  fn get_keys(&self) -> Result<VaultKeys>;
  /// Makes everything done so far durable.
  fn persist(&self) -> Result<()>;

  // --- SPEC 5.2 ----------------------------------------------------------------------------------
  fn get_address(&self) -> Result<String>;
  /// Refreshes the vault's view of the chain, then reads its height and the node's.
  fn get_height(&self) -> Result<Heights>;
  /// Refreshes and lists every confirmed output of account 0 in a stable order. Outputs at or above
  /// `detail_from` carry `unlock_time`, `transfer_type` and `double_spend_seen`.
  fn list_incoming_outputs(&self, detail_from: Option<i64>) -> Result<OutputList>;
  fn get_balance(&self) -> Result<Balance>;
  /// This signer's sync data for its peers.
  fn export_sync_data(&self) -> Result<String>;
  /// Imports the sync data of other signers, by signer address; then persists.
  fn import_sync_data(&self, blobs: &BySigner) -> Result<i64>;
  /// Builds a payout; `fee_payers` are indices into `destinations` that share the fee. Nothing is broadcast.
  fn propose_transfer(&self, destinations: &[Destination], fee_payers: &[i64]) -> Result<ProposedTransfer>;
  /// What the proposal would do, as THIS signer's backend builds or parses it.
  fn describe_transfer(&self, tx_set: &str) -> Result<Vec<TransferDescription>>;
  /// This signer's commitment for one signing attempt of `tx_set`. Backends without a commitment round return "".
  fn sign_commit(&self, tx_set: &str) -> Result<String>;
  /// Ends an attempt of this signer without signing ("" and unknown commitments are ignored).
  fn sign_abort(&self, commitment: &str) -> Result<()>;
  /// Operator action after a payout set was released by hand. Returns true when something was lifted.
  fn release_transfer(&self, tx_set: &str) -> Result<bool>;
  /// Adds this signer's signature. With a commitment round, `commitments` holds the commitment of every
  /// signer of the attempt, this signer's own included, and the answer carries a signature share.
  fn sign_transfer(&self, tx_set: &str, commitments: &BySigner) -> Result<SignedTransfer>;
  /// Broadcasts a fully signed set (see backend.ts). `Error::NotBroadcast` when the transaction exists
  /// but the node refused it.
  fn submit_transfer(&self, tx_set: &str, commitments: &BySigner, shares: &BySigner) -> Result<Vec<String>>;

  // --- further operations -----------------------------------------------------------------------
  /// Makes sure subaddresses 1..up_to are watched; returns the highest index known to be covered.
  fn ensure_subaddresses(&self, up_to: i64) -> Result<i64>;
  /// Re-processes one transaction (rescue of a deposit the scan missed).
  fn rescan_tx(&self, txid: &str) -> Result<()>;
  /// Incoming transfers seen in the transaction pool (0 confirmations).
  fn list_pool_incoming(&self) -> Result<Vec<PoolEntry>>;
  /// Outgoing transactions as the vault's books have them: confirmed ones above `above_height`, and,
  /// where the backend sees them, those not yet in a block.
  fn list_outgoing(&self, above_height: i64) -> Result<Vec<OutgoingTransfer>>;
  /// Transactions as the signer's own node sees them; unknown ids are absent.
  fn get_txs(&self, txids: &[String]) -> Result<Vec<TxInfo>>;
  fn block_hash(&self, height: i64) -> Result<String>;
  /// Per key image: 0 unspent, 1 spent in the chain, 2 spent in the pool.
  fn key_images_spent(&self, key_images: &[String]) -> Result<Vec<i64>>;
  /// A proof of what transaction `txid` paid, for signers that did not build it.
  fn get_tx_key(&self, txid: &str, tx_set: Option<&str>) -> Result<String>;
  /// What `txid` paid to `address` according to the proof (0 when the proof does not fit the transaction).
  fn check_tx_key(&self, txid: &str, tx_key: &str, address: &str) -> Result<TxKeyCheck>;
}

/// Runs `f` alone on the vault (`vault.exclusive(fn)` of the TypeScript signer). Not re-entrant.
pub fn exclusive<T>(vault: &dyn VaultBackend, f: impl FnOnce() -> T) -> T {
  vault.lock().run(f)
}

pub fn get_tx(vault: &dyn VaultBackend, txid: &str) -> Result<Option<TxInfo>> {
  Ok(vault.get_txs(&[txid.to_string()])?.into_iter().find(|t| t.txid == txid))
}
