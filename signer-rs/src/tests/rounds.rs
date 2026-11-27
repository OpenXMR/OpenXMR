// SPDX-License-Identifier: GPL-3.0-or-later
//! A port of `signer/test/unit/rounds.test.ts`.
//! The withdrawal processor on a backend with a commitment round (the oxide vault: threshold signatures),
//! with a mocked vault: both signing rounds on the leader and on the co-signer, every refusal path, what
//! a failed attempt leaves behind, repeating the rounds for the same proposal, and a vault with ONE signer
//! (threshold 1, no peers) in the strict payout mode.

use super::testkit::*;
use super::withdrawals::{code, input, plan_of, refusal, requests, rig_with, slot_led_by, tx_info, EnvList, Rig, FEE};
use crate::config::{configured_signers, load_config, Config, VaultBackendName};
use crate::error::{Error, Result};
use crate::evm::WithdrawalStatus;
use crate::store::{PlanItem, SetPlan, SetRole, SetState};
use crate::vault::backend::{KeyState, ProposedTransfer, Recipient, SignedTransfer, Source, TransferDescription};
use crate::withdrawals::leader::{leader_of, slot_of};
use crate::withdrawals::plan::{fee_shares, verify_transfer, VerifyInput, VerifyResult};
use crate::xmr::Network;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};

/// Test-only token for the configuration of the oxide backend.
const TOKEN: &str = "test-only-vault-token-0123456789abcdef";
const OXIDE: [(&str, Option<&str>); 5] = [
  ("VAULT_BACKEND", Some("oxide")),
  ("VAULT_URL", Some("http://vault.test:7400")),
  ("VAULT_API_TOKEN", Some(TOKEN)),
  ("WALLET_PASSWORD", None),
  ("MONERO_WALLET_RPC_URL", None),
];
const SINGLE: [(&str, Option<&str>); 2] = [("THRESHOLD", Some("1")), ("PEERS", None)];

fn lc(a: &str) -> String {
  a.to_lowercase()
}

fn describe_tx(plan: &SetPlan, over: impl FnOnce(&mut TransferDescription)) -> TransferDescription {
  let input = input();
  let shares = fee_shares(FEE, plan.withdrawals.len()).unwrap();
  let recipients: Vec<Recipient> = plan
    .withdrawals
    .iter()
    .enumerate()
    .map(|(i, w)| Recipient {
      address: w.address.clone(),
      amount: w.amount.parse::<u64>().unwrap() - shares[i],
    })
    .collect();
  let amount_out = input.amount - FEE;
  let mut d = TransferDescription {
    amount_in: input.amount,
    amount_out,
    fee: FEE,
    change_address: vault_keys().address,
    change_amount: amount_out - recipients.iter().map(|r| r.amount).sum::<u64>(),
    dummy_outputs: 0,
    extra: format!("01{}", "ab".repeat(32)),
    payment_id: "0".repeat(16),
    recipients,
    ring_size: 16,
    sources: vec![Source {
      pubkey: input.pubkey.clone(),
      amount: input.amount,
      global_index: 0,
    }],
    unlock_time: 0,
  };
  over(&mut d);
  d
}
fn same(_: &mut TransferDescription) {}
fn set_id_of(plan: &SetPlan, d: &TransferDescription) -> String {
  let v = verify_transfer(&VerifyInput {
    descriptions: std::slice::from_ref(d),
    plan,
    vault_address: &vault_keys().address,
    network: Network::Mainnet,
    outputs: &[input()],
    max_fee_per_payout: 10_000_000_000,
    max_self_payments: 3,
    min_split_amount: XMR / 10,
  })
  .unwrap();
  match v {
    VerifyResult::Ok(v) => v.set_id,
    VerifyResult::Bad { .. } => "bad".to_string(),
  }
}

/// `rig` of rounds.test.ts: the oxide configuration, MIN_UNLOCKED_OUTPUTS=1, and a vault with a commitment round.
fn rig(i: usize, env: EnvList<'_>) -> Rig {
  let mut all: Vec<(&str, Option<&str>)> = OXIDE.to_vec();
  all.push(("MIN_UNLOCKED_OUTPUTS", Some("1")));
  all.extend_from_slice(env);
  let r = rig_with(i, &all, None);
  r.bed.vault.s().commit_round = true;
  r
}
fn me() -> String {
  test_address(1)
}
fn leader_address() -> String {
  test_address(0)
}
fn commit_calls(r: &Rig) -> usize {
  r.calls_with(|c| c.starts_with("commit:")).len()
}
fn sign_calls(r: &Rig) -> usize {
  r.calls_with(|c| c.starts_with("sign:")).len()
}
fn describe(r: &Rig, tx_set: &str, d: TransferDescription) {
  r.bed.vault.s().descriptions.insert(tx_set.to_string(), vec![d]);
}
fn with(body: &Value, key: &str, value: Value) -> Value {
  let mut out = body.clone();
  out[key] = value;
  out
}

// ---------------------------------------------------------------------------------------------------
// co-signer, rounds mode: payout/prepare and payout/sign
// ---------------------------------------------------------------------------------------------------

fn plan() -> SetPlan {
  plan_of(&[("1", 0, XMR), ("2", 1, 2 * XMR)])
}

