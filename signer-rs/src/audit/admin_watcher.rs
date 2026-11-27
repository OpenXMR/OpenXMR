// SPDX-License-Identifier: GPL-3.0-or-later
//! Admin watcher (bridge v2), a port of `signer/src/audit/adminWatcher.ts`.
//!
//! Admin actions are proposed with threshold signatures, wait `adminDelay`, and are then executed by
//! anyone. The delay only means something if every signer looks at what is pending:
//!
//! - A proposal this signer's operator has not approved (`admin approve <id>`; an Unpause this signer
//!   signed itself counts as approved; `AUTO_APPROVE_ADMIN` approves everything on the devnet) is cancelled
//!   by this signer with `cancelAdmin` once ADMIN_VETO_AFTER of the delay has passed, and logged at error
//!   level. Any single signer can do that.
//! - A recovery rotation cannot be cancelled by one signer. One that is not approved is logged at error
//!   level on every pass and shown in `GET /v1/status`; stopping it needs threshold signatures
//!   (`admin cancel-recovery`), which this module signs for a peer only after the operator approved.
//!
//! Admin messages are signed in two places only: the operator's own command (cli/admin.rs) and the
//! `admin/sign` handler below, which signs `Unpause` (only while the bridge is paused) and `CancelRecovery`
//! for exactly the digest the operator approved, with a short deadline.

use crate::context::{running, AdminView, Ctx, PendingAdmin};
use crate::error::{Error, Result};
use crate::evm::{Admin, AdminAction, BridgeMessage, ChainState};
use crate::peer::transport::PeerServer;
use crate::u256::U256;
use crate::util::{as_object, as_string, big_num, dec_to_big, field};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::{Arc, Mutex, PoisonError};

pub const APPROVED_ID: &str = "admin_approved_id:";
pub const APPROVED_DIGEST: &str = "admin_approved:";
pub const REQUESTED_DIGEST: &str = "admin_requested:";
const CURSOR: &str = "admin_cursor";

pub fn signed_unpause_key(pause_count: u64, epoch: u64) -> String {
  format!("admin_signed_unpause:{pause_count}:{epoch}")
}

/// The admin messages this signer signs for a peer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PeerAdminKind {
  Unpause,
  CancelRecovery,
}

impl PeerAdminKind {
  /// The text on the wire (`kind` of `admin/sign`).
  pub fn as_str(self) -> &'static str {
    match self {
      PeerAdminKind::Unpause => "unpause",
      PeerAdminKind::CancelRecovery => "cancel-recovery",
    }
  }
  pub fn parse(text: &str) -> Option<PeerAdminKind> {
    match text {
      "unpause" => Some(PeerAdminKind::Unpause),
      "cancel-recovery" => Some(PeerAdminKind::CancelRecovery),
      _ => None,
    }
  }
}

/// The admin message of `kind` for the bridge as it is now. `Error::PeerRefusal` when it makes no sense now.
pub fn admin_message(kind: &str, state: &ChainState, deadline: u64) -> Result<BridgeMessage> {
  let admin = Admin {
    nonce: state.admin_nonce,
    deadline,
    epoch: state.epoch,
  };
  match PeerAdminKind::parse(kind) {
    Some(PeerAdminKind::Unpause) => {
      // Not tied to more than the pause count: never sign it unless the bridge is paused right now.
      if !state.paused {
        return Err(Error::refusal("not-paused", "the bridge is not paused"));
      }
      Ok(BridgeMessage::Unpause {
        pause_count: state.pause_count,
        admin,
      })
    }
    Some(PeerAdminKind::CancelRecovery) => {
      if state.pending_recovery_id.is_zero() {
        return Err(Error::refusal("no-recovery", "no recovery rotation is pending"));
      }
      Ok(BridgeMessage::CancelRecovery {
        id: state.pending_recovery_id,
        admin,
      })
    }
    None => Err(Error::refusal(
      "kind",
      "only unpause and cancel-recovery are signed for a peer",
    )),
  }
}

