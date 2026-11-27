// SPDX-License-Identifier: GPL-3.0-or-later
//! Durable local state on SQLite (`rusqlite`, bundled SQLite). One file per signer. A port of
//! `signer/src/store/store.ts`: the same schema, the same migrations (the SQL text is the same byte for
//! byte), the same PRAGMAs and the same statements, so a file written by the TypeScript signer opens here
//! and the other way round.
//!
//! Rules the schema itself enforces:
//! - one live deposit per Monero output key (`deposits_live_key`), any further output with the same key
//!   is stored as a duplicate and can never be attested;
//! - one stored signature per (output key, epoch, attempt) and per (withdrawal id, epoch);
//! - a withdrawal id is bound to at most one payout set (`payout_bindings` primary key): this is the
//!   "never pay twice" record, written before a signature leaves the process;
//! - a Monero transaction id is attested as "paid" for one list of withdrawal ids only;
//! - the conservation ledger (`ledger`) is append-only: triggers refuse every UPDATE and DELETE.
//!
//! Amounts are stored as decimal text (unsigned 64-bit and 256-bit values do not fit SQLite integers).
//! Epochs are stored as SQLite INTEGER, as `node:sqlite` binds a `bigint`: an epoch above the signed
//! 64-bit range is refused with the text `node:sqlite` gives.
//!
//! Threads. `Store` is `Send + Sync`. The connection sits behind a `Mutex` that is taken for one statement
//! at a time. In front of it is a gate that one thread can enter many times: every statement enters it,
//! and `tx` holds it from `BEGIN IMMEDIATE` to `COMMIT` / `ROLLBACK`. So the methods called inside a
//! `tx` closure never wait for themselves, a `tx` inside a `tx` joins the open transaction (as the depth
//! counter of store.ts), and a second thread that calls the store while a transaction is open waits until
//! it is closed and can never write into it. No store method waits for anything outside the process, and
//! a `tx` closure must not either (never `rt::blocking` inside it).

use crate::error::{Error, Result};
use crate::peer::NonceStore;
use crate::rt::Clock;
use crate::u256::U256;
use crate::util::{self, MAX_SAFE_INTEGER};
use indexmap::IndexMap;
use rusqlite::types::Value as SqlValue;
use rusqlite::Connection;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Condvar, Mutex, MutexGuard, PoisonError};
use std::thread::ThreadId;

macro_rules! text_enum {
  ($(#[$meta:meta])* $name:ident { $($variant:ident => $text:literal),+ $(,)? }) => {
    $(#[$meta])*
    #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
    pub enum $name { $($variant),+ }
    impl $name {
      /// The text of the TypeScript signer (stored in the database, written to logs and JSON).
      pub fn as_str(&self) -> &'static str {
        match self { $($name::$variant => $text),+ }
      }
      pub fn parse(text: &str) -> Option<$name> {
        match text { $($text => Some($name::$variant),)+ _ => None }
      }
    }
    impl std::fmt::Display for $name {
      fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
      }
    }
  };
}

text_enum!(DepositState { Confirming => "confirming", Attested => "attested", Minted => "minted", Rejected => "rejected" });
text_enum!(
  /// `decision` of a withdrawal.
  Decision { Pay => "pay", Refund => "refund" }
);
text_enum!(
  /// `chainStatus` of a withdrawal.
  ChainStatus { Pending => "pending", Paid => "paid", Refunded => "refunded" }
);
text_enum!(SetState {
  Signing => "signing", Signed => "signed", Confirmed => "confirmed", Paid => "paid", Conflicted => "conflicted",
  Released => "released", Failed => "failed",
});
text_enum!(
  /// `role` of this signer in a payout set.
  SetRole { Leader => "leader", Cosigner => "cosigner", Observer => "observer" }
);
text_enum!(
  /// What a withdrawal id is committed to (`lockWithdrawal`).
  LockKind { Payout => "payout", Refund => "refund" }
);
text_enum!(QueuedMintState { Open => "open", Approved => "approved", Vetoed => "vetoed", Executed => "executed", Cancelled => "cancelled" });
text_enum!(
  /// The conservation ledger: this signer's own record of XMR it verified entering the vault and of XMR it
  /// signed out of it (README.md, "Conservation ledger"). Entries are only ever added.
  ///
  /// ```text
  ///   in   deposit        a deposit this signer attested, at the amount it saw       ref: output key
  ///        funding        a transfer to the vault's primary address the operator had this signer verify
  ///                       (the sweep that opened this vault, a top-up of fees)        ref: txid:output key
  ///        deposit-void   takes a `deposit` back: the output left this signer's chain (reorganisation)
  ///   out  payout         a payout set this signer signs: what leaves the vault, fee included   ref: set id
  ///        payout-void    takes a `payout` back: no signature of this signer left the process, or the
  ///                       operator released the set because it can never be mined
  ///        observed       a payout signed by other signers that this signer verified on its own node
  ///        rebuilt-out    everything that had left the vault when a new store was rebuilt from the chain
  ///        sweep          a recovery sweep of the whole vault (never capped: it closes the vault)
  /// ```
  LedgerKind {
    Deposit => "deposit", DepositVoid => "deposit-void", Funding => "funding", Payout => "payout",
    PayoutVoid => "payout-void", Observed => "observed", RebuiltOut => "rebuilt-out", Sweep => "sweep",
  }
);

/// States in which the set's withdrawals count as possibly paid.
pub const LIVE_SET_STATES: [SetState; 5] = [
  SetState::Signing,
  SetState::Signed,
  SetState::Confirmed,
  SetState::Paid,
  SetState::Conflicted,
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DepositRow {
  pub id: i64,
  pub out_pubkey: String,
  pub txid: String,
  pub global_index: i64,
  pub major: i64,
  pub minor: i64,
  pub amount: u64,
  pub block_height: i64,
  pub block_hash: String,
  pub unlock_time: u64,
  pub state: DepositState,
  pub reason: Option<String>,
  pub note: Option<String>,
  /// Recipient of the route, fixed when the deposit is attested; part of the Mint message.
  pub recipient: Option<String>,
  pub duplicate: bool,
  /// Confirmations this signer requires for the deposit (its lane), as last computed; `None` before the first decision.
  pub required_confirmations: Option<i64>,
  /// The largest window sum around the deposit's block that decided the lane.
  pub window_amount: Option<u64>,
  pub first_seen: i64,
  pub updated: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewDeposit {
  pub out_pubkey: String,
  pub txid: String,
  pub global_index: i64,
  pub major: i64,
  pub minor: i64,
  pub amount: u64,
  pub block_height: i64,
  pub block_hash: String,
  pub unlock_time: u64,
  pub state: DepositState,
  pub reason: Option<String>,
  pub duplicate: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WithdrawalRow {
  pub id: U256,
  pub requester: String,
  pub amount: U256,
  pub xmr_address: String,
  pub block_number: u64,
  /// Timestamp of the block of the request (part of the request hash).
  pub requested_at: u64,
  pub decision: Decision,
  pub reason: Option<String>,
  pub chain_status: ChainStatus,
  pub xmr_txid: Option<String>,
}

/// A withdrawal as `insert_withdrawal` takes it (`Omit<WithdrawalRow, 'chainStatus' | 'xmrTxid'>`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewWithdrawal {
  pub id: U256,
  pub requester: String,
  pub amount: U256,
  pub xmr_address: String,
  pub block_number: u64,
  pub requested_at: u64,
  pub decision: Decision,
  pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlanItem {
  pub id: String,
  pub address: String,
  pub amount: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct SetPlan {
  pub withdrawals: Vec<PlanItem>,
  pub self_payments: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SetInput {
  pub pubkey: String,
  pub key_image: String,
}

impl SetPlan {
  pub fn to_value(&self) -> Value {
    let withdrawals: Vec<Value> = self
      .withdrawals
      .iter()
      .map(|w| json!({ "id": w.id, "address": w.address, "amount": w.amount }))
      .collect();
    json!({ "withdrawals": withdrawals, "selfPayments": self.self_payments })
  }
  /// The text of the `plan` column: `{"withdrawals":[{"id":..,"address":..,"amount":..}],"selfPayments":[..]}`.
  pub fn to_json(&self) -> String {
    util::to_json(&self.to_value())
  }
  pub fn from_value(v: &Value) -> Result<SetPlan> {
    let o = util::as_object(v, "plan")?;
    let mut withdrawals = Vec::new();
    for item in util::as_array(util::field(o, "withdrawals"), "plan.withdrawals")? {
      let w = util::as_object(item, "plan.withdrawals[]")?;
      withdrawals.push(PlanItem {
        id: util::as_string(util::field(w, "id"), "plan.withdrawals[].id")?.to_string(),
        address: util::as_string(util::field(w, "address"), "plan.withdrawals[].address")?.to_string(),
        amount: util::as_string(util::field(w, "amount"), "plan.withdrawals[].amount")?.to_string(),
      });
    }
    let mut self_payments = Vec::new();
    for item in util::as_array(util::field(o, "selfPayments"), "plan.selfPayments")? {
      self_payments.push(util::as_string(item, "plan.selfPayments[]")?.to_string());
    }
    Ok(SetPlan {
      withdrawals,
      self_payments,
    })
  }
  pub fn from_json(text: &str) -> Result<SetPlan> {
    SetPlan::from_value(&util::parse_json(text)?)
  }
}

impl SetInput {
  pub fn to_value(&self) -> Value {
    json!({ "pubkey": self.pubkey, "keyImage": self.key_image })
  }
  pub fn from_value(v: &Value) -> Result<SetInput> {
    let o = util::as_object(v, "inputs[]")?;
    Ok(SetInput {
      pubkey: util::as_string(util::field(o, "pubkey"), "inputs[].pubkey")?.to_string(),
      key_image: util::as_string(util::field(o, "keyImage"), "inputs[].keyImage")?.to_string(),
    })
  }
  /// The text of the `inputs` column: `[{"pubkey":..,"keyImage":..}]`.
  pub fn to_json(list: &[SetInput]) -> String {
    util::to_json(&Value::Array(list.iter().map(SetInput::to_value).collect()))
  }
  pub fn from_json(text: &str) -> Result<Vec<SetInput>> {
    let v = util::parse_json(text)?;
    util::as_array(&v, "inputs")?.iter().map(SetInput::from_value).collect()
  }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PayoutSet {
  pub set_id: String,
  pub role: SetRole,
  pub leader: String,
  pub slot: i64,
  pub state: SetState,
  pub plan: SetPlan,
  pub inputs: Vec<SetInput>,
  pub extra: String,
  pub fee: u64,
  pub txset: Option<String>,
  pub complete: bool,
  pub txid: Option<String>,
  /// The txid came out of this signer's own `sign_multisig` or `submit_multisig`.
  pub txid_own: bool,
  pub tx_key: Option<String>,
  pub conflict_txid: Option<String>,
  pub note: Option<String>,
  pub created: i64,
  pub updated: i64,
}

/// A payout set as `record_set` takes it (`Omit<PayoutSet, 'created' | 'updated'>`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewPayoutSet {
  pub set_id: String,
  pub role: SetRole,
  pub leader: String,
  pub slot: i64,
  pub state: SetState,
  pub plan: SetPlan,
  pub inputs: Vec<SetInput>,
  pub extra: String,
  pub fee: u64,
  pub txset: Option<String>,
  pub complete: bool,
  pub txid: Option<String>,
  pub txid_own: bool,
  pub tx_key: Option<String>,
  pub conflict_txid: Option<String>,
  pub note: Option<String>,
}

/// What `update_set` changes. `None`: the field stays; `Some(None)`: the column becomes NULL.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct SetPatch {
  pub state: Option<SetState>,
  pub txset: Option<Option<String>>,
  pub complete: Option<bool>,
  pub txid: Option<Option<String>>,
  pub txid_own: Option<bool>,
  pub tx_key: Option<Option<String>>,
  pub conflict_txid: Option<Option<String>>,
  pub note: Option<Option<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QueuedMintRow {
  pub out_pubkey: String,
  pub route: i64,
  pub amount: U256,
  pub txid: String,
  pub executable_at: i64,
  pub state: QueuedMintState,
  pub rescan_tried: bool,
  pub note: Option<String>,
}

/// A queued mint as `insert_queued_mint` takes it (`Omit<QueuedMintRow, 'state' | 'rescanTried' | 'note'>`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewQueuedMint {
  pub out_pubkey: String,
  pub route: i64,
  pub amount: U256,
  pub txid: String,
  pub executable_at: i64,
}

/// What `update_queued_mint` changes. `None`: the field stays; `note: Some(None)`: the note is removed.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct QueuedMintPatch {
  pub state: Option<QueuedMintState>,
  pub rescan_tried: Option<bool>,
  pub note: Option<Option<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LedgerEntry {
  pub seq: i64,
  pub kind: LedgerKind,
  pub r#ref: String,
  pub amount: u128,
  pub note: Option<String>,
  pub created: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LedgerTotals {
  /// XMR this signer verified entering the vault.
  pub verified_in: u128,
  /// XMR this signer signed out (or verified leaving).
  pub signed_out: u128,
}

/// One row of `meta_with_prefix`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MetaEntry {
  pub key: String,
  pub value: String,
}

/// The newest stored Mint signature of a deposit (`latest_attestation`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LatestAttestation {
  pub epoch: u64,
  pub attempt: i64,
  pub signature: String,
}

/// A remembered route (`route`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RouteRow {
  pub recipient: String,
  pub first_seen_height: i64,
}

/// An outgoing vault transaction of the solvency audit; `left` is what left the vault with it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutgoingTx {
  pub txid: String,
  pub height: i64,
  pub left: u64,
}

/// Where a vault output was spent (`spends`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpendRow {
  pub txid: String,
  pub block_height: Option<i64>,
}

fn ledger_in(kind: Option<LedgerKind>) -> i128 {
  match kind {
    Some(LedgerKind::Deposit | LedgerKind::Funding) => 1,
    Some(LedgerKind::DepositVoid) => -1,
    _ => 0,
  }
}
fn ledger_out(kind: Option<LedgerKind>) -> i128 {
  match kind {
    Some(LedgerKind::Payout | LedgerKind::Observed | LedgerKind::RebuiltOut | LedgerKind::Sweep) => 1,
    Some(LedgerKind::PayoutVoid) => -1,
    _ => 0,
  }
}