struct Cosigner {
  r: Rig,
  slot: i64,
  request: Value,
  set_id: String,
}
fn cosigner() -> Cosigner {
  let r = rig(1, &[]);
  let slot = slot_led_by(&r, 0);
  requests(&r, &[(1, 0, XMR), (2, 1, 2 * XMR)]);
  r.bed.peers.set("payout/conflicts", |_, _| Ok(json!({ "bound": [] })));
  let d = describe_tx(&plan(), same);
  let set_id = set_id_of(&plan(), &d);
  describe(&r, "c0ffee", d);
  let request =
    json!({ "slot": slot, "setId": set_id, "txSet": "c0ffee", "withdrawalIds": ["1", "2"], "selfPayments": [] });
  Cosigner {
    r,
    slot,
    request,
    set_id,
  }
}
fn commitments(extra: &[(&str, &str)]) -> Value {
  let mut out = serde_json::Map::new();
  out.insert(lc(&leader_address()), json!("aa"));
  out.insert(lc(&me()), json!("c0"));
  for (k, v) in extra {
    out.insert((*k).to_string(), json!(v));
  }
  Value::Object(out)
}
fn share_request(slot: i64, set_id: &str, commitments: Value) -> Value {
  json!({ "slot": slot, "setId": set_id, "commitments": commitments })
}
impl Cosigner {
  fn prepare(&self, body: &Value) -> Result<Value> {
    self.r.call("payout/prepare", body, &leader_address())
  }
  fn sign(&self, body: &Value) -> Result<Value> {
    self.r.call("payout/sign", body, &leader_address())
  }
}

// verifies and binds before it commits, and marks the set signed on disk before it asks for a share
#[test]
fn verifies_and_binds_before_it_commits_and_marks_the_set_signed_before_it_asks_for_a_share() {
  let c = cosigner();
  let seen: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
  let state_of = {
    let (store, set_id) = (Arc::clone(&c.r.bed.ctx.store), c.set_id.clone());
    move || {
      store
        .get_set(&set_id)
        .unwrap()
        .map_or("undefined".to_string(), |s| s.state.to_string())
    }
  };
  let (log, state) = (Arc::clone(&seen), state_of.clone());
  *c.r.hooks.commit.lock().unwrap() = Some(Arc::new(move |tx_set: &str| {
    log.lock().unwrap().push(format!("commit sees {}", state()));
    Ok(if tx_set == "c0ffee" { "c0" } else { "ff" }.to_string())
  }));
  let (log, state) = (Arc::clone(&seen), state_of);
  c.r.bed.vault.s().on_sign = Some(Arc::new(move || {
    log.lock().unwrap().push(format!("sign sees {}", state()))
  }));
  assert_eq!(c.prepare(&c.request).unwrap(), json!({ "commitment": "c0" }));
  let s = c.r.set(&c.set_id);
  assert_eq!(
    (s.role, s.state, s.txset.as_deref(), s.slot),
    (SetRole::Cosigner, SetState::Signing, Some("c0ffee"), c.slot)
  );
  assert_eq!(c.r.bound(1), Some(c.set_id.clone()));
  assert_eq!(
    c.sign(&share_request(c.slot, &c.set_id, commitments(&[]))).unwrap(),
    json!({ "share": "ee" })
  );
  assert_eq!(*seen.lock().unwrap(), vec!["commit sees signing", "sign sees signed"]);
  let s = c.r.set(&c.set_id);
  assert_eq!((s.state, s.complete, s.txid), (SetState::Signed, false, None));
  assert!(c.r.calls().contains(&"sign:2".to_string()));
}

// refuses a proposal with an extra recipient, a wrong amount, or change that leaves the vault: nothing is bound, nothing committed
#[test]
fn refuses_a_proposal_with_an_extra_recipient_a_wrong_amount_or_change_that_leaves_the_vault() {
  let c = cosigner();
  let plan = plan();
  let cases: Vec<(&str, TransferDescription)> = vec![
    (
      "extra-recipient",
      describe_tx(&plan, |d| {
        d.recipients.push(Recipient {
          address: xmr_address(5),
          amount: XMR / 2,
        });
        d.change_amount -= XMR / 2;
      }),
    ),
    (
      "wrong-amount",
      describe_tx(&plan, |d| {
        d.recipients[0] = Recipient {
          address: xmr_address(0),
          amount: XMR / 2,
        };
        d.change_amount += XMR - fee_shares(FEE, 2).unwrap()[0] - XMR / 2;
      }),
    ),
    (
      "change-not-to-vault",
      describe_tx(&plan, |d| d.change_address = xmr_address(3)),
    ),
    ("unlock-time", describe_tx(&plan, |d| d.unlock_time = 100)),
  ];
  for (want, d) in &cases {
    describe(&c.r, "c0ffee", d.clone());
    assert_eq!(code(c.prepare(&c.request)), *want);
  }
  assert_eq!(
    *c.r.bad_proposals.lock().unwrap(),
    cases.iter().map(|(want, _)| (*want).to_string()).collect::<Vec<_>>()
  );
  assert_eq!(commit_calls(&c.r), 0);
  assert_eq!(c.r.bound(1), None);
  // A fee share above the cap is refused as well (not severe: the cap may simply differ in time).
  describe(
    &c.r,
    "c0ffee",
    describe_tx(&plan, |d| {
      d.fee = 20 * 1_000_000_000;
      d.amount_out = input().amount - 20 * 1_000_000_000;
    }),
  );
  assert_eq!(code(c.prepare(&c.request)), "fee-too-high");
}

