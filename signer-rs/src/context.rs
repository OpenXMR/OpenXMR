// SPDX-License-Identifier: GPL-3.0-or-later
//! State shared by the daemon's modules, and the one place that decides whether money paths may run
//! (port of `signer/src/context.ts`).
//!
//! `Ctx` is shared by reference between the task threads. What the TypeScript signer kept as plain
//! mutable fields (`ctx.chain`, `ctx.phase`, ...) lives in `CtxState` behind a mutex; read it with the
//! getters (they copy the value out) and write it with the setters or `with`. Never keep the guard of
//! `with` across a call to the vault, the bridge, a peer or the store.

use crate::config::{configured_signers, online_signers, sort_addresses, Config};
use crate::evm::{BridgeStatic, ChainState, Evm};
use crate::log::Logger;
use crate::peer::Peers;
use crate::rt::Clock;
use crate::store::Store;
use crate::vault::backend::{Heights, PoolEntry, VaultBackend, VaultKeys};
use indexmap::IndexMap;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex, PoisonError};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
  Starting,
  Setup,
  WaitingForBridge,
  Run,
  Halted,
}

impl Phase {
  pub fn as_str(self) -> &'static str {
    match self {
      Phase::Starting => "starting",
      Phase::Setup => "setup",
      Phase::WaitingForBridge => "waiting-for-bridge",
      Phase::Run => "run",
      Phase::Halted => "halted",
    }
  }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PeerFailures {
  pub refused: i64,
  pub failed: i64,
  /// Rounds in a row without a usable answer from this peer.
  pub consecutive: i64,
  /// Info-exchange rounds of this signer (as leader) in which the peer objected to planned withdrawals.
  pub objections: i64,
  pub consecutive_objections: i64,
  pub last_error: Option<String>,
}

impl PeerFailures {
  /// The JSON form of `GET /v1/status` (`signingFailures`).
  pub fn to_json(&self) -> Value {
    json!({
      "refused": self.refused, "failed": self.failed, "consecutive": self.consecutive, "objections": self.objections,
      "consecutiveObjections": self.consecutive_objections, "lastError": self.last_error,
    })
  }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpentInfo {
  pub key_image: String,
  pub txid: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReserveOutput {
  pub output_key: String,
  pub amount: String,
  pub height: i64,
  pub txid: String,
  pub route: i64,
  pub is_spent: bool,
  pub spent: Option<SpentInfo>,
}

/// Amounts are decimal strings, as the public API states them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReservesSnapshot {
  pub height: i64,
  pub vault_balance: String,
  pub unlocked_balance: String,
  pub supply: String,
  pub pending_withdrawals: String,
  pub queued_mints: String,
  pub in_flight: String,
  pub attested_not_minted: String,
  /// False when outputs are not covered by an info exchange or heights disagree: the balance may be wrong.
  pub trusted: bool,
  pub solvent: Option<bool>,
  pub updated_at: i64,
  pub outputs: Vec<ReserveOutput>,
}

/// A pending admin action of the bridge as this signer sees it (GET /v1/status).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingAdmin {
  pub id: String,
  pub kind: String,
  pub executable_at: i64,
  /// Approved by this signer's operator (or signed by this signer).
  pub approved: bool,
  /// When this signer cancels it unless it is approved; `None` when it cannot or will not cancel.
  pub veto_at: Option<i64>,
  /// Proposed in an earlier epoch: it can no longer be executed.
  pub stale: bool,
}