const MIGRATIONS: [&str; 4] = [
  "
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
  CREATE TABLE ceremony (stage INTEGER PRIMARY KEY, info TEXT NOT NULL) STRICT;
  CREATE TABLE peer_nonces (sender TEXT NOT NULL, nonce TEXT NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY (sender, nonce)) STRICT;
  CREATE TABLE deposits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    out_pubkey TEXT NOT NULL, txid TEXT NOT NULL, global_index INTEGER NOT NULL,
    major INTEGER NOT NULL, minor INTEGER NOT NULL, amount TEXT NOT NULL,
    block_height INTEGER NOT NULL, block_hash TEXT NOT NULL, unlock_time TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('confirming','attested','minted','rejected')),
    reason TEXT, note TEXT, duplicate INTEGER NOT NULL DEFAULT 0 CHECK (duplicate IN (0,1)),
    first_seen INTEGER NOT NULL, updated INTEGER NOT NULL,
    UNIQUE (out_pubkey, txid, global_index),
    CHECK (duplicate = 0 OR state = 'rejected')
  ) STRICT;
  CREATE UNIQUE INDEX deposits_live_key ON deposits(out_pubkey) WHERE duplicate = 0;
  CREATE INDEX deposits_route ON deposits(minor);
  CREATE INDEX deposits_state ON deposits(state);
  CREATE TABLE attestations (
    out_pubkey TEXT NOT NULL, epoch INTEGER NOT NULL, signature TEXT NOT NULL, created INTEGER NOT NULL,
    PRIMARY KEY (out_pubkey, epoch)
  ) STRICT;
  CREATE TABLE withdrawals (
    id TEXT PRIMARY KEY, requester TEXT NOT NULL, amount TEXT NOT NULL, xmr_address TEXT NOT NULL,
    block_number TEXT NOT NULL,
    decision TEXT NOT NULL CHECK (decision IN ('pay','refund')), reason TEXT,
    chain_status TEXT NOT NULL DEFAULT 'pending' CHECK (chain_status IN ('pending','paid','refunded')),
    xmr_txid TEXT, created INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE refund_sigs (
    id TEXT NOT NULL, epoch INTEGER NOT NULL, signature TEXT NOT NULL, PRIMARY KEY (id, epoch)
  ) STRICT;
  CREATE TABLE payout_sets (
    set_id TEXT PRIMARY KEY,
    role TEXT NOT NULL CHECK (role IN ('leader','cosigner','observer')),
    leader TEXT NOT NULL, slot INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('signing','signed','confirmed','paid','conflicted','released','failed')),
    plan TEXT NOT NULL, inputs TEXT NOT NULL, extra TEXT NOT NULL, fee TEXT NOT NULL,
    txset TEXT, complete INTEGER NOT NULL DEFAULT 0,
    txid TEXT, txid_own INTEGER NOT NULL DEFAULT 0, tx_key TEXT, conflict_txid TEXT, note TEXT,
    created INTEGER NOT NULL, updated INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX payout_sets_state ON payout_sets(state);
  CREATE INDEX payout_sets_txid ON payout_sets(txid);
  CREATE TABLE payout_bindings (
    withdrawal_id TEXT PRIMARY KEY, set_id TEXT NOT NULL REFERENCES payout_sets(set_id)
  ) STRICT;
  CREATE TABLE paid_txids (txid TEXT PRIMARY KEY, ids_hash TEXT NOT NULL) STRICT;
  CREATE TABLE queued_mints (
    out_pubkey TEXT PRIMARY KEY, route INTEGER NOT NULL, amount TEXT NOT NULL, txid TEXT NOT NULL,
    executable_at INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('open','approved','vetoed','executed','cancelled')),
    rescan_tried INTEGER NOT NULL DEFAULT 0, note TEXT
  ) STRICT;
  CREATE TABLE spends (key_image TEXT PRIMARY KEY, txid TEXT NOT NULL, block_height INTEGER) STRICT;
  CREATE INDEX withdrawals_xmr_txid ON withdrawals(xmr_txid);
  CREATE TABLE vault_outgoing (
    txid TEXT PRIMARY KEY, height INTEGER NOT NULL, left_vault TEXT NOT NULL, settled INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  ",
  // 2: bridge v2. Mint signatures carry an attempt number (v1 signatures are void and dropped); requests
  // carry their timestamp; routes are remembered with the Monero height at which they were first seen;
  // a withdrawal id is locked to either a payout or a refund.
  "
  ALTER TABLE deposits ADD COLUMN recipient TEXT;
  ALTER TABLE withdrawals ADD COLUMN requested_at TEXT;
  DROP TABLE attestations;
  CREATE TABLE attestations (
    out_pubkey TEXT NOT NULL, epoch INTEGER NOT NULL, attempt INTEGER NOT NULL, signature TEXT NOT NULL, created INTEGER NOT NULL,
    PRIMARY KEY (out_pubkey, epoch, attempt)
  ) STRICT;
  CREATE TABLE routes (idx INTEGER PRIMARY KEY, recipient TEXT NOT NULL, first_seen_height INTEGER NOT NULL) STRICT;
  CREATE TABLE withdrawal_locks (id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('payout','refund'))) STRICT;
  ",
  // 3: confirmation lanes. The lane of a deposit as this signer last computed it (shown by the public API).
  "
  ALTER TABLE deposits ADD COLUMN required_conf INTEGER;
  ALTER TABLE deposits ADD COLUMN window_amount TEXT;
  ",
  // 4: the conservation ledger. Append-only by trigger. Existing records are carried over once (backfill_ledger).
  "
  CREATE TABLE ledger (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL CHECK (kind IN ('deposit','deposit-void','funding','payout','payout-void','observed','rebuilt-out','sweep')),
    ref TEXT NOT NULL, amount TEXT NOT NULL, note TEXT, created INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX ledger_ref ON ledger(ref, kind);
  CREATE TRIGGER ledger_no_update BEFORE UPDATE ON ledger BEGIN SELECT RAISE(ABORT, 'the conservation ledger is append-only'); END;
  CREATE TRIGGER ledger_no_delete BEFORE DELETE ON ledger BEGIN SELECT RAISE(ABORT, 'the conservation ledger is append-only'); END;
  ",
];
const LEDGER_MIGRATION: usize = 4;

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
  m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The message `node:sqlite` put into the thrown error is the message of SQLite itself.
fn sql_err(e: rusqlite::Error) -> Error {
  match e {
    rusqlite::Error::SqliteFailure(_, Some(message)) => Error::Other(message),
    other => Error::Other(other.to_string()),
  }
}

// --- the gate: one thread at a time, and that thread as often as it likes ----------------------------
struct Gate {
  state: Mutex<GateState>,
  free: Condvar,
}
struct GateState {
  owner: Option<ThreadId>,
  holds: u32,
}
struct GateGuard<'a>(&'a Gate);

impl Gate {
  fn new() -> Gate {
    Gate {
      state: Mutex::new(GateState { owner: None, holds: 0 }),
      free: Condvar::new(),
    }
  }
  fn enter(&self) -> GateGuard<'_> {
    let me = std::thread::current().id();
    let mut s = lock(&self.state);
    while s.owner.is_some_and(|owner| owner != me) {
      s = self.free.wait(s).unwrap_or_else(PoisonError::into_inner);
    }
    s.owner = Some(me);
    s.holds = s.holds.saturating_add(1);
    GateGuard(self)
  }
}
impl Drop for GateGuard<'_> {
  fn drop(&mut self) {
    let mut s = lock(&self.0.state);
    s.holds = s.holds.saturating_sub(1);
    if s.holds == 0 {
      s.owner = None;
      drop(s);
      self.0.free.notify_one();
    }
  }
}

// --- statement parameters and rows -------------------------------------------------------------------
fn t(v: &str) -> SqlValue {
  SqlValue::Text(v.to_string())
}
fn n(v: i64) -> SqlValue {
  SqlValue::Integer(v)
}
fn flag(v: bool) -> SqlValue {
  SqlValue::Integer(i64::from(v))
}
fn ot(v: Option<&str>) -> SqlValue {
  v.map_or(SqlValue::Null, t)
}
fn on(v: Option<i64>) -> SqlValue {
  v.map_or(SqlValue::Null, n)
}
/// An epoch as `node:sqlite` binds a `bigint`: a signed 64-bit INTEGER, refused when it does not fit.
fn epoch_param(epoch: u64) -> Result<SqlValue> {
  i64::try_from(epoch)
    .map(SqlValue::Integer)
    .map_err(|_| Error::other("BigInt value is too large to bind."))
}
/// `text.length` of JavaScript (UTF-16 code units), as the TypeScript signer bound it to `substr`.
fn js_length(text: &str) -> i64 {
  util::to_i64(text.encode_utf16().count())
}

/// `BigInt(text)` for the forms this program writes: decimal digits, with an optional sign (the ledger
/// totals may carry a minus sign in a damaged store). Returns (negative, magnitude).
fn js_big(text: &str) -> Result<(bool, U256)> {
  let bad = || Error::Other(format!("Cannot convert {text} to a BigInt"));
  let trimmed = text.trim();
  if trimmed.is_empty() {
    return Ok((false, U256::ZERO));
  }
  let (negative, digits) = match trimmed.strip_prefix('-') {
    Some(rest) => (true, rest),
    None => (false, trimmed.strip_prefix('+').unwrap_or(trimmed)),
  };
  let value = U256::from_dec_str(digits).ok_or_else(bad)?;
  Ok((negative && !value.is_zero(), value))
}
fn big_signed(text: &str) -> Result<i128> {
  let (negative, value) = js_big(text)?;
  let magnitude = value
    .to_u128()
    .and_then(|v| i128::try_from(v).ok())
    .ok_or_else(|| Error::fail_closed("conservation ledger: amount out of range"))?;
  if negative {
    magnitude
      .checked_neg()
      .ok_or_else(|| Error::fail_closed("conservation ledger: amount out of range"))
  } else {
    Ok(magnitude)
  }
}
fn to_i128(amount: u128) -> Result<i128> {
  i128::try_from(amount).map_err(|_| Error::fail_closed("conservation ledger: amount out of range"))
}

/// One result row: column name -> value, as `node:sqlite` hands it to JavaScript.
struct Row(Vec<(String, SqlValue)>);

impl Row {
  fn get(&self, col: &str) -> Option<&SqlValue> {
    self.0.iter().find(|(name, _)| name == col).map(|(_, v)| v)
  }
  fn text(&self, col: &str) -> Result<String> {
    match self.get(col) {
      Some(SqlValue::Text(s)) => Ok(s.clone()),
      _ => Err(Error::Other(format!("store: column {col} is not text"))),
    }
  }
  fn opt_text(&self, col: &str) -> Result<Option<String>> {
    match self.get(col) {
      None | Some(SqlValue::Null) => Ok(None),
      Some(SqlValue::Text(s)) => Ok(Some(s.clone())),
      Some(_) => Err(Error::Other(format!("store: column {col} is not text"))),
    }
  }
  fn int(&self, col: &str) -> Result<i64> {
    match self.get(col) {
      Some(SqlValue::Integer(i)) => Ok(*i),
      _ => Err(Error::Other(format!("store: column {col} is not an integer"))),
    }
  }
  fn opt_int(&self, col: &str) -> Result<Option<i64>> {
    match self.get(col) {
      None | Some(SqlValue::Null) => Ok(None),
      Some(SqlValue::Integer(i)) => Ok(Some(*i)),
      Some(_) => Err(Error::Other(format!("store: column {col} is not an integer"))),
    }
  }
  /// `r.col === 1`.
  fn is_one(&self, col: &str) -> bool {
    matches!(self.get(col), Some(SqlValue::Integer(1)))
  }
  /// `big(r.col)`: an unsigned decimal text.
  fn big(&self, col: &str) -> Result<U256> {
    match self.get(col) {
      Some(SqlValue::Text(s)) => unsigned(s),
      Some(SqlValue::Null) => Err(Error::other("Cannot convert null to a BigInt")),
      None => Err(Error::other("Cannot convert undefined to a BigInt")),
      Some(_) => Err(Error::Other(format!("store: column {col} is not text"))),
    }
  }
  fn big_u64(&self, col: &str) -> Result<u64> {
    self
      .big(col)?
      .to_u64()
      .ok_or_else(|| Error::Other(format!("store: column {col} is out of the unsigned 64-bit range")))
  }
  fn big_u128(&self, col: &str) -> Result<u128> {
    self
      .big(col)?
      .to_u128()
      .ok_or_else(|| Error::Other(format!("store: column {col} is out of the unsigned 128-bit range")))
  }
  fn parsed<T>(&self, col: &str, parse: fn(&str) -> Option<T>) -> Result<T> {
    let text = self.text(col)?;
    parse(&text).ok_or_else(|| Error::Other(format!("store: column {col} has the unknown value {text}")))
  }
}

fn unsigned(text: &str) -> Result<U256> {
  match js_big(text)? {
    (false, value) => Ok(value),
    (true, _) => Err(Error::Other(format!("store: {text} is negative"))),
  }
}

fn to_deposit(r: &Row) -> Result<DepositRow> {
  Ok(DepositRow {
    id: r.int("id")?,
    out_pubkey: r.text("out_pubkey")?,
    txid: r.text("txid")?,
    global_index: r.int("global_index")?,
    major: r.int("major")?,
    minor: r.int("minor")?,
    amount: r.big_u64("amount")?,
    block_height: r.int("block_height")?,
    block_hash: r.text("block_hash")?,
    unlock_time: r.big_u64("unlock_time")?,
    state: r.parsed("state", DepositState::parse)?,
    reason: r.opt_text("reason")?,
    note: r.opt_text("note")?,
    recipient: r.opt_text("recipient")?,
    duplicate: r.is_one("duplicate"),
    required_confirmations: r.opt_int("required_conf")?,
    window_amount: match r.get("window_amount") {
      None | Some(SqlValue::Null) => None,
      Some(_) => Some(r.big_u64("window_amount")?),
    },
    first_seen: r.int("first_seen")?,
    updated: r.int("updated")?,
  })
}

fn to_withdrawal(r: &Row) -> Result<WithdrawalRow> {
  Ok(WithdrawalRow {
    id: r.big("id")?,
    requester: r.text("requester")?,
    amount: r.big("amount")?,
    xmr_address: r.text("xmr_address")?,
    block_number: r.big_u64("block_number")?,
    requested_at: match r.get("requested_at") {
      None | Some(SqlValue::Null) => 0,
      Some(_) => r.big_u64("requested_at")?,
    },
    decision: r.parsed("decision", Decision::parse)?,
    reason: r.opt_text("reason")?,
    chain_status: r.parsed("chain_status", ChainStatus::parse)?,
    xmr_txid: r.opt_text("xmr_txid")?,
  })
}

fn to_set(r: &Row) -> Result<PayoutSet> {
  Ok(PayoutSet {
    set_id: r.text("set_id")?,
    role: r.parsed("role", SetRole::parse)?,
    leader: r.text("leader")?,
    slot: r.int("slot")?,
    state: r.parsed("state", SetState::parse)?,
    plan: SetPlan::from_json(&r.text("plan")?)?,
    inputs: SetInput::from_json(&r.text("inputs")?)?,
    extra: r.text("extra")?,
    fee: r.big_u64("fee")?,
    txset: r.opt_text("txset")?,
    complete: r.is_one("complete"),
    txid: r.opt_text("txid")?,
    txid_own: r.is_one("txid_own"),
    tx_key: r.opt_text("tx_key")?,
    conflict_txid: r.opt_text("conflict_txid")?,
    note: r.opt_text("note")?,
    created: r.int("created")?,
    updated: r.int("updated")?,
  })
}

fn to_queued(r: &Row) -> Result<QueuedMintRow> {
  Ok(QueuedMintRow {
    out_pubkey: r.text("out_pubkey")?,
    route: r.int("route")?,
    amount: r.big("amount")?,
    txid: r.text("txid")?,
    executable_at: r.int("executable_at")?,
    state: r.parsed("state", QueuedMintState::parse)?,
    rescan_tried: r.is_one("rescan_tried"),
    note: r.opt_text("note")?,
  })
}

/// The sum of the amounts of a plan's withdrawals (`reduce((a, w) => a + BigInt(w.amount), 0n)`).
fn plan_total(plan: &SetPlan) -> Result<u128> {
  let mut total: u128 = 0;
  for w in &plan.withdrawals {
    let amount = unsigned(&w.amount)?
      .to_u128()
      .ok_or_else(|| Error::fail_closed("conservation ledger: amount out of range"))?;
    total = total
      .checked_add(amount)
      .ok_or_else(|| Error::fail_closed("conservation ledger: amount out of range"))?;
  }
  Ok(total)
}

pub struct Store {
  db: Mutex<Option<Connection>>,
  now: Clock,
  gate: Gate,
  /// True while a transaction is open (`txDepth` of store.ts). Read and written only inside the gate.
  tx_open: AtomicBool,
}

const _: fn() = || {
  fn is_send_sync<T: Send + Sync>() {}
  is_send_sync::<Store>();
};

/// Closes the bookkeeping of `tx` also when the closure panics (a unit test that fails inside it).
struct TxGuard<'a> {
  store: &'a Store,
  returned: bool,
}
impl Drop for TxGuard<'_> {
  fn drop(&mut self) {
    if !self.returned {
      let _ = self.store.exec("ROLLBACK");
    }
    self.store.tx_open.store(false, Ordering::SeqCst);
  }
}

impl Store {
  /// Opens (and creates) the store file; `":memory:"` gives a store that lives in memory.
  pub fn new(path: &str, clock: Clock) -> Result<Store> {
    if path != ":memory:" {
      if let Some(dir) = std::path::Path::new(path).parent() {
        if !dir.as_os_str().is_empty() {
          std::fs::create_dir_all(dir).map_err(|e| Error::Other(e.to_string()))?;
        }
      }
    }
    let db = Connection::open(path).map_err(sql_err)?;
    let store = Store {
      db: Mutex::new(Some(db)),
      now: clock,
      gate: Gate::new(),
      tx_open: AtomicBool::new(false),
    };
    // FULL: a committed "never pay twice" record survives power loss before the signature is sent.
    store.exec(
      "PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;",
    )?;
    store.migrate()?;
    store.check_ledger()?;
    Ok(store)
  }

  pub fn close(&self) -> Result<()> {
    let _gate = self.gate.enter();
    match lock(&self.db).take() {
      Some(db) => db.close().map_err(|(_, e)| sql_err(e)),
      None => Err(Error::other("database is not open")),
    }
  }

  fn now(&self) -> i64 {
    (self.now)()
  }

  fn with_db<T>(&self, f: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
    let _gate = self.gate.enter();
    let db = lock(&self.db);
    match db.as_ref() {
      Some(db) => f(db),
      None => Err(Error::other("database is not open")),
    }
  }

  fn exec(&self, sql: &str) -> Result<()> {
    self.with_db(|db| db.execute_batch(sql).map_err(sql_err))
  }