// refuses when its own backend cannot build the proposal (unknown, spent or reserved input)
#[test]
fn refuses_when_its_own_backend_cannot_build_the_proposal() {
  let c = cosigner();
  c.r.bed.vault.s().descriptions.remove("c0ffee");
  assert_eq!(code(c.prepare(&c.request)), "unbuildable");
  assert_eq!(commit_calls(&c.r), 0);
  assert_eq!(c.r.bound(1), None);
}

// refuses a withdrawal it does not know, one that is not Pending, a wrong set id, and a sender that is not the leader
#[test]
fn refuses_a_withdrawal_it_does_not_know_one_not_pending_a_wrong_set_id_and_a_sender_not_the_leader() {
  let c = cosigner();
  assert_eq!(
    code(c.prepare(&with(&c.request, "withdrawalIds", json!(["1", "9"])))),
    "plan"
  );
  assert_eq!(
    code(c.prepare(&with(&c.request, "setId", json!("ab".repeat(32))))),
    "set-id"
  );
  assert_eq!(
    code(c.r.call("payout/prepare", &c.request, &test_address(2))),
    "not-leader"
  );
  assert_eq!(
    code(c.prepare(&with(&c.request, "slot", json!(c.slot + 1)))),
    "not-leader"
  );
  c.r.set_status(2, WithdrawalStatus::Paid);
  assert_eq!(code(c.prepare(&c.request)), "plan");
  assert_eq!(commit_calls(&c.r), 0);
  assert_eq!(c.r.bound(1), None);
}

#[test]
fn refuses_while_the_bridge_is_paused_or_its_own_solvency_check_fails() {
  let c = cosigner();
  c.r.bed.ctx.set_solvency_alarm(true);
  assert_eq!(code(c.prepare(&c.request)), "solvency-alarm");
  assert_eq!(
    code(c.sign(&share_request(c.slot, &c.set_id, commitments(&[])))),
    "solvency-alarm"
  );
  c.r.bed.ctx.set_solvency_alarm(false);
  c.r.bed.evm.s().chain.paused = true;
  refresh_chain(&c.r.bed);
  assert_eq!(code(c.prepare(&c.request)), "paused");
  assert_eq!(commit_calls(&c.r), 0);
}

// another signer holding the withdrawals for a different set, or (strict mode) not answering, stops the co-signer
#[test]
fn another_signer_holding_the_withdrawals_or_not_answering_stops_the_co_signer() {
  let a = cosigner();
  a.r
    .bed
    .peers
    .set("payout/conflicts", |_, _| Ok(json!({ "bound": ["1"] })));
  assert_eq!(code(a.prepare(&a.request)), "peer-conflict");
  assert_eq!(a.r.set(&a.set_id).state, SetState::Failed);
  assert_eq!(a.r.bound(1), None);
  let b = cosigner();
  b.r.bed.peers.remove("payout/conflicts");
  assert_eq!(code(b.prepare(&b.request)), "peer-unreachable");
  assert_eq!(commit_calls(&a.r) + commit_calls(&b.r), 0);
}

// gives no share for a set it did not prepare, in another slot, without its own or the leader's commitment, or below the threshold
#[test]
fn gives_no_share_for_a_set_it_did_not_prepare_in_another_slot_or_with_bad_commitments() {
  let c = cosigner();
  let (slot, set_id) = (c.slot, c.set_id.as_str());
  let (l, m, third) = (lc(&leader_address()), lc(&me()), lc(&test_address(2)));
  assert_eq!(
    code(c.sign(&share_request(slot, set_id, commitments(&[])))),
    "not-prepared"
  );
  c.prepare(&c.request).unwrap();
  assert_eq!(
    code(c.sign(&share_request(slot, set_id, json!({ l.as_str(): "aa" })))),
    "commitments"
  );
  assert_eq!(
    code(c.sign(&share_request(
      slot,
      set_id,
      json!({ m.as_str(): "c0", third.as_str(): "bb" })
    ))),
    "commitments"
  );
  assert_eq!(
    code(c.sign(&share_request(slot, set_id, json!({ m.as_str(): "c0" })))),
    "commitments"
  );
  assert_eq!(
    code(c.sign(&share_request(
      slot,
      set_id,
      commitments(&[("0x00000000000000000000000000000000000000aa", "bb")])
    ))),
    "malformed"
  );
  assert_eq!(
    code(c.sign(&share_request(
      slot,
      set_id,
      with(&commitments(&[]), &m, json!("not hex"))
    ))),
    "malformed"
  );
  assert_eq!(
    code(c.r.call(
      "payout/sign",
      &share_request(slot, set_id, commitments(&[])),
      &test_address(2)
    )),
    "not-leader"
  );
  assert_eq!(
    code(c.sign(&share_request(slot, &"ab".repeat(32), commitments(&[])))),
    "not-prepared"
  );
  assert_eq!(sign_calls(&c.r), 0);
  // The slot ends: the leader of a later slot cannot collect a share for the old preparation.
  let later = if slot_led_by(&c.r, 0) == slot {
    c.r.bed.clock.advance(180_000);
    slot_led_by(&c.r, 0)
  } else {
    slot_led_by(&c.r, 0)
  };
  assert_ne!(later, slot);
  assert_eq!(
    code(c.sign(&share_request(later, set_id, commitments(&[])))),
    "not-prepared"
  );
  assert_eq!(sign_calls(&c.r), 0);
}

