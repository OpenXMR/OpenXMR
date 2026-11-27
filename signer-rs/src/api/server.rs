// SPDX-License-Identifier: GPL-3.0-or-later
//! HTTP server: the public read API (`/v1/...`, `/health`) and the peer protocol endpoint (`/peer/v1/...`).
//! A port of `signer/src/api/server.ts`.
//!
//! The public API answers from the local store and from snapshots kept in memory. A request never
//! reaches the wallet RPC, never triggers a signature and never returns a secret (the vault's private
//! view key is public by design and is part of `/v1/status`). Shapes: README.md, "Public API".
//!
//! Two layers:
//! - `Api::handle(method, url, body, client)` is the `handle` of server.ts: it turns one request into a
//!   status code and a JSON body. It does no network work of its own and is what the unit tests call.
//! - `HttpServer` is the network side (the `createServer` callback of server.ts and Node's `http`
//!   server under it): it reads the request, calls `Api::handle` under the logic lock and writes the
//!   answer with the same headers as the Node server.
//!
//! The network side is written on `std::net`, not on the `tiny_http` crate. This port is open to
//! strangers, and `tiny_http` 0.12.0 cannot be made safe there: it frees an unread request body through
//! one buffer of the declared `Content-Length` (one request that declares a huge body stops the whole
//! process), it has no limit on the size of the request line and headers and no time limits, it takes a
//! request with both `Content-Length` and `Transfer-Encoding`, and a new connection can wait until
//! another connection ends (a race in its thread pool). Node has none of these.

use crate::api::signed::{route_body, AnswerKind, SignedAnswer, SignedAnswers};
use crate::config::{configured_signers, Config};
use crate::context::{running, Ctx, ReservesSnapshot};
use crate::deposits::rules::{confirmations_of, PARKED};
use crate::deposits::watcher::DepositWatcher;
use crate::error::{Error, Result};
use crate::eth;
use crate::peer::transport::{PeerServer, PEER_PREFIX};
use crate::relayer::Relayer;
use crate::rt::{self, Clock};
use crate::store::{DepositState, SetState, Store};
use crate::u256::U256;
use crate::util::{parse_json, to_i64, to_json};
use crate::withdrawals::leader::{leader_of, slot_of};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, Shutdown, SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

pub const VERSION: &str = "0.1.0";
const PUBLIC_BODY_LIMIT: usize = 16 * 1024;
const PEER_BODY_LIMIT: usize = 64 * 1024 * 1024;

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
  m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Sliding-window limiter keyed by client address.
pub struct RateLimiter {
  limit: i64,
  window_ms: i64,
  now: Clock,
  hits: Mutex<HashMap<String, Vec<i64>>>,
}

impl RateLimiter {
  pub fn new(limit: i64, window_ms: i64, now: Clock) -> RateLimiter {
    RateLimiter {
      limit,
      window_ms,
      now,
      hits: Mutex::new(HashMap::new()),
    }
  }

  pub fn allow(&self, key: &str) -> bool {
    let t = (self.now)();
    let window = self.window_ms;
    let mut hits = lock(&self.hits);
    let mut recent: Vec<i64> = hits
      .get(key)
      .map(|list| list.iter().copied().filter(|x| t.saturating_sub(*x) < window).collect())
      .unwrap_or_default();
    if to_i64(recent.len()) >= self.limit {
      hits.insert(key.to_string(), recent);
      return false;
    }
    recent.push(t);
    hits.insert(key.to_string(), recent);
    if hits.len() > 10_000 {
      hits.retain(|_, list| !list.iter().all(|x| t.saturating_sub(*x) >= window));
    }
    true
  }
}

pub struct ApiDeps {
  pub ctx: Arc<Ctx>,
  pub peer_server: Arc<PeerServer>,
  pub relayer: Arc<Relayer>,
  pub watcher: Arc<DepositWatcher>,
  /// Liveness of the background tasks.
  pub healthy: Arc<dyn Fn() -> bool + Send + Sync>,
  /// Signed answers of this signer and its peers; created here when the caller has none.
  pub signed: Option<Arc<SignedAnswers>>,
}

/// The confirmation rule as the public API states it (README.md, "Deposit confirmations").
pub fn deposit_lanes(cfg: &Config) -> Value {
  json!({
    "fast": { "confirmations": cfg.deposit_confirmations },
    "slow": { "confirmations": cfg.deposit_confirmations_large },
    "largeAmount": cfg.deposit_large_amount.to_string(),
    "windowBlocks": cfg.deposit_window_blocks,
  })
}

/// The conservation ledger's totals as the public API states them.
pub fn ledger_view(store: &Store) -> Result<Value> {
  let t = store.ledger_totals()?;
  // `verifiedIn - signedOut` of two bigints: negative when more was signed out than verified in.
  let available = match t.verified_in.checked_sub(t.signed_out) {
    Some(left) => left.to_string(),
    None => format!("-{}", t.signed_out.saturating_sub(t.verified_in)),
  };
  Ok(json!({ "verifiedIn": t.verified_in.to_string(), "signedOut": t.signed_out.to_string(), "available": available }))
}

/// One answer: the HTTP status and the JSON body.
#[derive(Debug, Clone, PartialEq)]
pub struct Reply {
  pub status: u16,
  pub body: Value,
}

fn ok(body: Value) -> Reply {
  Reply { status: 200, body }
}
fn fail(status: u16, error: &str) -> Reply {
  Reply {
    status,
    body: json!({ "error": error }),
  }
}
fn hex0x(bare: &str) -> String {
  format!("0x{bare}")
}

/// `/^\d{1,max}$/`
fn is_digits(text: &str, max: usize) -> bool {
  !text.is_empty() && text.len() <= max && text.bytes().all(|b| b.is_ascii_digit())
}

/// The number after `prefix` when the whole path is `prefix` followed by 1 to `max` digits
/// (`/^<prefix>(\d{1,max})$/`).
fn number_after(path: &str, prefix: &str, max: usize) -> Option<u64> {
  let digits = path.strip_prefix(prefix)?;
  if !is_digits(digits, max) {
    return None;
  }
  digits.parse().ok()
}

/// `/^(0x)?[0-9a-fA-F]{64}$/`
fn is_txid(text: &str) -> bool {
  let bare = text.strip_prefix("0x").unwrap_or(text);
  bare.len() == 64 && bare.bytes().all(|b| b.is_ascii_hexdigit())
}

/// `/^0x0{40}$/`
fn is_zero_address(text: &str) -> bool {
  text
    .strip_prefix("0x")
    .is_some_and(|bare| bare.len() == 40 && bare.bytes().all(|b| b == b'0'))
}

// ------------------------------------------------------------------------------------------------
// The body of a public POST request
// ------------------------------------------------------------------------------------------------

/// What server.ts reads from `JSON.parse(body)`: the fields `recipient` and `txid`, each `Some` only
/// when it is a string.
#[derive(Debug, Default, PartialEq)]
struct PostBody {
  recipient: Option<String>,
  txid: Option<String>,
}

