// SPDX-License-Identifier: GPL-3.0-or-later
//! A port of `signer/test/review/reviewFindings.test.ts`.
//! Regression tests for the findings of the independent review (REVIEW.md). Each test started as the
//! reviewer's proof of concept of a behaviour that should not be possible and now shows the fixed behaviour.

use super::testkit::*;
use super::withdrawals::{
  co_sign_as, code, describe_tx, input, refusal, requests, rig_with, slot_led_by, tx_info, Proposal, Rig, FEE,
};
use crate::config::{load_config, Config};
use crate::error::Error;
use crate::evm::eip712::{requests_hash, to_bytes32};
use crate::evm::{BridgeMessage, Evm};
use crate::store::{PlanItem, SetPlan, SetState};
use crate::u256::U256;
use crate::vault::backend::TxInfo;
use crate::withdrawals::plan::{
  fee_shares, outputs_digest, verify_transfer, VerifyInput, VerifyResult, MAX_DESTINATIONS,
};
use crate::withdrawals::processor::{sync_settings, sync_settings_value};
use crate::xmr::Network;
use serde_json::{json, Value};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};

fn leader() -> String {
  test_address(0)
}
fn config(extra: &[(&str, Option<&str>)]) -> crate::error::Result<Config> {
  load_config(&test_env(0, extra), &|_| {
    Err(std::io::Error::other("no files in unit tests"))
  })
}
fn ids(n: usize) -> Value {
  json!((0..n).map(|i| (1_000_000 + i).to_string()).collect::<Vec<_>>())
}
fn with(body: &Value, key: &str, value: Value) -> Value {
  let mut out = body.clone();
  out[key] = value;
  out
}

// ---------------------------------------------------------------------------------------------------
// S-4 (was R-1): a peer that objects to the plan round after round is an alarm
// ---------------------------------------------------------------------------------------------------

// objections are counted per peer, shown with the signing failures, and logged at error level from the threshold on
#[test]
fn objections_are_counted_per_peer_and_logged_at_error_level_from_the_threshold_on() {
  let r = rig_with(
    0,
    &[
      ("MIN_UNLOCKED_OUTPUTS", Some("1")),
      ("SIGNING_FAILURE_THRESHOLD", Some("2")),
    ],
    None,
  );
  requests(&r, &[(1, 0, 2 * XMR), (2, 1, 3 * XMR)]);
  let objector = r.bed.ctx.cfg.peers[0].address.clone();
  let honest = r.bed.ctx.cfg.peers[1].address.clone();
  let who = objector.clone();
  r.bed.peers.set("sync/export", move |to, _| {
    Ok(if to == who {
      json!({ "info": "ab", "objections": ["1", "2"] })
    } else {
      json!({ "info": "ab", "objections": [] })
    })
  });
  r.bed.peers.set("sync/import", |_, _| Ok(json!({ "outputs": 1 })));
  let alarms = || -> Vec<Value> {
    r.bed
      .logs()
      .into_iter()
      .filter(|l| l["level"] == "error" && l["msg"].as_str().unwrap_or("").contains("keeps objecting"))
      .collect()
  };
  let failures = |peer: &str| r.bed.ctx.failures().get(peer).cloned().unwrap();

  slot_led_by(&r, 0);
  r.processor.leader_round().unwrap();
  // Unchanged on purpose (no protocol change): an objected id is left out of this round.
  assert!(!r.calls().iter().any(|c| c.starts_with("propose")));
  assert_eq!(
    (
      failures(&objector).objections,
      failures(&objector).consecutive_objections
    ),
    (1, 1)
  );
  assert_eq!(failures(&honest).objections, 0);
  assert_eq!(alarms().len(), 0);

  // The ids are skipped for three slots; when they are planned again and the same peer objects again: alarm.
  r.bed.clock.advance(4 * 3 * 60_000);
  slot_led_by(&r, 0);
  r.processor.leader_round().unwrap();
  assert_eq!(
    (
      failures(&objector).objections,
      failures(&objector).consecutive_objections
    ),
    (2, 2)
  );
  let raised = alarms();
  assert_eq!(raised.len(), 1);
  assert_eq!(
    (&raised[0]["peer"], &raised[0]["rounds"]),
    (&json!(objector), &json!(2))
  );

  // A round without objection clears the streak, not the total.
  r.bed
    .peers
    .set("sync/export", |_, _| Ok(json!({ "info": "ab", "objections": [] })));
  r.bed.clock.advance(4 * 3 * 60_000);
  slot_led_by(&r, 0);
  r.processor.leader_round().unwrap();
  assert_eq!(
    (
      failures(&objector).objections,
      failures(&objector).consecutive_objections
    ),
    (2, 0)
  );
}