// a backend that gives no share (its nonces are gone after a restart) leaves nothing bound; a new proposal is then accepted
#[test]
fn a_backend_that_gives_no_share_leaves_nothing_bound_a_new_proposal_is_then_accepted() {
  let c = cosigner();
  let (slot, plan) = (c.slot, plan());
  c.prepare(&c.request).unwrap();
  c.r.bed.vault.fail(
    "sign_transfer",
    Error::other("vault daemon /v1/transfer/share: no-session: no open signing attempt for this commitment"),
  );
  assert_eq!(
    code(c.sign(&share_request(slot, &c.set_id, commitments(&[])))),
    "sign-failed"
  );
  assert_eq!(c.r.set(&c.set_id).state, SetState::Failed);
  assert_eq!(c.r.bound(1), None);

  // A fresh proposal for the same withdrawals (another transaction, another set id).
  let d = describe_tx(&plan, |d| d.extra = format!("01{}", "cd".repeat(32)));
  let fresh_id = set_id_of(&plan, &d);
  describe(&c.r, "beef", d);
  let fresh =
    json!({ "slot": slot, "setId": fresh_id, "txSet": "beef", "withdrawalIds": ["1", "2"], "selfPayments": [] });
  c.r.bed.vault.unfail("sign_transfer");
  c.r.bed.vault.s().sign_result = Some(Arc::new(|tx_set: &str| SignedTransfer {
    tx_set: tx_set.to_string(),
    share: Some("ee".to_string()),
    txids: Vec::new(),
  }));
  assert_eq!(c.prepare(&fresh).unwrap(), json!({ "commitment": "c0" }));
  assert_eq!(
    c.sign(&share_request(slot, &fresh_id, commitments(&[]))).unwrap(),
    json!({ "share": "ee" })
  );
  // Now a share exists: the withdrawals are bound to that set and no other set gets them.
  assert_eq!(code(c.prepare(&c.request)), "bound"); // the released first set
  let d3 = describe_tx(&plan, |d| d.extra = format!("01{}", "ef".repeat(32)));
  let third_id = set_id_of(&plan, &d3);
  describe(&c.r, "f00d", d3);
  let (third, _, data) = refusal(c.prepare(
    &json!({ "slot": slot, "setId": third_id, "txSet": "f00d", "withdrawalIds": ["1", "2"], "selfPayments": [] }),
  ));
  assert_eq!(third, "bound");
  assert_eq!(data, json!({ "ids": ["1", "2"] }));
}

#[test]
fn a_set_that_was_prepared_but_never_signed_is_released_when_its_slot_is_over() {
  let c = cosigner();
  c.prepare(&c.request).unwrap();
  c.r.processor.track().unwrap();
  assert_eq!(c.r.set(&c.set_id).state, SetState::Signing); // still its slot
  c.r.at(c.r.bed.clock.get() + 60_000);
  c.r.processor.track().unwrap();
  assert_eq!(c.r.set(&c.set_id).state, SetState::Failed);
  assert_eq!(c.r.bound(1), None);
}

// the same proposal may be prepared and signed again (new attempt, new nonces); a changed proposal under the same id may not
#[test]
fn the_same_proposal_may_be_prepared_and_signed_again_a_changed_proposal_under_the_same_id_may_not() {
  let c = cosigner();
  let (slot, set_id) = (c.slot, c.set_id.as_str());
  c.prepare(&c.request).unwrap();
  c.sign(&share_request(slot, set_id, commitments(&[]))).unwrap();
  // The leader repeats the rounds in its next slot.
  c.r.bed.clock.advance(180_000);
  let next = slot_led_by(&c.r, 0);
  assert_ne!(next, slot);
  assert_eq!(
    c.prepare(&with(&c.request, "slot", json!(next))).unwrap(),
    json!({ "commitment": "c0" })
  );
  let s = c.r.set(set_id);
  assert_eq!((s.state, s.slot), (SetState::Signed, next));
  assert_eq!(
    c.sign(&share_request(next, set_id, commitments(&[]))).unwrap(),
    json!({ "share": "ee" })
  );
  assert_eq!(sign_calls(&c.r), 2);
  // A failed share now does NOT release the set: a share was given for it before.
  c.r.bed.clock.advance(180_000);
  let third = slot_led_by(&c.r, 0);
  c.prepare(&with(&c.request, "slot", json!(third))).unwrap();
  c.r.bed.vault.fail("sign_transfer", Error::other("no-session"));
  assert_eq!(
    code(c.sign(&share_request(third, set_id, commitments(&[])))),
    "sign-failed"
  );
  assert_eq!(c.r.set(set_id).state, SetState::Signed);
  assert_eq!(c.r.bound(1), Some(set_id.to_string()));
  // Other bytes under the same set id.
  describe(&c.r, "c0ffee00", describe_tx(&plan(), same));
  assert_eq!(
    code(c.prepare(&with(
      &with(&c.request, "slot", json!(third)),
      "txSet",
      json!("c0ffee00")
    ))),
    "known-set"
  );
}