impl PendingAdmin {
  pub fn to_json(&self) -> Value {
    json!({ "id": self.id, "kind": self.kind, "executableAt": self.executable_at, "approved": self.approved, "vetoAt": self.veto_at, "stale": self.stale })
  }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AdminView {
  pub pending: Vec<PendingAdmin>,
  pub recovery_alert: Option<PendingAdmin>,
}

/// The mutable fields of the TypeScript `Ctx`.
#[derive(Clone)]
pub struct CtxState {
  pub phase: Phase,
  pub halt_reason: Option<String>,
  pub keys: Option<VaultKeys>,
  pub evm: Option<Arc<dyn Evm>>,
  pub chain: Option<ChainState>,
  pub heights: Option<Heights>,
  pub import_needed: Option<bool>,
  pub pool: Vec<PoolEntry>,
  pub reserves: Option<ReservesSnapshot>,
  /// Per peer address, in the order the peers were first counted.
  pub failures: IndexMap<String, PeerFailures>,
  /// Immutable settings of the bridge (admin delays), known in the run phase.
  pub bridge_static: Option<BridgeStatic>,
  /// True while this signer's own solvency check fails: no payout is proposed or co-signed.
  pub solvency_alarm: bool,
  /// Pending admin actions; a recovery rotation the operator has not approved is an alarm.
  pub admin: AdminView,
}

impl CtxState {
  pub fn new() -> CtxState {
    CtxState {
      phase: Phase::Starting,
      halt_reason: None,
      keys: None,
      evm: None,
      chain: None,
      heights: None,
      import_needed: None,
      pool: Vec::new(),
      reserves: None,
      failures: IndexMap::new(),
      bridge_static: None,
      solvency_alarm: false,
      admin: AdminView::default(),
    }
  }
}

impl Default for CtxState {
  fn default() -> Self {
    CtxState::new()
  }
}

pub struct Ctx {
  pub cfg: Config,
  pub log: Logger,
  pub store: Arc<Store>,
  pub vault: Arc<dyn VaultBackend>,
  pub peers: Arc<dyn Peers>,
  pub clock: Clock,
  state: Mutex<CtxState>,
}

impl Ctx {
  pub fn new(
    cfg: Config,
    log: Logger,
    store: Arc<Store>,
    vault: Arc<dyn VaultBackend>,
    peers: Arc<dyn Peers>,
    clock: Clock,
  ) -> Ctx {
    Ctx {
      cfg,
      log,
      store,
      vault,
      peers,
      clock,
      state: Mutex::new(CtxState::new()),
    }
  }

  /// Wall clock, milliseconds.
  pub fn now(&self) -> i64 {
    (self.clock)()
  }

  /// Reads or changes the mutable state. Keep `f` short: no call to the vault, the bridge, a peer or
  /// the store inside it, and no nested `with`.
  pub fn with<T>(&self, f: impl FnOnce(&mut CtxState) -> T) -> T {
    f(&mut self.state.lock().unwrap_or_else(PoisonError::into_inner))
  }