/// The `admin/sign` handler: this signer's signature for an admin message its own operator approved.
pub fn admin_sign(ctx: &Ctx, body: &Value, from: &str) -> Result<Value> {
  let Some(r) = running(ctx) else {
    return Err(Error::refusal("not-ready", "this signer is not running"));
  };
  let b = as_object(body, "request")?;
  let kind = as_string(field(b, "kind"), "kind")?;
  let deadline = dec_to_big(field(b, "deadline"), "deadline")?;
  let wanted = as_string(field(b, "digest"), "digest")?.to_lowercase();
  let state = r.evm.state()?;
  let seconds = ctx.cfg.admin_signature_seconds;
  let now = i128::from(state.block_time);
  // A deadline that does not fit 127 bits is far beyond any window.
  let in_window = deadline
    .to_u128()
    .and_then(|d| i128::try_from(d).ok())
    .filter(|d| *d > now && *d <= now.saturating_add(i128::from(seconds)));
  let Some(deadline_u64) = in_window.and_then(|d| u64::try_from(d).ok()) else {
    return Err(Error::refusal(
      "deadline",
      format!("the deadline must be within {seconds} s from now"),
    ));
  };
  let message = admin_message(kind, &state, deadline_u64)?;
  let digest = r.evm.digest(&message).to_lowercase();
  if digest != wanted {
    return Err(Error::refusal_with(
      "digest",
      "the digest is not that message for the current nonce, epoch and deadline",
      json!({ "digest": digest }),
    ));
  }
  if !ctx.cfg.auto_approve_admin && ctx.store.get_meta(&format!("{APPROVED_DIGEST}{digest}"))?.is_none() {
    ctx.store.set_meta(
      &format!("{REQUESTED_DIGEST}{digest}"),
      &format!("{kind} asked by {from}"),
    )?;
    ctx.log.warn(
      "a peer asks for an admin signature; run \"admin approve <digest>\" to allow it",
      json!({ "from": from, "kind": kind, "digest": digest }),
    );
    return Err(Error::refusal_with(
      "not-approved",
      "the operator of this signer has not approved this message",
      json!({ "digest": digest }),
    ));
  }
  if let BridgeMessage::Unpause { pause_count, .. } = &message {
    ctx
      .store
      .set_meta(&signed_unpause_key(*pause_count, state.epoch), &digest)?;
  }
  ctx.log.warn(
    "signing an admin message on operator approval",
    json!({ "from": from, "kind": kind, "digest": digest, "nonce": big_num(&state.admin_nonce), "epoch": state.epoch, "deadline": big_num(&deadline) }),
  );
  Ok(json!({ "signature": r.evm.sign(&message)? }))
}

/// Serves `admin/sign` (see `admin_sign`).
pub fn register_admin_handler(ctx: &Arc<Ctx>, server: &PeerServer) {
  let ctx = Arc::clone(ctx);
  server.register(
    "admin/sign",
    Arc::new(move |body: &Value, from: &str| admin_sign(&ctx, body, from)),
    false,
  );
}

/// JavaScript `Math.round`: the nearest integer, a half rounds up.
fn js_round(x: f64) -> f64 {
  let floor = x.floor();
  if x - floor >= 0.5 {
    floor + 1.0
  } else {
    floor
  }
}

/// `executableAt - Math.round(adminDelay * (1 - adminVetoAfter))`, computed in doubles as JavaScript does.
#[allow(clippy::cast_precision_loss, clippy::cast_possible_truncation)]
fn veto_time(executable_at: i64, admin_delay: i64, admin_veto_after: f64) -> i64 {
  let back = js_round(admin_delay as f64 * (1.0 - admin_veto_after));
  // The cast saturates; a value that is not a number becomes 0.
  (executable_at as f64 - back) as i64
}

pub struct AdminWatcher {
  ctx: Arc<Ctx>,
  announced: Mutex<HashSet<String>>,
}

impl AdminWatcher {
  pub fn new(ctx: Arc<Ctx>) -> AdminWatcher {
    AdminWatcher {
      ctx,
      announced: Mutex::new(HashSet::new()),
    }
  }

