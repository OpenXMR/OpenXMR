// SPDX-License-Identifier: GPL-3.0-or-later
//! Withdrawal processor (port of `signer/src/withdrawals/processor.ts`; SPEC 5.2, tasks SG-16 to SG-20):
//! leader rounds, co-signing, and settlement.
//!
//! One round, run by the leader of a time slot:
//!   1. sync-data exchange among at least M signers (all at the same height with identical output lists);
//!   2. the backend builds the proposal; the leader checks its own proposal like any co-signer;
//!   3. the set and its withdrawal ids are written to the store, then sent to co-signers;
//!   4. each co-signer verifies the proposal against its own view (plan.rs), writes its own record, signs;
//!   5. the leader submits; after PAYOUT_CONFIRMATIONS the signers of the set sign `WithdrawalsPaid`.
//!
//! Step 4 has two shapes, chosen by the backend (`vault.commit_round()`):
//!   - chain (wallet-RPC multisig): `payout/sign` carries the growing transaction set from co-signer to
//!     co-signer; each one verifies, records and signs in one request;
//!   - rounds (threshold signatures, oxide backend): `payout/prepare` makes a co-signer verify, record and
//!     answer with its commitment; `payout/sign` then carries the commitments of all signers of the attempt
//!     and returns a signature share; the leader's backend completes the transaction. With one signer
//!     there is no co-signer and both rounds are local.
//!
//! Never pay twice: a withdrawal id is bound to at most one payout set per signer, and the binding is
//! committed to disk before a signature or share is asked of the backend (co-signer) or before the set is
//! sent (leader). A binding ends only when no signature of this signer ever left the process, or by an
//! operator (RUNBOOK.md, "A stuck payout"). Nothing here builds a second payout for a bound withdrawal.
//! In rounds mode a leader does repeat the signing rounds for the SAME proposal: every transaction they
//! can produce spends the same inputs, so at most one of them can ever be mined.

use crate::config::{sort_addresses, Config};
use crate::context::{outcome_of, record_objections, record_peer, running, Ctx, PeerOutcome, Running};
use crate::error::{Error, Result};
use crate::evm::eip712::{to_bytes32, try_requests_hash};
use crate::evm::{sort_signatures, BridgeMessage, WithdrawalStatus};
use crate::peer::transport::PeerServer;
use crate::relayer::collect_signatures;
use crate::rt;
use crate::store::{
  Decision, LedgerKind, LockKind, NewPayoutSet, PayoutSet, PlanItem, SetInput, SetPatch, SetPlan, SetRole, SetState,
  LIVE_SET_STATES,
};
use crate::u256::U256;
use crate::util::{
  as_array, as_int, as_object, as_string, big_num, dec_to_big, field, is_lower_hex_of, js_num, to_i64, u128_num, JsNum,
  Obj,
};
use crate::vault::backend::{exclusive, get_tx, BySigner, Destination, TransferDescription, TxInfo, VaultOutput};
use crate::withdrawals::leader::{accepts_leader, leader_of, seconds_left_in_slot, slot_of};
use crate::withdrawals::plan::{
  fee_shares, is_integrated, outputs_digest, plan_self_payments, select_batch, verify_transfer, Payable,
  SelfPaymentInput, Verified, VerifyInput, VerifyResult, MAX_DESTINATIONS,
};
use crate::withdrawals::reader::{request_hash_of, WithdrawalReader};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};

const LAST_ROUND: &str = "last_round_slot";
const LAST_EXPORT: &str = "last_export_slot";
static NULL: Value = Value::Null;
/// One job of `rt::parallel`.
type Job<'a, T> = Box<dyn FnOnce() -> T + Send + 'a>;

/// Meta key: a signature share of a co-signer may exist for this leader set (rounds mode).
fn shares_out_key(set_id: &str) -> String {
  format!("shares_out:{set_id}")
}
fn lc(a: &str) -> String {
  a.to_lowercase()
}
/// `/^([0-9a-f]{2})+$/`
fn is_hex(s: &str) -> bool {
  !s.is_empty() && s.len().is_multiple_of(2) && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn same_set(a: &[String], b: &[String]) -> bool {
  let unique = a.iter().enumerate().all(|(i, x)| !a.iter().take(i).any(|y| y == x));
  a.len() == b.len() && unique && a.iter().all(|x| b.contains(x))
}
/// The transaction public key at the start of `tx_extra` ("01" + 32 bytes; `/^01[0-9a-f]{64}/`). A
/// proposal has one random transaction key, so all its completions share this value. The rest of the
/// extra is not compared: a transaction with two outputs carries a dummy payment id that is encrypted
/// only in the final transaction (observed: the description and the mined transaction differ in those 8 bytes).
fn tx_pub_key(extra: &str) -> Option<&str> {
  let head = extra.get(..66)?;
  let key = head.strip_prefix("01")?;
  if key.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
    Some(head)
  } else {
    None
  }
}
/// True when `tx` is a completion of the proposal recorded as `s`: same inputs and same transaction key.
fn is_completion(tx: &TxInfo, s: &PayoutSet) -> bool {
  let inputs: Vec<String> = s.inputs.iter().map(|i| i.key_image.clone()).collect();
  tx_pub_key(&tx.extra).is_some() && tx_pub_key(&tx.extra) == tx_pub_key(&s.extra) && same_set(&tx.key_images, &inputs)
}
fn refuse(code: &str, message: impl Into<String>) -> Error {
  Error::refusal(code, message)
}
/// A list of decimal numbers from a peer, at most `max` long (review S-5: nothing unbounded reaches the vault lock).
fn amount_list(v: &Value, what: &str, max: usize) -> Result<Vec<String>> {
  let list = as_array(v, what)?;
  if list.len() > max {
    return Err(refuse(
      "too-many",
      format!("{what}: at most {max} entries are accepted"),
    ));
  }
  list.iter().map(|x| crate::util::dec_normalize(x, what)).collect()
}
/// A bounded list of withdrawal ids without repetition.
fn id_list(v: &Value, what: &str, max: usize) -> Result<Vec<String>> {
  let ids = amount_list(v, what, max)?;
  if ids.iter().enumerate().any(|(i, x)| ids.iter().take(i).any(|y| y == x)) {
    return Err(refuse("duplicate-id", format!("{what}: an id is listed twice")));
  }
  Ok(ids)
}
/// `BigInt(text)` for an id of a plan.
fn id_of(text: &str) -> Result<U256> {
  U256::from_dec_str(text).ok_or_else(|| Error::other(format!("Cannot convert {text} to a BigInt")))
}
/// `v.key` as JavaScript reads it: an error on `null`, `undefined` (here `null`) where there is no such field.
fn prop<'a>(v: &'a Value, key: &str) -> Result<&'a Value> {
  match v {
    Value::Null => Err(Error::other(format!(
      "Cannot read properties of null (reading '{key}')"
    ))),
    Value::Object(o) => Ok(o.get(key).unwrap_or(&NULL)),
    _ => Ok(&NULL),
  }
}
/// The strings of `data.ids` of a refusal (`(e.data as { ids?: unknown } | null)?.ids`), when it is a list.
fn refusal_ids(e: &Error) -> Option<Vec<String>> {
  let Error::PeerRefusal { data, .. } = e else {
    return None;
  };
  let ids = data.as_object()?.get("ids")?.as_array()?;
  Some(ids.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
}
/// `Number(store.getMeta(key) ?? '-1')` for a slot number this program wrote.
fn meta_number(text: Option<String>) -> f64 {
  text
    .as_deref()
    .unwrap_or("-1")
    .trim()
    .parse::<f64>()
    .unwrap_or(f64::NAN)
}
#[allow(clippy::cast_precision_loss)]
fn as_f64(n: i64) -> f64 {
  n as f64
}
/// `String(value)` of JavaScript for a value read from JSON (`None`: the field is absent).
fn js_string(v: Option<&Value>) -> String {
  match v {
    None => "undefined".to_string(),
    Some(Value::Null) => "null".to_string(),
    Some(Value::Bool(b)) => b.to_string(),
    Some(Value::String(s)) => s.clone(),
    Some(Value::Number(n)) => match js_num(n) {
      JsNum::Safe(i) => i.to_string(),
      JsNum::Big(text) => text,
      JsNum::Float(f) => f.to_string(),
    },
    Some(Value::Array(list)) => list
      .iter()
      .map(|x| if x.is_null() { String::new() } else { js_string(Some(x)) })
      .collect::<Vec<_>>()
      .join(","),
    Some(Value::Object(_)) => "[object Object]".to_string(),
  }
}
fn by_signer_value(map: &BySigner) -> Value {
  Value::Object(map.iter().map(|(k, v)| (k.clone(), Value::from(v.as_str()))).collect())
}
fn merge(mut base: Value, extra: Value) -> Value {
  if let (Some(map), Value::Object(more)) = (base.as_object_mut(), extra) {
    for (k, v) in more {
      map.insert(k, v);
    }
  }
  base
}
fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
  m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Settings that every signer must share, exchanged in the info-exchange round (review S-7). A signer whose
/// value differs would refund what the others pay, or refuse what they propose. In the key order of the
/// TypeScript signer.
pub fn sync_settings(cfg: &Config) -> Vec<(String, String)> {
  let list: Vec<(&str, String)> = vec![
    ("threshold", cfg.threshold.to_string()),
    ("slotSeconds", cfg.slot_seconds.to_string()),
    ("evmConfirmations", cfg.evm_confirmations.to_string()),
    ("depositConfirmations", cfg.deposit_confirmations.to_string()),
    ("depositConfirmationsLarge", cfg.deposit_confirmations_large.to_string()),
    ("depositLargeAmount", cfg.deposit_large_amount.to_string()),
    ("depositWindowBlocks", cfg.deposit_window_blocks.to_string()),
    // Who of the set has no machine decides who leads a slot and how the vault numbers its signers.
    (
      "offlineSigners",
      sort_addresses(&cfg.offline_signers).join(",").to_lowercase(),
    ),
    ("payoutConfirmations", cfg.payout_confirmations.to_string()),
    ("maxFeePerPayout", cfg.max_fee_per_payout.to_string()),
    ("maxBatch", MAX_DESTINATIONS.to_string()),
    ("minUnlockedOutputs", cfg.min_unlocked_outputs.to_string()),
    ("minSplitAmount", cfg.min_split_amount.to_string()),
  ];
  list.into_iter().map(|(k, v)| (k.to_string(), v)).collect()
}

/// `sync_settings` as the JSON object that travels in `sync/export`.
pub fn sync_settings_value(cfg: &Config) -> Value {
  Value::Object(
    sync_settings(cfg)
      .into_iter()
      .map(|(k, v)| (k, Value::from(v)))
      .collect(),
  )
}

type BadProposalHook = Arc<dyn Fn(&str, &str, &str) -> Result<()> + Send + Sync>;

pub struct ProcessorHooks {
  /// Called after an info exchange finished on this signer (the balance can be trusted again).
  pub on_synced: Arc<dyn Fn() + Send + Sync>,
  /// A proposal from the slot leader did something its plan does not say: (leader, code, reason).
  pub on_bad_proposal: BadProposalHook,
}

/// What `sign_rounds` needs of a set.
struct RoundSet<'a> {
  set_id: &'a str,
  plan: &'a SetPlan,
  tx_set: &'a str,
  fee: u64,
}