  fn migrate(&self) -> Result<()> {
    let version = self.schema_version()?;
    if version > util::to_i64(MIGRATIONS.len()) {
      return Err(Error::fail_closed(format!(
        "database schema {version} is newer than this program ({})",
        MIGRATIONS.len()
      )));
    }
    let first =
      usize::try_from(version).map_err(|_| Error::Other(format!("database schema {version} is not known")))?;
    for (i, migration) in MIGRATIONS.iter().enumerate().skip(first) {
      let next = i.saturating_add(1);
      self.tx(|| {
        self.exec(migration)?;
        if next == LEDGER_MIGRATION {
          self.backfill_ledger()?;
        }
        self.exec(&format!("PRAGMA user_version = {next}"))
      })?;
    }
    Ok(())
  }

  pub fn schema_version(&self) -> Result<i64> {
    self
      .one("PRAGMA user_version", &[])?
      .ok_or_else(|| Error::other("PRAGMA user_version gave no row"))?
      .int("user_version")
  }

  /// Runs `f` in one immediate transaction; any error rolls everything back. A call inside `f` joins that transaction.
  pub fn tx<T>(&self, f: impl FnOnce() -> Result<T>) -> Result<T> {
    let _gate = self.gate.enter();
    if self.tx_open.load(Ordering::SeqCst) {
      return f();
    }
    self.exec("BEGIN IMMEDIATE")?;
    self.tx_open.store(true, Ordering::SeqCst);
    let mut guard = TxGuard {
      store: self,
      returned: false,
    };
    let out = f();
    guard.returned = true;
    let done = match out {
      Ok(value) => self.exec("COMMIT").map(|()| value),
      Err(e) => Err(e),
    };
    match done {
      Ok(value) => Ok(value),
      Err(e) => {
        self.exec("ROLLBACK")?;
        Err(e)
      }
    }
  }

  fn all(&self, sql: &str, params: &[SqlValue]) -> Result<Vec<Row>> {
    self.with_db(|db| {
      let mut stmt = db.prepare(sql).map_err(sql_err)?;
      let names: Vec<String> = stmt.column_names().map(str::to_string).collect();
      let mut rows = stmt.query(rusqlite::params_from_iter(params.iter())).map_err(sql_err)?;
      let mut out = Vec::new();
      while let Some(row) = rows.next().map_err(sql_err)? {
        let mut cols = Vec::with_capacity(names.len());
        for (i, name) in names.iter().enumerate() {
          let value: SqlValue = row.get(i).map_err(sql_err)?;
          // `node:sqlite` reads an INTEGER as a JavaScript number and refuses one a double cannot hold.
          if let SqlValue::Integer(v) = value {
            if !(-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER).contains(&v) {
              return Err(Error::Range(format!(
                "Value is too large to be represented as a JavaScript number: {v}"
              )));
            }
          }
          cols.push((name.clone(), value));
        }
        out.push(Row(cols));
      }
      Ok(out)
    })
  }
  fn one(&self, sql: &str, params: &[SqlValue]) -> Result<Option<Row>> {
    Ok(self.all(sql, params)?.into_iter().next())
  }
  /// Runs a statement and returns the number of rows it changed.
  fn run(&self, sql: &str, params: &[SqlValue]) -> Result<usize> {
    self.with_db(|db| {
      let mut stmt = db.prepare(sql).map_err(sql_err)?;
      stmt.execute(rusqlite::params_from_iter(params.iter())).map_err(sql_err)
    })
  }

  // --- meta --------------------------------------------------------------------------------------
  pub fn get_meta(&self, key: &str) -> Result<Option<String>> {
    match self.one("SELECT value FROM meta WHERE key = ?", &[t(key)])? {
      Some(r) => r.opt_text("value"),
      None => Ok(None),
    }
  }
  pub fn set_meta(&self, key: &str, value: &str) -> Result<()> {
    self.run(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      &[t(key), t(value)],
    )?;
    Ok(())
  }

  pub fn meta_with_prefix(&self, prefix: &str) -> Result<Vec<MetaEntry>> {
    self
      .all(
        "SELECT key, value FROM meta WHERE substr(key, 1, ?) = ? ORDER BY key",
        &[n(js_length(prefix)), t(prefix)],
      )?
      .iter()
      .map(|r| {
        Ok(MetaEntry {
          key: r.text("key")?,
          value: r.text("value")?,
        })
      })
      .collect()
  }

  // --- key ceremony ------------------------------------------------------------------------------
  pub fn ceremony_infos(&self) -> Result<Vec<String>> {
    let rows = self.all("SELECT stage, info FROM ceremony ORDER BY stage", &[])?;
    for (i, r) in rows.iter().enumerate() {
      if r.get("stage") != Some(&SqlValue::Integer(util::to_i64(i))) {
        return Err(Error::fail_closed("ceremony record has a gap"));
      }
    }
    rows.iter().map(|r| r.text("info")).collect()
  }
  pub fn put_ceremony(&self, stage: i64, info: &str) -> Result<()> {
    self.run("INSERT INTO ceremony (stage, info) VALUES (?, ?)", &[n(stage), t(info)])?;
    Ok(())
  }

  // --- peer replay protection --------------------------------------------------------------------
  /// Records a request nonce. Returns false when this sender has used it before.
  pub fn use_nonce(&self, sender: &str, nonce: &str, ts: i64) -> Result<bool> {
    Ok(
      self.run(
        "INSERT OR IGNORE INTO peer_nonces (sender, nonce, ts) VALUES (?, ?, ?)",
        &[t(&sender.to_lowercase()), t(nonce), n(ts)],
      )? == 1,
    )
  }
  pub fn prune_nonces(&self, older_than: i64) -> Result<()> {
    self.run("DELETE FROM peer_nonces WHERE ts < ?", &[n(older_than)])?;
    Ok(())
  }

  // --- deposits ----------------------------------------------------------------------------------
  pub fn live_deposit(&self, out_pubkey: &str) -> Result<Option<DepositRow>> {
    self
      .one(
        "SELECT * FROM deposits WHERE out_pubkey = ? AND duplicate = 0",
        &[t(out_pubkey)],
      )?
      .as_ref()
      .map(to_deposit)
      .transpose()
  }
  pub fn insert_deposit(&self, d: &NewDeposit) -> Result<DepositRow> {
    let now = self.now();
    self.run(
      "INSERT INTO deposits (out_pubkey, txid, global_index, major, minor, amount, block_height, block_hash, unlock_time,
         state, reason, duplicate, first_seen, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      &[
        t(&d.out_pubkey), t(&d.txid), n(d.global_index), n(d.major), n(d.minor), t(&d.amount.to_string()), n(d.block_height), t(&d.block_hash),
        t(&d.unlock_time.to_string()), t(d.state.as_str()), ot(d.reason.as_deref()), flag(d.duplicate), n(now), n(now),
      ],
    )?;
    let r = self.one(
      "SELECT * FROM deposits WHERE out_pubkey = ? AND txid = ? AND global_index = ?",
      &[t(&d.out_pubkey), t(&d.txid), n(d.global_index)],
    )?;
    to_deposit(&r.ok_or_else(|| Error::other("the inserted deposit was not found"))?)
  }
  pub fn has_deposit_record(&self, out_pubkey: &str, txid: &str, global_index: i64) -> Result<bool> {
    Ok(
      self
        .one(
          "SELECT 1 AS x FROM deposits WHERE out_pubkey = ? AND txid = ? AND global_index = ?",
          &[t(out_pubkey), t(txid), n(global_index)],
        )?
        .is_some(),
    )
  }
  /// State changes of a deposit. `attested` and `minted` are final for the reject path.
  pub fn set_deposit_state(&self, id: i64, state: DepositState, reason: Option<&str>) -> Result<()> {
    let changed = self.run(
      "UPDATE deposits SET state = ?, reason = ?, updated = ? WHERE id = ? AND duplicate = 0
         AND (state = 'confirming' OR (state = 'attested' AND ? = 'minted'))",
      &[t(state.as_str()), ot(reason), n(self.now()), n(id), t(state.as_str())],
    )?;
    if changed != 1 {
      return Err(Error::fail_closed(format!(
        "deposit {id}: illegal state change to {state}"
      )));
    }
    Ok(())
  }
  pub fn move_deposit(&self, id: i64, block_height: i64, block_hash: &str) -> Result<()> {
    self.run(
      "UPDATE deposits SET block_height = ?, block_hash = ?, updated = ? WHERE id = ? AND state = 'confirming'",
      &[n(block_height), t(block_hash), n(self.now()), n(id)],
    )?;
    Ok(())
  }

  // --- conservation ledger -------------------------------------------------------------------------
  /// A store written before the ledger existed: what it attested and what it signed becomes the opening entries.
  fn backfill_ledger(&self) -> Result<()> {
    for d in self.all(
      "SELECT out_pubkey, amount FROM deposits WHERE duplicate = 0 AND state IN ('attested','minted') ORDER BY id",
      &[],
    )? {
      self.ledger_insert(
        LedgerKind::Deposit,
        &d.text("out_pubkey")?,
        d.big_u128("amount")?,
        Some("carried over from the store"),
      )?;
    }
    for r in self.all(
      "SELECT * FROM payout_sets WHERE state IN ('signing','signed','confirmed','paid','conflicted') ORDER BY created",
      &[],
    )? {
      let s = to_set(&r)?;
      let left = plan_total(&s.plan)?;
      let kind = if s.role == SetRole::Observer {
        LedgerKind::Observed
      } else {
        LedgerKind::Payout
      };
      self.ledger_insert(kind, &s.set_id, left, Some("carried over from the store"))?;
    }
    Ok(())
  }
  /// Adds one entry and moves the kept totals. Private in store.ts; the unit tests of the TypeScript
  /// signer reach it to write a record the program itself never writes, so it is open to this crate.
  pub(crate) fn ledger_insert(
    &self,
    kind: LedgerKind,
    reference: &str,
    amount: u128,
    note: Option<&str>,
  ) -> Result<()> {
    self.run(
      "INSERT INTO ledger (kind, ref, amount, note, created) VALUES (?, ?, ?, ?, ?)",
      &[
        t(kind.as_str()),
        t(reference),
        t(&amount.to_string()),
        ot(note),
        n(self.now()),
      ],
    )?;
    let (verified_in, signed_out) = self.ledger_totals_signed()?;
    let amount = to_i128(amount)?;
    let overflow = || Error::fail_closed("conservation ledger: amount out of range");
    let new_in = ledger_in(Some(kind))
      .checked_mul(amount)
      .and_then(|d| verified_in.checked_add(d))
      .ok_or_else(overflow)?;
    let new_out = ledger_out(Some(kind))
      .checked_mul(amount)
      .and_then(|d| signed_out.checked_add(d))
      .ok_or_else(overflow)?;
    self.set_meta("ledger_in", &new_in.to_string())?;
    self.set_meta("ledger_out", &new_out.to_string())
  }
  fn ledger_count(&self, kind: &str, reference: &str) -> Result<i64> {
    self
      .one(
        "SELECT COUNT(*) AS n FROM ledger WHERE ref = ? AND kind = ?",
        &[t(reference), t(kind)],
      )?
      .ok_or_else(|| Error::other("COUNT gave no row"))?
      .int("n")
  }
  /// True while `ref` has an entry of `kind` (`deposit` or `payout`) that no `-void` entry took back.
  pub fn ledger_active(&self, kind: LedgerKind, reference: &str) -> Result<bool> {
    let entries = self.ledger_count(kind.as_str(), reference)?;
    let voids = self.ledger_count(&format!("{kind}-void"), reference)?;
    let count = entries.saturating_sub(voids);
    if count != 0 && count != 1 {
      return Err(Error::fail_closed(format!(
        "conservation ledger: {kind} {reference} is counted {count} times"
      )));
    }
    Ok(count == 1)
  }
  /// The kept totals as they are written (a damaged store can hold a negative one).
  fn ledger_totals_signed(&self) -> Result<(i128, i128)> {
    let verified_in = big_signed(self.get_meta("ledger_in")?.as_deref().unwrap_or("0"))?;
    let signed_out = big_signed(self.get_meta("ledger_out")?.as_deref().unwrap_or("0"))?;
    Ok((verified_in, signed_out))
  }
  /// The running totals. They are kept next to the entries and compared with them at every start (`check_ledger`).
  pub fn ledger_totals(&self) -> Result<LedgerTotals> {
    let (verified_in, signed_out) = self.ledger_totals_signed()?;
    let negative = |_| Error::fail_closed("conservation ledger: a stored total is negative");
    Ok(LedgerTotals {
      verified_in: u128::try_from(verified_in).map_err(negative)?,
      signed_out: u128::try_from(signed_out).map_err(negative)?,
    })
  }
  pub fn ledger_entries(&self, reference: Option<&str>) -> Result<Vec<LedgerEntry>> {
    let rows = match reference {
      None => self.all("SELECT * FROM ledger ORDER BY seq", &[])?,
      Some(reference) => self.all("SELECT * FROM ledger WHERE ref = ? ORDER BY seq", &[t(reference)])?,
    };
    rows
      .iter()
      .map(|r| {
        Ok(LedgerEntry {
          seq: r.int("seq")?,
          kind: r.parsed("kind", LedgerKind::parse)?,
          r#ref: r.text("ref")?,
          amount: r.big_u128("amount")?,
          note: r.opt_text("note")?,
          created: r.int("created")?,
        })
      })
      .collect()
  }
  /// Recomputes the totals from the entries; a difference means the store was tampered with or damaged.
  fn check_ledger(&self) -> Result<()> {
    let overflow = || Error::fail_closed("conservation ledger: amount out of range");
    let mut verified_in: i128 = 0;
    let mut signed_out: i128 = 0;
    for r in self.all("SELECT kind, amount FROM ledger", &[])? {
      let kind = LedgerKind::parse(&r.text("kind")?);
      let amount = to_i128(r.big_u128("amount")?)?;
      verified_in = ledger_in(kind)
        .checked_mul(amount)
        .and_then(|d| verified_in.checked_add(d))
        .ok_or_else(overflow)?;
      signed_out = ledger_out(kind)
        .checked_mul(amount)
        .and_then(|d| signed_out.checked_add(d))
        .ok_or_else(overflow)?;
    }
    let kept = self.ledger_totals_signed()?;
    if kept.0 != verified_in || kept.1 != signed_out || verified_in < 0 || signed_out < 0 {
      return Err(Error::fail_closed(
        "conservation ledger: the stored totals do not match the entries",
      ));
    }
    Ok(())
  }
  /// Counts a deposit this signer attested. Returns false when it is counted already.
  pub fn ledger_deposit(&self, out_pubkey: &str, amount: u128, note: Option<&str>) -> Result<bool> {
    self.tx(|| {
      if self.ledger_active(LedgerKind::Deposit, out_pubkey)? {
        return Ok(false);
      }
      self.ledger_insert(LedgerKind::Deposit, out_pubkey, amount, note)?;
      Ok(true)
    })
  }
  /// The amount of the newest entry of `kind` for `ref` (`big(last?.amount)`).
  fn ledger_last_amount(&self, sql: &str, reference: &str) -> Result<u128> {
    match self.one(sql, &[t(reference)])? {
      Some(last) => last.big_u128("amount"),
      None => Err(Error::other("Cannot convert undefined to a BigInt")),
    }
  }
  /// Takes a counted deposit back (its output is no longer on this signer's chain). Returns false when it is not counted.
  pub fn ledger_void_deposit(&self, out_pubkey: &str, note: &str) -> Result<bool> {
    self.tx(|| {
      if !self.ledger_active(LedgerKind::Deposit, out_pubkey)? {
        return Ok(false);
      }
      let last = self.ledger_last_amount(
        "SELECT amount FROM ledger WHERE ref = ? AND kind = 'deposit' ORDER BY seq DESC LIMIT 1",
        out_pubkey,
      )?;
      self.ledger_insert(LedgerKind::DepositVoid, out_pubkey, last, Some(note))?;
      Ok(true)
    })
  }
  /// The amount a deposit is counted with, or `None` when it is not counted.
  pub fn ledger_deposit_amount(&self, out_pubkey: &str) -> Result<Option<u128>> {
    if !self.ledger_active(LedgerKind::Deposit, out_pubkey)? {
      return Ok(None);
    }
    self
      .ledger_last_amount(
        "SELECT amount FROM ledger WHERE ref = ? AND kind = 'deposit' ORDER BY seq DESC LIMIT 1",
        out_pubkey,
      )
      .map(Some)
  }
  /// Counts a verified transfer to the vault's primary address. Returns false when `ref` is counted already.
  pub fn ledger_funding(&self, reference: &str, amount: u128, note: &str) -> Result<bool> {
    self.tx(|| {
      if self.ledger_count(LedgerKind::Funding.as_str(), reference)? > 0 {
        return Ok(false);
      }
      self.ledger_insert(LedgerKind::Funding, reference, amount, Some(note))?;
      Ok(true)
    })
  }
  /// Facts that are recorded whatever the totals say: a payout by others (`observed`), a rebuilt total
  /// (`rebuilt-out`), a recovery sweep (`sweep`). Once per `ref`. Any other kind is refused (store.ts
  /// allows only these three by its types).
  pub fn ledger_fact(&self, kind: LedgerKind, reference: &str, amount: u128, note: Option<&str>) -> Result<bool> {
    if !matches!(kind, LedgerKind::Observed | LedgerKind::RebuiltOut | LedgerKind::Sweep) {
      return Err(Error::fail_closed(format!("conservation ledger: {kind} is not a fact")));
    }
    self.tx(|| {
      if self.ledger_count(kind.as_str(), reference)? > 0 {
        return Ok(false);
      }
      self.ledger_insert(kind, reference, amount, note)?;
      Ok(true)
    })
  }
  pub fn ledger_is_empty(&self) -> Result<bool> {
    Ok(self.one("SELECT 1 AS x FROM ledger LIMIT 1", &[])?.is_none())
  }
  /// Inside a transaction: counts a payout this signer is about to sign, or gives `Error::LedgerRefusal`.
  fn ledger_payout(&self, set_id: &str, left_vault: u128) -> Result<()> {
    if self.ledger_active(LedgerKind::Payout, set_id)? {
      return Ok(());
    }
    let totals = self.ledger_totals()?;
    let fits = totals
      .signed_out
      .checked_add(left_vault)
      .is_some_and(|after| after <= totals.verified_in);
    if left_vault == 0 || !fits {
      return Err(Error::LedgerRefusal {
        amount: left_vault,
        verified_in: totals.verified_in,
        signed_out: totals.signed_out,
      });
    }
    self.ledger_insert(LedgerKind::Payout, set_id, left_vault, None)
  }