  fn approved(&self, a: &AdminAction) -> Result<bool> {
    let ctx = &self.ctx;
    if ctx.cfg.auto_approve_admin || ctx.store.get_meta(&format!("{APPROVED_ID}{}", a.id))?.is_some() {
      return Ok(true);
    }
    Ok(
      a.kind == "unpause"
        && ctx
          .store
          .get_meta(&signed_unpause_key(a.pause_count, a.epoch))?
          .is_some(),
    )
  }

  pub fn run(&self) -> Result<()> {
    let ctx = &self.ctx;
    let store = &ctx.store;
    let log = &ctx.log;
    let Some(r) = running(ctx) else {
      return Ok(());
    };
    let Some(bridge_static) = ctx.bridge_static() else {
      return Ok(());
    };
    let stored = store.get_meta(CURSOR)?.unwrap_or_else(|| "1".to_string());
    let mut cursor =
      U256::from_dec_str(&stored).ok_or_else(|| Error::other(format!("Cannot convert {stored} to a BigInt")))?;
    let mut all_done_so_far = true;
    let mut pending: Vec<PendingAdmin> = Vec::new();
    let mut recovery_alert: Option<PendingAdmin> = None;
    let mut id = cursor;
    while id < r.chain.next_admin_action_id {
      let a = r.evm.admin_action(&id)?;
      let next = id
        .checked_add(&U256::ONE)
        .ok_or_else(|| Error::fail_closed("admin action id out of range"))?;
      if a.kind == "none" {
        if all_done_so_far {
          cursor = next;
        }
        id = next;
        continue;
      }
      all_done_so_far = false;
      let stale = a.epoch != r.chain.epoch;
      let approved = self.approved(&a)?;
      let recovery = a.kind == "recovery-rotation";
      // The proposal was made adminDelay before it becomes executable; veto after the configured share of that.
      let veto_at = if recovery || stale || approved {
        None
      } else {
        Some(veto_time(
          a.executable_at,
          bridge_static.admin_delay,
          ctx.cfg.admin_veto_after,
        ))
      };
      let item = PendingAdmin {
        id: id.to_string(),
        kind: a.kind.clone(),
        executable_at: a.executable_at,
        approved,
        veto_at,
        stale,
      };
      pending.push(item.clone());
      if stale || approved {
        id = next;
        continue;
      }
      let fields = |veto: Option<Option<i64>>| {
        let mut v = json!({
          "id": big_num(&id), "kind": a.kind, "executableAt": a.executable_at, "signers": a.signers, "threshold": a.threshold,
          "spendPub": a.spend_pub, "pauseCount": a.pause_count,
        });
        if let (Some(veto), Some(map)) = (veto, v.as_object_mut()) {
          map.insert("vetoAt".to_string(), json!(veto));
        }
        v
      };
      if recovery {
        recovery_alert = Some(item);
        log.error(
          "RECOVERY ROTATION is pending and not approved by this operator. One signer cannot stop it: it needs \"admin cancel-recovery\" with threshold signatures before it executes (RUNBOOK.md)",
          fields(None),
        );
      } else if veto_at.is_some_and(|at| r.chain.block_time >= at) {
        log.error(
          "admin proposal not approved by this operator: cancelling it",
          fields(None),
        );
        match r.evm.cancel_admin(&id) {
          Ok(tx) => log.error("admin proposal cancelled", json!({ "id": big_num(&id), "tx": tx })),
          Err(e) => log.error(
            "cancelAdmin failed",
            json!({ "id": big_num(&id), "err": e.to_string() }),
          ),
        }
      } else if self
        .announced
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .insert(item.id.clone())
      {
        log.warn(
          "admin proposal pending; it is cancelled unless the operator approves it (\"admin approve <id>\")",
          fields(Some(veto_at)),
        );
      }
      id = next;
    }
    store.set_meta(CURSOR, &cursor.to_string())?;
    ctx.set_admin(AdminView {
      pending,
      recovery_alert,
    });
    Ok(())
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
  use super::*;
  use crate::evm::Evm;
  use crate::tests::testkit::{refresh_chain, test_address, test_bed, BedOptions, TestBed, ZERO32};

  fn action(id: u64, kind: &str, executable_at: i64) -> AdminAction {
    AdminAction {
      id: U256::from_u64(id),
      kind: kind.to_string(),
      executable_at,
      epoch: 1,
      pause_count: 1,
      threshold: 2,
      signers: Vec::new(),
      spend_pub: ZERO32.to_string(),
      view_priv: ZERO32.to_string(),
    }
  }

  struct Watched {
    bed: TestBed,
    t0: i64,
  }
  impl Watched {
    fn new(env: &[(&str, Option<&str>)]) -> Watched {
      let bed = test_bed(BedOptions {
        env,
        ..BedOptions::default()
      });
      let t0 = bed.evm.s().chain.block_time;
      Watched { bed, t0 }
    }
    fn propose(&self, id: u64, kind: &str, over: impl FnOnce(&mut AdminAction)) {
      let mut a = action(id, kind, self.t0 + if kind == "recovery-rotation" { 1200 } else { 600 });
      over(&mut a);
      let mut s = self.bed.evm.s();
      s.admin_actions.insert(U256::from_u64(id), a);
      s.chain.next_admin_action_id = U256::from_u64(id + 1);
    }
    /// A new watcher runs at `seconds` after the proposal (as admin.test.ts does).
    fn at(&self, seconds: i64) {
      self.bed.evm.s().chain.block_time = self.t0 + seconds;
      refresh_chain(&self.bed);
      AdminWatcher::new(Arc::clone(&self.bed.ctx)).run().unwrap();
    }
    fn sent(&self) -> Vec<String> {
      self
        .bed
        .evm
        .sent()
        .iter()
        .map(|x| format!("{}:{}", x.function, x.args[0].as_str().unwrap()))
        .collect()
    }
  }

  #[test]
  fn veto_time_is_the_javascript_arithmetic() {
    assert_eq!(veto_time(1_700_000_600, 600, 0.5), 1_700_000_300);
    assert_eq!(veto_time(1_700_000_600, 600, 0.25), 1_700_000_150);
    // 601 * 0.5 = 300.5 rounds up; 7 * (1 - 0.9) = 0.7000000000000001 rounds to 1; 0.3 * 3 rounds to 1.
    assert_eq!(veto_time(1000, 601, 0.5), 699);
    assert_eq!(veto_time(1000, 7, 0.9), 999);
    assert_eq!(veto_time(1000, 3, 0.7), 999);
    assert_eq!(veto_time(1000, 600, 1.0), 1000);
    assert_eq!(veto_time(1000, 600, 0.0), 400);
    // Cross-checked with node: 1700000000 + 86400 - Math.round(86400 * (1 - 0.37)) and 604800 * (1 - 0.999).
    assert_eq!(veto_time(1_700_086_400, 86_400, 0.37), 1_700_031_968);
    assert_eq!(veto_time(604_800, 604_800, 0.999), 604_195);
    assert_eq!(js_round(2.5), 3.0);
    assert_eq!(js_round(-2.5), -2.0);
    assert_eq!(js_round(0.499_999_999_999_999_94), 0.0);
  }

  #[test]
  fn cancels_an_unapproved_proposal_once_half_of_the_delay_has_passed_not_before() {
    let w = Watched::new(&[]);
    w.propose(1, "set-limits", |_| {});
    w.at(0);
    w.at(299);
    assert!(w.sent().is_empty());
    let expected = PendingAdmin {
      id: "1".to_string(),
      kind: "set-limits".to_string(),
      executable_at: w.t0 + 600,
      approved: false,
      veto_at: Some(w.t0 + 300),
      stale: false,
    };
    assert_eq!(w.bed.ctx.admin().pending, vec![expected]);
    w.at(300);
    assert_eq!(w.sent(), vec!["cancelAdmin:1"]);
    let errors: Vec<_> = w
      .bed
      .logs()
      .into_iter()
      .filter(|l| l["level"] == "error" && l["msg"].as_str().unwrap().contains("not approved by this operator"))
      .collect();
    assert_eq!(errors.len(), 1);
    assert_eq!(errors[0]["id"], json!(1));
    assert_eq!(w.bed.logged("admin proposal cancelled").len(), 1);
    w.at(400);
    assert_eq!(w.sent(), vec!["cancelAdmin:1"]);
    assert!(w.bed.ctx.admin().pending.is_empty());
    assert_eq!(w.bed.ctx.store.get_meta("admin_cursor").unwrap().as_deref(), Some("2"));
  }

  #[test]
  fn admin_veto_after_moves_the_moment_of_the_veto() {
    let w = Watched::new(&[("ADMIN_VETO_AFTER", Some("0.25"))]);
    w.propose(1, "rotate-signers", |_| {});
    w.at(149);
    assert!(w.sent().is_empty());
    w.at(150);
    assert_eq!(w.sent(), vec!["cancelAdmin:1"]);
  }

  #[test]
  fn leaves_alone_what_the_operator_approved_or_this_signer_signed_or_auto_approve() {
    let w = Watched::new(&[]);
    w.propose(1, "set-vault-keys", |_| {});
    w.propose(2, "unpause", |a| a.pause_count = 4);
    w.propose(3, "unpause", |a| a.pause_count = 5);
    w.bed.ctx.store.set_meta(&format!("{APPROVED_ID}1"), "now").unwrap();
    w.bed.ctx.store.set_meta(&signed_unpause_key(4, 1), "digest").unwrap();
    w.at(599);
    assert_eq!(w.sent(), vec!["cancelAdmin:3"]);
    let seen: Vec<(String, bool)> = w
      .bed
      .ctx
      .admin()
      .pending
      .iter()
      .map(|p| (p.id.clone(), p.approved))
      .collect();
    assert_eq!(
      seen,
      vec![
        ("1".to_string(), true),
        ("2".to_string(), true),
        ("3".to_string(), false)
      ]
    );
    // Nothing below id 1 is done, so the cursor stays.
    assert_eq!(w.bed.ctx.store.get_meta("admin_cursor").unwrap().as_deref(), Some("1"));

    let auto = Watched::new(&[("AUTO_APPROVE_ADMIN", Some("true"))]);
    auto.propose(1, "rotate-signers", |_| {});
    auto.at(599);
    assert!(auto.sent().is_empty());
  }

  #[test]
  fn a_proposal_of_an_earlier_epoch_is_ignored() {
    let w = Watched::new(&[]);
    w.propose(1, "set-limits", |a| a.epoch = 0);
    w.at(599);
    assert!(w.sent().is_empty());
    let pending = w.bed.ctx.admin().pending;
    assert_eq!(pending.len(), 1);
    assert!(pending[0].stale);
    assert_eq!(pending[0].veto_at, None);
  }

  #[test]
  fn an_unapproved_recovery_rotation_is_an_alarm_on_every_pass_and_never_cancelled() {
    let w = Watched::new(&[]);
    w.propose(1, "recovery-rotation", |a| {
      a.signers = vec![test_address(3)];
      a.threshold = 1;
    });
    w.at(0);
    w.at(700);
    w.at(1100);
    assert!(w.sent().is_empty());
    let alarms = |bed: &TestBed| {
      bed
        .logs()
        .into_iter()
        .filter(|l| l["msg"].as_str().unwrap().starts_with("RECOVERY ROTATION"))
        .count()
    };
    assert_eq!(alarms(&w.bed), 3);
    let alert = w.bed.ctx.admin().recovery_alert.unwrap();
    assert_eq!(
      (alert.id.as_str(), alert.kind.as_str(), alert.approved, alert.veto_at),
      ("1", "recovery-rotation", false, None)
    );
    w.bed.ctx.store.set_meta(&format!("{APPROVED_ID}1"), "now").unwrap();
    w.at(1150);
    assert_eq!(w.bed.ctx.admin().recovery_alert, None);
    assert_eq!(alarms(&w.bed), 3);
  }

  #[test]
  fn a_pending_proposal_is_announced_once_per_watcher_and_a_failed_cancel_is_logged() {
    let w = Watched::new(&[]);
    w.propose(1, "set-limits", |_| {});
    let watcher = AdminWatcher::new(Arc::clone(&w.bed.ctx));
    // The proposal is not in this signer's snapshot of the bridge yet: nothing is looked at.
    watcher.run().unwrap();
    assert!(w.bed.ctx.admin().pending.is_empty());
    refresh_chain(&w.bed);
    watcher.run().unwrap();
    watcher.run().unwrap();
    let announced = w
      .bed
      .logged("admin proposal pending; it is cancelled unless the operator approves it (\"admin approve <id>\")");
    assert_eq!(announced.len(), 1);
    assert_eq!(announced[0]["vetoAt"], json!(w.t0 + 300));
    assert_eq!(announced[0]["pauseCount"], json!(1));
    w.bed.evm.fail("cancel_admin", Error::other("rpc down"));
    w.bed.evm.s().chain.block_time = w.t0 + 300;
    refresh_chain(&w.bed);
    watcher.run().unwrap();
    assert_eq!(w.bed.logged("cancelAdmin failed")[0]["err"], json!("rpc down"));
    // Not running, or the bridge settings unknown: nothing is read and nothing is written.
    w.bed.ctx.set_bridge_static(None);
    w.bed.ctx.set_admin(AdminView::default());
    watcher.run().unwrap();
    assert!(w.bed.ctx.admin().pending.is_empty());
  }

  /// The bridge paused with pause count 1, as admin.test.ts arranges it.
  fn paused() -> (TestBed, u64) {
    let bed = test_bed(BedOptions {
      i: 1,
      ..BedOptions::default()
    });
    {
      let mut s = bed.evm.s();
      s.chain.paused = true;
      s.chain.pause_count = 1;
    }
    let deadline = u64::try_from(bed.evm.s().chain.block_time).unwrap() + 600;
    (bed, deadline)
  }
  fn unpause(deadline: u64) -> BridgeMessage {
    BridgeMessage::Unpause {
      pause_count: 1,
      admin: Admin {
        nonce: U256::ZERO,
        deadline,
        epoch: 1,
      },
    }
  }
  fn ask(bed: &TestBed, kind: &str, message: &BridgeMessage, deadline: u64) -> Result<Value> {
    admin_sign(
      &bed.ctx,
      &json!({ "kind": kind, "deadline": deadline.to_string(), "digest": bed.evm.digest(message) }),
      &test_address(0),
    )
  }
  fn code(r: Result<Value>) -> String {
    match r {
      Err(Error::PeerRefusal { code, .. }) => code,
      other => panic!("expected a refusal, got {other:?}"),
    }
  }

  #[test]
  fn admin_sign_signs_only_what_the_operator_approved() {
    let (bed, deadline) = paused();
    let m = unpause(deadline);
    let digest = bed.evm.digest(&m).to_lowercase();
    // Not approved: refused, and the request is remembered for the operator.
    assert_eq!(code(ask(&bed, "unpause", &m, deadline)), "not-approved");
    assert_eq!(
      bed.ctx.store.get_meta(&format!("{REQUESTED_DIGEST}{digest}")).unwrap(),
      Some(format!("unpause asked by {}", test_address(0)))
    );
    assert!(bed.evm.s().signed_messages.is_empty());
    // Approved: signed, and remembered as signed by this signer.
    bed
      .ctx
      .store
      .set_meta(&format!("{APPROVED_DIGEST}{digest}"), "now")
      .unwrap();
    let answer = ask(&bed, "unpause", &m, deadline).unwrap();
    assert_eq!(
      bed.evm.recover(&m, answer["signature"].as_str().unwrap()).unwrap(),
      bed.cfg.signer_address
    );
    assert_eq!(
      bed.ctx.store.get_meta(&signed_unpause_key(1, 1)).unwrap(),
      Some(digest.clone())
    );
    let line = &bed.logged("signing an admin message on operator approval")[0];
    assert_eq!(
      (&line["nonce"], &line["epoch"], &line["deadline"]),
      (&json!(0), &json!(1), &json!(deadline))
    );
  }

  #[test]
  fn admin_sign_refusals() {
    let (bed, deadline) = paused();
    let now = deadline - 600;
    let m = unpause(deadline);
    // The deadline must be after the block time and at most ADMIN_SIGNATURE_SECONDS (3600) ahead.
    for bad in [now, now - 1, now + 3601, 0] {
      match ask(&bed, "unpause", &unpause(bad), bad) {
        Err(Error::PeerRefusal { code, message, .. }) => assert_eq!(
          (code.as_str(), message.as_str()),
          ("deadline", "the deadline must be within 3600 s from now")
        ),
        other => panic!("{other:?}"),
      }
    }
    let huge = json!({ "kind": "unpause", "deadline": "9".repeat(60), "digest": "0x00" });
    assert_eq!(code(admin_sign(&bed.ctx, &huge, &test_address(0))), "deadline");
    assert_eq!(
      code(ask(&bed, "unpause", &unpause(now + 3600), now + 3600)),
      "not-approved"
    );
    // Another message than the one for the current nonce, epoch and deadline.
    let other = BridgeMessage::Unpause {
      pause_count: 2,
      admin: Admin {
        nonce: U256::ZERO,
        deadline,
        epoch: 1,
      },
    };
    match ask(&bed, "unpause", &other, deadline) {
      Err(Error::PeerRefusal { code, data, .. }) => {
        assert_eq!(code, "digest");
        assert_eq!(data, json!({ "digest": bed.evm.digest(&m).to_lowercase() }));
      }
      other => panic!("{other:?}"),
    }
    assert_eq!(code(ask(&bed, "set-limits", &m, deadline)), "kind");
    assert_eq!(code(ask(&bed, "cancel-recovery", &m, deadline)), "no-recovery");
    bed.evm.s().chain.paused = false;
    assert_eq!(code(ask(&bed, "unpause", &m, deadline)), "not-paused");
    // Malformed requests fail closed before anything is read from the bridge.
    assert!(admin_sign(&bed.ctx, &json!([]), "x").unwrap_err().is_fail_closed());
    assert_eq!(
      admin_sign(
        &bed.ctx,
        &json!({ "kind": "unpause", "deadline": 5, "digest": "0x" }),
        "x"
      )
      .unwrap_err()
      .to_string(),
      "deadline: expected a decimal string"
    );
    bed.ctx.set_phase(crate::context::Phase::Halted);
    assert_eq!(code(ask(&bed, "unpause", &m, deadline)), "not-ready");
  }

  #[test]
  fn cancel_recovery_is_signed_for_the_pending_rotation_and_auto_approve_needs_no_approval() {
    let bed = test_bed(BedOptions {
      i: 1,
      env: &[("AUTO_APPROVE_ADMIN", Some("true"))],
      ..BedOptions::default()
    });
    bed.evm.s().chain.pending_recovery_id = U256::from_u64(7);
    let deadline = u64::try_from(bed.evm.s().chain.block_time).unwrap() + 60;
    let state = bed.evm.state().unwrap();
    let m = admin_message("cancel-recovery", &state, deadline).unwrap();
    assert_eq!(
      m,
      BridgeMessage::CancelRecovery {
        id: U256::from_u64(7),
        admin: Admin {
          nonce: U256::ZERO,
          deadline,
          epoch: 1
        }
      }
    );
    let answer = ask(&bed, "cancel-recovery", &m, deadline).unwrap();
    assert_eq!(
      bed.evm.recover(&m, answer["signature"].as_str().unwrap()).unwrap(),
      bed.cfg.signer_address
    );
    // Only an Unpause is remembered as signed.
    assert!(bed
      .ctx
      .store
      .meta_with_prefix("admin_signed_unpause:")
      .unwrap()
      .is_empty());
    assert_eq!(
      PeerAdminKind::parse("cancel-recovery").map(PeerAdminKind::as_str),
      Some("cancel-recovery")
    );
    assert_eq!(PeerAdminKind::parse("unpause"), Some(PeerAdminKind::Unpause));
    assert_eq!(PeerAdminKind::parse("recovery-rotation"), None);
  }
}