pub struct WithdrawalProcessor {
  ctx: Arc<Ctx>,
  reader: Arc<WithdrawalReader>,
  hooks: ProcessorHooks,
  /// Withdrawal id -> last slot in which this leader leaves it out, after a peer objected to it.
  skip: Mutex<HashMap<String, i64>>,
  settle_tried: Mutex<HashMap<String, i64>>,
  /// Largest batch the next round builds. Halved when a build fails and restored on success, so that one
  /// withdrawal that cannot be paid (for example an amount below its fee share) ends up alone, is left
  /// out for a few slots, and does not hold back the others.
  batch_limit: Mutex<usize>,
}

impl WithdrawalProcessor {
  pub fn new(ctx: Arc<Ctx>, reader: Arc<WithdrawalReader>, hooks: ProcessorHooks) -> WithdrawalProcessor {
    WithdrawalProcessor {
      ctx,
      reader,
      hooks,
      skip: Mutex::new(HashMap::new()),
      settle_tried: Mutex::new(HashMap::new()),
      batch_limit: Mutex::new(MAX_DESTINATIONS),
    }
  }

  pub fn register(self: &Arc<Self>, server: &PeerServer) {
    for method in [
      "sync/export",
      "sync/import",
      "payout/conflicts",
      "payout/prepare",
      "payout/sign",
      "sigs/paid",
      "sigs/refund",
    ] {
      let this = Arc::clone(self);
      server.register(
        method,
        Arc::new(move |body: &Value, from: &str| this.handle(method, body, from)),
        false,
      );
    }
  }

  /// The peer handler of `method`, as `register` gives it to the peer server.
  pub(crate) fn handle(&self, method: &str, body: &Value, from: &str) -> Result<Value> {
    match method {
      "sync/export" => self.on_sync_export(body, from),
      "sync/import" => self.on_sync_import(body, from),
      "payout/conflicts" => self.on_conflicts(body),
      "payout/prepare" => self.on_payout_prepare(body, from),
      "payout/sign" => {
        if self.ctx.vault.commit_round() {
          self.on_payout_share(body, from)
        } else {
          self.on_payout_sign(body, from)
        }
      }
      "sigs/paid" => self.on_sigs_paid(body, from),
      "sigs/refund" => self.on_sigs_refund(body),
      _ => Err(Error::other(format!("unknown peer method {method}"))),
    }
  }

  pub(crate) fn on_sigs_refund(&self, body: &Value) -> Result<Value> {
    let o = as_object(body, "request")?;
    let id = dec_to_big(field(o, "id"), "id")?;
    let epoch = dec_to_big(field(o, "epoch"), "epoch")?;
    // A number SQLite cannot hold: the TypeScript store failed to bind it.
    let epoch = epoch
      .to_u64()
      .ok_or_else(|| Error::other("BigInt value is too large to bind."))?;
    Ok(json!({ "signature": self.ctx.store.refund_sig(&id, epoch)? }))
  }

  // =================================================================================================
  // Shared checks
  // =================================================================================================

  fn run(&self) -> Result<Running> {
    running(&self.ctx).ok_or_else(|| {
      refuse(
        "not-ready",
        "this signer is not running or its view of the bridge is stale",
      )
    })
  }

  fn skip_until(&self, id: &str, slot: i64) {
    lock(&self.skip).insert(id.to_string(), slot);
  }

  /// A co-signer's answer to a proposal its conservation ledger does not cover. Logged at error level: it needs a human.
  fn refuse_ledger(&self, leader: &str, set_id: &str, e: &Error) -> Error {
    if let Error::LedgerRefusal {
      amount,
      verified_in,
      signed_out,
    } = e
    {
      self.ctx.log.error(
        "CONSERVATION LEDGER: refusing to co-sign a payout that takes out more than this signer verified coming in (README.md, \"Conservation ledger\")",
        json!({ "leader": leader, "setId": set_id, "leftVault": u128_num(*amount), "verifiedIn": u128_num(*verified_in), "signedOut": u128_num(*signed_out) }),
      );
    }
    refuse("ledger", e.to_string())
  }

  fn require_leader(&self, r: &Running, from: &str, slot: i64) -> Result<()> {
    let cfg = &self.ctx.cfg;
    if !accepts_leader(
      &r.active,
      from,
      slot,
      self.ctx.now(),
      cfg.slot_seconds,
      cfg.leader_skew_seconds,
    ) {
      return Err(refuse("not-leader", "the sender is not the leader of the current slot"));
    }
    Ok(())
  }

  fn verify(
    &self,
    r: &Running,
    descriptions: &[TransferDescription],
    plan: &SetPlan,
    outputs: &[VaultOutput],
  ) -> Result<VerifyResult> {
    let cfg = &self.ctx.cfg;
    verify_transfer(&VerifyInput {
      descriptions,
      plan,
      outputs,
      vault_address: &r.keys.address,
      network: cfg.network,
      max_fee_per_payout: cfg.max_fee_per_payout,
      max_self_payments: cfg.min_unlocked_outputs,
      min_split_amount: cfg.min_split_amount,
    })
  }

  /// This signer's own record of each planned withdrawal: known here at confirmed depth, to be paid (not
  /// refunded), Pending on chain with unchanged data, and not bound to another payout set.
  fn own_plan(&self, r: &Running, ids: &[String], self_payments: &[String], for_set: Option<&str>) -> Result<SetPlan> {
    let store = &self.ctx.store;
    let mut items: Vec<PlanItem> = Vec::new();
    let mut bound: Vec<String> = Vec::new();
    let mut unpayable: Vec<(String, String)> = Vec::new();
    for id_text in ids {
      // An id above 2^256 names no withdrawal of the bridge: it is unknown, like any other unknown id.
      let known = match U256::from_dec_str(id_text) {
        Some(id) => store.withdrawal(&id)?.map(|w| (id, w)),
        None => None,
      };
      let Some((id, w)) = known else {
        unpayable.push((id_text.clone(), "unknown here or not confirmed yet".to_string()));
        continue;
      };
      if w.decision != Decision::Pay
        || store.has_refund_sig(&id)?
        || store.withdrawal_lock(&id)? == Some(LockKind::Refund)
      {
        unpayable.push((id_text.clone(), "this signer refunds it".to_string()));
      } else if store.bound_set(&id)?.map(|s| s.set_id).as_deref().or(for_set) != for_set {
        bound.push(id_text.clone());
      } else {
        match self.reader.pending_on_chain(r, &w) {
          Ok(_) => items.push(PlanItem {
            id: id_text.clone(),
            address: w.xmr_address.clone(),
            amount: w.amount.to_string(),
          }),
          Err(e) => unpayable.push((id_text.clone(), e.to_string())),
        }
      }
    }
    if !bound.is_empty() {
      return Err(Error::refusal_with(
        "bound",
        "withdrawals are bound to another payout set of this signer",
        json!({ "ids": bound }),
      ));
    }
    if !unpayable.is_empty() {
      let ids: Vec<&String> = unpayable.iter().map(|u| &u.0).collect();
      let why: Vec<Value> = unpayable.iter().map(|u| json!({ "id": u.0, "why": u.1 })).collect();
      return Err(Error::refusal_with(
        "plan",
        "withdrawals this signer cannot pay now",
        json!({ "ids": ids, "why": why }),
      ));
    }
    Ok(SetPlan {
      withdrawals: items,
      self_payments: self_payments.to_vec(),
    })
  }

  // =================================================================================================
  // Leader
  // =================================================================================================

  pub fn leader_round(&self) -> Result<()> {
    let ctx = &self.ctx;
    let (cfg, store, vault) = (&ctx.cfg, &ctx.store, &ctx.vault);
    let Some(r) = running(ctx) else { return Ok(()) };
    let now = ctx.now();
    let slot = slot_of(now, cfg.slot_seconds);
    if leader_of(&r.active, slot)?.to_lowercase() != cfg.signer_address.to_lowercase() {
      return Ok(());
    }
    // One round per slot, also across a restart; and only with enough of the slot left to finish it.
    if meta_number(store.get_meta(LAST_ROUND)?) >= as_f64(slot) {
      return Ok(());
    }
    if seconds_left_in_slot(now, cfg.slot_seconds) < (as_f64(cfg.slot_seconds) / 2.0).min(30.0) {
      return Ok(());
    }
    store.set_meta(LAST_ROUND, &slot.to_string())?;
    let deadline = slot
      .checked_add(1)
      .and_then(|s| s.checked_mul(cfg.slot_seconds))
      .and_then(|s| s.checked_mul(1000))
      .and_then(|s| s.checked_sub(cfg.leader_skew_seconds.checked_mul(1000)?))
      .and_then(|s| s.checked_sub(1000))
      .ok_or_else(|| Error::fail_closed("the deadline of the slot is out of range"))?;

    self.refund_round(&r)?;
    // Rounds mode: a set of this leader whose signing did not finish is tried again before anything new.
    let open = if vault.commit_round() {
      store
        .sets_in_state(&[SetState::Signing])?
        .into_iter()
        .find(|s| s.role == SetRole::Leader)
    } else {
      None
    };
    if let Some(open) = open {
      return exclusive(&**vault, || self.resume(&r, slot, deadline, &open));
    }
    let synced = exclusive(&**vault, || self.round(&r, slot, deadline))?;
    if synced {
      (self.hooks.on_synced)();
    }
    Ok(())
  }

  /// Submits refunds for which M signatures exist. Each signer signed after its own address validation.
  fn refund_round(&self, r: &Running) -> Result<()> {
    let ctx = &self.ctx;
    for w in ctx.store.pending_withdrawals(Decision::Refund)? {
      let Some(mine) = ctx.store.refund_sig(&w.id, r.chain.epoch)? else {
        continue;
      };
      let submitted: Result<()> = (|| {
        let message = BridgeMessage::Refund {
          id: w.id,
          request_hash: request_hash_of(&w),
          epoch: r.chain.epoch,
        };
        let request = json!({ "id": w.id.to_string(), "epoch": r.chain.epoch.to_string() });
        let sigs = collect_signatures(ctx, r, &message, &mine, "sigs/refund", &request, false)?;
        if to_i64(sigs.len()) < r.chain.threshold {
          return Ok(());
        }
        let hash = r.evm.refund_withdrawal(&w.id, &sort_signatures(&sigs))?;
        ctx
          .log
          .info("refund submitted", json!({ "id": big_num(&w.id), "tx": hash }));
        Ok(())
      })();
      if let Err(e) = submitted {
        ctx.log.warn(
          "refund could not be submitted",
          json!({ "id": big_num(&w.id), "err": e.to_string() }),
        );
      }
    }
    Ok(())
  }

  fn candidates(&self, r: &Running, slot: i64) -> Result<Vec<Payable>> {
    let store = &self.ctx.store;
    let mut out: Vec<Payable> = Vec::new();
    for w in store.pending_withdrawals(Decision::Pay)? {
      if out.len() >= MAX_DESTINATIONS.saturating_mul(4) {
        break;
      }
      if store.bound_set(&w.id)?.is_some()
        || store.has_refund_sig(&w.id)?
        || store.withdrawal_lock(&w.id)? == Some(LockKind::Refund)
        || lock(&self.skip).get(&w.id.to_string()).copied().unwrap_or(-1) >= slot
      {
        continue;
      }
      // Not Pending any more or data differs: never paid from here.
      if self.reader.pending_on_chain(r, &w).is_ok() {
        out.push(Payable {
          id: w.id,
          address: w.xmr_address.clone(),
          amount: w.amount,
        });
      }
    }
    Ok(out)
  }