#[test]
fn lists_from_a_peer_are_bounded_before_the_vault_is_touched() {
  let c = cosigner();
  let ids = |n: usize| -> Value { json!((0..n).map(|i| (1_000_000 + i).to_string()).collect::<Vec<_>>()) };
  let entered = || c.r.hooks.entered.load(Ordering::SeqCst);
  let before = entered();
  assert_eq!(code(c.prepare(&with(&c.request, "withdrawalIds", ids(16)))), "too-many");
  assert_eq!(
    code(c.prepare(&with(&c.request, "withdrawalIds", json!(["1", "1"])))),
    "duplicate-id"
  );
  let selfs = usize::try_from(c.r.bed.ctx.cfg.min_unlocked_outputs).unwrap() + 1;
  assert_eq!(
    code(c.prepare(&with(&c.request, "selfPayments", ids(selfs)))),
    "too-many"
  );
  assert_eq!(
    code(c.prepare(&with(&c.request, "txSet", json!("not hex")))),
    "malformed"
  );
  let many: serde_json::Map<String, Value> = (0..4).map(|i| (format!("0x{i:0>40}"), json!("aa"))).collect();
  assert_eq!(
    code(c.sign(&share_request(c.slot, &c.set_id, Value::Object(many)))),
    "too-many"
  );
  assert_eq!(entered() - before, 0);
}

#[test]
fn a_backend_without_a_commitment_round_does_not_serve_payout_prepare() {
  let c = cosigner();
  c.r.bed.vault.s().commit_round = false;
  assert_eq!(code(c.prepare(&c.request)), "no-commit-round");
}

// ---------------------------------------------------------------------------------------------------
// leader, rounds mode
// ---------------------------------------------------------------------------------------------------

struct Leader {
  r: Rig,
  slot: i64,
  set_id: String,
}
fn half_plan(count: u64) -> SetPlan {
  SetPlan {
    withdrawals: (0..count)
      .map(|i| PlanItem {
        id: (i + 1).to_string(),
        address: xmr_address(i),
        amount: (XMR / 2).to_string(),
      })
      .collect(),
    self_payments: Vec::new(),
  }
}
fn propose_result(tx_set: &str, d: &TransferDescription) -> Result<ProposedTransfer> {
  Ok(ProposedTransfer {
    tx_set: tx_set.to_string(),
    fee: FEE,
    amounts_by_dest: d.recipients.iter().map(|x| x.amount).collect(),
    key_images: vec![input().key_image],
  })
}
fn leader(count: u64) -> Leader {
  let r = rig(0, &[]);
  let slot = slot_led_by(&r, 0);
  let items: Vec<(u64, u64, u64)> = (0..count).map(|i| (i + 1, i, XMR / 2)).collect();
  requests(&r, &items);
  r.bed.peers.set("sync/export", |_, _| Ok(json!({ "info": "ab" })));
  r.bed.peers.set("sync/import", |_, _| Ok(json!({ "outputs": 1 })));
  let plan = half_plan(count);
  let d = describe_tx(&plan, same);
  r.bed.vault.s().propose_result = propose_result("c0ffee", &d);
  let set_id = set_id_of(&plan, &d);
  describe(&r, "c0ffee", d);
  Leader { r, slot, set_id }
}
fn next_slot(r: &Rig) -> i64 {
  r.bed.clock.advance(180_000);
  slot_led_by(r, 0)
}
fn commits(r: &Rig) {
  r.bed
    .peers
    .set("payout/prepare", |_, _| Ok(json!({ "commitment": "bb" })));
}
fn shares(r: &Rig) {
  r.bed.peers.set("payout/sign", |_, _| Ok(json!({ "share": "ee" })));
}
fn first_peer(cfg: &Config) -> String {
  configured_signers(cfg)
    .into_iter()
    .find(|a| *a != test_address(0))
    .unwrap()
}

// collects THRESHOLD-1 commitments, then the shares, then lets the backend complete and broadcast
#[test]
fn collects_threshold_minus_1_commitments_then_the_shares_then_lets_the_backend_complete_and_broadcast() {
  let Leader { r, slot, set_id } = leader(2);
  let asked: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
  let first = first_peer(&r.bed.ctx.cfg);
  let state_of = {
    let (store, set_id) = (Arc::clone(&r.bed.ctx.store), set_id.clone());
    move || {
      store
        .get_set(&set_id)
        .unwrap()
        .map_or("undefined".to_string(), |s| s.state.to_string())
    }
  };
  let (log, state, want) = (Arc::clone(&asked), state_of.clone(), set_id.clone());
  r.bed.peers.set("payout/prepare", move |to, body| {
    log.lock().unwrap().push(format!("prepare {to} sees {}", state()));
    assert_eq!(
      *body,
      json!({ "slot": slot, "setId": want, "txSet": "c0ffee", "withdrawalIds": ["1", "2"], "selfPayments": [] })
    );
    Ok(json!({ "commitment": "bb" }))
  });
  let (log, state, want, peer) = (Arc::clone(&asked), state_of, set_id.clone(), first.clone());
  r.bed.peers.set("payout/sign", move |to, body| {
    log.lock().unwrap().push(format!("sign {to} sees {}", state()));
    assert_eq!(
      *body,
      json!({ "slot": slot, "setId": want, "commitments": { lc(&test_address(0)): "c0", lc(&peer): "bb" } })
    );
    Ok(json!({ "share": "ee" }))
  });
  r.processor.leader_round().unwrap();
  // One co-signer is enough for 2-of-3: the lowest address is asked, and only that one.
  assert_eq!(
    *asked.lock().unwrap(),
    vec![
      format!("prepare {first} sees signing"),
      format!("sign {first} sees signing")
    ]
  );
  assert_eq!(
    r.calls_with(|c| c.starts_with("commit:") || c.starts_with("submit") || c.starts_with("abort")),
    vec!["commit:c0ffee", "submit:2:1"]
  );
  let s = r.set(&set_id);
  assert_eq!(
    (s.role, s.state, s.complete, s.txid, s.txid_own),
    (SetRole::Leader, SetState::Signed, true, Some(hex32(0x7777)), true)
  );
  assert_eq!(r.bound(1), Some(set_id));
}