/// Checks that `text` is JSON as `JSON.parse` accepts it and reads the two fields of the top-level
/// object. `None`: not JSON, or neither an object nor an array ("body must be a JSON object"; an array
/// passes that check in server.ts and has no fields).
///
/// Written by hand instead of `serde_json`, which differs from `JSON.parse` in two ways a stranger
/// could reach: it refuses nesting deeper than 128 levels and it refuses a lone surrogate escape
/// (`"\ud800"`). This reader has no recursion and accepts exactly the JSON grammar.
fn read_post_body(text: &str) -> Option<PostBody> {
  let b = text.as_bytes();
  let mut i = 0usize;
  let mut out = PostBody::default();
  // One entry per open container: true for an object.
  let mut stack: Vec<bool> = Vec::new();
  // The key of the top-level object whose value comes next: 1 recipient, 2 txid, 0 another key.
  let mut top_key = 0u8;
  let top_is_object = {
    skip_ws(b, &mut i);
    match b.get(i) {
      Some(b'{') => true,
      Some(b'[') => false,
      _ => return None,
    }
  };
  loop {
    // A value starts here.
    skip_ws(b, &mut i);
    let top_field = stack.len() == 1 && top_is_object;
    let mut string_value: Option<String> = None;
    match *b.get(i)? {
      b'{' => {
        i = i.checked_add(1)?;
        skip_ws(b, &mut i);
        if b.get(i) == Some(&b'}') {
          i = i.checked_add(1)?;
        } else {
          if top_field {
            set_field(&mut out, top_key, None);
          }
          stack.push(true);
          top_key = read_key(b, &mut i, stack.len() == 1)?;
          continue;
        }
      }
      b'[' => {
        i = i.checked_add(1)?;
        skip_ws(b, &mut i);
        if b.get(i) == Some(&b']') {
          i = i.checked_add(1)?;
        } else {
          if top_field {
            set_field(&mut out, top_key, None);
          }
          stack.push(false);
          continue;
        }
      }
      b'"' => {
        let token = read_string(b, &mut i)?;
        if top_field && top_key != 0 {
          // A string with a lone surrogate has no Rust form; it is neither an address nor a txid.
          string_value = serde_json::from_str::<String>(token).ok();
        }
      }
      b'-' | b'0'..=b'9' => read_number(b, &mut i)?,
      b't' => read_word(b, &mut i, b"true")?,
      b'f' => read_word(b, &mut i, b"false")?,
      b'n' => read_word(b, &mut i, b"null")?,
      _ => return None,
    }
    if top_field {
      set_field(&mut out, top_key, string_value);
    }
    // A value ended: close containers until the next value starts.
    loop {
      skip_ws(b, &mut i);
      match stack.last() {
        None => return if i == b.len() { Some(out) } else { None },
        Some(true) => match *b.get(i)? {
          b',' => {
            i = i.checked_add(1)?;
            skip_ws(b, &mut i);
            top_key = read_key(b, &mut i, stack.len() == 1)?;
            break;
          }
          b'}' => {
            i = i.checked_add(1)?;
            stack.pop();
          }
          _ => return None,
        },
        Some(false) => match *b.get(i)? {
          b',' => {
            i = i.checked_add(1)?;
            break;
          }
          b']' => {
            i = i.checked_add(1)?;
            stack.pop();
          }
          _ => return None,
        },
      }
    }
  }
}

/// A later field with the same name replaces an earlier one, as in `JSON.parse`.
fn set_field(out: &mut PostBody, key: u8, value: Option<String>) {
  match key {
    1 => out.recipient = value,
    2 => out.txid = value,
    _ => {}
  }
}

fn skip_ws(b: &[u8], i: &mut usize) {
  while matches!(b.get(*i), Some(b' ' | b'\t' | b'\n' | b'\r')) {
    *i = i.saturating_add(1);
  }
}

/// A key and its colon. The answer names the key when `top` is true: 1 `recipient`, 2 `txid`, 0 other.
fn read_key(b: &[u8], i: &mut usize, top: bool) -> Option<u8> {
  let token = read_string(b, i)?;
  skip_ws(b, i);
  if b.get(*i) != Some(&b':') {
    return None;
  }
  *i = i.checked_add(1)?;
  if !top {
    return Some(0);
  }
  Some(match serde_json::from_str::<String>(token).ok().as_deref() {
    Some("recipient") => 1,
    Some("txid") => 2,
    _ => 0,
  })
}

/// A JSON string; the answer is its text with the quotes.
fn read_string<'a>(b: &'a [u8], i: &mut usize) -> Option<&'a str> {
  let start = *i;
  if b.get(*i) != Some(&b'"') {
    return None;
  }
  *i = i.checked_add(1)?;
  loop {
    let c = *b.get(*i)?;
    *i = i.checked_add(1)?;
    match c {
      b'"' => break,
      b'\\' => {
        let e = *b.get(*i)?;
        *i = i.checked_add(1)?;
        match e {
          b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => {}
          b'u' => {
            let end = i.checked_add(4)?;
            if !b.get(*i..end)?.iter().all(u8::is_ascii_hexdigit) {
              return None;
            }
            *i = end;
          }
          _ => return None,
        }
      }
      0x00..=0x1f => return None,
      _ => {}
    }
  }
  std::str::from_utf8(b.get(start..*i)?).ok()
}

/// `-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?`
fn read_number(b: &[u8], i: &mut usize) -> Option<()> {
  if b.get(*i) == Some(&b'-') {
    *i = i.checked_add(1)?;
  }
  match *b.get(*i)? {
    b'0' => *i = i.checked_add(1)?,
    b'1'..=b'9' => read_digits(b, i)?,
    _ => return None,
  }
  if b.get(*i) == Some(&b'.') {
    *i = i.checked_add(1)?;
    read_digits(b, i)?;
  }
  if matches!(b.get(*i), Some(b'e' | b'E')) {
    *i = i.checked_add(1)?;
    if matches!(b.get(*i), Some(b'+' | b'-')) {
      *i = i.checked_add(1)?;
    }
    read_digits(b, i)?;
  }
  Some(())
}

/// One digit or more.
fn read_digits(b: &[u8], i: &mut usize) -> Option<()> {
  let start = *i;
  while b.get(*i).is_some_and(u8::is_ascii_digit) {
    *i = i.checked_add(1)?;
  }
  (*i > start).then_some(())
}

fn read_word(b: &[u8], i: &mut usize, word: &[u8]) -> Option<()> {
  let end = i.checked_add(word.len())?;
  if b.get(*i..end)? != word {
    return None;
  }
  *i = end;
  Some(())
}

// ------------------------------------------------------------------------------------------------
// The API
// ------------------------------------------------------------------------------------------------

pub struct Api {
  deps: ApiDeps,
  signed: Arc<SignedAnswers>,
  route_limit: RateLimiter,
  rescan_limit: RateLimiter,
  rescan_global: RateLimiter,
}

fn answers_json(answers: &[SignedAnswer]) -> Value {
  Value::Array(answers.iter().map(SignedAnswer::to_value).collect())
}

fn reserves_json(r: &ReservesSnapshot, ledger: Value) -> Value {
  let outputs: Vec<Value> = r
    .outputs
    .iter()
    .map(|o| {
      json!({
        "outputKey": o.output_key, "amount": o.amount, "height": o.height, "txid": o.txid, "route": o.route, "isSpent": o.is_spent,
        "spent": o.spent.as_ref().map(|s| json!({ "keyImage": s.key_image, "txid": s.txid })),
      })
    })
    .collect();
  json!({
    "height": r.height, "vaultBalance": r.vault_balance, "unlockedBalance": r.unlocked_balance, "supply": r.supply,
    "pendingWithdrawals": r.pending_withdrawals, "queuedMints": r.queued_mints, "inFlight": r.in_flight,
    "attestedNotMinted": r.attested_not_minted, "trusted": r.trusted, "solvent": r.solvent, "updatedAt": r.updated_at,
    "outputs": outputs, "ledger": ledger,
  })
}