// ---------------------------------------------------------------------------------------------------
// S-5 (was R-2): lists from a peer are bounded before the wallet mutex is taken
// ---------------------------------------------------------------------------------------------------

// a plan longer than the batch maximum plus the self-payments is refused without touching the wallet
#[test]
fn a_plan_longer_than_the_batch_maximum_plus_the_self_payments_is_refused_without_touching_the_wallet() {
  if rounds() {
    return;
  }
  let r = rig_with(1, &[], None);
  let slot = slot_led_by(&r, 0);
  let l = leader();
  let entered = || r.hooks.entered.load(Ordering::SeqCst);
  let before = entered();
  let base = json!({ "slot": slot, "height": 100, "digest": outputs_digest(&r.bed.vault.s().outputs), "settings": sync_settings_value(&r.bed.ctx.cfg) });
  let min_outputs = usize::try_from(r.bed.ctx.cfg.min_unlocked_outputs).unwrap();
  let max = MAX_DESTINATIONS + min_outputs;
  assert_eq!(
    code(r.call("sync/export", &with(&base, "planIds", ids(20_000)), &l)),
    "too-many"
  );
  assert_eq!(
    code(r.call("sync/export", &with(&base, "planIds", ids(max + 1)), &l)),
    "too-many"
  );
  assert_eq!(
    code(r.call("sync/export", &with(&base, "planIds", json!(["7", "7"])), &l)),
    "duplicate-id"
  );
  let sign = |withdrawal_ids: Value, self_payments: Value| json!({ "slot": slot, "setId": "x", "txSet": "c0ffee", "withdrawalIds": withdrawal_ids, "selfPayments": self_payments });
  assert_eq!(
    code(r.call("payout/sign", &sign(ids(MAX_DESTINATIONS + 1), json!([])), &l)),
    "too-many"
  );
  assert_eq!(
    code(r.call("payout/sign", &sign(json!(["1"]), ids(min_outputs + 1)), &l)),
    "too-many"
  );
  assert_eq!(
    code(r.call(
      "payout/conflicts",
      &json!({ "setId": "x", "ids": ids(MAX_DESTINATIONS + 1) }),
      &l
    )),
    "too-many"
  );
  assert_eq!(
    code(r.call(
      "sigs/paid",
      &json!({ "setId": "x", "ids": ids(MAX_DESTINATIONS + 1), "txid": hex32(1), "txKey": null, "epoch": "1" }),
      &l
    )),
    "too-many"
  );
  assert_eq!(entered() - before, 0);
  // The largest plan that is allowed is still served.
  assert_eq!(
    r.call("sync/export", &with(&base, "planIds", ids(max)), &l).unwrap()["info"],
    "ab"
  );
  assert_eq!(entered() - before, 1);
}

// ---------------------------------------------------------------------------------------------------
// S-1 (was R-3, kills mutation M12): a payout counts as paid only at PAYOUT_CONFIRMATIONS depth
// ---------------------------------------------------------------------------------------------------

fn plan() -> SetPlan {
  SetPlan {
    withdrawals: vec![
      PlanItem {
        id: "1".to_string(),
        address: xmr_address(0),
        amount: (2 * XMR).to_string(),
      },
      PlanItem {
        id: "2".to_string(),
        address: xmr_address(1),
        amount: (3 * XMR).to_string(),
      },
    ],
    self_payments: Vec::new(),
  }
}
fn txid() -> String {
  hex32(0x7777)
}
fn tx_at(conf: i64) -> TxInfo {
  let d = describe_tx(&plan(), |_| {});
  TxInfo {
    in_pool: conf == 0,
    block_height: if conf == 0 { None } else { Some(99) },
    confirmations: conf,
    ..tx_info(&txid(), &d.extra)
  }
}
fn signed_rig() -> (Rig, String) {
  let r = rig_with(1, &[("PAYOUT_CONFIRMATIONS", Some("10"))], None);
  let slot = slot_led_by(&r, 0);
  requests(&r, &[(1, 0, 2 * XMR), (2, 1, 3 * XMR)]);
  r.bed.peers.set("payout/conflicts", |_, _| Ok(json!({ "bound": [] })));
  let d = describe_tx(&plan(), |_| {});
  r.bed
    .vault
    .s()
    .descriptions
    .insert("c0ffee".to_string(), vec![d.clone()]);
  let v = verify_transfer(&VerifyInput {
    descriptions: std::slice::from_ref(&d),
    plan: &plan(),
    vault_address: &vault_keys().address,
    network: Network::Mainnet,
    outputs: &[input()],
    max_fee_per_payout: 5_000_000_000,
    max_self_payments: 3,
    min_split_amount: XMR / 10,
  })
  .unwrap();
  let set_id = match v {
    VerifyResult::Ok(v) => v.set_id,
    VerifyResult::Bad { .. } => String::new(),
  };
  let p = Proposal {
    slot,
    set_id: set_id.clone(),
    tx_set: "c0ffee".to_string(),
    ids: vec!["1".to_string(), "2".to_string()],
    selfs: Vec::new(),
  };
  co_sign_as(&r, &p, 1).unwrap();
  let shares = fee_shares(FEE, 2).unwrap();
  {
    let mut v = r.bed.vault.s();
    v.tx_key_payments.insert(xmr_address(0), 2 * XMR - shares[0]);
    v.tx_key_payments.insert(xmr_address(1), 3 * XMR - shares[1]);
  }
  (r, set_id)
}
fn paid(set_id: &str) -> Value {
  json!({ "setId": set_id, "ids": ["1", "2"], "txid": txid(), "txKey": "cd".repeat(32), "epoch": "1" })
}