  /// Records the lane of a deposit that is not attested yet. An attested deposit keeps what it was attested with.
  pub fn set_deposit_lane(&self, id: i64, required_confirmations: i64, window_amount: u64) -> Result<()> {
    self.run(
      "UPDATE deposits SET required_conf = ?, window_amount = ? WHERE id = ? AND state = 'confirming'",
      &[n(required_confirmations), t(&window_amount.to_string()), n(id)],
    )?;
    Ok(())
  }
  pub fn set_deposit_note(&self, id: i64, note: Option<&str>) -> Result<()> {
    self.run("UPDATE deposits SET note = ? WHERE id = ?", &[ot(note), n(id)])?;
    Ok(())
  }
  pub fn deposits_by_route(&self, route: i64) -> Result<Vec<DepositRow>> {
    self
      .all(
        "SELECT * FROM deposits WHERE major = 0 AND minor = ? ORDER BY id",
        &[n(route)],
      )?
      .iter()
      .map(to_deposit)
      .collect()
  }
  pub fn deposits_in_state(&self, state: DepositState) -> Result<Vec<DepositRow>> {
    self
      .all(
        "SELECT * FROM deposits WHERE state = ? AND duplicate = 0 ORDER BY id",
        &[t(state.as_str())],
      )?
      .iter()
      .map(to_deposit)
      .collect()
  }
  pub fn attestation(&self, out_pubkey: &str, epoch: u64, attempt: i64) -> Result<Option<String>> {
    match self.one(
      "SELECT signature FROM attestations WHERE out_pubkey = ? AND epoch = ? AND attempt = ?",
      &[t(out_pubkey), epoch_param(epoch)?, n(attempt)],
    )? {
      Some(r) => r.opt_text("signature"),
      None => Ok(None),
    }
  }
  /// Stores the signature for (key, epoch, attempt) unless one exists; returns the stored one.
  pub fn put_attestation(&self, out_pubkey: &str, epoch: u64, attempt: i64, signature: &str) -> Result<String> {
    // The clock is read before the epoch is bound, as store.ts evaluates its arguments.
    let now = self.now();
    self.run(
      "INSERT OR IGNORE INTO attestations (out_pubkey, epoch, attempt, signature, created) VALUES (?, ?, ?, ?, ?)",
      &[t(out_pubkey), epoch_param(epoch)?, n(attempt), t(signature), n(now)],
    )?;
    self
      .attestation(out_pubkey, epoch, attempt)?
      .ok_or_else(|| Error::other("the stored attestation was not found"))
  }
  /// The lowest attempt number this signer signed for a deposit in an epoch, or `None` when it signed none.
  pub fn first_attempt(&self, out_pubkey: &str, epoch: u64) -> Result<Option<i64>> {
    match self.one(
      "SELECT MIN(attempt) AS a FROM attestations WHERE out_pubkey = ? AND epoch = ?",
      &[t(out_pubkey), epoch_param(epoch)?],
    )? {
      Some(r) => r.opt_int("a"),
      None => Ok(None),
    }
  }
  /// Live deposits whose note starts with `prefix` (for example the parked ones).
  pub fn deposits_with_note(&self, prefix: &str) -> Result<Vec<DepositRow>> {
    self
      .all(
        "SELECT * FROM deposits WHERE duplicate = 0 AND substr(note, 1, ?) = ? ORDER BY id",
        &[n(js_length(prefix)), t(prefix)],
      )?
      .iter()
      .map(to_deposit)
      .collect()
  }
  pub fn attestation_count(&self, out_pubkey: &str) -> Result<i64> {
    self
      .one(
        "SELECT COUNT(*) AS n FROM attestations WHERE out_pubkey = ?",
        &[t(out_pubkey)],
      )?
      .ok_or_else(|| Error::other("COUNT gave no row"))?
      .int("n")
  }
  pub fn latest_attestation(&self, out_pubkey: &str) -> Result<Option<LatestAttestation>> {
    let Some(r) = self.one("SELECT epoch, attempt, signature FROM attestations WHERE out_pubkey = ? ORDER BY epoch DESC, attempt DESC LIMIT 1", &[t(out_pubkey)])? else {
      return Ok(None);
    };
    let epoch = u64::try_from(r.int("epoch")?).map_err(|_| Error::other("store: a stored epoch is negative"))?;
    Ok(Some(LatestAttestation {
      epoch,
      attempt: r.int("attempt")?,
      signature: r.text("signature")?,
    }))
  }
  pub fn set_deposit_recipient(&self, id: i64, recipient: &str) -> Result<()> {
    self.run("UPDATE deposits SET recipient = ? WHERE id = ?", &[t(recipient), n(id)])?;
    Ok(())
  }
  /// A second output with the same one-time key won: the recorded one, not attested yet, becomes a rejected
  /// duplicate, which frees the key for the winner.
  pub fn demote_deposit(&self, id: i64, reason: &str) -> Result<()> {
    let changed = self.run(
      "UPDATE deposits SET duplicate = 1, state = 'rejected', reason = ?, updated = ? WHERE id = ? AND duplicate = 0 AND state IN ('confirming','rejected')",
      &[t(reason), n(self.now()), n(id)],
    )?;
    if changed != 1 {
      return Err(Error::fail_closed(format!(
        "deposit {id}: only a deposit that is not attested yet can lose to a duplicate"
      )));
    }
    Ok(())
  }

  // --- routes ------------------------------------------------------------------------------------
  /// Remembers a route the first time it is seen registered, with the Monero height of that moment.
  pub fn record_route(&self, index: i64, recipient: &str, monero_height: i64) -> Result<()> {
    self.run(
      "INSERT OR IGNORE INTO routes (idx, recipient, first_seen_height) VALUES (?, ?, ?)",
      &[n(index), t(recipient), n(monero_height)],
    )?;
    Ok(())
  }
  pub fn route(&self, index: i64) -> Result<Option<RouteRow>> {
    match self.one(
      "SELECT recipient, first_seen_height FROM routes WHERE idx = ?",
      &[n(index)],
    )? {
      Some(r) => Ok(Some(RouteRow {
        recipient: r.text("recipient")?,
        first_seen_height: r.int("first_seen_height")?,
      })),
      None => Ok(None),
    }
  }