impl Api {
  /// `createApi` of server.ts without the network side (see `HttpServer`).
  pub fn new(deps: ApiDeps) -> Arc<Api> {
    let ctx = &deps.ctx;
    let cfg = &ctx.cfg;
    let limiter = |limit: i64| RateLimiter::new(limit, 3_600_000, Arc::clone(&ctx.clock));
    let signed = match &deps.signed {
      Some(signed) => Arc::clone(signed),
      None => {
        let store = Arc::clone(&ctx.store);
        Arc::new(SignedAnswers::new(
          Arc::clone(ctx),
          Arc::new(move || ledger_view(&store)),
        ))
      }
    };
    Arc::new(Api {
      route_limit: limiter(cfg.route_rate_limit_per_hour),
      rescan_limit: limiter(cfg.rescan_rate_limit_per_hour),
      rescan_global: limiter(cfg.rescan_rate_limit_per_hour.saturating_mul(4)),
      signed,
      deps,
    })
  }

  fn ctx(&self) -> &Ctx {
    &self.deps.ctx
  }

  fn status(&self) -> Result<Value> {
    let ctx = self.ctx();
    let cfg = &ctx.cfg;
    let store = &ctx.store;
    let r = running(ctx);
    let s = ctx.with(|s| s.clone());
    let sets = store.sets_in_state(&[
      SetState::Signing,
      SetState::Signed,
      SetState::Confirmed,
      SetState::Conflicted,
    ])?;
    let vault = s.keys.as_ref().map(|keys| {
      json!({ "address": keys.address, "spendPub": hex0x(&keys.spend_pub), "viewPriv": hex0x(&keys.view_priv), "network": cfg.network.as_str() })
    });
    let bridge = match (&s.evm, &s.chain) {
      (Some(evm), Some(chain)) => {
        json!({ "address": evm.bridge(), "chainId": evm.chain_id(), "paused": chain.paused, "signerSetMatches": r.is_some() })
      }
      _ => Value::Null,
    };
    let leader = match &r {
      Some(r) => {
        let slot = slot_of(ctx.now(), cfg.slot_seconds);
        json!({ "slot": slot, "address": leader_of(&r.active, slot)? })
      }
      None => Value::Null,
    };
    let mut payout_sets = Map::new();
    for state in [
      SetState::Signing,
      SetState::Signed,
      SetState::Confirmed,
      SetState::Conflicted,
    ] {
      payout_sets.insert(
        state.as_str().to_string(),
        json!(sets.iter().filter(|x| x.state == state).count()),
      );
    }
    let mut signing_failures = Map::new();
    for (peer, f) in &s.failures {
      signing_failures.insert(peer.clone(), f.to_json());
    }
    let ledger = ledger_view(store)?;
    let parked: Vec<Value> = store
      .deposits_with_note(PARKED)?
      .iter()
      .map(|d| json!({ "outPubKey": d.out_pubkey, "txid": d.txid, "route": d.minor, "amount": d.amount.to_string(), "note": d.note }))
      .collect();
    let pending: Vec<Value> = s.admin.pending.iter().map(|p| p.to_json()).collect();
    Ok(json!({
      "signer": cfg.signer_address,
      "version": VERSION,
      "phase": s.phase.as_str(),
      "haltReason": s.halt_reason,
      "epoch": s.chain.as_ref().map_or(0, |chain| chain.epoch),
      "moneroHeight": s.heights.map_or(0, |h| h.wallet),
      "evmBlock": s.chain.as_ref().map_or(0, |chain| chain.block),
      "synced": r.is_some() && s.heights.is_some_and(|h| h.synced),
      "threshold": cfg.threshold,
      "signers": configured_signers(cfg),
      // Signers of the set without a machine (a recovery key on paper): they never answer.
      "offlineSigners": cfg.offline_signers,
      "vault": vault,
      "bridge": bridge,
      "monero": { "walletHeight": s.heights.map(|h| h.wallet), "daemonHeight": s.heights.map(|h| h.daemon), "importNeeded": s.import_needed },
      "leader": leader,
      "relayer": cfg.relayer,
      "depositConfirmations": cfg.deposit_confirmations,
      "depositLanes": deposit_lanes(cfg),
      "payoutSets": payout_sets,
      "signingFailures": signing_failures,
      "solvencyAlarm": s.solvency_alarm,
      // This signer's own books: XMR it verified entering the vault and XMR it signed out. It signs no payout beyond `available`.
      "ledger": ledger,
      // Deposits this signer holds as valid but no longer signs in this epoch (vetoed MAX_MINT_ATTEMPTS times).
      "parkedDeposits": parked,
      // Pending admin actions of the bridge. `recoveryAlert` is set while a recovery rotation is pending that
      // this signer's operator has not approved: operators must act (RUNBOOK.md).
      "admin": { "pending": pending, "recoveryAlert": s.admin.recovery_alert.as_ref().map(|p| p.to_json()) },
    }))
  }

  fn deposits(&self, route: i64) -> Result<Value> {
    let ctx = self.ctx();
    let cfg = &ctx.cfg;
    let store = &ctx.store;
    let height = ctx.heights().map_or(0, |h| h.daemon);
    let rows = store.deposits_by_route(route)?;
    // The newest 200 of a route; a route with more is not something a wallet page needs in full.
    let newest = rows.get(rows.len().saturating_sub(200)..).unwrap_or(&[]);
    let mut deposits = Vec::with_capacity(newest.len());
    for d in newest {
      let att = if matches!(d.state, DepositState::Attested | DepositState::Minted) {
        store.latest_attestation(&d.out_pubkey)?
      } else {
        None
      };
      // Null until this signer has decided the lane (its first scan after the deposit was recorded).
      let lane = d.required_confirmations.map(|required| {
        if required > cfg.deposit_confirmations {
          "slow"
        } else {
          "fast"
        }
      });
      let mut o = Map::new();
      o.insert("outPubKey".to_string(), json!(d.out_pubkey));
      o.insert("txid".to_string(), json!(d.txid));
      o.insert("amount".to_string(), json!(d.amount.to_string()));
      o.insert("blockHeight".to_string(), json!(d.block_height));
      o.insert(
        "confirmations".to_string(),
        json!(confirmations_of(height, d.block_height)),
      );
      o.insert("lane".to_string(), json!(lane));
      o.insert("requiredConfirmations".to_string(), json!(d.required_confirmations));
      o.insert(
        "windowAmount".to_string(),
        json!(d.window_amount.map(|a| a.to_string())),
      );
      o.insert("state".to_string(), json!(d.state.as_str()));
      if let Some(reason) = &d.reason {
        o.insert("reason".to_string(), json!(reason));
      }
      if let Some(note) = &d.note {
        o.insert("note".to_string(), json!(note));
      }
      if let Some(att) = att {
        o.insert("epoch".to_string(), json!(att.epoch));
        o.insert("signer".to_string(), json!(cfg.signer_address));
        o.insert("signature".to_string(), json!(att.signature));
      }
      deposits.push(Value::Object(o));
    }
    // Transfers seen in the transaction pool: not yet in a block, so no output key is known.
    let pending: Vec<Value> = ctx
      .pool()
      .iter()
      .filter(|p| p.major == 0 && p.minor == route)
      .map(|p| json!({ "txid": p.txid, "amount": p.amount.to_string(), "confirmations": 0, "state": "seen" }))
      .collect();
    Ok(json!({
      "route": route,
      // The fast lane's figure; each deposit carries its own `requiredConfirmations` and `lane`.
      "requiredConfirmations": cfg.deposit_confirmations,
      "lanes": deposit_lanes(cfg),
      "deposits": deposits,
      "pending": pending,
    }))
  }