// a co-signer that refuses to prepare is skipped; with nobody left the set is released and nothing was signed
#[test]
fn a_co_signer_that_refuses_to_prepare_is_skipped_with_nobody_left_the_set_is_released() {
  let a = leader(1);
  let n = Arc::new(AtomicI64::new(0));
  let count = Arc::clone(&n);
  a.r.bed.peers.set("payout/prepare", move |_, _| {
    if count.fetch_add(1, Ordering::SeqCst) == 0 {
      return Err(Error::refusal("extra-recipient", "no"));
    }
    Ok(json!({ "commitment": "bb" }))
  });
  shares(&a.r);
  a.r.processor.leader_round().unwrap();
  assert_eq!(n.load(Ordering::SeqCst), 2);
  let s = a.r.set(&a.set_id);
  assert_eq!((s.state, s.complete), (SetState::Signed, true));

  let b = leader(1);
  b.r.bed.peers.set("payout/prepare", |_, _| {
    Err(Error::refusal_with("plan", "no", json!({ "ids": ["1"] })))
  });
  b.r.processor.leader_round().unwrap();
  assert_eq!(b.r.set(&b.set_id).state, SetState::Failed);
  assert_eq!(b.r.bound(1), None);
  assert_eq!(
    b.r.calls_with(|c| c.starts_with("abort") || c.starts_with("submit")),
    vec!["abort:c0"]
  );
  // The withdrawal a peer objected to is left out for a few slots.
  next_slot(&b.r);
  b.r.bed.vault.clear_calls();
  b.r.processor.leader_round().unwrap();
  assert!(b.r.calls_with(|c| c.starts_with("propose")).is_empty());
}

// a share that does not come back ends the attempt (own nonces destroyed) and keeps the set; the SAME proposal is signed again later
#[test]
fn a_share_that_does_not_come_back_ends_the_attempt_and_keeps_the_set_the_same_proposal_is_signed_again() {
  let Leader { r, set_id, .. } = leader(1);
  commits(&r);
  r.bed.peers.set("payout/sign", |_, _| Err(Error::other("timeout")));
  r.processor.leader_round().unwrap();
  assert_eq!(
    r.calls_with(|c| c.starts_with("abort") || c.starts_with("submit")),
    vec!["abort:c0"]
  );
  let s = r.set(&set_id);
  assert_eq!((s.state, s.complete), (SetState::Signing, false));
  assert_eq!(r.bound(1), Some(set_id.clone()));

  // Next slot of this leader: no new proposal, the recorded one again.
  let slot = next_slot(&r);
  r.bed.vault.clear_calls();
  let prepared: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
  let seen = Arc::clone(&prepared);
  r.bed.peers.set("payout/prepare", move |_, body| {
    seen.lock().unwrap().push(body.clone());
    Ok(json!({ "commitment": "bd" }))
  });
  shares(&r);
  r.processor.leader_round().unwrap();
  assert!(r.calls_with(|c| c.starts_with("propose")).is_empty());
  assert_eq!(
    *prepared.lock().unwrap(),
    vec![json!({ "slot": slot, "setId": set_id, "txSet": "c0ffee", "withdrawalIds": ["1"], "selfPayments": [] })]
  );
  assert_eq!(
    r.calls_with(|c| c.starts_with("commit:") || c.starts_with("submit")),
    vec!["commit:c0ffee", "submit:2:1"]
  );
  let s = r.set(&set_id);
  assert_eq!(
    (s.state, s.complete, s.txid),
    (SetState::Signed, true, Some(hex32(0x7777)))
  );
}