  /// Returns true when an info exchange was completed on this signer.
  fn round(&self, r: &Running, slot: i64, deadline: i64) -> Result<bool> {
    let ctx = &self.ctx;
    let (cfg, vault, log) = (&ctx.cfg, &ctx.vault, &ctx.log);
    let state = vault.key_state()?;
    if !state.started || !state.ready {
      return Err(Error::fail_closed("the vault key is not ready"));
    }
    let list = vault.list_incoming_outputs(None)?;
    if !list.heights.synced {
      return Ok(false);
    }
    let balance = vault.get_balance()?;
    let limit = *lock(&self.batch_limit);
    let mut batch = if r.chain.paused || ctx.solvency_alarm() {
      Vec::new()
    } else {
      select_batch(&self.candidates(r, slot)?, limit)?
    };
    if batch.is_empty() && !balance.import_needed {
      return Ok(false);
    }

    // --- 1. info exchange --------------------------------------------------------------------------
    let plan_ids: Vec<String> = batch.iter().map(|b| b.id.to_string()).collect();
    let request = json!({
      "slot": slot, "height": list.heights.wallet, "digest": outputs_digest(&list.outputs), "planIds": plan_ids, "settings": sync_settings_value(cfg),
    });
    let my_info = vault.export_sync_data()?;
    // A JavaScript `Set`: the ids in the order they were first reported.
    let flagged: Mutex<Vec<String>> = Mutex::new(Vec::new());
    let peers = ctx.peers.peers();
    let jobs: Vec<Job<'_, Option<(String, String)>>> = peers
      .iter()
      .map(|p| {
        let (request, flagged, plan_ids) = (&request, &flagged, &plan_ids);
        Box::new(move || {
          let asked: Result<String> = (|| {
            let res = ctx.peers.call(&p.address, "sync/export", request, None)?;
            let info = match prop(&res, "info")? {
              Value::String(info) if is_hex(info) => info.clone(),
              _ => return Err(Error::other("malformed info")),
            };
            let objected: Vec<String> = match prop(&res, "objections")? {
              Value::Array(list) => list.iter().filter_map(|id| id.as_str().map(str::to_string)).collect(),
              _ => Vec::new(),
            };
            {
              let mut flagged = lock(flagged);
              for id in &objected {
                if !flagged.contains(id) {
                  flagged.push(id.clone());
                }
              }
            }
            if !plan_ids.is_empty() {
              record_objections(ctx, &p.address, &objected);
            }
            record_peer(ctx, &p.address, PeerOutcome::Ok, "");
            Ok(info)
          })();
          match asked {
            Ok(info) => Some((p.address.clone(), info)),
            Err(e) => {
              record_peer(ctx, &p.address, outcome_of(&e), &format!("sync/export: {e}"));
              None
            }
          }
        }) as Job<'_, Option<(String, String)>>
      })
      .collect();
    let exported: Vec<(String, String)> = rt::parallel(jobs).into_iter().flatten().collect();
    let flagged = flagged.into_inner().unwrap_or_else(PoisonError::into_inner);
    for id in &flagged {
      self.skip_until(id, slot.saturating_add(3));
    }
    if !flagged.is_empty() {
      log.warn(
        "peers object to withdrawals in the plan; they are left out for now",
        json!({ "ids": flagged }),
      );
    }
    let needed = cfg.threshold.saturating_sub(1);
    if to_i64(exported.len()) < needed {
      log.warn(
        "info exchange: not enough signers answered",
        json!({ "answered": exported.len(), "needed": needed }),
      );
      return Ok(false);
    }
    let me = lc(&cfg.signer_address);
    let mut theirs = BySigner::new();
    for (peer, info) in &exported {
      theirs.insert(lc(peer), info.clone());
    }
    vault.import_sync_data(&theirs)?;
    let jobs: Vec<Job<'_, Option<String>>> = exported
      .iter()
      .map(|(peer, _)| {
        let (exported, me, my_info) = (&exported, &me, &my_info);
        Box::new(move || {
          let mut infos = BySigner::new();
          infos.insert(me.clone(), my_info.clone());
          for (other, info) in exported.iter().filter(|(other, _)| other != peer) {
            infos.insert(lc(other), info.clone());
          }
          match ctx.peers.call(
            peer,
            "sync/import",
            &json!({ "slot": slot, "infos": by_signer_value(&infos) }),
            None,
          ) {
            Ok(_) => Some(peer.clone()),
            Err(e) => {
              record_peer(ctx, peer, outcome_of(&e), &format!("sync/import: {e}"));
              None
            }
          }
        }) as Job<'_, Option<String>>
      })
      .collect();
    let cosigners: Vec<String> = rt::parallel(jobs).into_iter().flatten().collect();
    log.info(
      "info exchange done",
      json!({ "slot": slot, "height": list.heights.wallet, "with": cosigners }),
    );

    // --- 2. to 5. payout -----------------------------------------------------------------------------
    batch.retain(|b| !flagged.contains(&b.id.to_string()));
    if !batch.is_empty() && to_i64(cosigners.len()) >= needed && ctx.now() < deadline {
      if let Err(e) = self.propose(r, slot, deadline, &batch, &cosigners) {
        log.error("payout round stopped", json!({ "slot": slot, "err": e.to_string() }));
      }
    }
    Ok(true)
  }

  fn propose(&self, r: &Running, slot: i64, deadline: i64, batch: &[Payable], cosigners: &[String]) -> Result<()> {
    let (cfg, vault, log) = (&self.ctx.cfg, &self.ctx.vault, &self.ctx.log);
    let list = vault.list_incoming_outputs(None)?;
    let balance = vault.get_balance()?;
    if !list.heights.synced || balance.import_needed {
      log.warn(
        "the vault changed during the round; no payout in this slot",
        Value::Null,
      );
      return Ok(());
    }
    let overflow = || Error::fail_closed("amount sum out of range");
    // Oldest first, as many as the unlocked balance covers.
    let unlocked = U256::from_u64(balance.unlocked);
    let mut fit: Vec<&Payable> = Vec::new();
    let mut total = U256::ZERO;
    for b in batch {
      let with = total.checked_add(&b.amount).ok_or_else(overflow)?;
      if with > unlocked {
        break;
      }
      total = with;
      fit.push(b);
    }
    let Some(first) = fit.first().copied() else {
      let mut fields = json!({ "unlocked": balance.unlocked });
      if let (Some(oldest), Some(map)) = (batch.first(), fields.as_object_mut()) {
        map.insert("id".to_string(), big_num(&oldest.id));
      }
      log.warn("unlocked balance does not cover the oldest withdrawal", fields);
      return Ok(());
    };
    let mut selfs: Vec<u64> = if is_integrated(&first.address)? {
      Vec::new()
    } else {
      plan_self_payments(&SelfPaymentInput {
        spendable_outputs: to_i64(
          list
            .outputs
            .iter()
            .filter(|o| !o.spent && o.unlocked && !o.frozen && !o.key_image.is_empty())
            .count(),
        ),
        unlocked_balance: balance.unlocked,
        payout_total: total,
        min_outputs: cfg.min_unlocked_outputs,
        min_split_amount: cfg.min_split_amount,
        free_slots: to_i64(MAX_DESTINATIONS.saturating_sub(fit.len())),
      })
    };

    // At most two builds: with change splitting, then without it. Neither leaves the process before it is recorded.
    loop {
      let plan = SetPlan {
        withdrawals: fit
          .iter()
          .map(|b| PlanItem {
            id: b.id.to_string(),
            address: b.address.clone(),
            amount: b.amount.to_string(),
          })
          .collect(),
        self_payments: selfs.iter().map(|a| a.to_string()).collect(),
      };
      let build: Result<std::result::Result<(String, Verified), String>> = (|| {
        let mut destinations: Vec<Destination> = Vec::new();
        for b in &fit {
          // Where the RPC layer of the TypeScript signer refused a number outside 64 bits.
          let amount = b
            .amount
            .to_u64()
            .ok_or_else(|| Error::Range("destinations: integer outside the unsigned 64-bit range".to_string()))?;
          destinations.push(Destination {
            address: b.address.clone(),
            amount,
          });
        }
        for amount in &selfs {
          destinations.push(Destination {
            address: r.keys.address.clone(),
            amount: *amount,
          });
        }
        let fee_payers: Vec<i64> = (0..fit.len()).map(to_i64).collect();
        let proposal = vault.propose_transfer(&destinations, &fee_payers)?;
        Ok(
          match self.verify(r, &vault.describe_transfer(&proposal.tx_set)?, &plan, &list.outputs)? {
            VerifyResult::Ok(v) => {
              let inputs: Vec<String> = v.inputs.iter().map(|x| x.key_image.clone()).collect();
              if same_set(&proposal.key_images, &inputs) {
                Ok((proposal.tx_set, v))
              } else {
                Err("key images of the build do not match the described inputs".to_string())
              }
            }
            VerifyResult::Bad { code, reason, .. } => Err(format!("{code}: {reason}")),
          },
        )
      })();
      let failure = match build {
        Ok(Ok((tx_set, v))) => {
          // From here on nothing is built again in this round, whatever happens to this set.
          *lock(&self.batch_limit) = MAX_DESTINATIONS;
          return self.cosign(r, slot, deadline, &plan, &tx_set, &v, cosigners);
        }
        Ok(Err(failure)) => failure,
        Err(e) => e.to_string(),
      };
      if selfs.is_empty() {
        let ids: Vec<Value> = fit.iter().map(|f| big_num(&f.id)).collect();
        log.error(
          "payout could not be built or failed this signer's own check; nothing was sent",
          json!({ "slot": slot, "failure": failure, "ids": ids }),
        );
        if fit.len() == 1 {
          self.skip_until(&first.id.to_string(), slot.saturating_add(3));
        }
        *lock(&self.batch_limit) = (fit.len() / 2).max(1);
        return Ok(());
      }
      log.warn(
        "payout with change splitting failed; building without it",
        json!({ "failure": failure }),
      );
      selfs = Vec::new();
    }
  }