  fn withdrawal(&self, id: u64) -> Result<Value> {
    let store = &self.ctx().store;
    let key = U256::from_u64(id);
    let Some(w) = store.withdrawal(&key)? else {
      return Ok(json!({ "id": id, "status": "unknown" }));
    };
    let set = store.bound_set(&key)?;
    let mut o = Map::new();
    o.insert("id".to_string(), json!(id));
    o.insert("status".to_string(), json!(w.chain_status.as_str()));
    o.insert("requester".to_string(), json!(w.requester));
    o.insert("amount".to_string(), json!(w.amount.to_string()));
    o.insert("xmrAddress".to_string(), json!(w.xmr_address));
    o.insert("decision".to_string(), json!(w.decision.as_str()));
    if let Some(reason) = &w.reason {
      o.insert("reason".to_string(), json!(reason));
    }
    if let Some(xmr_txid) = &w.xmr_txid {
      o.insert("xmrTxid".to_string(), json!(xmr_txid));
    }
    if let Some(set) = set {
      let mut payout = Map::new();
      payout.insert("state".to_string(), json!(set.state.as_str()));
      if let Some(txid) = &set.txid {
        payout.insert("txid".to_string(), json!(txid));
      }
      payout.insert("fee".to_string(), json!(set.fee.to_string()));
      o.insert("payout".to_string(), Value::Object(payout));
    }
    Ok(Value::Object(o))
  }

  /// Starts `watcher.rescan(txid)` and does not wait for it (`void watcher.rescan(txid).catch(...)`).
  /// In the daemon it runs on a thread of its own under the logic lock; without the logic lock (unit
  /// tests) it runs here, before the answer.
  fn start_rescan(&self, txid: String) {
    let watcher = Arc::clone(&self.deps.watcher);
    let ctx = Arc::clone(&self.deps.ctx);
    let job = {
      let txid = txid.clone();
      move || {
        if let Err(e) = watcher.rescan(&txid) {
          ctx
            .log
            .warn("rescan failed", json!({ "txid": txid, "err": e.to_string() }));
        }
      }
    };
    if !rt::in_logic() {
      job();
      return;
    }
    let spawned = std::thread::Builder::new()
      .name("api-rescan".to_string())
      .spawn(move || {
        let _logic = rt::enter();
        job();
      });
    if let Err(e) = spawned {
      self
        .ctx()
        .log
        .warn("rescan failed", json!({ "txid": txid, "err": e.to_string() }));
    }
  }

  /// `handle` of server.ts with the `catch` of its caller: an error inside is logged as
  /// `request failed` and answered with 500 `internal error`.
  pub fn handle(&self, method: &str, url: &str, body: &str, client: &str) -> Reply {
    match self.try_handle(method, url, body, client) {
      Ok(reply) => reply,
      Err(e) => self.failed(&e.to_string()),
    }
  }

  /// The `catch` of the request callback of server.ts.
  fn failed(&self, err: &str) -> Reply {
    self.ctx().log.error("request failed", json!({ "err": err }));
    fail(500, "internal error")
  }

  /// `handle` of server.ts. `Err` where that one threw.
  pub fn try_handle(&self, method: &str, url: &str, body: &str, client: &str) -> Result<Reply> {
    let deps = &self.deps;
    let ctx = self.ctx();
    let cfg = &ctx.cfg;
    // `new URL(url, 'http://signer')`
    let invalid = || Error::other("Invalid URL");
    let base = url::Url::parse("http://signer").map_err(|_| invalid())?;
    let u = base.join(url).map_err(|_| invalid())?;
    let path = u.path();
    if path.starts_with(PEER_PREFIX) {
      if method == "GET" && path.strip_prefix(PEER_PREFIX) == Some("pubkey") {
        return Ok(ok(deps.peer_server.public_key_answer()?));
      }
      if method != "POST" {
        return Ok(fail(405, "method not allowed"));
      }
      // `try_handle`, not `handle`: an error of the peer server is logged once, by the caller of this function.
      let (status, text) = deps.peer_server.try_handle(path, body)?;
      return Ok(Reply {
        status,
        body: parse_json(&text)?,
      });
    }
    if method == "GET" {
      if path == "/health" {
        let phase = ctx.phase();
        return Ok(if (deps.healthy)() {
          ok(json!({ "ok": true, "phase": phase.as_str() }))
        } else {
          let reason = ctx
            .halt_reason()
            .unwrap_or_else(|| "a background task is not running".to_string());
          Reply {
            status: 503,
            body: json!({ "ok": false, "phase": phase.as_str(), "reason": reason }),
          }
        });
      }
      if path == "/v1/status" {
        return Ok(ok(self.status()?));
      }
      if path == "/v1/reserves" {
        return Ok(match ctx.reserves() {
          Some(r) => ok(reserves_json(&r, ledger_view(&ctx.store)?)),
          None => fail(503, "reserves are not available yet"),
        });
      }
      if path == "/v1/deposits" {
        // `u.searchParams.get('route') ?? ''`: the first `route` of the query.
        let route = u
          .query_pairs()
          .find(|(name, _)| name == "route")
          .map(|(_, value)| value.into_owned())
          .unwrap_or_default();
        let index = if is_digits(&route, 10) {
          route.parse::<i64>().ok().filter(|n| *n <= 0xffff_ffff)
        } else {
          None
        };
        return Ok(match index {
          Some(index) => ok(self.deposits(index)?),
          None => fail(400, "route must be a subaddress index"),
        });
      }
      // Signed by each signer itself, this one's peers included: readers count signers, not reachable URLs.
      if let Some(index) = number_after(path, "/v1/signed/routes/", 10) {
        let index = to_i64_of(index);
        return Ok(ok(
          json!({ "route": index, "answers": answers_json(&self.signed.all(AnswerKind::Route, index)?) }),
        ));
      }
      if path == "/v1/signed/reserves" {
        let answers = self.signed.all(AnswerKind::Reserves, 0)?;
        return Ok(if answers.is_empty() {
          fail(503, "reserves are not available yet")
        } else {
          ok(json!({ "answers": answers_json(&answers) }))
        });
      }
      if let Some(index) = number_after(path, "/v1/routes/", 10) {
        return Ok(ok(route_body(ctx, to_i64_of(index))?.to_value()));
      }
      if let Some(id) = number_after(path, "/v1/withdrawals/", 15) {
        return Ok(ok(self.withdrawal(id)?));
      }
      return Ok(fail(404, "not found"));
    }
    if method == "POST" && (path == "/v1/routes" || path == "/v1/rescan") {
      let Some(json) = read_post_body(body) else {
        return Ok(fail(400, "body must be a JSON object"));
      };
      if path == "/v1/routes" {
        if !cfg.relayer {
          return Ok(fail(503, "this signer does not relay"));
        }
        let recipient = match json.recipient {
          Some(recipient) if eth::is_address(&recipient) && !is_zero_address(&recipient) => recipient,
          _ => return Ok(fail(400, "recipient must be a non-zero EVM address")),
        };
        if !self.route_limit.allow(client) {
          return Ok(fail(429, "rate limit reached"));
        }
        let registered = eth::get_address(&recipient).and_then(|checksummed| deps.relayer.register_route(&checksummed));
        return Ok(match registered {
          Ok(out) => ok(json!({ "txHash": out.tx_hash, "index": out.index })),
          Err(e) => {
            ctx
              .log
              .warn("route registration failed", json!({ "err": e.to_string() }));
            fail(503, "route registration is not available right now")
          }
        });
      }
      let txid = match json.txid {
        Some(txid) if is_txid(&txid) => txid,
        _ => return Ok(fail(400, "txid must be 32 bytes of hex")),
      };
      if running(ctx).is_none() {
        return Ok(fail(503, "not running"));
      }
      if !self.rescan_limit.allow(client) || !self.rescan_global.allow("all") {
        return Ok(fail(429, "rate limit reached"));
      }
      self.start_rescan(txid.strip_prefix("0x").unwrap_or(&txid).to_lowercase());
      return Ok(ok(json!({ "accepted": true })));
    }
    Ok(fail(405, "method not allowed"))
  }
}