// WithdrawalsPaid is refused at 1 and at 9 confirmations and signed at 10; until then the set is not confirmed
#[test]
fn withdrawals_paid_is_refused_at_1_and_at_9_confirmations_and_signed_at_10() {
  let (r, set_id) = signed_rig();
  for depth in [0, 1, 9] {
    r.bed.vault.s().txs.insert(txid(), tx_at(depth));
    assert_eq!(code(r.call("sigs/paid", &paid(&set_id), &leader())), "not-confirmed");
    r.processor.track().unwrap();
    assert_eq!(r.set(&set_id).state, SetState::Signed);
  }
  assert_eq!(
    r.bed
      .evm
      .s()
      .signed_messages
      .iter()
      .filter(|m| m.primary_type() == "WithdrawalsPaid")
      .count(),
    0
  );

  r.bed.vault.s().txs.insert(txid(), tx_at(10));
  let res = r.call("sigs/paid", &paid(&set_id), &leader()).unwrap();
  let hashes: Vec<(U256, String)> = [1, 2]
    .iter()
    .map(|id| (U256::from_u64(*id), r.chain_hash(*id)))
    .collect();
  let message = BridgeMessage::WithdrawalsPaid {
    requests_hash: requests_hash(&hashes),
    xmr_txid: to_bytes32(&txid()).unwrap(),
    epoch: 1,
  };
  assert_eq!(
    r.bed.evm.recover(&message, res["signature"].as_str().unwrap()).unwrap(),
    test_address(1)
  );
  assert_eq!(r.set(&set_id).state, SetState::Confirmed);
}

// a payout that drops below the depth again is tracked again and submitted again while its inputs are unspent; it stays bound
#[test]
fn a_payout_that_drops_below_the_depth_again_is_tracked_again_and_submitted_again() {
  if rounds() {
    return;
  }
  let (r, set_id) = signed_rig();
  r.bed.vault.s().txs.insert(txid(), tx_at(10));
  r.processor.track().unwrap();
  assert_eq!(r.set(&set_id).state, SetState::Confirmed);
  // A reorganisation removes the transaction from the chain and the pool.
  r.bed.vault.s().txs.remove(&txid());
  r.processor.track().unwrap();
  assert_eq!(r.set(&set_id).state, SetState::Signed);
  assert!(r.has_error_log("no longer that deep"));
  assert_eq!(
    r.bed
      .evm
      .sent()
      .iter()
      .filter(|s| s.function == "markWithdrawalsPaid")
      .count(),
    0
  );
  r.at(r.bed.clock.get() + 2 * 60_000);
  r.processor.track().unwrap();
  assert_eq!(r.calls_with(|c| c == "submit").len(), 1);
  // The withdrawals stay bound to this set: no other set can pay them.
  assert_eq!(r.bound(1), Some(set_id.clone()));
  assert_eq!(r.bound(2), Some(set_id));
}

// configuration: the default is DEPOSIT_CONFIRMATIONS; below 10 is refused except on the local devnet
#[test]
fn configuration_the_default_is_deposit_confirmations_below_10_is_refused_except_on_the_local_devnet() {
  assert_eq!(
    config(&[("PAYOUT_CONFIRMATIONS", None), ("DEPOSIT_CONFIRMATIONS", Some("32"))])
      .unwrap()
      .payout_confirmations,
    32
  );
  assert_eq!(
    config(&[("PAYOUT_CONFIRMATIONS", Some("1"))])
      .unwrap()
      .payout_confirmations,
    1
  );
  assert_eq!(
    config(&[
      ("PAYOUT_CONFIRMATIONS", Some("10")),
      ("EVM_CHAIN_ID", Some("1")),
      ("AUTO_APPROVE_ADMIN", None)
    ])
    .unwrap()
    .payout_confirmations,
    10
  );
  assert!(matches!(
    config(&[("PAYOUT_CONFIRMATIONS", Some("9")), ("EVM_CHAIN_ID", Some("1"))]),
    Err(Error::Config(_))
  ));
  assert!(
    config(&[("PAYOUT_CONFIRMATIONS", Some("1")), ("EVM_CHAIN_ID", Some("11155111"))])
      .unwrap_err()
      .to_string()
      .contains("PAYOUT_CONFIRMATIONS")
  );
}