  #[allow(clippy::too_many_arguments)]
  fn cosign(
    &self,
    r: &Running,
    slot: i64,
    deadline: i64,
    plan: &SetPlan,
    tx_set: &str,
    v: &Verified,
    cosigners: &[String],
  ) -> Result<()> {
    let ctx = &self.ctx;
    let (cfg, store, vault, log) = (&ctx.cfg, &ctx.store, &ctx.vault, &ctx.log);
    let set_id = v.set_id.as_str();
    let ids: Vec<String> = plan.withdrawals.iter().map(|w| w.id.clone()).collect();
    let rounds = vault.commit_round();
    // The record comes first: from here on these withdrawals count as possibly paid. The same transaction
    // enters the payout in the conservation ledger and refuses it when it would exceed what came in.
    let recorded = store.record_set(
      &NewPayoutSet {
        // Chain mode: the proposal already carries this signer's signature. Rounds mode: no signature exists yet.
        set_id: set_id.to_string(),
        role: SetRole::Leader,
        leader: cfg.signer_address.clone(),
        slot,
        state: if rounds { SetState::Signing } else { SetState::Signed },
        plan: plan.clone(),
        inputs: v.inputs.clone(),
        extra: v.extra.clone(),
        fee: v.fee,
        txset: Some(tx_set.to_string()),
        complete: false,
        txid: None,
        txid_own: false,
        tx_key: None,
        conflict_txid: None,
        note: None,
      },
      v.left_vault,
    );
    match recorded {
      Ok(()) => {}
      Err(Error::LedgerRefusal {
        verified_in,
        signed_out,
        ..
      }) => {
        log.error(
          "CONSERVATION LEDGER: this signer does not propose a payout that takes out more than it verified coming in (README.md, \"Conservation ledger\")",
          json!({ "setId": set_id, "ids": ids, "leftVault": u128_num(v.left_vault), "verifiedIn": u128_num(verified_in), "signedOut": u128_num(signed_out) }),
        );
        return Ok(());
      }
      Err(e) => return Err(e),
    }
    if rounds {
      return self.sign_rounds(
        slot,
        deadline,
        &RoundSet {
          set_id,
          plan,
          tx_set,
          fee: v.fee,
        },
        cosigners,
      );
    }
    let mut current = tx_set.to_string();
    let mut signatures: i64 = 1;
    let mut asked: i64 = 0;
    let mut refused: i64 = 0;
    for peer in sort_addresses(cosigners) {
      if signatures >= cfg.threshold || ctx.now() >= deadline {
        break;
      }
      asked = asked.saturating_add(1);
      let signed: Result<()> = (|| {
        let request = json!({ "slot": slot, "setId": set_id, "txSet": current, "withdrawalIds": ids, "selfPayments": plan.self_payments });
        let res = ctx.peers.call(&peer, "payout/sign", &request, None)?;
        let answer = match prop(&res, "txSet")? {
          Value::String(answer) if is_hex(answer) => answer.clone(),
          _ => return Err(Error::other("malformed answer")),
        };
        // What comes back must still be this proposal.
        let description = vault.describe_transfer(&answer)?;
        let outputs = vault.list_incoming_outputs(None)?.outputs;
        match self.verify(r, &description, plan, &outputs)? {
          VerifyResult::Ok(back) if back.set_id == set_id => {}
          _ => return Err(Error::other("the peer returned a different transaction set")),
        }
        current = answer;
        signatures = signatures.saturating_add(1);
        store.update_set(
          set_id,
          &SetPatch {
            txset: Some(Some(current.clone())),
            complete: Some(signatures >= cfg.threshold),
            ..SetPatch::default()
          },
        )?;
        record_peer(ctx, &peer, PeerOutcome::Ok, "");
        Ok(())
      })();
      if let Err(e) = signed {
        if e.is_peer_refusal() {
          refused = refused.saturating_add(1);
          for id in refusal_ids(&e).unwrap_or_default() {
            self.skip_until(&id, slot.saturating_add(3));
          }
        }
        record_peer(ctx, &peer, outcome_of(&e), &format!("payout/sign: {e}"));
      }
    }
    if signatures < cfg.threshold {
      if signatures == 1 && refused == asked {
        // Every signer that received the set answered, authenticated, that it did not sign.
        store.release_set(set_id, SetState::Failed, "no co-signer signed; the set was abandoned")?;
        log.warn(
          "payout set abandoned: no co-signer signed",
          json!({ "setId": set_id, "ids": ids, "asked": asked }),
        );
      } else {
        log.error(
          "payout set is incomplete and stays bound; see RUNBOOK.md, \"A failed signing round\"",
          json!({ "setId": set_id, "ids": ids, "signatures": signatures, "asked": asked, "refused": refused }),
        );
      }
      return Ok(());
    }
    let submitted: Result<()> = (|| {
      let txids = vault.submit_transfer(&current, &BySigner::new(), &BySigner::new())?;
      let txid = match txids.as_slice() {
        [txid] => txid.clone(),
        _ => {
          return Err(Error::fail_closed(
            "submit_multisig returned an unexpected number of transaction ids",
          ))
        }
      };
      store.update_set(
        set_id,
        &SetPatch {
          txid: Some(Some(txid.clone())),
          txid_own: Some(true),
          ..SetPatch::default()
        },
      )?;
      log.info(
        "payout broadcast",
        json!({ "setId": set_id, "txid": txid, "ids": ids, "fee": v.fee }),
      );
      self.remember_tx_key(set_id, &txid);
      Ok(())
    })();
    if let Err(e) = submitted {
      log.error(
        "payout is fully signed but could not be submitted; it will be submitted again",
        json!({ "setId": set_id, "err": e.to_string() }),
      );
    }
    Ok(())
  }

  /// Rounds mode, leader: commitments from threshold-1 co-signers, then their signature shares, then the
  /// backend completes and broadcasts. With a threshold of 1 there is nobody to ask.
  ///
  /// What a failure means for the set:
  /// - before any co-signer was asked for a share, no signature material exists anywhere: the set is released;
  /// - afterwards a co-signer may hold itself bound to this set. The leader ends its own attempt (its
  ///   nonces are destroyed, so the shares of this attempt can never become a transaction) and keeps the
  ///   set; `resume` runs the rounds again for the same proposal in this leader's next slot.
  fn sign_rounds(&self, slot: i64, deadline: i64, s: &RoundSet<'_>, cosigners: &[String]) -> Result<()> {
    let ctx = &self.ctx;
    let (cfg, store, vault, log) = (&ctx.cfg, &ctx.store, &ctx.vault, &ctx.log);
    let (set_id, tx_set) = (s.set_id, s.tx_set);
    let ids: Vec<String> = s.plan.withdrawals.iter().map(|w| w.id.clone()).collect();
    let need = cfg.threshold.saturating_sub(1);
    let give_up = |why: &str, fields: Value| -> Result<()> {
      if store.get_meta(&shares_out_key(set_id))?.is_some() {
        store.update_set(
          set_id,
          &SetPatch {
            note: Some(Some(format!("signing not finished: {why}"))),
            ..SetPatch::default()
          },
        )?;
        log.error(
          "payout signing did not finish; the same proposal is tried again in this signer's next slot (RUNBOOK.md, \"A failed signing round\")",
          merge(json!({ "setId": set_id, "ids": ids, "why": why }), fields),
        );
      } else {
        store.release_set(set_id, SetState::Failed, &format!("not signed: {why}"))?;
        log.warn(
          "payout set abandoned before any signature share existed",
          merge(json!({ "setId": set_id, "ids": ids, "why": why }), fields),
        );
      }
      Ok(())
    };

    let mine = match vault.sign_commit(tx_set) {
      Ok(mine) => mine,
      Err(e) => return give_up("this signer's own commitment failed", json!({ "err": e.to_string() })),
    };
    let abort_own = || {
      if let Err(e) = vault.sign_abort(&mine) {
        log.warn(
          "could not end the own signing attempt in the backend",
          json!({ "setId": set_id, "err": e.to_string() }),
        );
      }
    };

    // --- round 1: commitments ----------------------------------------------------------------------
    let mut commitments = BySigner::new();
    commitments.insert(lc(&cfg.signer_address), mine.clone());
    let mut committed: Vec<String> = Vec::new();
    for peer in sort_addresses(cosigners) {
      if to_i64(committed.len()) >= need || ctx.now() >= deadline {
        break;
      }
      let prepared: Result<String> = (|| {
        let request = json!({ "slot": slot, "setId": set_id, "txSet": tx_set, "withdrawalIds": ids, "selfPayments": s.plan.self_payments });
        let res = ctx.peers.call(&peer, "payout/prepare", &request, None)?;
        match prop(&res, "commitment")? {
          Value::String(commitment) if is_hex(commitment) => Ok(commitment.clone()),
          _ => Err(Error::other("malformed answer")),
        }
      })();
      match prepared {
        Ok(commitment) => {
          commitments.insert(lc(&peer), commitment);
          committed.push(peer.clone());
          record_peer(ctx, &peer, PeerOutcome::Ok, "");
        }
        Err(e) => {
          for id in refusal_ids(&e).unwrap_or_default() {
            self.skip_until(&id, slot.saturating_add(3));
          }
          record_peer(ctx, &peer, outcome_of(&e), &format!("payout/prepare: {e}"));
        }
      }
    }
    if to_i64(committed.len()) < need {
      abort_own();
      return give_up(
        "not enough co-signers committed",
        json!({ "committed": committed.len(), "need": need }),
      );
    }

    // --- round 2: signature shares -----------------------------------------------------------------
    let mut shares = BySigner::new();
    if !committed.is_empty() {
      store.set_meta(&shares_out_key(set_id), "1")?; // before the first request leaves
    }
    for peer in &committed {
      if ctx.now() >= deadline {
        break;
      }
      let asked: Result<String> = (|| {
        let res = ctx.peers.call(
          peer,
          "payout/sign",
          &json!({ "slot": slot, "setId": set_id, "commitments": by_signer_value(&commitments) }),
          None,
        )?;
        match prop(&res, "share")? {
          Value::String(share) if is_hex(share) => Ok(share.clone()),
          _ => Err(Error::other("malformed answer")),
        }
      })();
      match asked {
        Ok(share) => {
          shares.insert(lc(peer), share);
          record_peer(ctx, peer, PeerOutcome::Ok, "");
        }
        Err(e) => {
          record_peer(ctx, peer, outcome_of(&e), &format!("payout/sign: {e}"));
          break; // one missing share ends the attempt
        }
      }
    }
    if shares.len() < committed.len() {
      abort_own();
      return give_up(
        "a co-signer did not return its signature share",
        json!({ "shares": shares.len(), "need": need }),
      );
    }

    // --- completion --------------------------------------------------------------------------------
    // From here on a transaction of this set may exist.
    store.update_set(
      set_id,
      &SetPatch {
        state: Some(SetState::Signed),
        ..SetPatch::default()
      },
    )?;
    let completed: Result<()> = (|| {
      let txids = vault.submit_transfer(tx_set, &commitments, &shares)?;
      let txid = match txids.as_slice() {
        [txid] => txid.clone(),
        _ => {
          return Err(Error::fail_closed(
            "the backend returned an unexpected number of transaction ids",
          ))
        }
      };
      store.update_set(
        set_id,
        &SetPatch {
          complete: Some(true),
          txid: Some(Some(txid.clone())),
          txid_own: Some(true),
          ..SetPatch::default()
        },
      )?;
      log.info(
        "payout broadcast",
        json!({ "setId": set_id, "txid": txid, "ids": ids, "fee": s.fee }),
      );
      self.remember_tx_key(set_id, &txid);
      Ok(())
    })();
    match completed {
      Ok(()) => {}
      Err(e) => {
        if let Error::NotBroadcast { txid, .. } = &e {
          store.update_set(
            set_id,
            &SetPatch {
              complete: Some(true),
              txid: Some(Some(txid.clone())),
              txid_own: Some(true),
              note: Some(Some("signed, not broadcast yet".to_string())),
              ..SetPatch::default()
            },
          )?;
          log.error(
            "payout is fully signed but the node did not take it; it will be submitted again",
            json!({ "setId": set_id, "txid": txid, "err": e.to_string() }),
          );
          self.remember_tx_key(set_id, txid);
        } else {
          // The backend may or may not have completed a transaction. `complete` lets the tracker ask the
          // backend to broadcast what it has; the set stays bound either way.
          store.update_set(
            set_id,
            &SetPatch {
              complete: Some(true),
              note: Some(Some(format!("completion failed: {e}"))),
              ..SetPatch::default()
            },
          )?;
          log.error(
            "payout could not be completed by the backend; it stays bound (RUNBOOK.md, \"A failed signing round\")",
            json!({ "setId": set_id, "ids": ids, "err": e.to_string() }),
          );
        }
      }
    }
    Ok(())
  }