/// A number of at most 15 digits as `i64`.
fn to_i64_of(n: u64) -> i64 {
  i64::try_from(n).unwrap_or(i64::MAX)
}

// ------------------------------------------------------------------------------------------------
// The network side
// ------------------------------------------------------------------------------------------------

/// Headers of every answer, as server.ts writes them.
const HEADERS: [(&str, &str); 6] = [
  ("content-type", "application/json"),
  ("cache-control", "no-store"),
  ("x-content-type-options", "nosniff"),
  ("access-control-allow-origin", "*"),
  ("access-control-allow-methods", "GET, POST, OPTIONS"),
  ("access-control-allow-headers", "content-type"),
];

/// The methods the HTTP parser of Node knows. A request with another method is answered with 400.
const METHODS: [&str; 35] = [
  "DELETE",
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "CONNECT",
  "OPTIONS",
  "TRACE",
  "COPY",
  "LOCK",
  "MKCOL",
  "MOVE",
  "PROPFIND",
  "PROPPATCH",
  "SEARCH",
  "UNLOCK",
  "BIND",
  "REBIND",
  "UNBIND",
  "ACL",
  "REPORT",
  "MKACTIVITY",
  "CHECKOUT",
  "MERGE",
  "M-SEARCH",
  "NOTIFY",
  "SUBSCRIBE",
  "UNSUBSCRIBE",
  "PATCH",
  "PURGE",
  "MKCALENDAR",
  "LINK",
  "UNLINK",
  "SOURCE",
  "QUERY",
];

/// The limits of the Node server: `server.requestTimeout` of server.ts and the defaults of Node for the rest.
#[derive(Debug, Clone, Copy)]
pub struct HttpLimits {
  /// The request line and the headers must have arrived after this time (Node: `headersTimeout`, 60 s).
  pub headers_timeout: Duration,
  /// The whole request must have arrived after this time (server.ts: `requestTimeout`, 120 s).
  pub request_timeout: Duration,
  /// A connection without a new request is closed after this time (Node: `keepAliveTimeout`, 5 s).
  pub keep_alive_timeout: Duration,
  /// Request line and headers together (Node: `--max-http-header-size`, 16 KiB).
  pub max_head: usize,
  /// Connections served at the same time; a connection above that is closed at once. Node has no such
  /// limit; here every connection has a thread.
  pub max_connections: usize,
}

impl Default for HttpLimits {
  fn default() -> Self {
    HttpLimits {
      headers_timeout: Duration::from_secs(60),
      request_timeout: Duration::from_secs(120),
      keep_alive_timeout: Duration::from_secs(5),
      max_head: 16 * 1024,
      max_connections: 1024,
    }
  }
}

/// How long `stop` waits for requests that are being served.
const STOP_WAIT: Duration = Duration::from_secs(5);
/// An answer must have been taken by the client after this time.
const WRITE_TIMEOUT: Duration = Duration::from_secs(30);
/// After an answer to a request whose body was not read, the connection is closed; what the client
/// still sends is read and dropped for at most this long, so that the answer is not lost.
const LINGER: Duration = Duration::from_secs(2);

/// The reason phrases of Node (`http.STATUS_CODES`) for the codes this server sends.
fn reason_phrase(status: u16) -> &'static str {
  match status {
    200 => "OK",
    204 => "No Content",
    400 => "Bad Request",
    401 => "Unauthorized",
    403 => "Forbidden",
    404 => "Not Found",
    405 => "Method Not Allowed",
    408 => "Request Timeout",
    409 => "Conflict",
    413 => "Payload Too Large",
    417 => "Expectation Failed",
    429 => "Too Many Requests",
    431 => "Request Header Fields Too Large",
    500 => "Internal Server Error",
    503 => "Service Unavailable",
    _ => "Unknown",
  }
}

/// Milliseconds since the Unix epoch as an HTTP date (`Fri, 27 Nov 2026 12:34:56 GMT`).
fn http_date(ms: i64) -> String {
  const DAYS: [&str; 7] = ["Thu", "Fri", "Sat", "Sun", "Mon", "Tue", "Wed"];
  const MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
  ];
  // `2026-11-27T12:34:56.789Z`
  let iso = crate::log::iso_time(ms);
  let part = |from: usize, to: usize| iso.get(from..to).unwrap_or("");
  let weekday = usize::try_from(ms.div_euclid(86_400_000).rem_euclid(7))
    .ok()
    .and_then(|d| DAYS.get(d))
    .copied()
    .unwrap_or("");
  let month = part(5, 7)
    .parse::<usize>()
    .ok()
    .and_then(|m| m.checked_sub(1))
    .and_then(|m| MONTHS.get(m))
    .copied()
    .unwrap_or("");
  format!("{weekday}, {} {month} {} {} GMT", part(8, 10), part(0, 4), part(11, 19))
}

/// The open connections, for `stop`.
struct Connections {
  open: Mutex<HashMap<u64, TcpStream>>,
  changed: Condvar,
}

/// The listening HTTP server (`server.listen(port, host)` of app.ts).
///
/// A small HTTP/1.1 server on `std::net`, written for this API: one thread per connection, requests of
/// a connection one after another, and the limits of the Node server (`HttpLimits`). It is strict where
/// the parser of Node is strict: a request it does not understand is answered with 400 and the
/// connection is closed.
pub struct HttpServer {
  /// The address the server listens on.
  addr: SocketAddr,
  stopping: Arc<AtomicBool>,
  accept: Mutex<Option<JoinHandle<()>>>,
  connections: Arc<Connections>,
}

impl HttpServer {
  /// Listens on `host:port` (port 0: a free port) and serves `api`. Every connection has a thread of
  /// its own; the logic lock is held only while `Api::handle` runs.
  pub fn bind(host: &str, port: i64, api: Arc<Api>) -> Result<HttpServer> {
    HttpServer::bind_with(host, port, api, HttpLimits::default())
  }

  /// `bind` with other limits (tests).
  pub fn bind_with(host: &str, port: i64, api: Arc<Api>, limits: HttpLimits) -> Result<HttpServer> {
    let port = u16::try_from(port).map_err(|_| {
      Error::Range(format!(
        "options.port should be >= 0 and < 65536. Received type number ({port})."
      ))
    })?;
    let failed = |e: std::io::Error| Error::other(format!("listen {host}:{port}: {e}"));
    let listener = TcpListener::bind((host, port)).map_err(failed)?;
    let addr = listener.local_addr().map_err(failed)?;
    let stopping = Arc::new(AtomicBool::new(false));
    let connections = Arc::new(Connections {
      open: Mutex::new(HashMap::new()),
      changed: Condvar::new(),
    });
    let accept = {
      let (stopping, connections) = (Arc::clone(&stopping), Arc::clone(&connections));
      std::thread::Builder::new()
        .name("api-accept".to_string())
        .spawn(move || accept_loop(&listener, &stopping, &connections, &api, limits))
        .map_err(failed)?
    };
    Ok(HttpServer {
      addr,
      stopping,
      accept: Mutex::new(Some(accept)),
      connections,
    })
  }

  /// The port the server listens on.
  pub fn port(&self) -> u16 {
    self.addr.port()
  }