  pub fn phase(&self) -> Phase {
    self.with(|s| s.phase)
  }
  pub fn set_phase(&self, phase: Phase) {
    self.with(|s| s.phase = phase);
  }
  pub fn halt_reason(&self) -> Option<String> {
    self.with(|s| s.halt_reason.clone())
  }
  pub fn keys(&self) -> Option<VaultKeys> {
    self.with(|s| s.keys.clone())
  }
  pub fn set_keys(&self, keys: Option<VaultKeys>) {
    self.with(|s| s.keys = keys);
  }
  pub fn evm(&self) -> Option<Arc<dyn Evm>> {
    self.with(|s| s.evm.clone())
  }
  pub fn set_evm(&self, evm: Option<Arc<dyn Evm>>) {
    self.with(|s| s.evm = evm);
  }
  pub fn chain(&self) -> Option<ChainState> {
    self.with(|s| s.chain.clone())
  }
  pub fn set_chain(&self, chain: Option<ChainState>) {
    self.with(|s| s.chain = chain);
  }
  pub fn heights(&self) -> Option<Heights> {
    self.with(|s| s.heights)
  }
  pub fn set_heights(&self, heights: Option<Heights>) {
    self.with(|s| s.heights = heights);
  }
  pub fn import_needed(&self) -> Option<bool> {
    self.with(|s| s.import_needed)
  }
  pub fn set_import_needed(&self, v: Option<bool>) {
    self.with(|s| s.import_needed = v);
  }
  pub fn pool(&self) -> Vec<PoolEntry> {
    self.with(|s| s.pool.clone())
  }
  pub fn set_pool(&self, pool: Vec<PoolEntry>) {
    self.with(|s| s.pool = pool);
  }
  pub fn reserves(&self) -> Option<ReservesSnapshot> {
    self.with(|s| s.reserves.clone())
  }
  pub fn set_reserves(&self, reserves: Option<ReservesSnapshot>) {
    self.with(|s| s.reserves = reserves);
  }
  pub fn failures(&self) -> IndexMap<String, PeerFailures> {
    self.with(|s| s.failures.clone())
  }
  pub fn bridge_static(&self) -> Option<BridgeStatic> {
    self.with(|s| s.bridge_static.clone())
  }
  pub fn set_bridge_static(&self, v: Option<BridgeStatic>) {
    self.with(|s| s.bridge_static = v);
  }
  pub fn solvency_alarm(&self) -> bool {
    self.with(|s| s.solvency_alarm)
  }
  pub fn set_solvency_alarm(&self, v: bool) {
    self.with(|s| s.solvency_alarm = v);
  }
  pub fn admin(&self) -> AdminView {
    self.with(|s| s.admin.clone())
  }
  pub fn set_admin(&self, v: AdminView) {
    self.with(|s| s.admin = v);
  }
}

/// The run-phase handles. `chain` is the snapshot that was current when `running` was called.
#[derive(Clone)]
pub struct Running {
  pub evm: Arc<dyn Evm>,
  pub chain: ChainState,
  pub keys: VaultKeys,
  /// The on-chain signer set, ascending. Equal to the configured set.
  pub signers: Vec<String>,
  /// The signers that run a machine, ascending: slots are led by these only.
  pub active: Vec<String>,
}

/// The run-phase handles, or `None` when a money path must not run now: bridge unknown, chain snapshot
/// stale, or the on-chain signer set / threshold differs from this signer's configuration.
pub fn running(ctx: &Ctx) -> Option<Running> {
  let (phase, evm, chain, keys) = ctx.with(|s| (s.phase, s.evm.clone(), s.chain.clone(), s.keys.clone()));
  if phase != Phase::Run {
    return None;
  }
  let (evm, chain, keys) = (evm?, chain?, keys?);
  let stale_after = ctx
    .cfg
    .poll_seconds
    .checked_mul(3)?
    .checked_add(30)?
    .checked_mul(1000)?;
  if ctx.now().checked_sub(chain.fetched_at)? > stale_after {
    return None;
  }
  let on_chain = sort_addresses(&chain.signers);
  let mine = configured_signers(&ctx.cfg);
  if chain.threshold != ctx.cfg.threshold
    || on_chain.len() != mine.len()
    || on_chain
      .iter()
      .zip(mine.iter())
      .any(|(a, b)| !a.eq_ignore_ascii_case(b))
  {
    return None;
  }
  Some(Running {
    evm,
    chain,
    keys,
    signers: mine,
    active: online_signers(&ctx.cfg),
  })
}

/// The first 200 UTF-16 code units of a text (JavaScript `slice(0, 200)`), never splitting a character.
fn first_200(text: &str) -> String {
  let mut units = 0usize;
  let mut out = String::new();
  for c in text.chars() {
    units = units.saturating_add(c.len_utf16());
    if units > 200 {
      break;
    }
    out.push(c);
  }
  out
}

/// Counts what a peer answered about the plan in one info-exchange round led by this signer (review S-4).
pub fn record_objections(ctx: &Ctx, peer: &str, ids: &[String]) {
  let mut f = ctx.with(|s| s.failures.get(peer).cloned()).unwrap_or_default();
  if ids.is_empty() {
    f.consecutive_objections = 0;
  } else {
    f.objections = f.objections.saturating_add(1);
    f.consecutive_objections = f.consecutive_objections.saturating_add(1);
    let listed: Vec<&String> = ids.iter().take(20).collect();
    let fields = json!({ "peer": peer, "ids": listed, "rounds": f.consecutive_objections });
    if f.consecutive_objections >= ctx.cfg.signing_failure_threshold {
      ctx.log.error(
        "a peer keeps objecting to planned withdrawals: payouts are held back by this signer",
        fields,
      );
    } else {
      ctx.log.warn("a peer objects to planned withdrawals", fields);
    }
  }
  ctx.with(|s| s.failures.insert(peer.to_string(), f));
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PeerOutcome {
  Ok,
  Refused,
  Failed,
}

/// Counts the outcome of one signing-related request to a peer (SG-24).
pub fn record_peer(ctx: &Ctx, peer: &str, outcome: PeerOutcome, detail: &str) {
  let mut f = ctx.with(|s| s.failures.get(peer).cloned()).unwrap_or_default();
  if outcome == PeerOutcome::Ok {
    f.consecutive = 0;
  } else {
    let name = if outcome == PeerOutcome::Refused {
      f.refused = f.refused.saturating_add(1);
      "refused"
    } else {
      f.failed = f.failed.saturating_add(1);
      "failed"
    };
    f.consecutive = f.consecutive.saturating_add(1);
    let last = first_200(detail);
    f.last_error = Some(last.clone());
    let fields = json!({ "peer": peer, "outcome": name, "detail": last, "consecutive": f.consecutive });
    if f.consecutive >= ctx.cfg.signing_failure_threshold {
      ctx.log.error("signing rounds with this peer keep failing", fields);
    } else {
      ctx.log.warn("signing round with a peer failed", fields);
    }
  }
  ctx.with(|s| s.failures.insert(peer.to_string(), f));
}

/// `record_peer` for the result of a peer call: refused when the peer declined, failed otherwise.
pub fn outcome_of(e: &crate::error::Error) -> PeerOutcome {
  if e.is_peer_refusal() {
    PeerOutcome::Refused
  } else {
    PeerOutcome::Failed
  }
}