  /// Rounds mode, leader: runs the signing rounds again for a set whose earlier attempt did not finish.
  fn resume(&self, r: &Running, slot: i64, deadline: i64, s: &PayoutSet) -> Result<()> {
    let ctx = &self.ctx;
    let (store, vault, log) = (&ctx.store, &ctx.vault, &ctx.log);
    let Some(txset) = s.txset.as_deref() else { return Ok(()) };
    if r.chain.paused || ctx.solvency_alarm() {
      return Ok(());
    }
    let ids: Vec<String> = s.plan.withdrawals.iter().map(|w| w.id.clone()).collect();
    let drop_set = |why: &str| -> Result<()> {
      if store.get_meta(&shares_out_key(&s.set_id))?.is_some() {
        log.error(
          "an unfinished payout set can no longer be signed and a co-signer may be bound to it; operator review needed (RUNBOOK.md, \"A stuck payout\")",
          json!({ "setId": s.set_id, "ids": ids, "why": why }),
        );
      } else {
        store.release_set(&s.set_id, SetState::Failed, &format!("not signed: {why}"))?;
        log.warn(
          "unfinished payout set abandoned before any signature share existed",
          json!({ "setId": s.set_id, "ids": ids, "why": why }),
        );
      }
      Ok(())
    };
    let state = vault.key_state()?;
    if !state.started || !state.ready {
      return Ok(());
    }
    let list = vault.list_incoming_outputs(None)?;
    if !list.heights.synced {
      return Ok(());
    }
    // True: the proposal still stands. False: it was dropped. An error (also one of `drop_set`) drops it.
    let checked: Result<bool> = (|| {
      let plan = self.own_plan(r, &ids, &s.plan.self_payments, Some(&s.set_id))?;
      match self.verify(r, &vault.describe_transfer(txset)?, &plan, &list.outputs)? {
        VerifyResult::Bad { code, reason, .. } => {
          drop_set(&format!("{code}: {reason}"))?;
          Ok(false)
        }
        VerifyResult::Ok(v) if v.set_id != s.set_id => {
          drop_set("the proposal no longer describes this set")?;
          Ok(false)
        }
        VerifyResult::Ok(_) => Ok(true),
      }
    })();
    match checked {
      Ok(true) => {}
      Ok(false) => return Ok(()),
      Err(e) => return drop_set(&e.to_string()),
    }
    log.info(
      "trying an unfinished payout set again",
      json!({ "setId": s.set_id, "ids": ids, "slot": slot }),
    );
    let peers: Vec<String> = ctx.peers.peers().into_iter().map(|p| p.address).collect();
    self.sign_rounds(
      slot,
      deadline,
      &RoundSet {
        set_id: &s.set_id,
        plan: &s.plan,
        tx_set: txset,
        fee: s.fee,
      },
      &peers,
    )
  }

  fn remember_tx_key(&self, set_id: &str, txid: &str) {
    let ctx = &self.ctx;
    let remembered: Result<()> = (|| {
      let txset = ctx.store.get_set(set_id)?.and_then(|s| s.txset);
      let key = ctx.vault.get_tx_key(
        txid,
        if ctx.vault.commit_round() {
          txset.as_deref()
        } else {
          None
        },
      )?;
      ctx.store.update_set(
        set_id,
        &SetPatch {
          tx_key: Some(Some(key)),
          ..SetPatch::default()
        },
      )
    })();
    if let Err(e) = remembered {
      ctx.log.warn(
        "transaction key not available",
        json!({ "setId": set_id, "err": e.to_string() }),
      );
    }
  }

  // =================================================================================================
  // Co-signer: peer handlers
  // =================================================================================================

  pub(crate) fn on_sync_export(&self, body: &Value, from: &str) -> Result<Value> {
    let ctx = &self.ctx;
    let (store, vault) = (&ctx.store, &ctx.vault);
    let r = self.run()?;
    let b = as_object(body, "request")?;
    let slot = as_int(field(b, "slot"), "slot")?;
    let height = as_int(field(b, "height"), "height")?;
    let digest = as_string(field(b, "digest"), "digest")?;
    let max = MAX_DESTINATIONS.saturating_add(usize::try_from(ctx.cfg.min_unlocked_outputs).unwrap_or(0));
    let plan_ids = id_list(field(b, "planIds"), "planIds", max)?;
    self.require_leader(&r, from, slot)?;
    let theirs = as_object(field(b, "settings"), "settings")?;
    let differs: Vec<String> = sync_settings(&ctx.cfg)
      .into_iter()
      .filter(|(k, v)| theirs.get(k).and_then(Value::as_str) != Some(v.as_str()))
      .map(|(k, v)| format!("{k}: {v} here, {} at the leader", js_string(theirs.get(&k))))
      .collect();
    if !differs.is_empty() {
      return Err(Error::refusal_with(
        "settings",
        format!(
          "settings that must be equal on all signers differ: {}",
          differs.join("; ")
        ),
        json!({ "differs": differs }),
      ));
    }
    exclusive(&**vault, || {
      let state = vault.key_state()?;
      if !state.started || !state.ready {
        return Err(refuse("not-ready", "the vault key is not ready"));
      }
      let list = vault.list_incoming_outputs(None)?;
      if !list.heights.synced || list.heights.wallet != height {
        return Err(refuse(
          "height",
          format!("this signer is at height {}", list.heights.wallet),
        ));
      }
      if outputs_digest(&list.outputs) != digest {
        return Err(refuse("outputs-differ", "this signer lists different vault outputs"));
      }
      // The exchange itself does not depend on the plan: withdrawals this signer would not co-sign are
      // reported back, so that the leader leaves them out instead of losing the whole round.
      let mut objections: Vec<String> = Vec::new();
      if !plan_ids.is_empty() {
        if r.chain.paused || ctx.solvency_alarm() {
          objections = plan_ids.clone();
        } else if let Err(e) = self.own_plan(&r, &plan_ids, &[], None) {
          objections = refusal_ids(&e).unwrap_or_else(|| plan_ids.clone());
        }
      }
      // A second export would discard the nonces of the first: one per slot.
      if meta_number(store.get_meta(LAST_EXPORT)?) >= as_f64(slot) {
        return Err(refuse("already-exported", "this signer already exported in this slot"));
      }
      store.set_meta(LAST_EXPORT, &slot.to_string())?;
      Ok(json!({ "info": vault.export_sync_data()?, "objections": objections }))
    })
  }

  pub(crate) fn on_sync_import(&self, body: &Value, from: &str) -> Result<Value> {
    let ctx = &self.ctx;
    let (store, vault, cfg) = (&ctx.store, &ctx.vault, &ctx.cfg);
    let r = self.run()?;
    let b = as_object(body, "request")?;
    let slot = as_int(field(b, "slot"), "slot")?;
    let infos = self.by_signer(&r, field(b, "infos"), "infos")?;
    self.require_leader(&r, from, slot)?;
    if to_i64(infos.len()) < cfg.threshold.saturating_sub(1) {
      return Err(refuse("infos", "not enough sync data"));
    }
    if store.get_meta(LAST_EXPORT)? != Some(slot.to_string()) {
      return Err(refuse("no-export", "this signer did not export in this slot"));
    }
    let outputs = exclusive(&**vault, || vault.import_sync_data(&infos))?;
    (self.hooks.on_synced)();
    Ok(json!({ "outputs": outputs }))
  }

  /// Which of these withdrawals this signer has bound to a different payout set. Any signer may ask.
  pub(crate) fn on_conflicts(&self, body: &Value) -> Result<Value> {
    let b = as_object(body, "request")?;
    let set_id = as_string(field(b, "setId"), "setId")?;
    let mut bound: Vec<String> = Vec::new();
    for id in id_list(field(b, "ids"), "ids", MAX_DESTINATIONS)? {
      let set = match U256::from_dec_str(&id) {
        Some(n) => self.ctx.store.bound_set(&n)?,
        None => None,
      };
      if let Some(s) = set {
        if s.set_id != set_id && LIVE_SET_STATES.contains(&s.state) {
          bound.push(id);
        }
      }
    }
    Ok(json!({ "bound": bound }))
  }

  fn ask_peers_for_conflicts(&self, leader: &str, set_id: &str, ids: &[String]) -> Result<()> {
    #[derive(PartialEq)]
    enum Answer {
      Conflict,
      Clear,
      Unknown,
    }
    let ctx = &self.ctx;
    let others: Vec<String> = ctx
      .peers
      .peers()
      .into_iter()
      .map(|p| p.address)
      .filter(|a| a.to_lowercase() != leader.to_lowercase())
      .collect();
    let timeout = ctx.cfg.peer_timeout_ms.min(8_000);
    let request = json!({ "setId": set_id, "ids": ids });
    let jobs: Vec<Job<'_, Answer>> = others
      .iter()
      .map(|address| {
        let request = &request;
        Box::new(
          move || match ctx.peers.call(address, "payout/conflicts", request, Some(timeout)) {
            Ok(res) => match prop(&res, "bound") {
              Ok(Value::Array(bound)) if !bound.is_empty() => Answer::Conflict,
              Ok(_) => Answer::Clear,
              Err(_) => Answer::Unknown,
            },
            Err(_) => Answer::Unknown,
          },
        ) as Job<'_, Answer>
      })
      .collect();
    let answers = rt::parallel(jobs);
    if answers.contains(&Answer::Conflict) {
      return Err(Error::refusal_with(
        "peer-conflict",
        "another signer has these withdrawals bound to a different payout set",
        json!({ "ids": ids }),
      ));
    }
    if ctx.cfg.require_all_peers_clear && answers.contains(&Answer::Unknown) {
      return Err(refuse(
        "peer-unreachable",
        "PAYOUT_REQUIRE_ALL_PEERS is set and a signer did not answer",
      ));
    }
    Ok(())
  }

  /// A `{signer address: hex}` object from a peer: only signers of the on-chain set, each once, bounded.
  fn by_signer(&self, r: &Running, v: &Value, what: &str) -> Result<BySigner> {
    let o: &Obj = as_object(v, what)?;
    let mut known: Vec<String> = Vec::new();
    for signer in &r.signers {
      let key = lc(signer);
      if !known.contains(&key) {
        known.push(key);
      }
    }
    let mut out = BySigner::new();
    if o.len() > known.len() {
      return Err(refuse("too-many", format!("{what}: more entries than signers")));
    }
    for (address, value) in o {
      let key = lc(address);
      if !known.contains(&key) || out.contains_key(&key) {
        return Err(refuse(
          "malformed",
          format!("{what}: \"{address}\" is not a signer, or is listed twice"),
        ));
      }
      match value {
        Value::String(text) if is_hex(text) => out.insert(key, text.clone()),
        _ => return Err(refuse("malformed", format!("{what}: values must be hex"))),
      };
    }
    Ok(out)
  }