  /// Stops accepting and closes the listening socket, closes every connection
  /// (`server.closeAllConnections()` of app.ts) and waits for the server's threads: the accept thread,
  /// and (for at most 5 seconds) the requests that are being served. Safe to call twice.
  pub fn stop(&self) {
    self.stopping.store(true, Ordering::SeqCst);
    let Some(accept) = lock(&self.accept).take() else {
      return;
    };
    rt::blocking(|| {
      // The accept thread waits for a connection: give it one.
      let mut wake = self.addr;
      if wake.ip().is_unspecified() {
        wake.set_ip(if wake.is_ipv4() {
          IpAddr::V4(Ipv4Addr::LOCALHOST)
        } else {
          IpAddr::V6(Ipv6Addr::LOCALHOST)
        });
      }
      let _ = TcpStream::connect_timeout(&wake, Duration::from_secs(2));
      // The listening socket closes when the accept thread ends.
      let _ = accept.join();
      let mut open = lock(&self.connections.open);
      for stream in open.values() {
        let _ = stream.shutdown(Shutdown::Both);
      }
      let deadline = Instant::now().checked_add(STOP_WAIT);
      while !open.is_empty() {
        let left = deadline.map_or(Duration::ZERO, |d| d.saturating_duration_since(Instant::now()));
        if left.is_zero() {
          break;
        }
        open = self
          .connections
          .changed
          .wait_timeout(open, left)
          .unwrap_or_else(PoisonError::into_inner)
          .0;
      }
    });
  }
}

impl Drop for HttpServer {
  fn drop(&mut self) {
    self.stop();
  }
}

fn accept_loop(
  listener: &TcpListener,
  stopping: &Arc<AtomicBool>,
  connections: &Arc<Connections>,
  api: &Arc<Api>,
  limits: HttpLimits,
) {
  let mut next_id = 0u64;
  loop {
    let accepted = listener.accept();
    if stopping.load(Ordering::SeqCst) {
      return;
    }
    let stream = match accepted {
      Ok((stream, _)) => stream,
      Err(e) => {
        // For example no file descriptor left. Wait a little and go on accepting.
        api
          .ctx()
          .log
          .warn("accepting a connection failed", json!({ "err": e.to_string() }));
        std::thread::sleep(Duration::from_millis(200));
        continue;
      }
    };
    let Ok(registered) = stream.try_clone() else {
      continue;
    };
    let id = next_id;
    next_id = next_id.wrapping_add(1);
    {
      let mut open = lock(&connections.open);
      if open.len() >= limits.max_connections {
        continue;
      }
      open.insert(id, registered);
    }
    let (thread_api, thread_stopping, thread_connections) =
      (Arc::clone(api), Arc::clone(stopping), Arc::clone(connections));
    let spawned = std::thread::Builder::new()
      .name("api-connection".to_string())
      .spawn(move || {
        serve_connection(&thread_api, stream, &thread_stopping, limits);
        lock(&thread_connections.open).remove(&id);
        thread_connections.changed.notify_all();
      });
    if spawned.is_err() {
      // No thread could be started: the connection is closed.
      lock(&connections.open).remove(&id);
    }
  }
}

/// Why reading from a connection stopped.
enum Stop {
  /// The client closed the connection.
  Closed,
  /// The time limit passed.
  TimedOut,
  /// Not HTTP as this server takes it: answered with 400.
  Malformed,
  /// Request line and headers are larger than `max_head`: answered with 431.
  HeadTooLarge,
  Failed(std::io::Error),
}

/// One connection: the socket and the bytes that were read from it and not used yet.
struct Connection {
  stream: TcpStream,
  buffer: Vec<u8>,
  /// Until when the request that is being read may take.
  deadline: Instant,
}

impl Connection {
  /// Reads once from the socket into the buffer.
  fn fill(&mut self) -> std::result::Result<(), Stop> {
    let left = self.deadline.saturating_duration_since(Instant::now());
    if left.is_zero() {
      return Err(Stop::TimedOut);
    }
    self.stream.set_read_timeout(Some(left)).map_err(Stop::Failed)?;
    let mut chunk = [0u8; 16 * 1024];
    loop {
      match self.stream.read(&mut chunk) {
        Ok(0) => return Err(Stop::Closed),
        Ok(n) => {
          self.buffer.extend_from_slice(chunk.get(..n).unwrap_or(&[]));
          return Ok(());
        }
        Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
        Err(e) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => {
          return Err(Stop::TimedOut)
        }
        Err(e) => return Err(Stop::Failed(e)),
      }
    }
  }

  /// Takes the first `n` bytes out of the buffer.
  fn take(&mut self, n: usize) -> Vec<u8> {
    let rest = self.buffer.split_off(n.min(self.buffer.len()));
    std::mem::replace(&mut self.buffer, rest)
  }

  /// Takes one line (without its CRLF) of at most `max` bytes out of the buffer, reading as needed.
  fn line(&mut self, max: usize) -> std::result::Result<Vec<u8>, Stop> {
    loop {
      if let Some(end) = find(&self.buffer, b"\r\n") {
        if end > max {
          return Err(Stop::Malformed);
        }
        let mut line = self.take(end.saturating_add(2));
        line.truncate(end);
        return Ok(line);
      }
      if self.buffer.len() > max.saturating_add(1) {
        return Err(Stop::Malformed);
      }
      self.fill()?;
    }
  }

  /// Takes exactly `n` bytes, reading as needed.
  fn exactly(&mut self, n: usize) -> std::result::Result<Vec<u8>, Stop> {
    while self.buffer.len() < n {
      self.fill()?;
    }
    Ok(self.take(n))
  }

  fn write(&mut self, bytes: &[u8]) -> bool {
    self.stream.write_all(bytes).and_then(|()| self.stream.flush()).is_ok()
  }

  /// Closes after an answer while the client may still be sending: without this the answer can be lost.
  fn close_politely(&mut self) {
    let _ = self.stream.shutdown(Shutdown::Write);
    self.deadline = Instant::now().checked_add(LINGER).unwrap_or_else(Instant::now);
    loop {
      self.buffer.clear();
      if self.fill().is_err() {
        return;
      }
    }
  }
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
  haystack.windows(needle.len()).position(|w| w == needle)
}

/// The parts of a request head this server uses.
struct Head {
  method: String,
  url: String,
  /// HTTP/1.0.
  old: bool,
  /// The client asked for the connection to be closed after the answer.
  close: bool,
  content_length: Option<u64>,
  chunked: bool,
  /// `Expect: 100-continue`.
  expects_continue: bool,
  /// An `Expect` header with another value: answered with 417.
  expects_other: bool,
}

/// A header name: one or more token characters (RFC 9110).
fn is_token(name: &[u8]) -> bool {
  !name.is_empty()
    && name
      .iter()
      .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(b))
}

fn trim(value: &[u8]) -> &[u8] {
  let is_space = |b: &u8| *b == b' ' || *b == b'\t';
  let start = value.iter().position(|b| !is_space(b)).unwrap_or(value.len());
  let end = value
    .iter()
    .rposition(|b| !is_space(b))
    .map_or(start, |i| i.saturating_add(1));
  value.get(start..end).unwrap_or(&[])
}