// an unfinished set whose proposal can no longer be built stays bound when a share may be out, and is released when none can be
#[test]
fn an_unfinished_set_stays_bound_when_a_share_may_be_out_and_is_released_when_none_can_be() {
  // A share was asked for: stays bound, operator review.
  let a = leader(1);
  commits(&a.r);
  a.r
    .bed
    .peers
    .set("payout/sign", |_, _| Err(Error::refusal("sign-failed", "no")));
  a.r.processor.leader_round().unwrap();
  assert_eq!(a.r.set(&a.set_id).state, SetState::Signing);
  next_slot(&a.r);
  a.r.bed.vault.s().descriptions.remove("c0ffee"); // the backend refuses: an input was spent
  a.r.processor.leader_round().unwrap();
  assert_eq!(a.r.set(&a.set_id).state, SetState::Signing);
  assert_eq!(a.r.bound(1), Some(a.set_id.clone()));
  assert!(a.r.has_error_log("operator review"));

  // The leader stopped between its record and the first request (a crash): nothing is out, the set goes.
  let b = leader(1);
  b.r.bed.vault.s().commit_result = Err(Error::other("daemon down"));
  commits(&b.r);
  b.r.processor.leader_round().unwrap();
  assert_eq!(b.r.set(&b.set_id).state, SetState::Failed);
  assert_eq!(b.r.bound(1), None);
}

#[test]
fn a_transaction_the_node_refuses_is_recorded_with_its_id_and_submitted_again_by_the_tracker() {
  let Leader { r, set_id, .. } = leader(1);
  commits(&r);
  shares(&r);
  r.bed.vault.s().submit_result = Some(Arc::new(|| {
    Err(Error::NotBroadcast {
      txid: hex32(0x8888),
      reason: "node down".to_string(),
    })
  }));
  r.processor.leader_round().unwrap();
  let s = r.set(&set_id);
  assert_eq!(
    (s.state, s.complete, s.txid, s.txid_own),
    (SetState::Signed, true, Some(hex32(0x8888)), true)
  );
  r.bed.vault.s().submit_result = Some(Arc::new(|| Ok(vec![hex32(0x8888)])));
  r.bed.vault.clear_calls();
  r.at(r.bed.clock.get() + 61_000);
  r.processor.track().unwrap();
  assert!(r.calls().contains(&"submit".to_string()));
}

// a completion with an unknown outcome keeps the set bound and lets the tracker ask the backend for what it has
#[test]
fn a_completion_with_an_unknown_outcome_keeps_the_set_bound() {
  let Leader { r, set_id, .. } = leader(1);
  commits(&r);
  shares(&r);
  r.bed.vault.s().submit_result = Some(Arc::new(|| Err(Error::other("socket hang up"))));
  r.processor.leader_round().unwrap();
  let s = r.set(&set_id);
  assert_eq!((s.state, s.complete, s.txid), (SetState::Signed, true, None));
  assert_eq!(r.bound(1), Some(set_id));
  // No second proposal for the bound withdrawal.
  next_slot(&r);
  r.bed.vault.clear_calls();
  r.processor.leader_round().unwrap();
  assert!(r.calls_with(|c| c.starts_with("propose")).is_empty());
}

// a payout that drops out of the chain again is tracked again and broadcast again from the backend; it stays bound
#[test]
fn a_payout_that_drops_out_of_the_chain_again_is_tracked_again_and_broadcast_again() {
  let Leader { r, set_id, .. } = leader(1);
  commits(&r);
  shares(&r);
  r.processor.leader_round().unwrap();
  let txid = hex32(0x7777);
  let d = describe_tx(&plan_of(&[("1", 0, XMR / 2)]), same);
  r.bed.vault.s().txs.insert(txid.clone(), tx_info(&txid, &d.extra));
  r.processor.track().unwrap();
  let s = r.set(&set_id);
  assert_eq!((s.state, s.txid), (SetState::Confirmed, Some(txid.clone())));
  // A reorganisation removes the transaction from the chain and the pool.
  r.bed.vault.s().txs.remove(&txid);
  r.processor.track().unwrap();
  assert_eq!(r.set(&set_id).state, SetState::Signed);
  assert_eq!(
    r.bed
      .evm
      .sent()
      .iter()
      .filter(|s| s.function == "markWithdrawalsPaid")
      .count(),
    0
  );
  r.bed.vault.clear_calls();
  r.at(r.bed.clock.get() + 2 * 60_000);
  r.processor.track().unwrap();
  // Broadcast again: the stored transaction, no new signing round.
  assert_eq!(
    r.calls_with(|c| c.starts_with("submit") || c.starts_with("commit") || c.starts_with("sign")),
    vec!["submit"]
  );
  assert_eq!(r.bound(1), Some(set_id));
}

#[test]
fn sync_data_goes_out_keyed_by_the_signer_it_comes_from() {
  let Leader { r, .. } = leader(1);
  let imports: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
  let seen = Arc::clone(&imports);
  r.bed.peers.set("sync/import", move |_, body| {
    seen.lock().unwrap().push(body["infos"].clone());
    Ok(json!({ "outputs": 1 }))
  });
  commits(&r);
  shares(&r);
  r.processor.leader_round().unwrap();
  assert!(r.calls().contains(&"import:2".to_string()));
  let others: Vec<String> = configured_signers(&r.bed.ctx.cfg)
    .into_iter()
    .filter(|a| *a != test_address(0))
    .map(|a| lc(&a))
    .collect();
  let (p1, p2) = (others[0].as_str(), others[1].as_str());
  let me = lc(&test_address(0));
  let imports = imports.lock().unwrap();
  assert_eq!(imports.len(), 2);
  assert!(imports.contains(&json!({ me.as_str(): "ab", p2: "ab" })));
  assert!(imports.contains(&json!({ me.as_str(): "ab", p1: "ab" })));
}