  /// Rounds mode, round 1. The co-signer does everything `payout/sign` does in chain mode except signing:
  /// it verifies the proposal against its own view, binds the withdrawals to the set on disk, asks the
  /// other signers for conflicting bindings, and answers with its commitment for this attempt.
  ///
  /// The same set may be prepared again (the leader repeats the rounds for a proposal whose signing did
  /// not finish): the proposal must be byte-identical, and it is verified again in full.
  pub(crate) fn on_payout_prepare(&self, body: &Value, from: &str) -> Result<Value> {
    let ctx = &self.ctx;
    let (store, vault, log) = (&ctx.store, &ctx.vault, &ctx.log);
    if !vault.commit_round() {
      return Err(refuse(
        "no-commit-round",
        "this signer's vault backend signs without a commitment round",
      ));
    }
    let r = self.run()?;
    let b = as_object(body, "request")?;
    let slot = as_int(field(b, "slot"), "slot")?;
    let set_id = as_string(field(b, "setId"), "setId")?;
    let tx_set = as_string(field(b, "txSet"), "txSet")?;
    let ids = id_list(field(b, "withdrawalIds"), "withdrawalIds", MAX_DESTINATIONS)?;
    let self_payments = amount_list(
      field(b, "selfPayments"),
      "selfPayments",
      usize::try_from(ctx.cfg.min_unlocked_outputs).unwrap_or(0),
    )?;
    if !is_hex(tx_set) {
      return Err(refuse("malformed", "txSet is not hex"));
    }
    self.require_leader(&r, from, slot)?;
    if r.chain.paused {
      return Err(refuse("paused", "the bridge is paused"));
    }
    if ctx.solvency_alarm() {
      return Err(refuse(
        "solvency-alarm",
        "this signer's solvency check fails; it signs no payout",
      ));
    }

    exclusive(&**vault, || {
      let known = store.get_set(set_id)?;
      if let Some(known) = &known {
        let again = known.role == SetRole::Cosigner
          && known.leader == from
          && known.txset.as_deref() == Some(tx_set)
          && matches!(known.state, SetState::Signing | SetState::Signed | SetState::Failed);
        if !again {
          return Err(refuse(
            "known-set",
            format!("this signer already has this payout set ({})", known.state),
          ));
        }
      }
      let state = vault.key_state()?;
      if !state.started || !state.ready {
        return Err(refuse("not-ready", "the vault key is not ready"));
      }
      let list = vault.list_incoming_outputs(None)?;
      if !list.heights.synced {
        return Err(refuse("height", "vault and node heights differ"));
      }

      // Bindings to this very set are fine; a binding to any other set is not.
      let for_set = if known.as_ref().is_some_and(|k| k.state != SetState::Failed) {
        Some(set_id)
      } else {
        None
      };
      let plan = self.own_plan(&r, &ids, &self_payments, for_set)?;
      let description = match vault.describe_transfer(tx_set) {
        Ok(description) => description,
        // The backend could not build the proposal from this signer's own outputs (unknown, spent or locked input, ...).
        Err(e) => {
          return Err(refuse(
            "unbuildable",
            format!("this signer's vault cannot build the proposal: {e}"),
          ))
        }
      };
      let v = match self.verify(&r, &description, &plan, &list.outputs)? {
        VerifyResult::Ok(v) => v,
        VerifyResult::Bad { code, reason, severe } => {
          log.error(
            "refusing to co-sign a payout set",
            json!({ "leader": from, "setId": set_id, "code": code, "reason": reason, "severe": severe }),
          );
          if severe {
            (self.hooks.on_bad_proposal)(from, &code, &reason)?;
          }
          return Err(refuse(&code, reason));
        }
      };
      if v.set_id != set_id {
        return Err(refuse("set-id", "the set id does not match the proposal"));
      }

      // Durable before any signing material exists. A crash after this line leaves the withdrawals bound.
      let fresh = known.as_ref().is_none_or(|k| k.state == SetState::Failed);
      let recorded = if known.is_none() {
        store.record_set(
          &self.cosigner_set(set_id, from, slot, &plan, &v, Some(tx_set)),
          v.left_vault,
        )
      } else {
        store.rearm_set(set_id, slot)
      };
      self.recorded_or_refuse(recorded, from, set_id)?;
      let undo = |why: &str| -> Result<()> {
        // Only a record under which no share was ever given may be released.
        if fresh {
          store.release_set(set_id, SetState::Failed, &format!("not signed: {why}"))?;
        }
        Ok(())
      };
      if let Err(e) = self.ask_peers_for_conflicts(from, set_id, &ids) {
        undo(&e.to_string())?;
        return Err(e);
      }
      match vault.sign_commit(tx_set) {
        Ok(commitment) => {
          log.info(
            "payout set prepared",
            json!({ "setId": set_id, "leader": from, "ids": ids, "slot": slot }),
          );
          Ok(json!({ "commitment": commitment }))
        }
        Err(e) => {
          undo(&format!("commitment failed: {e}"))?;
          Err(refuse(
            "commit-failed",
            format!("the vault backend made no commitment: {e}"),
          ))
        }
      }
    })
  }

  /// The record a co-signer writes for a proposal it verified.
  fn cosigner_set(
    &self,
    set_id: &str,
    leader: &str,
    slot: i64,
    plan: &SetPlan,
    v: &Verified,
    txset: Option<&str>,
  ) -> NewPayoutSet {
    NewPayoutSet {
      set_id: set_id.to_string(),
      role: SetRole::Cosigner,
      leader: leader.to_string(),
      slot,
      state: SetState::Signing,
      plan: plan.clone(),
      inputs: v.inputs.clone(),
      extra: v.extra.clone(),
      fee: v.fee,
      txset: txset.map(str::to_string),
      complete: false,
      txid: None,
      txid_own: false,
      tx_key: None,
      conflict_txid: None,
      note: None,
    }
  }

  /// What a co-signer answers when its record could not be written.
  fn recorded_or_refuse(&self, recorded: Result<()>, leader: &str, set_id: &str) -> Result<()> {
    match recorded {
      Ok(()) => Ok(()),
      Err(e) => match &e {
        Error::AlreadyBound { withdrawal_id, .. } => Err(Error::refusal_with(
          "bound",
          e.to_string(),
          json!({ "ids": [withdrawal_id] }),
        )),
        Error::LedgerRefusal { .. } => Err(self.refuse_ledger(leader, set_id, &e)),
        _ => Err(e),
      },
    }
  }

  /// Rounds mode, round 2. Gives this signer's signature share for a set it prepared in this slot. The
  /// record changes to `signed` on disk before the backend is asked: from then on these withdrawals
  /// count as possibly paid by this set, whatever happens to the answer.
  pub(crate) fn on_payout_share(&self, body: &Value, from: &str) -> Result<Value> {
    let ctx = &self.ctx;
    let (store, vault, log, cfg) = (&ctx.store, &ctx.vault, &ctx.log, &ctx.cfg);
    let r = self.run()?;
    let b = as_object(body, "request")?;
    let slot = as_int(field(b, "slot"), "slot")?;
    let set_id = as_string(field(b, "setId"), "setId")?;
    let commitments = self.by_signer(&r, field(b, "commitments"), "commitments")?;
    self.require_leader(&r, from, slot)?;
    if r.chain.paused {
      return Err(refuse("paused", "the bridge is paused"));
    }
    if ctx.solvency_alarm() {
      return Err(refuse(
        "solvency-alarm",
        "this signer's solvency check fails; it signs no payout",
      ));
    }
    if !commitments.contains_key(&lc(&cfg.signer_address))
      || !commitments.contains_key(&lc(from))
      || to_i64(commitments.len()) < cfg.threshold
    {
      return Err(refuse(
        "commitments",
        "the commitments must include this signer, the leader, and at least THRESHOLD signers",
      ));
    }

    exclusive(&**vault, || {
      let not_prepared = || {
        refuse(
          "not-prepared",
          "this signer did not prepare this payout set in this slot",
        )
      };
      let s = store.get_set(set_id)?.ok_or_else(not_prepared)?;
      let txset = s.txset.as_deref().ok_or_else(not_prepared)?;
      if s.role != SetRole::Cosigner
        || s.leader != from
        || s.slot != slot
        || (s.state != SetState::Signing && s.state != SetState::Signed)
      {
        return Err(not_prepared());
      }
      // Checked before every signature: the set must be counted in this signer's conservation ledger.
      if !store.ledger_active(LedgerKind::Payout, set_id)? {
        return Err(refuse(
          "ledger",
          "this payout set is not counted in this signer's conservation ledger",
        ));
      }
      let first = s.state == SetState::Signing;
      store.update_set(
        set_id,
        &SetPatch {
          state: Some(SetState::Signed),
          ..SetPatch::default()
        },
      )?;
      let signed: Result<String> = (|| {
        let signed = vault.sign_transfer(txset, &commitments)?;
        let share = signed
          .share
          .ok_or_else(|| Error::fail_closed("the backend returned no signature share"))?;
        let ids: Vec<&String> = s.plan.withdrawals.iter().map(|w| &w.id).collect();
        log.info(
          "payout set co-signed",
          json!({ "setId": set_id, "leader": from, "ids": ids, "final": false, "txid": null }),
        );
        Ok(share)
      })();
      match signed {
        Ok(share) => Ok(json!({ "share": share })),
        Err(e) => {
          // No share reached this process, so none can have left it. A set that was signed for before stays bound.
          if first {
            store.release_set(set_id, SetState::Failed, &format!("no signature share: {e}"))?;
          }
          Err(refuse(
            "sign-failed",
            format!("the vault backend gave no signature share: {e}"),
          ))
        }
      }
    })
  }

  /// Rounds mode: a co-signer record that never got past `signing` is released once its slot is over.
  /// No share was given under it (the change to `signed` is written before the backend is asked), and
  /// none will be: `payout/sign` only serves the slot the set was prepared in.
  fn release_unsigned(&self) -> Result<()> {
    let ctx = &self.ctx;
    if !ctx.vault.commit_round() {
      return Ok(());
    }
    let slot = slot_of(ctx.now(), ctx.cfg.slot_seconds);
    for s in ctx.store.sets_in_state(&[SetState::Signing])? {
      if s.role == SetRole::Cosigner && s.slot < slot {
        ctx.store.release_set(
          &s.set_id,
          SetState::Failed,
          "no signature share was asked for in its slot",
        )?;
        ctx.log.info(
          "prepared payout set released: its slot ended without a signing round",
          json!({ "setId": s.set_id, "slot": s.slot }),
        );
      }
    }
    Ok(())
  }