/// Parses request line and headers (`text` ends before the empty line). `None`: answered with 400.
fn parse_head(text: &[u8]) -> Option<Head> {
  // Lines end with CRLF. A lone CR or LF stays inside its line and is refused by the checks below.
  let mut lines = Vec::new();
  let mut rest = text;
  while let Some(end) = find(rest, b"\r\n") {
    lines.push(rest.get(..end)?);
    rest = rest.get(end.checked_add(2)?..)?;
  }
  lines.push(rest);
  let mut lines = lines.into_iter();
  // `METHOD SP target SP HTTP/1.x`
  let request_line = lines.next()?;
  let mut words = request_line.split(|b| *b == b' ');
  let (method, url, version) = (words.next()?, words.next()?, words.next()?);
  if words.next().is_some() {
    return None;
  }
  let method = std::str::from_utf8(method).ok()?;
  if !METHODS.contains(&method) {
    return None;
  }
  // The target: visible ASCII only, as the parser of Node takes it.
  if url.is_empty() || !url.iter().all(|b| (0x21..=0x7e).contains(b)) {
    return None;
  }
  let old = match version {
    b"HTTP/1.1" => false,
    b"HTTP/1.0" => true,
    _ => return None,
  };
  let mut head = Head {
    method: method.to_string(),
    url: String::from_utf8(url.to_vec()).ok()?,
    old,
    close: old,
    content_length: None,
    chunked: false,
    expects_continue: false,
    expects_other: false,
  };
  let (mut hosts, mut has_transfer_encoding) = (0usize, false);
  for line in lines {
    // `name: value`. A line that starts with a space (a folded header) has no valid name and is refused.
    let colon = line.iter().position(|b| *b == b':')?;
    let (name, value) = (line.get(..colon)?, trim(line.get(colon.checked_add(1)?..)?));
    if !is_token(name) || value.iter().any(|b| (*b < 0x20 && *b != b'\t') || *b == 0x7f) {
      return None;
    }
    let name = name.to_ascii_lowercase();
    let value = String::from_utf8_lossy(value).to_ascii_lowercase();
    match name.as_slice() {
      b"host" => hosts = hosts.saturating_add(1),
      b"content-length" => {
        // Digits only, once.
        if head.content_length.is_some() || value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) {
          return None;
        }
        head.content_length = Some(value.parse().ok()?);
      }
      b"transfer-encoding" => {
        if has_transfer_encoding || value != "chunked" {
          return None;
        }
        has_transfer_encoding = true;
        head.chunked = true;
      }
      b"connection" => {
        for token in value.split(',').map(str::trim) {
          match token {
            "close" => head.close = true,
            "keep-alive" if !old => head.close = false,
            _ => {}
          }
        }
      }
      b"expect" => {
        if value == "100-continue" {
          head.expects_continue = true;
        } else {
          head.expects_other = true;
        }
      }
      _ => {}
    }
  }
  // A request with both a length and chunks is refused (request smuggling), as Node refuses it.
  if head.chunked && head.content_length.is_some() {
    return None;
  }
  // HTTP/1.1 needs exactly one Host header (Node: `requireHostHeader`).
  if hosts > 1 || (!old && hosts != 1) {
    return None;
  }
  Some(head)
}

/// The body of a request, or why there is none.
enum Body {
  Whole(Vec<u8>),
  /// More than the limit: answered with 413. The rest of the body was not read.
  TooLarge,
}

/// Reads the body the head announces, at most `limit` bytes.
fn read_body(conn: &mut Connection, head: &Head, limit: usize) -> std::result::Result<Body, Stop> {
  if !head.chunked {
    let length = head.content_length.unwrap_or(0);
    return match usize::try_from(length) {
      Ok(length) if length <= limit => Ok(Body::Whole(conn.exactly(length)?)),
      _ => Ok(Body::TooLarge),
    };
  }
  let mut body = Vec::new();
  loop {
    // `size[;extension]` in hex.
    let line = conn.line(256)?;
    let digits = line.split(|b| *b == b';').next().map(trim).unwrap_or(&[]);
    if digits.is_empty() || digits.len() > 16 || !digits.iter().all(u8::is_ascii_hexdigit) {
      return Err(Stop::Malformed);
    }
    let size = std::str::from_utf8(digits)
      .ok()
      .and_then(|d| u64::from_str_radix(d, 16).ok())
      .ok_or(Stop::Malformed)?;
    if size == 0 {
      // Trailer lines until the empty line.
      let mut trailers = 0usize;
      loop {
        let trailer = conn.line(4096)?;
        if trailer.is_empty() {
          return Ok(Body::Whole(body));
        }
        trailers = trailers.saturating_add(trailer.len());
        if trailers > 16 * 1024 {
          return Err(Stop::Malformed);
        }
      }
    }
    let size = usize::try_from(size).unwrap_or(usize::MAX);
    if size > limit.saturating_sub(body.len()) {
      return Ok(Body::TooLarge);
    }
    body.extend_from_slice(&conn.exactly(size)?);
    if !conn.line(0)?.is_empty() {
      return Err(Stop::Malformed);
    }
  }
}

/// The answer of this server itself to something that is not a request it can serve, as Node writes it.
fn refusal(status: u16) -> Vec<u8> {
  format!(
    "HTTP/1.1 {status} {}\r\nConnection: close\r\n\r\n",
    reason_phrase(status)
  )
  .into_bytes()
}

/// `send` of server.ts: status, the fixed headers, and the body as JSON (nothing for OPTIONS).
fn answer(head: &Head, reply: &Reply, close: bool, limits: &HttpLimits) -> Vec<u8> {
  let body = if head.method == "OPTIONS" {
    String::new()
  } else {
    to_json(&reply.body)
  };
  let mut out = format!("HTTP/1.1 {} {}\r\n", reply.status, reason_phrase(reply.status));
  for (name, value) in HEADERS {
    out.push_str(&format!("{name}: {value}\r\n"));
  }
  out.push_str(&format!("Date: {}\r\n", http_date((rt::system_clock())())));
  if close {
    out.push_str("Connection: close\r\n");
  } else {
    out.push_str(&format!(
      "Connection: keep-alive\r\nKeep-Alive: timeout={}\r\n",
      limits.keep_alive_timeout.as_secs()
    ));
  }
  // Node sends the body of these answers in one chunk; to an HTTP/1.0 client the body ends with the connection.
  if head.method == "HEAD" || reply.status == 204 {
    out.push_str("\r\n");
  } else if head.old {
    out.push_str(&format!("\r\n{body}"));
  } else {
    out.push_str(&format!(
      "Transfer-Encoding: chunked\r\n\r\n{:x}\r\n{body}\r\n0\r\n\r\n",
      body.len()
    ));
  }
  out.into_bytes()
}