  // --- withdrawals -------------------------------------------------------------------------------
  /// Inserts a request read from the chain. Returns false when the id is already known.
  pub fn insert_withdrawal(&self, w: &NewWithdrawal) -> Result<bool> {
    Ok(
      self.run(
        "INSERT OR IGNORE INTO withdrawals (id, requester, amount, xmr_address, block_number, requested_at, decision, reason, created)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        &[
          t(&w.id.to_string()), t(&w.requester), t(&w.amount.to_string()), t(&w.xmr_address), t(&w.block_number.to_string()), t(&w.requested_at.to_string()),
          t(w.decision.as_str()), ot(w.reason.as_deref()), n(self.now()),
        ],
      )? == 1,
    )
  }
  pub fn withdrawal(&self, id: &U256) -> Result<Option<WithdrawalRow>> {
    self
      .one("SELECT * FROM withdrawals WHERE id = ?", &[t(&id.to_string())])?
      .as_ref()
      .map(to_withdrawal)
      .transpose()
  }
  pub fn pending_withdrawals(&self, decision: Decision) -> Result<Vec<WithdrawalRow>> {
    let mut list = self
      .all(
        "SELECT * FROM withdrawals WHERE decision = ? AND chain_status = 'pending'",
        &[t(decision.as_str())],
      )?
      .iter()
      .map(to_withdrawal)
      .collect::<Result<Vec<_>>>()?;
    list.sort_by_key(|w| w.id);
    Ok(list)
  }
  pub fn set_withdrawal_status(&self, id: &U256, status: ChainStatus, xmr_txid: Option<&str>) -> Result<()> {
    self.run(
      "UPDATE withdrawals SET chain_status = ?, xmr_txid = ? WHERE id = ?",
      &[t(status.as_str()), ot(xmr_txid), t(&id.to_string())],
    )?;
    Ok(())
  }
  /// Sum of the amounts of the withdrawals the bridge has as Paid by Monero transaction `txid`.
  pub fn paid_by(&self, txid: &str) -> Result<U256> {
    let mut total = U256::ZERO;
    for r in self.all(
      "SELECT amount FROM withdrawals WHERE chain_status = 'paid' AND xmr_txid = ?",
      &[t(txid)],
    )? {
      total = total
        .checked_add(&r.big("amount")?)
        .ok_or_else(|| Error::fail_closed("amount sum out of the unsigned 256-bit range"))?;
    }
    Ok(total)
  }

  // --- outgoing vault transactions (solvency audit) --------------------------------------------------
  /// Replaces the recorded outgoing transactions above `height` (they can still be reorganised) by `rows`.
  pub fn replace_outgoing_above(&self, height: i64, rows: &[OutgoingTx]) -> Result<()> {
    self.tx(|| {
      self.run("DELETE FROM vault_outgoing WHERE height > ?", &[n(height)])?;
      for r in rows {
        self.run(
          "INSERT INTO vault_outgoing (txid, height, left_vault) VALUES (?, ?, ?) ON CONFLICT(txid) DO NOTHING",
          &[t(&r.txid), n(r.height), t(&r.left.to_string())],
        )?;
      }
      Ok(())
    })
  }
  /// Outgoing transactions whose withdrawals are not all marked Paid yet.
  pub fn unsettled_outgoing(&self) -> Result<Vec<OutgoingTx>> {
    self
      .all(
        "SELECT txid, height, left_vault FROM vault_outgoing WHERE settled = 0 ORDER BY height",
        &[],
      )?
      .iter()
      .map(|r| {
        Ok(OutgoingTx {
          txid: r.text("txid")?,
          height: r.int("height")?,
          left: r.big_u64("left_vault")?,
        })
      })
      .collect()
  }
  pub fn settle_outgoing(&self, txid: &str) -> Result<()> {
    self.run("UPDATE vault_outgoing SET settled = 1 WHERE txid = ?", &[t(txid)])?;
    Ok(())
  }
  pub fn refund_sig(&self, id: &U256, epoch: u64) -> Result<Option<String>> {
    match self.one(
      "SELECT signature FROM refund_sigs WHERE id = ? AND epoch = ?",
      &[t(&id.to_string()), epoch_param(epoch)?],
    )? {
      Some(r) => r.opt_text("signature"),
      None => Ok(None),
    }
  }
  pub fn put_refund_sig(&self, id: &U256, epoch: u64, signature: &str) -> Result<String> {
    self.run(
      "INSERT OR IGNORE INTO refund_sigs (id, epoch, signature) VALUES (?, ?, ?)",
      &[t(&id.to_string()), epoch_param(epoch)?, t(signature)],
    )?;
    self
      .refund_sig(id, epoch)?
      .ok_or_else(|| Error::other("the stored refund signature was not found"))
  }
  pub fn has_refund_sig(&self, id: &U256) -> Result<bool> {
    Ok(
      self
        .one("SELECT 1 AS x FROM refund_sigs WHERE id = ?", &[t(&id.to_string())])?
        .is_some(),
    )
  }

  // --- payout sets: the "never pay twice" record ---------------------------------------------------
  fn binding(&self, withdrawal_id: &str) -> Result<Option<String>> {
    match self.one(
      "SELECT set_id FROM payout_bindings WHERE withdrawal_id = ?",
      &[t(withdrawal_id)],
    )? {
      Some(r) => Ok(Some(r.text("set_id")?)),
      None => Ok(None),
    }
  }
  /// Stores a payout set and binds its withdrawal ids to it, all or nothing. Gives `Error::AlreadyBound`
  /// when one of the ids is bound to another set: that withdrawal may already have been paid.
  pub fn record_set(&self, s: &NewPayoutSet, left_vault: u128) -> Result<()> {
    self.tx(|| {
      for w in &s.plan.withdrawals {
        if let Some(bound) = self.binding(&w.id)? {
          return Err(Error::AlreadyBound { withdrawal_id: w.id.clone(), set_id: bound });
        }
      }
      // The conservation ledger, in the same transaction as the binding: a set this signer signs is counted
      // before any signature exists, and refused when it would take out more than was verified coming in.
      if s.role == SetRole::Observer {
        self.ledger_fact(LedgerKind::Observed, &s.set_id, left_vault, s.txid.as_deref())?;
      } else {
        self.ledger_payout(&s.set_id, left_vault)?;
      }
      if s.role != SetRole::Observer {
        for w in &s.plan.withdrawals {
          self.lock_withdrawal(&unsigned(&w.id)?, LockKind::Payout)?;
        }
      }
      let now = self.now();
      self.run(
        "INSERT INTO payout_sets (set_id, role, leader, slot, state, plan, inputs, extra, fee, txset, complete, txid, txid_own,
           tx_key, conflict_txid, note, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        &[
          t(&s.set_id), t(s.role.as_str()), t(&s.leader), n(s.slot), t(s.state.as_str()), t(&s.plan.to_json()), t(&SetInput::to_json(&s.inputs)), t(&s.extra),
          t(&s.fee.to_string()), ot(s.txset.as_deref()), flag(s.complete), ot(s.txid.as_deref()), flag(s.txid_own), ot(s.tx_key.as_deref()),
          ot(s.conflict_txid.as_deref()), ot(s.note.as_deref()), n(now), n(now),
        ],
      )?;
      for w in &s.plan.withdrawals {
        self.run("INSERT INTO payout_bindings (withdrawal_id, set_id) VALUES (?, ?)", &[t(&w.id), t(&s.set_id)])?;
      }
      Ok(())
    })
  }
  /// Prepares a known co-signer set for another signing attempt in `slot`: a set that was released as
  /// `failed` (no share was ever given under it) is bound again and becomes `signing`; a `signing` or
  /// `signed` set keeps its state. Gives `Error::AlreadyBound` when one of its withdrawals is bound elsewhere.
  pub fn rearm_set(&self, set_id: &str, slot: i64) -> Result<()> {
    self.tx(|| {
      let s = match self.get_set(set_id)? {
        Some(s)
          if s.role == SetRole::Cosigner
            && matches!(s.state, SetState::Failed | SetState::Signing | SetState::Signed) =>
        {
          s
        }
        _ => {
          return Err(Error::fail_closed(format!(
            "payout set {set_id} cannot be signed again"
          )))
        }
      };
      for w in &s.plan.withdrawals {
        match self.binding(&w.id)? {
          Some(bound) if bound != set_id => {
            return Err(Error::AlreadyBound {
              withdrawal_id: w.id.clone(),
              set_id: bound,
            })
          }
          Some(_) => {}
          None => {
            self.run(
              "INSERT INTO payout_bindings (withdrawal_id, set_id) VALUES (?, ?)",
              &[t(&w.id), t(set_id)],
            )?;
          }
        }
      }
      // A set that was released took its ledger entry back; signing it again counts it again (and can be refused).
      self.ledger_payout(set_id, plan_total(&s.plan)?)?;
      let state = if s.state == SetState::Failed {
        SetState::Signing
      } else {
        s.state
      };
      self.run(
        "UPDATE payout_sets SET state = ?, slot = ?, updated = ? WHERE set_id = ?",
        &[t(state.as_str()), n(slot), n(self.now()), t(set_id)],
      )?;
      Ok(())
    })
  }
  pub fn get_set(&self, set_id: &str) -> Result<Option<PayoutSet>> {
    self
      .one("SELECT * FROM payout_sets WHERE set_id = ?", &[t(set_id)])?
      .as_ref()
      .map(to_set)
      .transpose()
  }
  /// The set a withdrawal is bound to, if any. A bound withdrawal must not be paid by another set.
  pub fn bound_set(&self, withdrawal_id: &U256) -> Result<Option<PayoutSet>> {
    match self.binding(&withdrawal_id.to_string())? {
      Some(set_id) => self.get_set(&set_id),
      None => Ok(None),
    }
  }
  /// The payout set this signer proposed whose transaction has this id, if any.
  pub fn leader_set_by_txid(&self, txid: &str) -> Result<Option<PayoutSet>> {
    self
      .one(
        "SELECT * FROM payout_sets WHERE txid = ? AND role = 'leader'",
        &[t(txid)],
      )?
      .as_ref()
      .map(to_set)
      .transpose()
  }
  pub fn sets_in_state(&self, states: &[SetState]) -> Result<Vec<PayoutSet>> {
    let marks = states.iter().map(|_| "?").collect::<Vec<_>>().join(",");
    let params: Vec<SqlValue> = states.iter().map(|s| t(s.as_str())).collect();
    self
      .all(
        &format!("SELECT * FROM payout_sets WHERE state IN ({marks}) ORDER BY created"),
        &params,
      )?
      .iter()
      .map(to_set)
      .collect()
  }
  pub fn update_set(&self, set_id: &str, patch: &SetPatch) -> Result<()> {
    let mut cols: Vec<String> = Vec::new();
    let mut vals: Vec<SqlValue> = Vec::new();
    let mut put = |col: &str, v: SqlValue| {
      cols.push(format!("{col} = ?"));
      vals.push(v);
    };
    if let Some(state) = patch.state {
      if state == SetState::Failed || state == SetState::Released {
        return Err(Error::fail_closed("use releaseSet to unbind a payout set"));
      }
      put("state", t(state.as_str()));
    }
    if let Some(txset) = &patch.txset {
      put("txset", ot(txset.as_deref()));
    }
    if let Some(complete) = patch.complete {
      put("complete", flag(complete));
    }
    if let Some(txid) = &patch.txid {
      put("txid", ot(txid.as_deref()));
    }
    if let Some(txid_own) = patch.txid_own {
      put("txid_own", flag(txid_own));
    }
    if let Some(tx_key) = &patch.tx_key {
      put("tx_key", ot(tx_key.as_deref()));
    }
    if let Some(conflict_txid) = &patch.conflict_txid {
      put("conflict_txid", ot(conflict_txid.as_deref()));
    }
    if let Some(note) = &patch.note {
      put("note", ot(note.as_deref()));
    }
    put("updated", n(self.now()));
    vals.push(t(set_id));
    if self.run(
      &format!("UPDATE payout_sets SET {} WHERE set_id = ?", cols.join(", ")),
      &vals,
    )? != 1
    {
      return Err(Error::fail_closed(format!("payout set {set_id} not found")));
    }
    Ok(())
  }
  /// Ends a set and frees its withdrawals for a new payout. `failed`: no signature of this signer ever
  /// left the process. `released`: operator decision after the set can no longer be mined (RUNBOOK.md).
  /// `state` must be one of these two (store.ts allows only them by its types).
  pub fn release_set(&self, set_id: &str, state: SetState, note: &str) -> Result<()> {
    if state != SetState::Failed && state != SetState::Released {
      return Err(Error::fail_closed(format!(
        "payout set {set_id} cannot be released as {state}"
      )));
    }
    self.tx(|| {
      if self.run(
        "UPDATE payout_sets SET state = ?, note = ?, updated = ? WHERE set_id = ?",
        &[t(state.as_str()), t(note), n(self.now()), t(set_id)],
      )? != 1
      {
        return Err(Error::fail_closed(format!("payout set {set_id} not found")));
      }
      self.run("DELETE FROM payout_bindings WHERE set_id = ?", &[t(set_id)])?;
      if self.ledger_active(LedgerKind::Payout, set_id)? {
        let last = self.ledger_last_amount(
          "SELECT amount FROM ledger WHERE ref = ? AND kind = 'payout' ORDER BY seq DESC LIMIT 1",
          set_id,
        )?;
        self.ledger_insert(LedgerKind::PayoutVoid, set_id, last, Some(note))?;
      }
      Ok(())
    })
  }
  /// One Monero transaction settles one list of withdrawal ids. False when it was used for another list.
  pub fn bind_paid_txid(&self, txid: &str, ids_hash: &str) -> Result<bool> {
    self.run(
      "INSERT OR IGNORE INTO paid_txids (txid, ids_hash) VALUES (?, ?)",
      &[t(txid), t(ids_hash)],
    )?;
    Ok(
      self
        .one("SELECT ids_hash FROM paid_txids WHERE txid = ?", &[t(txid)])?
        .is_some_and(|r| r.get("ids_hash") == Some(&t(ids_hash))),
    )
  }

  // --- refund or payout, never both ----------------------------------------------------------------
  /// Marks a withdrawal as going to be paid, or to be refunded, before the first signature of that kind
  /// is made. The mark is permanent; asking for the other kind afterwards is an error.
  pub fn lock_withdrawal(&self, id: &U256, kind: LockKind) -> Result<()> {
    self.run(
      "INSERT OR IGNORE INTO withdrawal_locks (id, kind) VALUES (?, ?)",
      &[t(&id.to_string()), t(kind.as_str())],
    )?;
    let held = self.withdrawal_lock(id)?;
    if held != Some(kind) {
      let held = held.map_or("nothing", |k| k.as_str());
      return Err(Error::fail_closed(format!(
        "withdrawal {id} is already committed to a {held}, not a {kind}"
      )));
    }
    Ok(())
  }
  pub fn withdrawal_lock(&self, id: &U256) -> Result<Option<LockKind>> {
    match self.one("SELECT kind FROM withdrawal_locks WHERE id = ?", &[t(&id.to_string())])? {
      Some(r) => Ok(Some(r.parsed("kind", LockKind::parse)?)),
      None => Ok(None),
    }
  }

  // --- queued mints ------------------------------------------------------------------------------
  pub fn insert_queued_mint(&self, q: &NewQueuedMint) -> Result<()> {
    self.run(
      "INSERT INTO queued_mints (out_pubkey, route, amount, txid, executable_at, state) VALUES (?, ?, ?, ?, ?, 'open')
       ON CONFLICT(out_pubkey) DO UPDATE SET route = excluded.route, amount = excluded.amount, txid = excluded.txid,
         executable_at = excluded.executable_at, state = 'open', rescan_tried = 0, note = NULL
       WHERE queued_mints.state IN ('executed','cancelled','vetoed')",
      &[
        t(&q.out_pubkey),
        n(q.route),
        t(&q.amount.to_string()),
        t(&q.txid),
        n(q.executable_at),
      ],
    )?;
    Ok(())
  }
  pub fn queued_mints(&self, states: &[QueuedMintState]) -> Result<Vec<QueuedMintRow>> {
    let marks = states.iter().map(|_| "?").collect::<Vec<_>>().join(",");
    let params: Vec<SqlValue> = states.iter().map(|s| t(s.as_str())).collect();
    self
      .all(
        &format!("SELECT * FROM queued_mints WHERE state IN ({marks}) ORDER BY executable_at"),
        &params,
      )?
      .iter()
      .map(to_queued)
      .collect()
  }
  pub fn update_queued_mint(&self, out_pubkey: &str, patch: &QueuedMintPatch) -> Result<()> {
    let Some(cur) = self.one("SELECT * FROM queued_mints WHERE out_pubkey = ?", &[t(out_pubkey)])? else {
      return Err(Error::fail_closed(format!("queued mint {out_pubkey} not found")));
    };
    let q = to_queued(&cur)?;
    let note = match &patch.note {
      None => q.note,
      Some(note) => note.clone(),
    };
    self.run(
      "UPDATE queued_mints SET state = ?, rescan_tried = ?, note = ? WHERE out_pubkey = ?",
      &[
        t(patch.state.unwrap_or(q.state).as_str()),
        flag(patch.rescan_tried.unwrap_or(q.rescan_tried)),
        ot(note.as_deref()),
        t(out_pubkey),
      ],
    )?;
    Ok(())
  }

  // --- spends (reserve reporting) ------------------------------------------------------------------
  pub fn put_spend(&self, key_image: &str, txid: &str, block_height: Option<i64>) -> Result<()> {
    self.run(
      "INSERT INTO spends (key_image, txid, block_height) VALUES (?, ?, ?) ON CONFLICT(key_image) DO UPDATE SET txid = excluded.txid, block_height = excluded.block_height",
      &[t(key_image), t(txid), on(block_height)],
    )?;
    Ok(())
  }
  /// Key image -> where it was spent, in the order of the rows (a JavaScript `Map` keeps that order).
  pub fn spends(&self) -> Result<IndexMap<String, SpendRow>> {
    let mut out = IndexMap::new();
    for r in self.all("SELECT * FROM spends", &[])? {
      out.insert(
        r.text("key_image")?,
        SpendRow {
          txid: r.text("txid")?,
          block_height: r.opt_int("block_height")?,
        },
      );
    }
    Ok(out)
  }
}

impl NonceStore for Store {
  fn use_nonce(&self, sender: &str, nonce: &str, ts: i64) -> Result<bool> {
    Store::use_nonce(self, sender, nonce, ts)
  }
  fn prune_nonces(&self, older_than: i64) -> Result<()> {
    Store::prune_nonces(self, older_than)
  }
}

#[cfg(test)]
#[allow(
  clippy::panic,
  clippy::unwrap_used,
  clippy::expect_used,
  clippy::indexing_slicing,
  clippy::arithmetic_side_effects
)]
mod tests {
  //! Direct tests of the rules the store enforces, and the store-only cases of
  //! `signer/test/unit/ledger.test.ts` ("conservation ledger: the record itself").
  use super::*;
  use crate::rt::system_clock;
  use std::sync::atomic::AtomicU64;
  use std::sync::Arc;

  const XMR: u64 = 1_000_000_000_000;

