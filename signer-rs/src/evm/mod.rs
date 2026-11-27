// SPDX-License-Identifier: GPL-3.0-or-later
//! The EVM side. This file holds the port the rest of the daemon depends on (`Evm`, from
//! `signer/src/evm/bridge.ts`) and the bridge message types (from `eip712.ts`). `eip712.rs` hashes and
//! signs the messages, `abi.rs` encodes calls, `client.rs` is the JSON-RPC implementation of `Evm`.
//!
//! Types: `uint256` values are `U256`; `uint64` values that the TypeScript signer held as `bigint`
//! (epoch, block numbers, deadlines, pause count) are `u64`; JavaScript numbers are `i64`. Addresses,
//! hashes and signatures are `0x` hex strings; addresses are in EIP-55 checksum form unless noted.

pub mod abi;
pub mod client;
pub mod eip712;

use crate::error::Result;
use crate::u256::U256;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
  pub supply_cap: U256,
  pub mint_window_cap: U256,
  pub mint_window: u64,
  pub instant_mint_max: U256,
  pub large_mint_delay: u64,
  pub min_deposit: U256,
  pub min_withdrawal: U256,
}

/// The fields every admin message ends with.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Admin {
  pub nonce: U256,
  /// Last second the message may be submitted.
  pub deadline: u64,
  pub epoch: u64,
}

/// The EIP-712 messages of XmrBridge v2. `bytes32` fields are `0x` + 64 hex.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BridgeMessage {
  Mint {
    out_pub_key: String,
    txid: String,
    route_index: u32,
    recipient: String,
    amount: U256,
    attempt: u32,
    epoch: u64,
  },
  WithdrawalsPaid {
    requests_hash: String,
    xmr_txid: String,
    epoch: u64,
  },
  Refund {
    id: U256,
    request_hash: String,
    epoch: u64,
  },
  RotateSigners {
    signers_hash: String,
    threshold: u8,
    admin: Admin,
  },
  RecoveryRotation {
    signers_hash: String,
    threshold: u8,
    admin: Admin,
  },
  SetVaultKeys {
    spend_pub: String,
    view_priv: String,
    admin: Admin,
  },
  SetLimits {
    limits_hash: String,
    admin: Admin,
  },
  Unpause {
    pause_count: u64,
    admin: Admin,
  },
  CancelRecovery {
    id: U256,
    admin: Admin,
  },
}