/// Serves the requests of one connection, one after another.
fn serve_connection(api: &Api, stream: TcpStream, stopping: &AtomicBool, limits: HttpLimits) {
  let client = stream
    .peer_addr()
    .map_or_else(|_| "unknown".to_string(), |a| a.ip().to_string());
  let _ = stream.set_nodelay(true);
  let _ = stream.set_write_timeout(Some(WRITE_TIMEOUT));
  let mut conn = Connection {
    stream,
    buffer: Vec::new(),
    deadline: Instant::now(),
  };
  let mut first = true;
  let after = |from: Instant, d: Duration| from.checked_add(d).unwrap_or(from);
  loop {
    if stopping.load(Ordering::SeqCst) {
      return;
    }
    // Empty lines before a request are skipped, as Node skips them.
    while conn.buffer.starts_with(b"\r\n") {
      conn.take(2);
    }
    // Between two requests the connection may be quiet for `keep_alive_timeout`; then it is closed.
    if !first && conn.buffer.is_empty() {
      conn.deadline = after(Instant::now(), limits.keep_alive_timeout);
      if conn.fill().is_err() {
        return;
      }
      continue;
    }
    first = false;
    let started = Instant::now();
    // Request line and headers.
    conn.deadline = after(started, limits.headers_timeout.min(limits.request_timeout));
    let head = loop {
      if let Some(end) = find(&conn.buffer, b"\r\n\r\n") {
        if end > limits.max_head {
          break Err(Stop::HeadTooLarge);
        }
        let mut head = conn.take(end.saturating_add(4));
        head.truncate(end);
        break parse_head(&head).ok_or(Stop::Malformed);
      }
      if conn.buffer.len() > limits.max_head {
        break Err(Stop::HeadTooLarge);
      }
      if let Err(stop) = conn.fill() {
        break Err(stop);
      }
    };
    let head = match head {
      Ok(head) => head,
      Err(stop) => return give_up(api, &mut conn, stop, false),
    };
    conn.deadline = after(started, limits.request_timeout);
    // Node has no listener for CONNECT: the connection is closed without an answer.
    if head.method == "CONNECT" {
      return;
    }
    if head.expects_other {
      conn.write(&refusal(417));
      return conn.close_politely();
    }
    if head.expects_continue && !conn.write(b"HTTP/1.1 100 Continue\r\n\r\n") {
      return;
    }
    let has_body = head.chunked || head.content_length.is_some_and(|n| n > 0);
    // True when nothing of this request is left on the connection.
    let mut consumed = !has_body;
    let reply = if head.method == "OPTIONS" {
      Reply {
        status: 204,
        body: Value::Null,
      }
    } else {
      // The body is read before the logic lock is taken: it is waiting for the outside world.
      let body = if head.method == "POST" {
        let limit = if head.url.starts_with(PEER_PREFIX) {
          PEER_BODY_LIMIT
        } else {
          PUBLIC_BODY_LIMIT
        };
        match read_body(&mut conn, &head, limit) {
          Ok(Body::Whole(body)) => {
            consumed = true;
            Some(body)
          }
          Ok(Body::TooLarge) => None,
          Err(stop) => return give_up(api, &mut conn, stop, true),
        }
      } else {
        Some(Vec::new())
      };
      let _logic = rt::enter();
      match body {
        Some(body) => api.handle(&head.method, &head.url, &String::from_utf8_lossy(&body), &client),
        None => fail(413, "body too large"),
      }
    };
    // A request whose body was not read cannot be followed by another one on this connection.
    let close = head.close || head.old || !consumed || stopping.load(Ordering::SeqCst);
    if !conn.write(&answer(&head, &reply, close, &limits)) {
      return;
    }
    if close {
      if !consumed {
        conn.close_politely();
      }
      return;
    }
  }
}

/// Ends a connection on which no request could be read.
fn give_up(api: &Api, conn: &mut Connection, stop: Stop, in_body: bool) {
  let status = match stop {
    // The client went away. In the middle of a body Node logs it (the error `aborted`).
    Stop::Closed | Stop::Failed(_) => {
      if in_body {
        let err = if let Stop::Failed(e) = &stop {
          e.to_string()
        } else {
          "aborted".to_string()
        };
        let _logic = rt::enter();
        let _ = api.failed(&err);
      }
      return;
    }
    Stop::TimedOut => 408,
    Stop::Malformed => 400,
    Stop::HeadTooLarge => 431,
  };
  conn.write(&refusal(status));
  conn.close_politely();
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
  use super::*;

  #[test]
  fn http_date_is_the_imf_fixdate_of_node() {
    assert_eq!(http_date(0), "Thu, 01 Jan 1970 00:00:00 GMT");
    assert_eq!(http_date(1_700_000_000_000), "Tue, 14 Nov 2023 22:13:20 GMT");
    assert_eq!(http_date(1_795_782_896_789), "Fri, 27 Nov 2026 12:34:56 GMT");
  }

  #[test]
  fn post_body_reader_accepts_what_json_parse_accepts() {
    let body = |text: &str| read_post_body(text);
    assert_eq!(
      body(r#"{"recipient":"0xabc","txid":"12"}"#),
      Some(PostBody {
        recipient: Some("0xabc".into()),
        txid: Some("12".into())
      })
    );
    assert_eq!(
      body(r#" { "recipi\u0065nt" : "a\n\u00e9" } "#),
      Some(PostBody {
        recipient: Some("a\n\u{e9}".into()),
        txid: None
      })
    );
    // A later field replaces an earlier one; a value that is not a string is no value.
    assert_eq!(body(r#"{"txid":"a","txid":5}"#), Some(PostBody::default()));
    assert_eq!(body(r#"{"txid":5,"txid":"a"}"#).unwrap().txid.as_deref(), Some("a"));
    assert_eq!(
      body(r#"{"txid":{"txid":"a"},"x":{"recipient":"b"}}"#),
      Some(PostBody::default())
    );
    assert_eq!(body(r#"{"txid":["a"]}"#), Some(PostBody::default()));
    assert_eq!(body(r#"{"recipient":"\ud800"}"#), Some(PostBody::default()));
    assert_eq!(body("[]"), Some(PostBody::default()));
    assert_eq!(body(r#"[{"txid":"a"}]"#), Some(PostBody::default()));
    assert_eq!(body("{}"), Some(PostBody::default()));
    let deep = format!(r#"{{"txid":"zz","x":{}{}}}"#, "[".repeat(5000), "]".repeat(5000));
    assert_eq!(body(&deep).unwrap().txid.as_deref(), Some("zz"));
    assert_eq!(
      body(r#"{"a":[1,-0.5e+3,0,-0,1E2,true,false,null,"\"\\\/\b\f\n\r\t",{},[]]}"#),
      Some(PostBody::default())
    );
    for bad in [
      "",
      " ",
      "x",
      "null",
      "5",
      "\"text\"",
      "true",
      "{",
      "}",
      "[",
      "{]",
      "[}",
      "{\"a\"}",
      "{\"a\":}",
      "{\"a\":1,}",
      "[1,]",
      "[,1]",
      "{,}",
      "{\"a\":01}",
      "{\"a\":1.}",
      "{\"a\":.5}",
      "{\"a\":1e}",
      "{\"a\":+1}",
      "{\"a\":-}",
      "{'a':1}",
      "{a:1}",
      "{\"a\":\"\t\"}",
      "{\"a\":\"\\x\"}",
      "{\"a\":\"\\u12g4\"}",
      "{\"a\":\"\\u12\"}",
      "{\"a\":\"x}",
      "{\"a\":1} x",
      "{}{}",
      "\u{feff}{}",
      "{\"a\":tru}",
      "{\"a\":nul}",
      "{\"a\":NaN}",
      "{\"a\":1}\u{a0}",
      "[1 2]",
      "{\"a\":1 \"b\":2}",
      "{\"a\" 1}",
      "{1:2}",
    ] {
      assert_eq!(body(bad), None, "{bad:?}");
    }
  }

  #[test]
  fn path_and_field_patterns() {
    assert_eq!(number_after("/v1/routes/12", "/v1/routes/", 10), Some(12));
    assert_eq!(
      number_after("/v1/routes/0009999999", "/v1/routes/", 10),
      Some(9_999_999)
    );
    for bad in [
      "/v1/routes/",
      "/v1/routes/12345678901",
      "/v1/routes/1/",
      "/v1/routes/+1",
      "/v1/routes/1a",
      "/v1/route/1",
    ] {
      assert_eq!(number_after(bad, "/v1/routes/", 10), None, "{bad}");
    }
    assert!(is_txid(&"aB".repeat(32)) && is_txid(&format!("0x{}", "0".repeat(64))));
    assert!(
      !is_txid(&format!("0X{}", "0".repeat(64)))
        && !is_txid(&"0".repeat(63))
        && !is_txid(&format!("{}\n", "0".repeat(64)))
    );
    assert!(is_zero_address(&format!("0x{}", "0".repeat(40))) && !is_zero_address(&format!("0x{}1", "0".repeat(39))));
  }
}