  pub(crate) fn on_payout_sign(&self, body: &Value, from: &str) -> Result<Value> {
    let ctx = &self.ctx;
    let (store, vault, log) = (&ctx.store, &ctx.vault, &ctx.log);
    let r = self.run()?;
    let b = as_object(body, "request")?;
    let slot = as_int(field(b, "slot"), "slot")?;
    let set_id = as_string(field(b, "setId"), "setId")?;
    let tx_set = as_string(field(b, "txSet"), "txSet")?;
    let ids = id_list(field(b, "withdrawalIds"), "withdrawalIds", MAX_DESTINATIONS)?;
    let self_payments = amount_list(
      field(b, "selfPayments"),
      "selfPayments",
      usize::try_from(ctx.cfg.min_unlocked_outputs).unwrap_or(0),
    )?;
    if !is_hex(tx_set) {
      return Err(refuse("malformed", "txSet is not hex"));
    }
    self.require_leader(&r, from, slot)?;
    if r.chain.paused {
      return Err(refuse("paused", "the bridge is paused"));
    }
    if ctx.solvency_alarm() {
      return Err(refuse(
        "solvency-alarm",
        "this signer's solvency check fails; it signs no payout",
      ));
    }

    exclusive(&**vault, || {
      if let Some(known) = store.get_set(set_id)? {
        // The same proposal again (the leader lost the answer): hand out what was already released, never sign twice.
        if let (SetRole::Cosigner, SetState::Signed, Some(txset), true) =
          (known.role, known.state, &known.txset, known.leader == from)
        {
          return Ok(json!({ "txSet": txset, "txid": known.txid }));
        }
        return Err(refuse(
          "known-set",
          format!("this signer already has this payout set ({})", known.state),
        ));
      }
      let state = vault.key_state()?;
      if !state.started || !state.ready {
        return Err(refuse("not-ready", "the vault key is not ready"));
      }
      let list = vault.list_incoming_outputs(None)?;
      if !list.heights.synced {
        return Err(refuse("height", "wallet and node heights differ"));
      }

      let plan = self.own_plan(&r, &ids, &self_payments, None)?;
      let v = match self.verify(&r, &vault.describe_transfer(tx_set)?, &plan, &list.outputs)? {
        VerifyResult::Ok(v) => v,
        VerifyResult::Bad { code, reason, severe } => {
          log.error(
            "refusing to co-sign a payout set",
            json!({ "leader": from, "setId": set_id, "code": code, "reason": reason, "severe": severe }),
          );
          if severe {
            (self.hooks.on_bad_proposal)(from, &code, &reason)?;
          }
          return Err(refuse(&code, reason));
        }
      };
      if v.set_id != set_id {
        return Err(refuse("set-id", "the set id does not match the transaction set"));
      }

      // Durable before the signature exists. A crash after this line leaves the withdrawals bound.
      let recorded = store.record_set(&self.cosigner_set(set_id, from, slot, &plan, &v, None), v.left_vault);
      self.recorded_or_refuse(recorded, from, set_id)?;
      // Ask the other signers only now: with the binding already recorded, two co-signers that are shown two
      // different sets for the same withdrawals at the same moment each see the other's binding.
      if let Err(e) = self.ask_peers_for_conflicts(from, set_id, &ids) {
        store.release_set(set_id, SetState::Failed, &format!("not signed: {e}"))?;
        return Err(e);
      }
      let signed = match vault.sign_transfer(tx_set, &BySigner::new()) {
        Ok(signed) => signed,
        Err(e) => {
          // The wallet returned no signed set to this process, so no signature of this signer exists outside the wallet.
          store.release_set(set_id, SetState::Failed, &format!("sign_multisig failed: {e}"))?;
          return Err(refuse("sign-failed", "the wallet refused to sign"));
        }
      };
      let txid = signed.txids.first().cloned();
      if signed.txids.len() > 1 {
        return Err(Error::fail_closed(
          "sign_multisig returned more than one transaction id",
        ));
      }
      store.update_set(
        set_id,
        &SetPatch {
          state: Some(SetState::Signed),
          txset: Some(Some(signed.tx_set.clone())),
          complete: Some(txid.is_some()),
          txid: Some(txid.clone()),
          txid_own: Some(txid.is_some()),
          ..SetPatch::default()
        },
      )?;
      log.info(
        "payout set co-signed",
        json!({ "setId": set_id, "leader": from, "ids": ids, "final": txid.is_some(), "txid": txid }),
      );
      if let Some(txid) = &txid {
        self.remember_tx_key(set_id, txid);
      }
      Ok(json!({ "txSet": signed.tx_set, "txid": txid }))
    })
  }

  // =================================================================================================
  // Settlement: confirmation on Monero, then `markWithdrawalsPaid`
  // =================================================================================================

  /// Follows signed sets until their transaction is confirmed, and confirmed sets until they are marked paid.
  pub fn track(&self) -> Result<()> {
    let ctx = &self.ctx;
    let Some(r) = running(ctx) else { return Ok(()) };
    self.release_unsigned()?;
    for listed in ctx.store.sets_in_state(&[SetState::Signed])? {
      let tracked: Result<()> = exclusive(&*ctx.vault, || {
        // Read again under the lock: a round that just finished may have changed the record.
        match ctx.store.get_set(&listed.set_id)? {
          Some(s) if s.state == SetState::Signed => self.track_signed(&s),
          _ => Ok(()),
        }
      });
      if let Err(e) = tracked {
        ctx.log.warn(
          "tracking a payout set failed",
          json!({ "setId": listed.set_id, "err": e.to_string() }),
        );
      }
    }
    for s in ctx.store.sets_in_state(&[SetState::Confirmed])? {
      if let Err(e) = self.settle(&r, &s) {
        ctx.log.warn(
          "settling a payout set failed",
          json!({ "setId": s.set_id, "err": e.to_string() }),
        );
      }
    }
    Ok(())
  }

  fn confirm(&self, s: &PayoutSet, tx: &TxInfo, tx_key: Option<&str>) -> Result<()> {
    let store = &self.ctx.store;
    for k in &tx.key_images {
      store.put_spend(k, &tx.txid, tx.block_height)?;
    }
    let mut patch = SetPatch {
      state: Some(SetState::Confirmed),
      txid: Some(Some(tx.txid.clone())),
      txid_own: Some(s.txid_own && s.txid.as_deref() == Some(tx.txid.as_str())),
      ..SetPatch::default()
    };
    if let (Some(key), None) = (tx_key, &s.tx_key) {
      patch.tx_key = Some(Some(key.to_string()));
    }
    store.update_set(&s.set_id, &patch)?;
    self.ctx.log.info(
      "payout confirmed on Monero",
      json!({ "setId": s.set_id, "txid": tx.txid, "confirmations": tx.confirmations }),
    );
    Ok(())
  }

  fn track_signed(&self, s: &PayoutSet) -> Result<()> {
    let ctx = &self.ctx;
    let (cfg, store, vault, log) = (&ctx.cfg, &ctx.store, &ctx.vault, &ctx.log);
    let key_images: Vec<String> = s.inputs.iter().map(|i| i.key_image.clone()).collect();
    let mut tx = match &s.txid {
      Some(txid) => get_tx(&**vault, txid)?,
      None => None,
    };
    if tx.as_ref().is_none_or(|t| t.in_pool) {
      let spends = store.spends()?;
      let other = key_images
        .iter()
        .filter_map(|k| spends.get(k).map(|row| row.txid.clone()))
        .find(|t| Some(t) != s.txid.as_ref());
      if let Some(other) = other {
        tx = get_tx(&**vault, &other)?.or(tx);
      }
    }
    match &tx {
      Some(tx) if !tx.in_pool => {
        // Completions of one proposal by different co-signers have different ids but the same inputs and transaction key.
        if !is_completion(tx, s) {
          if tx.key_images.iter().any(|k| key_images.contains(k)) {
            store.update_set(
              &s.set_id,
              &SetPatch {
                state: Some(SetState::Conflicted),
                conflict_txid: Some(Some(tx.txid.clone())),
                ..SetPatch::default()
              },
            )?;
            log.error(
              "an input of a signed payout set was spent by a different transaction; operator review needed (RUNBOOK.md, \"A stuck payout\")",
              json!({ "setId": s.set_id, "by": tx.txid }),
            );
          }
          return Ok(());
        }
        if tx.confirmations >= cfg.payout_confirmations && !tx.double_spend_seen {
          self.confirm(s, tx, None)?;
        }
        return Ok(());
      }
      Some(_) => return Ok(()), // in the pool
      None => {}
    }
    // Neither in the pool nor in the chain. Submitting the same fully signed set again cannot pay twice.
    let Some(txset) = &s.txset else { return Ok(()) };
    if s.complete && ctx.now().saturating_sub(s.updated) > cfg.slot_seconds.saturating_mul(1000) {
      if vault.key_images_spent(&key_images)?.iter().any(|x| *x != 0) {
        return Ok(());
      }
      let submitted: Result<()> = (|| {
        let txid = vault
          .submit_transfer(txset, &BySigner::new(), &BySigner::new())?
          .into_iter()
          .next();
        let mut fields = json!({ "setId": s.set_id });
        match &txid {
          Some(txid) => {
            store.update_set(
              &s.set_id,
              &SetPatch {
                txid: Some(Some(txid.clone())),
                txid_own: Some(true),
                ..SetPatch::default()
              },
            )?;
            if let Some(map) = fields.as_object_mut() {
              map.insert("txid".to_string(), Value::from(txid.as_str()));
            }
          }
          None => store.update_set(
            &s.set_id,
            &SetPatch {
              note: Some(Some("submitted again".to_string())),
              ..SetPatch::default()
            },
          )?,
        }
        log.warn("payout submitted again", fields);
        Ok(())
      })();
      if let Err(e) = submitted {
        store.update_set(
          &s.set_id,
          &SetPatch {
            note: Some(Some(format!("submit failed: {e}"))),
            ..SetPatch::default()
          },
        )?;
        log.warn(
          "submitting a payout again failed",
          json!({ "setId": s.set_id, "err": e.to_string() }),
        );
      }
    }
    Ok(())
  }