impl BridgeMessage {
  /// The EIP-712 primary type.
  pub fn primary_type(&self) -> &'static str {
    match self {
      BridgeMessage::Mint { .. } => "Mint",
      BridgeMessage::WithdrawalsPaid { .. } => "WithdrawalsPaid",
      BridgeMessage::Refund { .. } => "Refund",
      BridgeMessage::RotateSigners { .. } => "RotateSigners",
      BridgeMessage::RecoveryRotation { .. } => "RecoveryRotation",
      BridgeMessage::SetVaultKeys { .. } => "SetVaultKeys",
      BridgeMessage::SetLimits { .. } => "SetLimits",
      BridgeMessage::Unpause { .. } => "Unpause",
      BridgeMessage::CancelRecovery { .. } => "CancelRecovery",
    }
  }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BridgeDomain {
  pub chain_id: u64,
  pub verifying_contract: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChainState {
  pub block: u64,
  /// Timestamp of that block, seconds.
  pub block_time: i64,
  pub epoch: u64,
  pub signers: Vec<String>,
  pub threshold: i64,
  pub paused: bool,
  pub next_route_index: i64,
  pub admin_nonce: U256,
  pub limits: Limits,
  pub total_supply: U256,
  pub pending_withdrawals: U256,
  pub queued: U256,
  /// Number of the current or last pause; part of the Unpause message.
  pub pause_count: u64,
  /// Timestamp of the last unpause; queued mints wait largeMintDelay from it.
  pub last_unpaused_at: i64,
  /// Ids below this have been used for admin actions (ids start at 1).
  pub next_admin_action_id: U256,
  /// Id of the pending recovery rotation of this epoch, 0 when there is none.
  pub pending_recovery_id: U256,
  /// Local wall clock (ms) when the snapshot was taken.
  pub fetched_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WithdrawalStatus {
  None,
  Pending,
  Paid,
  Refunded,
}

impl WithdrawalStatus {
  pub fn as_str(self) -> &'static str {
    match self {
      WithdrawalStatus::None => "none",
      WithdrawalStatus::Pending => "pending",
      WithdrawalStatus::Paid => "paid",
      WithdrawalStatus::Refunded => "refunded",
    }
  }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChainWithdrawal {
  pub requester: String,
  pub amount: U256,
  /// Timestamp of the block of the request; part of the request hash.
  pub requested_at: u64,
  /// The request hash as the bridge stores it (withdrawalRequestHash).
  pub request_hash: String,
  pub status: WithdrawalStatus,
  pub xmr_txid: String,
  pub xmr_address: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WithdrawalRequestedEvent {
  pub id: U256,
  pub requester: String,
  pub amount: U256,
  pub xmr_address: String,
  pub block_number: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MintQueuedEvent {
  pub out_pub_key: String,
  pub route_index: i64,
  pub amount: U256,
  pub txid: String,
  pub executable_at: u64,
  pub block_number: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DepositChainState {
  None,
  Queued,
  Minted,
}

impl DepositChainState {
  pub fn as_str(self) -> &'static str {
    match self {
      DepositChainState::None => "none",
      DepositChainState::Queued => "queued",
      DepositChainState::Minted => "minted",
    }
  }
}

pub const ADMIN_KINDS: [&str; 6] = [
  "none",
  "rotate-signers",
  "set-vault-keys",
  "set-limits",
  "unpause",
  "recovery-rotation",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdminAction {
  pub id: U256,
  /// One of `ADMIN_KINDS`. "none": nothing pending under this id (never used, executed or cancelled).
  pub kind: String,
  pub executable_at: i64,
  pub epoch: u64,
  pub pause_count: u64,
  pub threshold: i64,
  pub signers: Vec<String>,
  pub spend_pub: String,
  pub view_priv: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BridgeStatic {
  /// Seconds a proposed admin action waits (immutable).
  pub admin_delay: i64,
  pub recovery_delay: i64,
  pub monero_network: i64,
  pub vault_spend_pub: String,
  pub vault_view_priv: String,
  pub oxmr: String,
}

/// An argument of a contract call (`abi.rs` encodes it).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AbiValue {
  /// Any `uintN`.
  Uint(U256),
  Address(String),
  /// `0x` + 64 hex.
  Bytes32(String),
  Bool(bool),
  /// Dynamic `bytes`.
  Bytes(Vec<u8>),
  String(String),
  /// A dynamic array `T[]`.
  Array(Vec<AbiValue>),
  /// A struct of static members.
  Tuple(Vec<AbiValue>),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Proposed {
  pub tx_hash: String,
  pub id: U256,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RouteRegistered {
  pub tx_hash: String,
  pub index: i64,
}

/// Everything the daemon asks of the EVM chain (see `bridge.ts` for each call).
pub trait Evm: Send + Sync {
  /// Address of this signer's key.
  fn address(&self) -> String;
  fn bridge(&self) -> String;
  fn chain_id(&self) -> u64;
  /// Checks chain id and that a bridge lives at the address; reads the immutable configuration.
  fn init(&self) -> Result<BridgeStatic>;
  fn state(&self) -> Result<ChainState>;
  /// Recipient of a route at a given block, or `None` when the route does not exist there.
  fn route_recipient(&self, index: i64, at_block: Option<u64>) -> Result<Option<String>>;
  fn deposit_state(&self, out_pub_key: &str) -> Result<DepositChainState>;
  /// Attempt number of a deposit: 0, plus 1 per veto. Part of the Mint message.
  fn mint_attempt(&self, out_pub_key: &str) -> Result<i64>;
  /// Epoch in which the mint of a deposit was queued (only meaningful while its state is queued).
  fn queued_mint_epoch(&self, out_pub_key: &str) -> Result<u64>;
  fn admin_action(&self, id: &U256) -> Result<AdminAction>;
  fn withdrawal(&self, id: &U256, at_block: Option<u64>) -> Result<ChainWithdrawal>;
  fn withdrawal_requests(&self, from_block: u64, to_block: u64) -> Result<Vec<WithdrawalRequestedEvent>>;
  fn mint_queued_events(&self, from_block: u64, to_block: u64) -> Result<Vec<MintQueuedEvent>>;
  /// EIP-712 digest of a bridge message, `0x` + 64 hex.
  fn digest(&self, m: &BridgeMessage) -> String;
  fn sign(&self, m: &BridgeMessage) -> Result<String>;
  fn recover(&self, m: &BridgeMessage, signature: &str) -> Result<String>;
  fn mint(&self, out_pub_key: &str, txid: &str, route_index: i64, amount: &U256, sigs: &[String]) -> Result<String>;
  fn execute_queued_mint(&self, out_pub_key: &str) -> Result<String>;
  fn mark_withdrawals_paid(&self, ids: &[U256], xmr_txid: &str, sigs: &[String]) -> Result<String>;
  fn refund_withdrawal(&self, id: &U256, sigs: &[String]) -> Result<String>;
  fn cancel_queued_mint(&self, out_pub_key: &str) -> Result<String>;
  fn pause(&self) -> Result<String>;
  fn propose_unpause(&self, deadline: u64, sigs: &[String]) -> Result<Proposed>;
  /// Submits one of the bridge's admin proposals (`proposeSetVaultKeys`, `proposeRotateSigners`,
  /// `proposeRecoveryRotation`, `proposeUnpause`) with its arguments, deadline and signatures.
  fn propose_admin(&self, function: &str, args: &[AbiValue]) -> Result<Proposed>;
  fn execute_admin(&self, id: &U256) -> Result<String>;
  fn cancel_admin(&self, id: &U256) -> Result<String>;
  fn cancel_recovery(&self, id: &U256, deadline: u64, sigs: &[String]) -> Result<String>;
  fn drop_stale_queued_mint(&self, out_pub_key: &str) -> Result<String>;
  fn register_route(&self, recipient: &str) -> Result<RouteRegistered>;
}

/// A collected signature with its signer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignerSignature {
  pub signer: String,
  pub signature: String,
}

/// Collected signatures in the order the bridge wants: ascending by signer address.
pub fn sort_signatures(entries: &[SignerSignature]) -> Vec<String> {
  let mut sorted: Vec<&SignerSignature> = entries.iter().collect();
  sorted.sort_by(|a, b| crate::eth::address_cmp(&a.signer, &b.signer));
  sorted.into_iter().map(|e| e.signature.clone()).collect()
}