// ---------------------------------------------------------------------------------------------------
// a vault with ONE signer (threshold 1, no peers) on the oxide backend
// ---------------------------------------------------------------------------------------------------

fn config_error(extra: &[(&str, Option<&str>)]) -> String {
  load_config(&test_env(0, extra), &|_| {
    Err(std::io::Error::other("no files in unit tests"))
  })
  .unwrap_err()
  .to_string()
}
fn join<'a>(a: &[(&'a str, Option<&'a str>)], b: &[(&'a str, Option<&'a str>)]) -> Vec<(&'a str, Option<&'a str>)> {
  a.iter().chain(b.iter()).copied().collect()
}

#[test]
fn the_configuration_accepts_it_only_on_the_oxide_backend_and_only_without_peers() {
  let c = load_config(&test_env(0, &join(&OXIDE, &SINGLE)), &|_| {
    Err(std::io::Error::other("no files in unit tests"))
  })
  .unwrap();
  assert_eq!(c.vault_backend, VaultBackendName::Oxide);
  assert_eq!(
    (
      c.threshold,
      c.peers.len(),
      c.require_all_peers_clear,
      c.vault_url.as_str()
    ),
    (1, 0, true, "http://vault.test:7400")
  );
  assert_eq!(configured_signers(&c), vec![test_address(0)]);
  assert!(config_error(&join(&OXIDE, &[("THRESHOLD", Some("1"))])).contains("PEERS must be empty"));
  assert!(config_error(&SINGLE).contains("THRESHOLD")); // wallet-RPC multisig has no 1-of-1
  assert!(config_error(&join(&OXIDE, &[("PEERS", None)])).contains("PEERS is required"));
  assert!(config_error(&join(&OXIDE, &[("VAULT_API_TOKEN", Some("short"))])).contains("VAULT_API_TOKEN"));
  assert!(config_error(&join(&OXIDE, &[("VAULT_URL", None)])).contains("VAULT_URL"));
  assert!(config_error(&[("VAULT_BACKEND", Some("frost"))]).contains("VAULT_BACKEND"));
}

/// A rig with one signer, positioned in the current slot, with one withdrawal read.
fn single() -> (Rig, i64, SetPlan) {
  let r = rig(0, &SINGLE);
  {
    let mut e = r.bed.evm.s();
    e.chain.signers = vec![test_address(0)];
    e.chain.threshold = 1;
  }
  r.bed.vault.s().key_state_result = KeyState {
    started: true,
    ready: true,
    threshold: 1,
    total: 1,
  };
  refresh_chain(&r.bed);
  let slot = slot_of(r.bed.clock.get(), 60);
  r.at(slot * 60_000 + 10_000);
  requests(&r, &[(1, 0, XMR / 2)]);
  (r, slot, plan_of(&[("1", 0, XMR / 2)]))
}

// pays a withdrawal alone: no sync round with anybody, both signing rounds local, strict mode does not block
#[test]
fn pays_a_withdrawal_alone_no_sync_round_both_signing_rounds_local_strict_mode_does_not_block() {
  let (r, slot, plan) = single();
  assert!(r.bed.ctx.cfg.require_all_peers_clear);
  let d = describe_tx(&plan, same);
  r.bed.vault.s().propose_result = propose_result("c0ffee", &d);
  describe(&r, "c0ffee", d.clone());
  // No peer answers anything: there is no peer.
  r.processor.leader_round().unwrap();
  let prefixes = ["import", "propose", "commit", "submit", "abort"];
  assert_eq!(
    r.calls_with(|c| prefixes.iter().any(|p| c.starts_with(p))),
    vec!["import:0", "propose:1:0", "commit:c0ffee", "submit:1:0"]
  );
  let s = r.set(&set_id_of(&plan, &d));
  assert_eq!(
    (s.role, s.state, s.complete, s.txid),
    (SetRole::Leader, SetState::Signed, true, Some(hex32(0x7777)))
  );
  // Every slot is this signer's slot.
  assert_eq!(
    leader_of(&configured_signers(&r.bed.ctx.cfg), slot + 1).unwrap(),
    test_address(0)
  );
}

#[test]
fn a_failed_completion_leaves_the_set_for_the_next_slot_where_the_same_proposal_is_signed() {
  let (r, _, plan) = single();
  let d = describe_tx(&plan, same);
  r.bed.vault.s().propose_result = propose_result("c0ffee", &d);
  describe(&r, "c0ffee", d.clone());
  r.bed.vault.s().commit_result = Err(Error::other("vault daemon restarting"));
  r.processor.leader_round().unwrap();
  // No share was asked of anybody: the set is released and a later round proposes again.
  assert_eq!(r.set(&set_id_of(&plan, &d)).state, SetState::Failed);
  assert_eq!(r.bound(1), None);
  r.bed.vault.s().commit_result = Ok("c0".to_string());
  r.at(r.bed.clock.get() + 60_000);
  let d2 = describe_tx(&plan, |d| d.extra = format!("01{}", "cd".repeat(32)));
  r.bed.vault.s().propose_result = propose_result("beef", &d2);
  describe(&r, "beef", d2.clone());
  r.processor.leader_round().unwrap();
  let s = r.set(&set_id_of(&plan, &d2));
  assert_eq!((s.state, s.complete), (SetState::Signed, true));
}