  fn hex32(n: u64) -> String {
    format!("{n:064x}")
  }
  fn u(n: u64) -> U256 {
    U256::from_u64(n)
  }
  fn memory() -> Store {
    Store::new(":memory:", system_clock()).unwrap()
  }
  fn temp_file(tag: &str) -> String {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let unique = format!(
      "{tag}-{}-{}-{}",
      std::process::id(),
      system_clock()(),
      NEXT.fetch_add(1, Ordering::SeqCst)
    );
    std::env::temp_dir()
      .join(unique)
      .join("signer.sqlite")
      .to_string_lossy()
      .into_owned()
  }
  fn raw(file: &str) -> Connection {
    Connection::open(file).unwrap()
  }
  fn raw_err(db: &Connection, sql: &str) -> String {
    sql_err(db.execute_batch(sql).unwrap_err()).to_string()
  }
  fn deposit(n: u64, amount: u64) -> NewDeposit {
    NewDeposit {
      out_pubkey: hex32(n),
      txid: hex32(100 + n),
      global_index: n as i64,
      major: 0,
      minor: 1,
      amount,
      block_height: 10,
      block_hash: hex32(7),
      unlock_time: 0,
      state: DepositState::Confirming,
      reason: None,
      duplicate: false,
    }
  }
  /// A co-signer set that pays the withdrawals `ids` an amount of `amount` each.
  fn set(id: &str, ids: &[&str], amount: &str) -> NewPayoutSet {
    NewPayoutSet {
      set_id: id.to_string(),
      role: SetRole::Cosigner,
      leader: "0xl".to_string(),
      slot: 1,
      state: SetState::Signing,
      plan: SetPlan {
        withdrawals: ids
          .iter()
          .map(|w| PlanItem {
            id: (*w).to_string(),
            address: "A".to_string(),
            amount: amount.to_string(),
          })
          .collect(),
        self_payments: vec![],
      },
      inputs: vec![],
      extra: "01".to_string(),
      fee: 1,
      txset: None,
      complete: false,
      txid: None,
      txid_own: false,
      tx_key: None,
      conflict_txid: None,
      note: None,
    }
  }
  fn kinds(s: &Store, reference: &str) -> Vec<&'static str> {
    s.ledger_entries(Some(reference))
      .unwrap()
      .iter()
      .map(|e| e.kind.as_str())
      .collect()
  }
  fn totals(s: &Store) -> (u128, u128) {
    let t = s.ledger_totals().unwrap();
    (t.verified_in, t.signed_out)
  }

  // --- ledger.test.ts, "conservation ledger: the record itself" ---------------------------------------

  #[test]
  fn is_append_only_and_a_start_refuses_totals_that_do_not_match() {
    // is append-only: the database refuses to change or delete an entry, and a start refuses totals that do not match
    let file = temp_file("sg-ledger");
    let s = Store::new(&file, system_clock()).unwrap();
    assert!(s.ledger_deposit(&hex32(1), 5, None).unwrap());
    assert!(s.ledger_funding("f", 7, "test").unwrap());
    assert!(!s.ledger_deposit(&hex32(1), 5, None).unwrap());
    assert!(!s.ledger_funding("f", 7, "test").unwrap());
    assert_eq!(totals(&s), (12, 0));
    s.close().unwrap();
    let db = raw(&file);
    assert_eq!(
      raw_err(&db, "UPDATE ledger SET amount = '500'"),
      "the conservation ledger is append-only"
    );
    assert_eq!(
      raw_err(&db, "DELETE FROM ledger"),
      "the conservation ledger is append-only"
    );
    // Somebody raises the stored total without an entry that explains it.
    db.execute_batch("UPDATE meta SET value = '999' WHERE key = 'ledger_in'")
      .unwrap();
    db.close().unwrap();
    let e = Store::new(&file, system_clock()).err().unwrap();
    assert!(e.is_fail_closed());
    assert_eq!(
      e.to_string(),
      "conservation ledger: the stored totals do not match the entries"
    );
  }

  #[test]
  fn a_payout_is_counted_in_the_same_transaction_that_binds_its_withdrawals() {
    // a payout is counted in the same transaction that binds its withdrawals: a refusal leaves no record at all
    let s = memory();
    s.ledger_deposit(&hex32(1), 10, None).unwrap();
    s.record_set(&set("s1", &["1"], "6"), 6).unwrap();
    let e = s.record_set(&set("s2", &["2"], "6"), 6).unwrap_err();
    assert_eq!(
      e,
      Error::LedgerRefusal {
        amount: 6,
        verified_in: 10,
        signed_out: 6
      }
    );
    assert_eq!(
      e.to_string(),
      "conservation ledger: signed out 6 + this payout 6 would exceed verified in 10"
    );
    assert_eq!(s.get_set("s2").unwrap(), None);
    assert_eq!(s.bound_set(&u(2)).unwrap(), None);
    assert_eq!(s.withdrawal_lock(&u(2)).unwrap(), None);
    assert!(matches!(
      s.record_set(&set("s3", &["3"], "6"), 0).unwrap_err(),
      Error::LedgerRefusal { amount: 0, .. }
    ));
    s.record_set(&set("s4", &["4"], "6"), 4).unwrap();
    assert_eq!(totals(&s), (10, 10));
    // A released set that is armed again is counted again, and refused when the room is gone.
    s.release_set("s1", SetState::Failed, "no share").unwrap();
    s.record_set(&set("s5", &["5"], "6"), 6).unwrap();
    assert!(matches!(s.rearm_set("s1", 2).unwrap_err(), Error::LedgerRefusal { .. }));
    assert_eq!(s.get_set("s1").unwrap().unwrap().state, SetState::Failed);
  }

  #[test]
  fn a_store_from_before_the_ledger_carries_over_what_it_attested_and_what_it_signed() {
    let file = temp_file("sg-ledger");
    let s = Store::new(&file, system_clock()).unwrap();
    for (n, attested) in [(1u64, true), (2, false), (3, true)] {
      let d = s.insert_deposit(&deposit(n, n * XMR)).unwrap();
      if attested {
        s.set_deposit_state(d.id, DepositState::Attested, None).unwrap();
      }
    }
    s.close().unwrap();
    // Take the file back to schema 3: no ledger table, as an older program left it.
    let db = raw(&file);
    db.execute_batch("DROP TRIGGER ledger_no_update; DROP TRIGGER ledger_no_delete; DROP TABLE ledger; DELETE FROM meta WHERE key LIKE 'ledger_%'; PRAGMA user_version = 3;").unwrap();
    db.execute_batch(
      r#"INSERT INTO payout_sets (set_id, role, leader, slot, state, plan, inputs, extra, fee, created, updated) VALUES
      ('live', 'cosigner', '0xl', 1, 'signed', '{"withdrawals":[{"id":"1","address":"A","amount":"1500000000000"}],"selfPayments":[]}', '[]', '01', '5', 1, 1),
      ('dead', 'cosigner', '0xl', 1, 'failed', '{"withdrawals":[{"id":"2","address":"A","amount":"900"}],"selfPayments":[]}', '[]', '01', '5', 1, 1),
      ('seen', 'observer', '0xl', 0, 'confirmed', '{"withdrawals":[{"id":"3","address":"A","amount":"500000000000"}],"selfPayments":[]}', '[]', '01', '5', 1, 1)"#,
    )
    .unwrap();
    db.close().unwrap();
    let t = Store::new(&file, system_clock()).unwrap();
    assert_eq!(t.schema_version().unwrap(), 4);
    assert_eq!(totals(&t), (4 * u128::from(XMR), 2 * u128::from(XMR)));
    let mut entries: Vec<String> = t
      .ledger_entries(None)
      .unwrap()
      .iter()
      .map(|e| format!("{}:{}", e.kind, &e.r#ref[e.r#ref.len() - 4..]))
      .collect();
    entries.sort();
    assert_eq!(
      entries,
      vec!["deposit:0001", "deposit:0003", "observed:seen", "payout:live"]
    );
    assert!(t
      .ledger_entries(None)
      .unwrap()
      .iter()
      .all(|e| e.note.as_deref() == Some("carried over from the store")));
    t.close().unwrap();
  }

  // --- migrations ---------------------------------------------------------------------------------------

  #[test]
  fn a_store_of_schema_1_is_migrated_step_by_step() {
    let file = temp_file("sg-migrate");
    std::fs::create_dir_all(std::path::Path::new(&file).parent().unwrap()).unwrap();
    let db = raw(&file);
    db.execute_batch(MIGRATIONS[0]).unwrap();
    db.execute_batch(&format!(
      "INSERT INTO deposits (out_pubkey, txid, global_index, major, minor, amount, block_height, block_hash, unlock_time, state, first_seen, updated)
         VALUES ('{k}', 'tx', 1, 0, 1, '18446744073709551615', 10, 'bh', '0', 'minted', 1, 1);
       INSERT INTO attestations (out_pubkey, epoch, signature, created) VALUES ('{k}', 1, '0xv1', 1);
       INSERT INTO withdrawals (id, requester, amount, xmr_address, block_number, decision, created) VALUES ('5', '0xr', '9', 'A', '3', 'pay', 1);
       PRAGMA user_version = 1;",
      k = hex32(1)
    ))
    .unwrap();
    db.close().unwrap();
    let s = Store::new(&file, system_clock()).unwrap();
    assert_eq!(s.schema_version().unwrap(), 4);
    // Schema 2 drops the v1 signatures.
    assert_eq!(s.attestation_count(&hex32(1)).unwrap(), 0);
    let d = s.live_deposit(&hex32(1)).unwrap().unwrap();
    assert_eq!(
      (
        d.amount,
        d.state,
        d.recipient,
        d.required_confirmations,
        d.window_amount
      ),
      (u64::MAX, DepositState::Minted, None, None, None)
    );
    // A request stored before schema 2 has no timestamp: it reads as 0.
    assert_eq!(s.withdrawal(&u(5)).unwrap().unwrap().requested_at, 0);
    // Schema 4 carries the minted deposit over into the ledger.
    assert_eq!(totals(&s), (u128::from(u64::MAX), 0));
    assert_eq!(kinds(&s, &hex32(1)), vec!["deposit"]);
    s.close().unwrap();
  }

  #[test]
  fn a_store_of_a_newer_program_is_refused() {
    let file = temp_file("sg-migrate");
    Store::new(&file, system_clock()).unwrap().close().unwrap();
    let db = raw(&file);
    db.execute_batch("PRAGMA user_version = 5").unwrap();
    db.close().unwrap();
    let e = Store::new(&file, system_clock()).err().unwrap();
    assert!(e.is_fail_closed());
    assert_eq!(e.to_string(), "database schema 5 is newer than this program (4)");
  }

  #[test]
  fn the_pragmas_of_the_typescript_store_are_set() {
    let file = temp_file("sg-pragma");
    let s = Store::new(&file, system_clock()).unwrap();
    let pragma = |name: &str| s.one(&format!("PRAGMA {name}"), &[]).unwrap().unwrap().0.remove(0).1;
    assert_eq!(pragma("journal_mode"), SqlValue::Text("wal".to_string()));
    assert_eq!(pragma("synchronous"), SqlValue::Integer(2));
    assert_eq!(pragma("foreign_keys"), SqlValue::Integer(1));
    assert_eq!(pragma("busy_timeout"), SqlValue::Integer(5000));
    s.close().unwrap();
    assert_eq!(s.get_meta("k").unwrap_err().to_string(), "database is not open");
    assert_eq!(s.close().unwrap_err().to_string(), "database is not open");
  }

  // --- rules of the schema --------------------------------------------------------------------------------

  #[test]
  fn the_binding_of_a_withdrawal_is_a_primary_key_of_the_schema() {
    let file = temp_file("sg-bind");
    let s = Store::new(&file, system_clock()).unwrap();
    s.ledger_funding("f", 100, "test").unwrap();
    s.record_set(&set("s1", &["1", "2"], "1"), 2).unwrap();
    // Two ids in one new set, one of them bound: nothing of the new set is kept.
    assert_eq!(
      s.record_set(&set("s2", &["3", "1"], "1"), 2).unwrap_err(),
      Error::AlreadyBound {
        withdrawal_id: "1".to_string(),
        set_id: "s1".to_string()
      }
    );
    assert_eq!(
      (
        s.get_set("s2").unwrap(),
        s.bound_set(&u(3)).unwrap(),
        s.withdrawal_lock(&u(3)).unwrap()
      ),
      (None, None, None)
    );
    assert_eq!(kinds(&s, "s2"), Vec::<&str>::new());
    // The same id twice in one set is refused by the primary key, and the whole set with it.
    assert_eq!(
      s.record_set(&set("s3", &["4", "4"], "1"), 2).unwrap_err().to_string(),
      "UNIQUE constraint failed: payout_bindings.withdrawal_id"
    );
    assert_eq!(
      (
        s.get_set("s3").unwrap(),
        s.bound_set(&u(4)).unwrap(),
        s.withdrawal_lock(&u(4)).unwrap()
      ),
      (None, None, None)
    );
    assert_eq!(totals(&s), (100, 2));
    // The same set id twice.
    assert_eq!(
      s.record_set(&set("s1", &["9"], "1"), 1).unwrap_err().to_string(),
      "UNIQUE constraint failed: payout_sets.set_id"
    );
    assert_eq!(s.bound_set(&u(9)).unwrap(), None);
    s.close().unwrap();
    // Also a program that writes past the store cannot bind an id twice, or to a set that does not exist.
    let db = raw(&file);
    db.execute_batch("PRAGMA foreign_keys = ON").unwrap();
    assert_eq!(
      raw_err(
        &db,
        "INSERT INTO payout_bindings (withdrawal_id, set_id) VALUES ('1', 's1')"
      ),
      "UNIQUE constraint failed: payout_bindings.withdrawal_id"
    );
    assert_eq!(
      raw_err(
        &db,
        "INSERT INTO payout_bindings (withdrawal_id, set_id) VALUES ('77', 'nope')"
      ),
      "FOREIGN KEY constraint failed"
    );
    assert_eq!(raw_err(&db, "INSERT INTO paid_txids (txid, ids_hash) VALUES ('t', 'a'); INSERT INTO paid_txids (txid, ids_hash) VALUES ('t', 'b')"), "UNIQUE constraint failed: paid_txids.txid");
  }

  #[test]
  fn deposits_one_live_row_per_key_and_only_the_allowed_state_changes() {
    let s = memory();
    let d = s.insert_deposit(&deposit(1, 5)).unwrap();
    assert_eq!(
      (
        d.id,
        d.state,
        d.duplicate,
        d.note.clone(),
        d.recipient.clone(),
        d.required_confirmations,
        d.window_amount
      ),
      (1, DepositState::Confirming, false, None, None, None, None)
    );
    // The same output again.
    assert_eq!(
      s.insert_deposit(&deposit(1, 5)).unwrap_err().to_string(),
      "UNIQUE constraint failed: deposits.out_pubkey"
    );
    assert!(s.has_deposit_record(&hex32(1), &hex32(101), 1).unwrap());
    assert!(!s.has_deposit_record(&hex32(1), &hex32(101), 2).unwrap());
    // A duplicate must be rejected, and a rejected duplicate can never change state.
    let dup = s
      .insert_deposit(&NewDeposit {
        txid: hex32(9),
        duplicate: true,
        state: DepositState::Rejected,
        reason: Some("dup".to_string()),
        ..deposit(1, 5)
      })
      .unwrap();
    assert!(dup.duplicate);
    for state in [
      DepositState::Confirming,
      DepositState::Attested,
      DepositState::Minted,
      DepositState::Rejected,
    ] {
      assert_eq!(
        s.set_deposit_state(dup.id, state, None).unwrap_err().to_string(),
        format!("deposit {}: illegal state change to {state}", dup.id)
      );
    }
    assert_eq!(
      s.demote_deposit(dup.id, "x").unwrap_err().to_string(),
      format!(
        "deposit {}: only a deposit that is not attested yet can lose to a duplicate",
        dup.id
      )
    );
    assert_eq!(
      s.set_deposit_state(99, DepositState::Attested, None)
        .unwrap_err()
        .to_string(),
      "deposit 99: illegal state change to attested"
    );
    // The lane and the block are recorded only while the deposit is confirming.
    s.set_deposit_lane(d.id, 10, u64::MAX).unwrap();
    s.move_deposit(d.id, 11, "bh2").unwrap();
    s.set_deposit_state(d.id, DepositState::Attested, None).unwrap();
    s.set_deposit_lane(d.id, 30, 1).unwrap();
    s.move_deposit(d.id, 12, "bh3").unwrap();
    let got = s.live_deposit(&hex32(1)).unwrap().unwrap();
    assert_eq!(
      (
        got.required_confirmations,
        got.window_amount,
        got.block_height,
        got.block_hash.as_str()
      ),
      (Some(10), Some(u64::MAX), 11, "bh2")
    );
    // rejected is final; confirming -> rejected -> anything is refused.
    let r = s.insert_deposit(&deposit(2, 5)).unwrap();
    s.set_deposit_state(r.id, DepositState::Rejected, Some("unlock time"))
      .unwrap();
    assert_eq!(
      s.live_deposit(&hex32(2)).unwrap().unwrap().reason.as_deref(),
      Some("unlock time")
    );
    assert!(s
      .set_deposit_state(r.id, DepositState::Confirming, None)
      .unwrap_err()
      .is_fail_closed());
    assert!(s
      .set_deposit_state(r.id, DepositState::Attested, None)
      .unwrap_err()
      .is_fail_closed());
    // A rejected live deposit can still lose to a duplicate.
    s.demote_deposit(r.id, "duplicate output key").unwrap();
    assert_eq!(s.live_deposit(&hex32(2)).unwrap(), None);
    // Notes.
    s.set_deposit_note(d.id, Some("parked: é x")).unwrap();
    assert_eq!(s.deposits_with_note("parked: é").unwrap().len(), 1);
    assert_eq!(s.deposits_with_note("parked: x").unwrap().len(), 0);
    s.set_deposit_note(d.id, None).unwrap();
    assert_eq!(s.deposits_with_note("").unwrap().len(), 0);
    assert_eq!(s.deposits_in_state(DepositState::Attested).unwrap().len(), 1);
    assert_eq!(s.deposits_in_state(DepositState::Rejected).unwrap().len(), 0);
    assert_eq!(s.deposits_by_route(1).unwrap().len(), 3);
    assert_eq!(s.deposits_by_route(2).unwrap().len(), 0);
  }

  #[test]
  fn one_signature_per_key_epoch_and_attempt_and_epochs_are_sqlite_integers() {
    let file = temp_file("sg-att");
    let s = Store::new(&file, system_clock()).unwrap();
    assert_eq!(s.attestation(&hex32(1), 1, 0).unwrap(), None);
    assert_eq!(s.first_attempt(&hex32(1), 1).unwrap(), None);
    assert_eq!(s.latest_attestation(&hex32(1)).unwrap(), None);
    assert_eq!(s.put_attestation(&hex32(1), 1, 2, "0xa").unwrap(), "0xa");
    assert_eq!(s.put_attestation(&hex32(1), 1, 2, "0xb").unwrap(), "0xa");
    assert_eq!(s.put_attestation(&hex32(1), 1, 1, "0xc").unwrap(), "0xc");
    assert_eq!(s.first_attempt(&hex32(1), 1).unwrap(), Some(1));
    assert_eq!(
      s.put_attestation(&hex32(1), MAX_SAFE_INTEGER as u64, 0, "0xsafe")
        .unwrap(),
      "0xsafe"
    );
    assert_eq!(
      s.latest_attestation(&hex32(1)).unwrap().unwrap().epoch,
      MAX_SAFE_INTEGER as u64
    );
    // Above 2^53 the TypeScript store can write and find the signature but not list it; above 2^63 - 1 it cannot bind.
    assert_eq!(
      s.put_attestation(&hex32(2), i64::MAX as u64, 0, "0xmax").unwrap(),
      "0xmax"
    );
    assert_eq!(
      s.attestation(&hex32(2), i64::MAX as u64, 0).unwrap().as_deref(),
      Some("0xmax")
    );
    assert!(matches!(s.latest_attestation(&hex32(2)).unwrap_err(), Error::Range(_)));
    let too_large = [
      s.attestation(&hex32(2), 1 << 63, 0).err(),
      s.put_attestation(&hex32(2), u64::MAX, 0, "x").err(),
      s.first_attempt(&hex32(2), u64::MAX).err(),
      s.refund_sig(&u(1), u64::MAX).err(),
      s.put_refund_sig(&u(1), u64::MAX, "x").err(),
    ];
    for e in too_large {
      assert_eq!(e.unwrap(), Error::other("BigInt value is too large to bind."));
    }
    assert_eq!(s.refund_sig(&u(1), 1).unwrap(), None);
    assert!(!s.has_refund_sig(&u(1)).unwrap());
    assert_eq!(s.put_refund_sig(&U256::MAX, 3, "0xr").unwrap(), "0xr");
    assert_eq!(s.put_refund_sig(&U256::MAX, 3, "0xs").unwrap(), "0xr");
    assert_eq!(s.put_refund_sig(&U256::MAX, 4, "0xt").unwrap(), "0xt");
    s.close().unwrap();
    let db = raw(&file);
    let types: (String, String, String) = db
      .query_row(
        "SELECT typeof(epoch), typeof(attempt), typeof(created) FROM attestations WHERE out_pubkey = ?",
        [hex32(2)],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
      )
      .unwrap();
    assert_eq!(
      types,
      ("integer".to_string(), "integer".to_string(), "integer".to_string())
    );
    let (id, kind): (String, String) = db
      .query_row("SELECT id, typeof(epoch) FROM refund_sigs WHERE epoch = 4", [], |r| {
        Ok((r.get(0)?, r.get(1)?))
      })
      .unwrap();
    assert_eq!((id, kind.as_str()), (U256::MAX.to_string(), "integer"));
    assert_eq!(
      raw_err(
        &db,
        &format!(
          "INSERT INTO attestations (out_pubkey, epoch, attempt, signature, created) VALUES ('{}', 1, 2, 'x', 1)",
          hex32(1)
        )
      ),
      "UNIQUE constraint failed: attestations.out_pubkey, attestations.epoch, attestations.attempt"
    );
    assert_eq!(
      raw_err(
        &db,
        &format!(
          "INSERT INTO refund_sigs (id, epoch, signature) VALUES ('{}', 3, 'x')",
          U256::MAX
        )
      ),
      "UNIQUE constraint failed: refund_sigs.id, refund_sigs.epoch"
    );
  }

  #[test]
  fn rearm_set_binds_a_failed_co_signer_set_again() {
    let s = memory();
    s.ledger_funding("f", 10, "test").unwrap();
    assert_eq!(
      s.rearm_set("nope", 2).unwrap_err().to_string(),
      "payout set nope cannot be signed again"
    );
    s.record_set(&set("s1", &["1", "2"], "2"), 4).unwrap();
    // A signing set keeps its state and its ledger entry; only the slot changes.
    s.rearm_set("s1", 7).unwrap();
    let got = s.get_set("s1").unwrap().unwrap();
    assert_eq!((got.state, got.slot), (SetState::Signing, 7));
    assert_eq!((kinds(&s, "s1"), totals(&s)), (vec!["payout"], (10, 4)));
    s.update_set(
      "s1",
      &SetPatch {
        state: Some(SetState::Signed),
        ..SetPatch::default()
      },
    )
    .unwrap();
    s.rearm_set("s1", 8).unwrap();
    assert_eq!(s.get_set("s1").unwrap().unwrap().state, SetState::Signed);
    // Released as failed: unbound, the amount is given back; armed again: bound, signing, counted again
    // with the sum of the plan's amounts.
    s.release_set("s1", SetState::Failed, "no share").unwrap();
    assert_eq!((s.bound_set(&u(1)).unwrap(), totals(&s)), (None, (10, 0)));
    s.rearm_set("s1", 9).unwrap();
    let got = s.get_set("s1").unwrap().unwrap();
    assert_eq!(
      (got.state, got.slot, got.note.as_deref()),
      (SetState::Signing, 9, Some("no share"))
    );
    assert_eq!(s.bound_set(&u(1)).unwrap().unwrap().set_id, "s1");
    assert_eq!(s.bound_set(&u(2)).unwrap().unwrap().set_id, "s1");
    assert_eq!(
      (kinds(&s, "s1"), totals(&s)),
      (vec!["payout", "payout-void", "payout"], (10, 4))
    );
    // One of its withdrawals went to another set in the meantime: refused, and nothing changes.
    s.release_set("s1", SetState::Failed, "again").unwrap();
    s.record_set(&set("s2", &["2"], "2"), 2).unwrap();
    assert_eq!(
      s.rearm_set("s1", 10).unwrap_err(),
      Error::AlreadyBound {
        withdrawal_id: "2".to_string(),
        set_id: "s2".to_string()
      }
    );
    assert_eq!(s.bound_set(&u(1)).unwrap(), None);
    let after = s.get_set("s1").unwrap().unwrap();
    assert_eq!((after.state, after.slot, totals(&s)), (SetState::Failed, 9, (10, 2)));
    // Not for a set the operator released, a leader's set, an observed set, or a set in a later state.
    s.record_set(&set("s3", &["3"], "1"), 1).unwrap();
    s.release_set("s3", SetState::Released, "operator").unwrap();
    s.record_set(
      &NewPayoutSet {
        role: SetRole::Leader,
        ..set("s4", &["4"], "1")
      },
      1,
    )
    .unwrap();
    s.record_set(
      &NewPayoutSet {
        role: SetRole::Observer,
        ..set("s5", &["5"], "1")
      },
      1,
    )
    .unwrap();
    s.record_set(&set("s6", &["6"], "1"), 1).unwrap();
    s.update_set(
      "s6",
      &SetPatch {
        state: Some(SetState::Confirmed),
        ..SetPatch::default()
      },
    )
    .unwrap();
    for id in ["s3", "s4", "s5", "s6"] {
      let e = s.rearm_set(id, 11).unwrap_err();
      assert!(e.is_fail_closed());
      assert_eq!(e.to_string(), format!("payout set {id} cannot be signed again"));
    }
  }

  #[test]
  fn release_set_unbinds_and_gives_the_amount_back_once() {
    let s = memory();
    s.ledger_funding("f", 10, "test").unwrap();
    assert_eq!(
      s.release_set("nope", SetState::Failed, "x").unwrap_err().to_string(),
      "payout set nope not found"
    );
    s.record_set(&set("s1", &["1", "2"], "2"), 4).unwrap();
    assert!(s.release_set("s1", SetState::Signed, "x").unwrap_err().is_fail_closed());
    assert_eq!(s.get_set("s1").unwrap().unwrap().state, SetState::Signing);
    s.release_set("s1", SetState::Released, "operator: dead").unwrap();
    let got = s.get_set("s1").unwrap().unwrap();
    assert_eq!(
      (got.state, got.note.as_deref()),
      (SetState::Released, Some("operator: dead"))
    );
    assert_eq!((s.bound_set(&u(1)).unwrap(), s.bound_set(&u(2)).unwrap()), (None, None));
    let entries = s.ledger_entries(Some("s1")).unwrap();
    assert_eq!(
      (entries[1].kind, entries[1].amount, entries[1].note.as_deref()),
      (LedgerKind::PayoutVoid, 4, Some("operator: dead"))
    );
    assert_eq!(totals(&s), (10, 0));
    // A second release changes the state and the note, and takes nothing back twice.
    s.release_set("s1", SetState::Failed, "again").unwrap();
    assert_eq!((kinds(&s, "s1"), totals(&s)), (vec!["payout", "payout-void"], (10, 0)));
    // An observed payout stays counted when its set is released: it was never a `payout` entry.
    s.record_set(
      &NewPayoutSet {
        role: SetRole::Observer,
        txid: Some("tx".to_string()),
        ..set("o1", &["5"], "3")
      },
      3,
    )
    .unwrap();
    s.release_set("o1", SetState::Released, "x").unwrap();
    assert_eq!((kinds(&s, "o1"), totals(&s)), (vec!["observed"], (10, 3)));
    assert_eq!(s.ledger_entries(Some("o1")).unwrap()[0].note.as_deref(), Some("tx"));
    // The lock of a withdrawal outlives the set.
    assert_eq!(s.withdrawal_lock(&u(1)).unwrap(), Some(LockKind::Payout));
    assert_eq!(
      s.lock_withdrawal(&u(1), LockKind::Refund).unwrap_err().to_string(),
      "withdrawal 1 is already committed to a payout, not a refund"
    );
  }

  #[test]
  fn update_set_changes_only_the_named_fields() {
    let s = memory();
    s.ledger_funding("f", 10, "test").unwrap();
    assert_eq!(
      s.update_set("nope", &SetPatch::default()).unwrap_err().to_string(),
      "payout set nope not found"
    );
    s.record_set(
      &NewPayoutSet {
        role: SetRole::Leader,
        ..set("s1", &["1"], "1")
      },
      1,
    )
    .unwrap();
    for state in [SetState::Failed, SetState::Released] {
      assert_eq!(
        s.update_set(
          "s1",
          &SetPatch {
            state: Some(state),
            ..SetPatch::default()
          }
        )
        .unwrap_err()
        .to_string(),
        "use releaseSet to unbind a payout set"
      );
    }
    let text = |v: &str| Some(Some(v.to_string()));
    let all = SetPatch {
      state: Some(SetState::Conflicted),
      txset: text("aa"),
      complete: Some(true),
      txid: text("tx"),
      txid_own: Some(true),
      tx_key: text("k"),
      conflict_txid: text("c"),
      note: text("n"),
    };
    s.update_set("s1", &all).unwrap();
    let a = s.get_set("s1").unwrap().unwrap();
    assert_eq!(
      (a.state, a.txset.as_deref(), a.complete, a.txid.as_deref(), a.txid_own),
      (SetState::Conflicted, Some("aa"), true, Some("tx"), true)
    );
    assert_eq!(
      (a.tx_key.as_deref(), a.conflict_txid.as_deref(), a.note.as_deref()),
      (Some("k"), Some("c"), Some("n"))
    );
    assert_eq!(s.leader_set_by_txid("tx").unwrap().unwrap().set_id, "s1");
    // `Some(None)` writes NULL; a field that is not named stays.
    let nulls = SetPatch {
      txset: Some(None),
      complete: Some(false),
      txid: Some(None),
      txid_own: Some(false),
      tx_key: Some(None),
      conflict_txid: Some(None),
      note: Some(None),
      ..SetPatch::default()
    };
    s.update_set("s1", &nulls).unwrap();
    let b = s.get_set("s1").unwrap().unwrap();
    assert_eq!(
      (
        b.state,
        b.txset,
        b.complete,
        b.txid,
        b.txid_own,
        b.tx_key,
        b.conflict_txid,
        b.note
      ),
      (SetState::Conflicted, None, false, None, false, None, None, None)
    );
    assert_eq!(s.sets_in_state(&[SetState::Conflicted]).unwrap().len(), 1);
    assert_eq!(s.sets_in_state(&[]).unwrap().len(), 0);
    assert_eq!(s.sets_in_state(&LIVE_SET_STATES).unwrap().len(), 1);
  }

  #[test]
  fn the_plan_and_the_inputs_are_stored_as_the_json_of_the_typescript_store() {
    let file = temp_file("sg-json");
    let s = Store::new(&file, system_clock()).unwrap();
    s.ledger_funding("f", 10, "test").unwrap();
    let mut x = set("s1", &["1", "2"], "3");
    x.plan.withdrawals[1].address = "a \"quoted\" \\ é\n".to_string();
    x.plan.self_payments = vec!["7".to_string(), "8".to_string()];
    x.inputs = vec![
      SetInput {
        pubkey: "p1".to_string(),
        key_image: "k1".to_string(),
      },
      SetInput {
        pubkey: "p2".to_string(),
        key_image: String::new(),
      },
    ];
    s.record_set(&x, 6).unwrap();
    assert_eq!(s.get_set("s1").unwrap().unwrap().plan, x.plan);
    assert_eq!(s.get_set("s1").unwrap().unwrap().inputs, x.inputs);
    s.close().unwrap();
    let (plan, inputs, fee): (String, String, String) = raw(&file)
      .query_row("SELECT plan, inputs, fee FROM payout_sets", [], |r| {
        Ok((r.get(0)?, r.get(1)?, r.get(2)?))
      })
      .unwrap();
    assert_eq!(
      plan,
      r#"{"withdrawals":[{"id":"1","address":"A","amount":"3"},{"id":"2","address":"a \"quoted\" \\ é\n","amount":"3"}],"selfPayments":["7","8"]}"#
    );
    assert_eq!(
      inputs,
      r#"[{"pubkey":"p1","keyImage":"k1"},{"pubkey":"p2","keyImage":""}]"#
    );
    assert_eq!(fee, "1");
    assert_eq!(SetPlan::default().to_json(), r#"{"withdrawals":[],"selfPayments":[]}"#);
    assert_eq!(SetInput::to_json(&[]), "[]");
    // Key order and extra fields of a stored text do not matter when it is read.
    let read =
      SetPlan::from_json(r#"{"selfPayments":["1"],"withdrawals":[{"amount":"2","id":"9","address":"B","more":1}]}"#)
        .unwrap();
    assert_eq!(
      read,
      SetPlan {
        withdrawals: vec![PlanItem {
          id: "9".to_string(),
          address: "B".to_string(),
          amount: "2".to_string()
        }],
        self_payments: vec!["1".to_string()]
      }
    );
    assert!(SetPlan::from_json(r#"{"withdrawals":[{"id":9,"address":"B","amount":"2"}],"selfPayments":[]}"#).is_err());
    assert!(SetPlan::from_json(r#"{"withdrawals":[]}"#).is_err());
    assert!(SetInput::from_json(r#"[{"pubkey":"p"}]"#).is_err());
  }

  #[test]
  fn insert_queued_mint_replaces_only_a_finished_entry() {
    let s = memory();
    let q = |amount: u64, at: i64| NewQueuedMint {
      out_pubkey: hex32(1),
      route: 3,
      amount: u(amount),
      txid: format!("tx{amount}"),
      executable_at: at,
    };
    s.insert_queued_mint(&q(5, 100)).unwrap();
    // An open or approved entry is kept as it is.
    s.insert_queued_mint(&q(6, 200)).unwrap();
    s.update_queued_mint(
      &hex32(1),
      &QueuedMintPatch {
        state: Some(QueuedMintState::Approved),
        rescan_tried: Some(true),
        note: Some(Some("n".to_string())),
      },
    )
    .unwrap();
    s.insert_queued_mint(&q(7, 300)).unwrap();
    let all = [
      QueuedMintState::Open,
      QueuedMintState::Approved,
      QueuedMintState::Vetoed,
      QueuedMintState::Executed,
      QueuedMintState::Cancelled,
    ];
    let only = |s: &Store| {
      let mut list = s.queued_mints(&all).unwrap();
      assert_eq!(list.len(), 1);
      list.remove(0)
    };
    let kept = only(&s);
    assert_eq!(
      (
        kept.amount,
        kept.txid.as_str(),
        kept.executable_at,
        kept.state,
        kept.rescan_tried,
        kept.note.as_deref()
      ),
      (u(5), "tx5", 100, QueuedMintState::Approved, true, Some("n"))
    );
    // A patch changes only what it names.
    s.update_queued_mint(&hex32(1), &QueuedMintPatch::default()).unwrap();
    assert_eq!(only(&s), kept);
    s.update_queued_mint(
      &hex32(1),
      &QueuedMintPatch {
        note: Some(None),
        ..QueuedMintPatch::default()
      },
    )
    .unwrap();
    assert_eq!(
      (only(&s).note, only(&s).rescan_tried, only(&s).state),
      (None, true, QueuedMintState::Approved)
    );
    // An executed, cancelled or vetoed entry is replaced by the new queue entry and starts again as open.
    for (i, state) in [
      QueuedMintState::Executed,
      QueuedMintState::Cancelled,
      QueuedMintState::Vetoed,
    ]
    .into_iter()
    .enumerate()
    {
      s.update_queued_mint(
        &hex32(1),
        &QueuedMintPatch {
          state: Some(state),
          rescan_tried: Some(true),
          note: Some(Some("old".to_string())),
        },
      )
      .unwrap();
      let amount = 10 + i as u64;
      s.insert_queued_mint(&NewQueuedMint {
        route: 4,
        ..q(amount, 400 + i as i64)
      })
      .unwrap();
      let new = only(&s);
      assert_eq!(
        (new.route, new.amount, new.txid.clone(), new.executable_at),
        (4, u(amount), format!("tx{amount}"), 400 + i as i64)
      );
      assert_eq!(
        (new.state, new.rescan_tried, new.note),
        (QueuedMintState::Open, false, None)
      );
    }
    assert_eq!(s.queued_mints(&[QueuedMintState::Vetoed]).unwrap().len(), 0);
    assert_eq!(s.queued_mints(&[]).unwrap().len(), 0);
    let e = s
      .update_queued_mint(&hex32(2), &QueuedMintPatch::default())
      .unwrap_err();
    assert!(e.is_fail_closed());
    assert_eq!(e.to_string(), format!("queued mint {} not found", hex32(2)));
    // Ordered by the time at which they can be executed.
    s.insert_queued_mint(&NewQueuedMint {
      out_pubkey: hex32(3),
      ..q(1, 50)
    })
    .unwrap();
    assert_eq!(
      s.queued_mints(&all)
        .unwrap()
        .iter()
        .map(|m| m.executable_at)
        .collect::<Vec<_>>(),
      vec![50, 402]
    );
  }

  #[test]
  fn the_ledger_counts_each_reference_once_and_void_entries_take_it_back() {
    let s = memory();
    assert!(s.ledger_is_empty().unwrap());
    assert_eq!(totals(&s), (0, 0));
    assert_eq!(s.ledger_deposit_amount(&hex32(1)).unwrap(), None);
    assert!(!s.ledger_void_deposit(&hex32(1), "x").unwrap());
    assert!(s.ledger_deposit(&hex32(1), 5, Some("first")).unwrap());
    assert!(!s.ledger_is_empty().unwrap());
    assert_eq!(s.ledger_deposit_amount(&hex32(1)).unwrap(), Some(5));
    assert!(s.ledger_void_deposit(&hex32(1), "reorganised").unwrap());
    assert!(!s.ledger_void_deposit(&hex32(1), "reorganised").unwrap());
    assert_eq!(
      (totals(&s), s.ledger_deposit_amount(&hex32(1)).unwrap()),
      ((0, 0), None)
    );
    // Counted again with another amount: the void takes back the newest amount.
    assert!(s.ledger_deposit(&hex32(1), 9, None).unwrap());
    assert!(s.ledger_void_deposit(&hex32(1), "again").unwrap());
    let history: Vec<(&str, u128)> = s
      .ledger_entries(Some(&hex32(1)))
      .unwrap()
      .iter()
      .map(|e| (e.kind.as_str(), e.amount))
      .collect();
    assert_eq!(
      history,
      vec![("deposit", 5), ("deposit-void", 5), ("deposit", 9), ("deposit-void", 9)]
    );
    assert_eq!(totals(&s), (0, 0));
    // Facts: once per reference and kind, whatever the totals say.
    assert!(s.ledger_fact(LedgerKind::Observed, "a", 7, None).unwrap());
    assert!(!s.ledger_fact(LedgerKind::Observed, "a", 7, None).unwrap());
    assert!(s.ledger_fact(LedgerKind::RebuiltOut, "a", 1, Some("n")).unwrap());
    assert!(s
      .ledger_fact(LedgerKind::Sweep, "a", u128::from(u64::MAX), None)
      .unwrap());
    assert_eq!(totals(&s), (0, 8 + u128::from(u64::MAX)));
    for kind in [
      LedgerKind::Deposit,
      LedgerKind::DepositVoid,
      LedgerKind::Funding,
      LedgerKind::Payout,
      LedgerKind::PayoutVoid,
    ] {
      assert!(s.ledger_fact(kind, "b", 1, None).unwrap_err().is_fail_closed());
    }
    assert_eq!(s.ledger_entries(Some("b")).unwrap().len(), 0);
    // An entry that is counted twice (it cannot arise through the program) stops everything that asks.
    s.ledger_insert(LedgerKind::Deposit, "twice", 1, None).unwrap();
    s.ledger_insert(LedgerKind::Deposit, "twice", 1, None).unwrap();
    let e = s.ledger_active(LedgerKind::Deposit, "twice").unwrap_err();
    assert!(e.is_fail_closed());
    assert_eq!(e.to_string(), "conservation ledger: deposit twice is counted 2 times");
    assert_eq!(s.ledger_deposit("twice", 1, None).unwrap_err(), e);
    s.ledger_insert(LedgerKind::Payout, "plus", 1, None).unwrap();
    s.ledger_insert(LedgerKind::PayoutVoid, "minus", 1, None).unwrap();
    assert_eq!(
      s.ledger_active(LedgerKind::Payout, "minus").unwrap_err().to_string(),
      "conservation ledger: payout minus is counted -1 times"
    );
    let seqs: Vec<i64> = s.ledger_entries(None).unwrap().iter().map(|e| e.seq).collect();
    assert_eq!(seqs, (1..=11).collect::<Vec<_>>());
  }

  #[test]
  fn a_start_refuses_a_ledger_that_was_changed_past_the_store() {
    let open = |change: &str| {
      let file = temp_file("sg-tamper");
      let s = Store::new(&file, system_clock()).unwrap();
      s.ledger_deposit(&hex32(1), 5, None).unwrap();
      s.record_set(&set("s1", &["1"], "2"), 2).unwrap();
      s.close().unwrap();
      let db = raw(&file);
      db.execute_batch(change).unwrap();
      db.close().unwrap();
      Store::new(&file, system_clock()).map(|s| s.ledger_totals().unwrap())
    };
    assert_eq!(
      open("SELECT 1").unwrap(),
      LedgerTotals {
        verified_in: 5,
        signed_out: 2
      }
    );
    for change in [
      "UPDATE meta SET value = '6' WHERE key = 'ledger_in'",
      "UPDATE meta SET value = '1' WHERE key = 'ledger_out'",
      "DELETE FROM meta WHERE key = 'ledger_out'",
      "DELETE FROM meta WHERE key LIKE 'ledger_%'",
      "INSERT INTO ledger (kind, ref, amount, created) VALUES ('funding', 'x', '100', 1)",
      "INSERT INTO ledger (kind, ref, amount, created) VALUES ('payout-void', 's1', '2', 1)",
      // Totals and entries agree, but more was taken back than was ever counted.
      "INSERT INTO ledger (kind, ref, amount, created) VALUES ('deposit-void', 'x', '9', 1); UPDATE meta SET value = '-4' WHERE key = 'ledger_in'",
      // The triggers are removed and an entry is changed.
      "DROP TRIGGER ledger_no_update; UPDATE ledger SET amount = '500' WHERE kind = 'deposit'",
      "DROP TRIGGER ledger_no_delete; DELETE FROM ledger WHERE kind = 'payout'",
    ] {
      let e = open(change).err().unwrap();
      assert!(e.is_fail_closed(), "{change}");
      assert_eq!(e.to_string(), "conservation ledger: the stored totals do not match the entries", "{change}");
    }
    assert_eq!(
      open("UPDATE meta SET value = 'abc' WHERE key = 'ledger_in'")
        .err()
        .unwrap()
        .to_string(),
      "Cannot convert abc to a BigInt"
    );
  }

  #[test]
  fn a_payout_is_refused_at_the_first_piconero_beyond_what_came_in() {
    let s = memory();
    s.ledger_funding("f", 10, "test").unwrap();
    s.record_set(&set("s1", &["1"], "1"), 10).unwrap();
    assert_eq!(
      s.record_set(&set("s2", &["2"], "1"), 1).unwrap_err(),
      Error::LedgerRefusal {
        amount: 1,
        verified_in: 10,
        signed_out: 10
      }
    );
    assert!(matches!(
      s.record_set(&set("s2", &["2"], "1"), u128::MAX).unwrap_err(),
      Error::LedgerRefusal { .. }
    ));
    // An observed payout is recorded also beyond the totals.
    s.record_set(
      &NewPayoutSet {
        role: SetRole::Observer,
        ..set("o", &["3"], "1")
      },
      50,
    )
    .unwrap();
    assert_eq!(totals(&s), (10, 60));
    // A set whose id is counted already is not counted again (and not checked again).
    s.ledger_insert(LedgerKind::Payout, "pre", 5, None).unwrap();
    s.record_set(&set("pre", &["4"], "1"), 5).unwrap();
    assert_eq!((kinds(&s, "pre"), totals(&s)), (vec!["payout"], (10, 65)));
    // A withdrawal id that is not a number cannot be locked, so its set is not recorded.
    s.ledger_funding("more", 100, "test").unwrap();
    assert_eq!(
      s.record_set(&set("bad", &["x1"], "1"), 1).unwrap_err().to_string(),
      "Cannot convert x1 to a BigInt"
    );
    assert_eq!((s.get_set("bad").unwrap(), kinds(&s, "bad")), (None, vec![]));
  }

  #[test]
  fn withdrawals_keep_256_bit_values_and_sort_by_id() {
    let s = memory();
    let w = |id: U256, decision: Decision| NewWithdrawal {
      id,
      requester: "0xR".to_string(),
      amount: U256::MAX,
      xmr_address: "A".to_string(),
      block_number: u64::MAX,
      requested_at: u64::MAX,
      decision,
      reason: Some("why".to_string()),
    };
    let big = U256::from_dec_str("100000000000000000000000000000000000000000").unwrap();
    for id in [u(10), big, u(9), u(100)] {
      assert!(s.insert_withdrawal(&w(id, Decision::Pay)).unwrap());
    }
    assert!(s.insert_withdrawal(&w(u(5), Decision::Refund)).unwrap());
    // By value, not by text ("10" < "9" as text).
    assert_eq!(
      s.pending_withdrawals(Decision::Pay)
        .unwrap()
        .iter()
        .map(|x| x.id)
        .collect::<Vec<_>>(),
      vec![u(9), u(10), u(100), big]
    );
    assert_eq!(s.pending_withdrawals(Decision::Refund).unwrap().len(), 1);
    let got = s.withdrawal(&big).unwrap().unwrap();
    assert_eq!(
      (
        got.amount,
        got.block_number,
        got.requested_at,
        got.reason.as_deref(),
        got.xmr_txid.clone()
      ),
      (U256::MAX, u64::MAX, u64::MAX, Some("why"), None)
    );
    assert_eq!(s.withdrawal(&u(1)).unwrap(), None);
    s.set_withdrawal_status(&big, ChainStatus::Refunded, None).unwrap();
    s.set_withdrawal_status(&u(9), ChainStatus::Paid, Some("tx")).unwrap();
    s.set_withdrawal_status(&u(10), ChainStatus::Paid, Some("tx")).unwrap();
    assert_eq!(s.pending_withdrawals(Decision::Pay).unwrap().len(), 1);
    // 2 * (2^256 - 1) does not fit: an error, never a wrapped sum.
    assert!(s.paid_by("tx").unwrap_err().is_fail_closed());
    assert_eq!(s.withdrawal_lock(&big).unwrap(), None);
    s.lock_withdrawal(&big, LockKind::Payout).unwrap();
    assert_eq!(
      s.lock_withdrawal(&big, LockKind::Refund).unwrap_err().to_string(),
      format!("withdrawal {big} is already committed to a payout, not a refund")
    );
  }

  #[test]
  fn meta_ceremony_spends_and_nonces() {
    let s = memory();
    assert_eq!(s.get_meta("a").unwrap(), None);
    s.set_meta("a", "1").unwrap();
    s.set_meta("a", "2").unwrap();
    assert_eq!(s.get_meta("a").unwrap().as_deref(), Some("2"));
    for key in ["p:b", "p:a", "p", "q:a", "\u{1d11e}:x", "\u{1d11e}y"] {
      s.set_meta(key, key).unwrap();
    }
    assert_eq!(
      s.meta_with_prefix("p:")
        .unwrap()
        .iter()
        .map(|m| m.key.as_str())
        .collect::<Vec<_>>(),
      vec!["p:a", "p:b"]
    );
    assert_eq!(s.meta_with_prefix("").unwrap().len(), 7);
    // store.ts binds the UTF-16 length of the prefix while SQLite counts characters: a prefix with a
    // character outside the basic plane matches nothing there, and nothing here.
    assert_eq!(s.meta_with_prefix("\u{1d11e}:").unwrap().len(), 0);
    assert_eq!(s.ceremony_infos().unwrap(), Vec::<String>::new());
    s.put_ceremony(0, "a").unwrap();
    s.put_ceremony(1, "b").unwrap();
    assert_eq!(s.ceremony_infos().unwrap(), vec!["a", "b"]);
    assert_eq!(
      s.put_ceremony(1, "c").unwrap_err().to_string(),
      "UNIQUE constraint failed: ceremony.stage"
    );
    s.put_ceremony(3, "d").unwrap();
    let e = s.ceremony_infos().unwrap_err();
    assert!(e.is_fail_closed());
    assert_eq!(e.to_string(), "ceremony record has a gap");
    s.put_spend("k2", "tx1", None).unwrap();
    s.put_spend("k1", "tx2", Some(7)).unwrap();
    s.put_spend("k2", "tx3", Some(9)).unwrap();
    let spends = s.spends().unwrap();
    assert_eq!(spends.keys().map(String::as_str).collect::<Vec<_>>(), vec!["k2", "k1"]);
    assert_eq!(
      spends["k2"],
      SpendRow {
        txid: "tx3".to_string(),
        block_height: Some(9)
      }
    );
    let nonces: &dyn NonceStore = &s;
    assert!(nonces.use_nonce("0xAB", "n", 10).unwrap());
    assert!(!nonces.use_nonce("0xab", "n", 11).unwrap());
    nonces.prune_nonces(10).unwrap();
    assert!(!nonces.use_nonce("0xab", "n", 11).unwrap());
    nonces.prune_nonces(11).unwrap();
    assert!(nonces.use_nonce("0xab", "n", 11).unwrap());
  }

  // --- transactions ---------------------------------------------------------------------------------------

  #[test]
  fn a_transaction_inside_a_transaction_joins_it() {
    let s = memory();
    // The inner one ends well, the outer one fails afterwards: everything is rolled back.
    let out: Result<()> = s.tx(|| {
      s.set_meta("a", "1")?;
      s.tx(|| s.set_meta("b", "2"))?;
      assert!(s.ledger_funding("f", 5, "inner")?);
      assert_eq!(s.get_meta("b")?.as_deref(), Some("2"));
      Err(Error::fail_closed("stop"))
    });
    assert_eq!(out.unwrap_err().to_string(), "stop");
    assert_eq!(
      (
        s.get_meta("a").unwrap(),
        s.get_meta("b").unwrap(),
        s.ledger_is_empty().unwrap()
      ),
      (None, None, true)
    );
    // The inner one fails and the outer one goes on: the outer one decides (one transaction, as in store.ts).
    let out: Result<i64> = s.tx(|| {
      s.set_meta("a", "1")?;
      let inner: Result<()> = s.tx(|| {
        s.set_meta("b", "2")?;
        Err(Error::other("inner"))
      });
      assert!(inner.is_err());
      Ok(7)
    });
    assert_eq!(out.unwrap(), 7);
    assert_eq!(
      (s.get_meta("a").unwrap().as_deref(), s.get_meta("b").unwrap().as_deref()),
      (Some("1"), Some("2"))
    );
    // After a rollback the next transaction starts cleanly, and a failing statement inside rolls back too.
    let out: Result<()> = s.tx(|| {
      s.set_meta("c", "3")?;
      s.put_ceremony(0, "x")?;
      s.put_ceremony(0, "y")
    });
    assert_eq!(out.unwrap_err().to_string(), "UNIQUE constraint failed: ceremony.stage");
    assert_eq!((s.get_meta("c").unwrap(), s.ceremony_infos().unwrap().len()), (None, 0));
    s.tx(|| s.set_meta("c", "4")).unwrap();
    assert_eq!(s.get_meta("c").unwrap().as_deref(), Some("4"));
  }

  #[test]
  fn another_thread_waits_until_an_open_transaction_is_closed() {
    let s = Arc::new(memory());
    let (started_tx, started_rx) = std::sync::mpsc::channel::<()>();
    let other = {
      let s = Arc::clone(&s);
      std::thread::spawn(move || {
        started_rx.recv().unwrap();
        // Runs only after the transaction of the first thread: it sees its result, never a half of it.
        let seen = s.get_meta("k").unwrap();
        s.tx(|| s.set_meta("other", "1")).unwrap();
        seen
      })
    };
    let out: Result<()> = s.tx(|| {
      s.set_meta("k", "half")?;
      started_tx.send(()).unwrap();
      std::thread::sleep(std::time::Duration::from_millis(100));
      assert_eq!(s.get_meta("other")?, None);
      Err(Error::other("stop"))
    });
    assert!(out.is_err());
    assert_eq!(other.join().unwrap(), None);
    assert_eq!(s.get_meta("other").unwrap().as_deref(), Some("1"));
  }

  #[test]
  fn the_texts_of_the_enums_are_those_of_the_typescript_signer() {
    assert_eq!(
      [
        DepositState::Confirming,
        DepositState::Attested,
        DepositState::Minted,
        DepositState::Rejected
      ]
      .map(|x| x.as_str()),
      ["confirming", "attested", "minted", "rejected"]
    );
    assert_eq!(
      LIVE_SET_STATES.map(|x| x.as_str()),
      ["signing", "signed", "confirmed", "paid", "conflicted"]
    );
    assert_eq!(
      [SetState::Released, SetState::Failed].map(|x| x.as_str()),
      ["released", "failed"]
    );
    assert_eq!(
      [SetRole::Leader, SetRole::Cosigner, SetRole::Observer].map(|x| x.as_str()),
      ["leader", "cosigner", "observer"]
    );
    assert_eq!([Decision::Pay, Decision::Refund].map(|x| x.as_str()), ["pay", "refund"]);
    assert_eq!(
      [ChainStatus::Pending, ChainStatus::Paid, ChainStatus::Refunded].map(|x| x.as_str()),
      ["pending", "paid", "refunded"]
    );
    assert_eq!(
      [LockKind::Payout, LockKind::Refund].map(|x| x.as_str()),
      ["payout", "refund"]
    );
    let queued = [
      QueuedMintState::Open,
      QueuedMintState::Approved,
      QueuedMintState::Vetoed,
      QueuedMintState::Executed,
      QueuedMintState::Cancelled,
    ];
    assert_eq!(
      queued.map(|x| x.as_str()),
      ["open", "approved", "vetoed", "executed", "cancelled"]
    );
    let kinds = [
      LedgerKind::Deposit,
      LedgerKind::DepositVoid,
      LedgerKind::Funding,
      LedgerKind::Payout,
      LedgerKind::PayoutVoid,
      LedgerKind::Observed,
      LedgerKind::RebuiltOut,
      LedgerKind::Sweep,
    ];
    assert_eq!(
      kinds.map(|x| x.as_str()),
      [
        "deposit",
        "deposit-void",
        "funding",
        "payout",
        "payout-void",
        "observed",
        "rebuilt-out",
        "sweep"
      ]
    );
    for kind in kinds {
      assert_eq!(LedgerKind::parse(kind.as_str()), Some(kind));
      assert_eq!(kind.to_string(), kind.as_str());
    }
    assert_eq!(
      (
        SetState::parse("Signed"),
        DepositState::parse(""),
        LedgerKind::parse("void")
      ),
      (None, None, None)
    );
    // The CHECK constraints of the schema refuse a text the program does not know, and STRICT a wrong type.
    let s = memory();
    assert_eq!(
      s.exec("INSERT INTO ledger (kind, ref, amount, created) VALUES ('other', 'x', '1', 1)").unwrap_err().to_string(),
      "CHECK constraint failed: kind IN ('deposit','deposit-void','funding','payout','payout-void','observed','rebuilt-out','sweep')"
    );
    assert_eq!(
      s.exec("INSERT INTO peer_nonces (sender, nonce, ts) VALUES ('a', 'b', 'abc')")
        .unwrap_err()
        .to_string(),
      "cannot store TEXT value in INTEGER column peer_nonces.ts"
    );
  }
}