// ---------------------------------------------------------------------------------------------------
// S-6: automatic admin approval cannot leave the devnet
// ---------------------------------------------------------------------------------------------------

#[test]
fn auto_approve_admin_true_is_refused_at_start_unless_the_evm_chain_id_is_31337() {
  assert!(
    config(&[("AUTO_APPROVE_ADMIN", Some("true"))])
      .unwrap()
      .auto_approve_admin
  );
  let refused = config(&[
    ("AUTO_APPROVE_ADMIN", Some("true")),
    ("EVM_CHAIN_ID", Some("1")),
    ("PAYOUT_CONFIRMATIONS", Some("10")),
  ])
  .unwrap_err();
  assert!(refused
    .to_string()
    .contains("AUTO_APPROVE_ADMIN is only allowed on the local devnet"));
  assert!(
    !config(&[
      ("AUTO_APPROVE_ADMIN", Some("false")),
      ("EVM_CHAIN_ID", Some("1")),
      ("PAYOUT_CONFIRMATIONS", Some("10"))
    ])
    .unwrap()
    .auto_approve_admin
  );
}

// ---------------------------------------------------------------------------------------------------
// S-7: settings that must agree are exchanged in the info-exchange round
// ---------------------------------------------------------------------------------------------------

#[test]
fn a_signer_refuses_to_take_part_with_a_leader_whose_values_differ_and_says_which() {
  let r = rig_with(1, &[], None);
  let slot = slot_led_by(&r, 0);
  let l = leader();
  let base = json!({ "slot": slot, "height": 100, "digest": outputs_digest(&r.bed.vault.s().outputs), "planIds": [] });
  let mine = sync_settings_value(&r.bed.ctx.cfg);
  let mut theirs = mine.clone();
  theirs["maxFeePerPayout"] = json!("9000000000");
  theirs["payoutConfirmations"] = json!("3");
  let (c, message, _) = refusal(r.call("sync/export", &with(&base, "settings", theirs), &l));
  assert_eq!(c, "settings");
  assert!(message.contains("maxFeePerPayout: 5000000000 here, 9000000000 at the leader"));
  assert!(message.contains("payoutConfirmations: 1 here, 3 at the leader"));
  assert!(!message.contains("threshold"));
  assert_eq!(
    code(r.call("sync/export", &with(&base, "settings", json!({})), &l)),
    "settings"
  );
  assert!(!r.calls().contains(&"export".to_string()));
  assert_eq!(
    r.call("sync/export", &with(&base, "settings", mine), &l).unwrap(),
    json!({ "info": "ab", "objections": [] })
  );
  let mut keys: Vec<String> = sync_settings(&r.bed.ctx.cfg).into_iter().map(|(k, _)| k).collect();
  keys.sort();
  assert_eq!(
    keys,
    vec![
      "depositConfirmations",
      "depositConfirmationsLarge",
      "depositLargeAmount",
      "depositWindowBlocks",
      "evmConfirmations",
      "maxBatch",
      "maxFeePerPayout",
      "minSplitAmount",
      "minUnlockedOutputs",
      "offlineSigners",
      "payoutConfirmations",
      "slotSeconds",
      "threshold",
    ]
  );
}

#[test]
fn the_leader_sends_its_settings_and_counts_a_refusal_for_that_reason_against_the_peer() {
  let r = rig_with(0, &[("MIN_UNLOCKED_OUTPUTS", Some("1"))], None);
  slot_led_by(&r, 0);
  requests(&r, &[(1, 0, 2 * XMR)]);
  let seen: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
  let log = Arc::clone(&seen);
  r.bed.peers.set("sync/export", move |_, body| {
    log.lock().unwrap().push(body["settings"].clone());
    // As in the TypeScript test: an error that only carries the name of a refusal counts as a failure.
    Err(Error::other(
      "settings that must be equal on all signers differ: maxFeePerPayout",
    ))
  });
  r.processor.leader_round().unwrap();
  assert_eq!(seen.lock().unwrap()[0], sync_settings_value(&r.bed.ctx.cfg));
  assert!(r.bed.logs().iter().any(|l| l["detail"]
    .as_str()
    .unwrap_or("")
    .contains("settings that must be equal")));
  assert!(!r.calls().iter().any(|c| c.starts_with("propose")));
}