  fn settle(&self, r: &Running, s: &PayoutSet) -> Result<()> {
    let ctx = &self.ctx;
    let (cfg, store, log) = (&ctx.cfg, &ctx.store, &ctx.log);
    let ids: Vec<U256> = s.plan.withdrawals.iter().map(|w| id_of(&w.id)).collect::<Result<_>>()?;
    let jobs: Vec<Job<'_, Result<WithdrawalStatus>>> = ids
      .iter()
      .map(|id| Box::new(move || Ok(r.evm.withdrawal(id, None)?.status)) as Job<'_, Result<WithdrawalStatus>>)
      .collect();
    let statuses: Vec<WithdrawalStatus> = rt::parallel(jobs).into_iter().collect::<Result<_>>()?;
    if statuses.iter().all(|status| *status != WithdrawalStatus::Pending) {
      return store.update_set(
        &s.set_id,
        &SetPatch {
          state: Some(SetState::Paid),
          ..SetPatch::default()
        },
      );
    }
    let Some(txid) = s.txid.as_deref() else { return Ok(()) };
    if s.role == SetRole::Observer {
      return Ok(());
    }
    let now = get_tx(&*ctx.vault, txid)?;
    if now
      .as_ref()
      .is_none_or(|t| t.in_pool || t.confirmations < cfg.payout_confirmations)
    {
      // A reorganisation moved it. It is not paid until it is PAYOUT_CONFIRMATIONS deep again; the tracker
      // submits the same signed set again while its inputs are unspent. No other set may pay these withdrawals.
      store.update_set(
        &s.set_id,
        &SetPatch {
          state: Some(SetState::Signed),
          ..SetPatch::default()
        },
      )?;
      log.error(
        "a payout that had reached its confirmations is no longer that deep; it is tracked again",
        json!({ "setId": s.set_id, "txid": txid, "confirmations": now.as_ref().map_or(0, |t| t.confirmations) }),
      );
      return Ok(());
    }
    // The leader of the set settles at once; another signer of the set takes over after two slots.
    if s.role != SetRole::Leader && ctx.now().saturating_sub(s.updated) < cfg.slot_seconds.saturating_mul(2000) {
      return Ok(());
    }
    let tried = lock(&self.settle_tried).get(&s.set_id).copied().unwrap_or(0);
    if ctx.now().saturating_sub(tried) < cfg.poll_seconds.saturating_mul(3000) {
      return Ok(());
    }
    lock(&self.settle_tried).insert(s.set_id.clone(), ctx.now());
    if s.tx_key.is_none() && s.txid_own {
      self.remember_tx_key(&s.set_id, txid);
    }
    let fresh = store.get_set(&s.set_id)?.unwrap_or_else(|| s.clone());
    let id_texts: Vec<String> = fresh.plan.withdrawals.iter().map(|w| w.id.clone()).collect();
    let mine = exclusive(&*ctx.vault, || {
      self.sign_paid(r, &fresh, &id_texts, txid, fresh.tx_key.as_deref())
    })?;
    let message = self.paid_message(r, &id_texts, txid)?;
    let request = json!({ "setId": s.set_id, "ids": id_texts, "txid": txid, "txKey": fresh.tx_key, "epoch": r.chain.epoch.to_string() });
    // Every peer is asked: signers of the set sign, the others verify and note the payout.
    let sigs = collect_signatures(ctx, r, &message, &mine, "sigs/paid", &request, true)?;
    if to_i64(sigs.len()) < r.chain.threshold {
      log.warn(
        "not enough WithdrawalsPaid signatures yet",
        json!({ "setId": s.set_id, "have": sigs.len() }),
      );
      return Ok(());
    }
    let hash = r
      .evm
      .mark_withdrawals_paid(&ids, &to_bytes32(txid)?, &sort_signatures(&sigs))?;
    let id_numbers: Vec<Value> = ids.iter().map(big_num).collect();
    log.info(
      "withdrawals marked paid",
      json!({ "setId": s.set_id, "ids": id_numbers, "txid": txid, "tx": hash }),
    );
    Ok(())
  }

  /// The `WithdrawalsPaid` message for these withdrawals, from this signer's own records of the requests.
  fn paid_message(&self, r: &Running, ids: &[String], txid: &str) -> Result<BridgeMessage> {
    let mut items: Vec<(U256, String)> = Vec::new();
    for id in ids {
      let found = match U256::from_dec_str(id) {
        Some(n) => self.ctx.store.withdrawal(&n)?,
        None => None,
      };
      let w = found.ok_or_else(|| refuse("plan", format!("withdrawal {id} is unknown here")))?;
      items.push((w.id, request_hash_of(&w)));
    }
    Ok(BridgeMessage::WithdrawalsPaid {
      requests_hash: try_requests_hash(&items)?,
      xmr_txid: to_bytes32(txid)?,
      epoch: r.chain.epoch,
    })
  }

  /// Proves with the transaction key that `txid` paid every planned withdrawal exactly `amount - feeShare`.
  fn check_paid_by_key(&self, plan: &SetPlan, fee: u64, txid: &str, tx_key: &str) -> Result<()> {
    if !is_hex(tx_key) {
      return Err(refuse("tx-key", "malformed transaction key"));
    }
    let shares = fee_shares(fee, plan.withdrawals.len())?;
    for (i, w) in plan.withdrawals.iter().enumerate() {
      let proof = self.ctx.vault.check_tx_key(txid, tx_key, &w.address)?;
      let amount = U256::from_dec_str(&w.amount)
        .ok_or_else(|| Error::other(format!("Cannot convert {} to a BigInt", w.amount)))?;
      // A share above the amount gives a negative number in the TypeScript signer: nothing received equals it.
      let expected = amount.checked_sub(&U256::from_u64(shares.get(i).copied().unwrap_or(0)));
      if proof.in_pool || Some(U256::from_u64(proof.received)) != expected {
        return Err(refuse(
          "not-paid",
          format!("the transaction does not pay withdrawal {} the expected amount", w.id),
        ));
      }
    }
    Ok(())
  }

  fn confirmed_tx(&self, txid: &str) -> Result<TxInfo> {
    match get_tx(&*self.ctx.vault, txid)? {
      Some(tx)
        if !tx.in_pool
          && tx.confirmations >= self.ctx.cfg.payout_confirmations
          && !tx.double_spend_seen
          && tx.unlock_time == 0 =>
      {
        Ok(tx)
      }
      _ => Err(refuse(
        "not-confirmed",
        "this signer's node does not have the transaction confirmed",
      )),
    }
  }

  /// Signs `WithdrawalsPaid` for a set this signer itself verified and signed. The transaction must be a
  /// completion of exactly that set (same inputs, same transaction key, same fee) and must be proven to pay the
  /// planned withdrawals: by its transaction key, or by being the id this signer's own wallet produced.
  fn sign_paid(&self, r: &Running, s: &PayoutSet, ids: &[String], txid: &str, tx_key: Option<&str>) -> Result<String> {
    let store = &self.ctx.store;
    if ids.len() != s.plan.withdrawals.len() || ids.iter().zip(s.plan.withdrawals.iter()).any(|(id, w)| *id != w.id) {
      return Err(refuse("ids", "the ids are not the ids of this payout set, in order"));
    }
    let tx = self.confirmed_tx(txid)?;
    if !is_completion(&tx, s) || tx.fee != s.fee {
      return Err(refuse(
        "other-transaction",
        "the transaction is not a completion of this payout set",
      ));
    }
    // Only the wallet that added the last signature rebuilt the transaction itself; an id returned by
    // `submit_multisig` describes whatever the returned set contained, so the proposer needs the key proof.
    let own = s.role == SetRole::Cosigner && s.txid_own && s.txid.as_deref() == Some(txid);
    let key = tx_key.or(s.tx_key.as_deref());
    match key {
      Some(key) => self.check_paid_by_key(&s.plan, tx.fee, txid, key)?,
      None if !own => {
        return Err(refuse(
          "no-proof",
          "no transaction key, and the id did not come from this signer's own final signature",
        ))
      }
      None => {}
    }
    for id in ids {
      let w = match U256::from_dec_str(id) {
        Some(n) => store.withdrawal(&n)?,
        None => None,
      };
      let pending = match &w {
        None => Err(Error::fail_closed(format!("withdrawal {id} unknown"))),
        Some(w) => self.reader.pending_on_chain(r, w),
      };
      if let Err(e) = pending {
        return Err(refuse("not-pending", e.to_string()));
      }
    }
    // The bridge accepts a Monero transaction id once: all its payouts are marked in one call, in this order.
    let message = self.paid_message(r, ids, txid)?;
    let BridgeMessage::WithdrawalsPaid { requests_hash, .. } = &message else {
      return Err(Error::other("not a WithdrawalsPaid message"));
    };
    if !store.bind_paid_txid(txid, requests_hash)? {
      return Err(refuse(
        "txid-reused",
        "this transaction already settled a different list of withdrawals",
      ));
    }
    if s.state == SetState::Signed {
      self.confirm(s, &tx, key)?;
    }
    r.evm.sign(&message)
  }

  pub(crate) fn on_sigs_paid(&self, body: &Value, from: &str) -> Result<Value> {
    let ctx = &self.ctx;
    let (store, vault) = (&ctx.store, &ctx.vault);
    let r = self.run()?;
    let b = as_object(body, "request")?;
    let set_id = as_string(field(b, "setId"), "setId")?;
    let ids = id_list(field(b, "ids"), "ids", MAX_DESTINATIONS)?;
    let txid = as_string(field(b, "txid"), "txid")?;
    let tx_key = match field(b, "txKey") {
      Value::Null => None,
      other => Some(as_string(other, "txKey")?),
    };
    if !is_lower_hex_of(txid, 32) || ids.is_empty() {
      return Err(refuse("malformed", "bad transaction id or empty id list"));
    }
    if dec_to_big(field(b, "epoch"), "epoch")? != U256::from_u64(r.chain.epoch) {
      return Err(refuse("epoch", "epoch differs"));
    }
    exclusive(&**vault, || {
      let s = store.get_set(set_id)?;
      match &s {
        Some(s) if s.role != SetRole::Observer => {
          if !matches!(s.state, SetState::Signed | SetState::Confirmed | SetState::Paid) {
            return Err(refuse(
              "set-state",
              format!("this signer's record of the set is {}", s.state),
            ));
          }
          return Ok(json!({ "signature": self.sign_paid(&r, s, &ids, txid, tx_key)?, "observed": false }));
        }
        Some(_) => {}
        None => {
          // Not a signer of this set: nothing is signed. The payout is verified by its transaction key and noted,
          // so that the solvency check counts it and no other payout of these withdrawals is co-signed.
          let Some(tx_key) = tx_key else {
            return Err(refuse("no-proof", "a transaction key is needed"));
          };
          let tx = self.confirmed_tx(txid)?;
          let plan = self.own_plan(&r, &ids, &[], None)?;
          self.check_paid_by_key(&plan, tx.fee, txid, tx_key)?;
          let BridgeMessage::WithdrawalsPaid { requests_hash, .. } = self.paid_message(&r, &ids, txid)? else {
            return Err(Error::other("not a WithdrawalsPaid message"));
          };
          if !store.bind_paid_txid(txid, &requests_hash)? {
            return Err(refuse(
              "txid-reused",
              "this transaction already settled a different list of withdrawals",
            ));
          }
          // What left the vault with it: the payouts as proven by the key, plus the fee (together the withdrawals' amounts).
          let mut left: u128 = 0;
          for w in &plan.withdrawals {
            let amount = U256::from_dec_str(&w.amount).and_then(|a| a.to_u128());
            left = amount
              .and_then(|a| left.checked_add(a))
              .ok_or_else(|| Error::fail_closed("amount sum out of range"))?;
          }
          let rebuilt = store.get_meta(&format!("ledger_rebuilt_tx:{txid}"))?.is_some();
          store.record_set(
            &NewPayoutSet {
              set_id: set_id.to_string(),
              role: SetRole::Observer,
              leader: from.to_string(),
              slot: 0,
              state: SetState::Confirmed,
              plan,
              inputs: tx
                .key_images
                .iter()
                .map(|key_image| SetInput {
                  pubkey: String::new(),
                  key_image: key_image.clone(),
                })
                .collect(),
              extra: tx.extra.clone(),
              fee: tx.fee,
              txset: None,
              complete: true,
              txid: Some(txid.to_string()),
              txid_own: false,
              tx_key: Some(tx_key.to_string()),
              conflict_txid: None,
              note: None,
            },
            if rebuilt { 0 } else { left },
          )?;
          let totals = store.ledger_totals()?;
          if totals.signed_out > totals.verified_in {
            ctx.log.error(
              "CONSERVATION LEDGER: more XMR left the vault than this signer verified coming in",
              json!({ "txid": txid, "verifiedIn": u128_num(totals.verified_in), "signedOut": u128_num(totals.signed_out) }),
            );
          }
          for k in &tx.key_images {
            store.put_spend(k, &tx.txid, tx.block_height)?;
          }
          ctx.log.info(
            "payout by other signers verified and noted",
            json!({ "setId": set_id, "txid": txid, "ids": ids }),
          );
        }
      }
      Ok(json!({ "signature": null, "observed": true }))
    })
  }
}
