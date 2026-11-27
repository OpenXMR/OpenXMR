// SPDX-License-Identifier: GPL-3.0-or-later
//! Golden vectors: the pure decision logic of this crate against what the TypeScript signer answers for
//! the same inputs, byte for byte.
//!
//! `vectors/golden-typescript.json` is written by the TypeScript code itself
//! (`signer/test/golden/export.golden.ts`; run `npx vitest run --config test/golden/vitest.config.ts` in
//! `signer/`). It holds inputs and the TypeScript results; nothing in it comes from this crate. Each test
//! here feeds one group of inputs to the Rust functions and compares everything: values, refusal codes,
//! reason texts, set ids, digests, signatures, pair keys, sealed boxes, ledger outcomes and error texts.
//!
//! Three kinds of cases are not plain "equal" checks, and each is counted and printed:
//! - skipped: the input cannot be written in the Rust types (a negative amount, a fraction as a count);
//! - a class of inputs for which the two differ by design (named where it is checked);
//! - single known differences: listed by case in the `KNOWN_*` constants below, each with the reason.
//!   A difference that is not listed fails the test, and so does a listed one that no longer differs.

use super::testkit::{hex32, output, test_addresses, xmr_address, TEST_KEYS};
use crate::api::signed::{answer_signer, sign_answer, AnswerKind, AnswerPayload, SignedAnswer, SIGNED_PREFIX};
use crate::config::{ceremony_id_of, configured_signers, load_config_from, online_signers, vault_participants, Env};
use crate::deposits::rules::{
  attest_checks, beats, confirmations_of, first_sight_checks, lane_of, route_amounts_by_block, LaneSettings, Verdict,
};
use crate::error::Result;
use crate::eth;
use crate::evm::eip712::{
  digest_of, limits_hash, recover_signer, request_hash, requests_hash, sign_message, signers_hash, try_request_hash,
  WithdrawalRequest,
};
use crate::evm::{Admin, BridgeDomain, BridgeMessage, Limits};
use crate::peer::crypto::{
  open, pair_key, public_key_of, seal_with_nonce, signing_text, verify_envelope, Direction, Envelope, Routing,
};
use crate::rt::Clock;
use crate::store::{
  ChainStatus, Decision as StoredDecision, LedgerKind, LockKind, NewPayoutSet, PlanItem, SetInput, SetPlan, SetRole,
  SetState, Store, WithdrawalRow,
};
use crate::u256::U256;
use crate::vault::backend::{Recipient, Source, TransferDescription, VaultKeys, VaultOutput};
use crate::withdrawals::leader::{accepts_leader, is_leader_now, leader_of, seconds_left_in_slot, slot_of};
use crate::withdrawals::plan::{
  address_key, belongs_to_vault, decide_withdrawal, fee_shares, is_integrated, outputs_digest, plan_self_payments,
  select_batch, verify_transfer, Decision, Payable, SelfPaymentInput, VerifyInput, VerifyResult,
};
use crate::withdrawals::processor::sync_settings;
use crate::withdrawals::reader::request_hash_of;
use crate::xmr::Network;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, OnceLock};

// --- single known differences ----------------------------------------------------------------------
// (case, what differs and why). The case name is `<list>#<index>`, with the name of the case where it has one.

/// `verify_transfer` on plans whose amounts are not what the daemon holds. In every case BOTH refuse the
/// transfer (or, for the text forms, TypeScript accepts a text the daemon never produces); what differs is
/// the refusal code, the text, or `severe`.
///
/// How far each input can be reached:
/// - Self-payments come from the slot leader. `amount_list` (processor) lets through decimal text of 1 to
///   78 digits and normalises it, so any number below 10^78 reaches `verify_transfer`. Plan amounts are
///   compared as exact integers of any size, so these cases (once listed here) agree with TypeScript.
/// - The text forms below (spaces, `0x`, signs, fractions, words) cannot be reached: the peer handlers and
///   the store give plain decimal digits only.
const KNOWN_PLAN: &[(&str, &str)] = &[
  // --- not reachable: amounts that are not plain decimal digits ---------------------------------------
  // `BigInt(text)` of JavaScript throws SyntaxError for a word, an exponent or a fraction. Rust refuses the plan.
  ("verifyTransferOddInputs#0 self-payment written as \"abc\"", "TypeScript throws SyntaxError 'Cannot convert abc to a BigInt'; Rust: self-payments"),
  ("verifyTransferOddInputs#1 withdrawal amount written as \"abc\"", "TypeScript throws SyntaxError; Rust: wrong-amount 'withdrawal 9701: amount out of range', not severe"),
  ("verifyTransferOddInputs#10 self-payment written as \"1e3\"", "TypeScript throws SyntaxError 'Cannot convert 1e3 to a BigInt'; Rust: self-payments"),
  ("verifyTransferOddInputs#11 withdrawal amount written as \"1e3\"", "TypeScript throws SyntaxError; Rust: wrong-amount 'amount out of range'"),
  ("verifyTransferOddInputs#12 self-payment written as \"1.5\"", "TypeScript throws SyntaxError 'Cannot convert 1.5 to a BigInt'; Rust: self-payments"),
  ("verifyTransferOddInputs#13 withdrawal amount written as \"1.5\"", "TypeScript throws SyntaxError; Rust: wrong-amount 'amount out of range'"),
  ("verifyTransferOddInputs#31 empty plan and a self-payment that is no number", "TypeScript throws SyntaxError (it converts the self-payments first); Rust: self-payments"),
  // `BigInt(text)` also reads '', ' 5 ', '-1', '+5' and '0x10' as numbers (0, 5, -1, 5, 16): TypeScript goes on
  // and refuses later as `fee-exceeds-amount`. Rust takes decimal digits only: wrong-amount 'amount out of range'.
  ("verifyTransferOddInputs#3 withdrawal amount written as \"-1\"", "TypeScript: fee-exceeds-amount; Rust: wrong-amount 'withdrawal 9701: amount out of range'"),
  ("verifyTransferOddInputs#5 withdrawal amount written as \"\"", "as above"),
  ("verifyTransferOddInputs#7 withdrawal amount written as \" 5 \"", "as above"),
  ("verifyTransferOddInputs#9 withdrawal amount written as \"0x10\"", "as above"),
  ("verifyTransferOddInputs#17 withdrawal amount written as \"+5\"", "as above"),
  // The right amount written with spaces around it or in hexadecimal: TypeScript reads it as the number.
  (
    "verifyTransferOddInputs#20 self-payment written as \" 1000000000000 \"",
    "TypeScript ACCEPTS the transfer (BigInt reads the text as 1000000000000); Rust: self-payments. Not reachable: amount_list normalises the text",
  ),
  ("verifyTransferOddInputs#22 self-payment written as \"0xe8d4a51000\"", "TypeScript ACCEPTS the transfer (BigInt reads hexadecimal); Rust: self-payments. Not reachable, as above"),
  (
    "verifyTransferOddInputs#21 withdrawal amount written as \" 1000000000000 \"",
    "TypeScript: wrong-amount, severe, 'a recipient gets 4999985416727, expected 999984999787'; Rust: wrong-amount, not severe, 'amount out of range'",
  ),
  ("verifyTransferOddInputs#23 withdrawal amount written as \"0xe8d4a51000\"", "as above"),
];

/// `belongs_to_vault` with a private view key no vault has (the key is checked as 32 bytes of a scalar
/// when the vault is opened and against the bridge). Asked about a subaddress:
const KNOWN_ODD_KEYS: &[(&str, &str)] = &[
  // view key zero: both fail; TypeScript with RangeError 'invalid scalar: expected 1 <= sc < curve.n', Rust with Error 'invalid scalar'.
  (
    "belongsToVaultOddKeys#2",
    "view key of zeros: other error class and text",
  ),
  // view key of 32 bytes 0xff (not below the group order): the same pair of errors.
  (
    "belongsToVaultOddKeys#5",
    "view key not below the group order: other error class and text",
  ),
  // view key given as ONE byte ('07'): TypeScript takes it as the number 7 and answers false; Rust wants 32 bytes and fails with 'invalid scalar'.
  (
    "belongsToVaultOddKeys#8",
    "view key of one byte: TypeScript answers false, Rust fails with 'invalid scalar'",
  ),
];

const KNOWN_LEADER: &[(&str, &str)] = &[];
const KNOWN_RULES: &[(&str, &str)] = &[];
const KNOWN_EIP712: &[(&str, &str)] = &[];
const KNOWN_PEER: &[(&str, &str)] = &[];
const KNOWN_SETTINGS: &[(&str, &str)] = &[];
const KNOWN_LEDGER: &[(&str, &str)] = &[];
const KNOWN_SIGNED: &[(&str, &str)] = &[];

// --- reading the file ------------------------------------------------------------------------------
fn root() -> &'static Value {
  static ROOT: OnceLock<Value> = OnceLock::new();
  ROOT.get_or_init(|| serde_json::from_str(include_str!("vectors/golden-typescript.json")).unwrap())
}
fn list(group: &str, name: &str) -> &'static Vec<Value> {
  root()[group][name]
    .as_array()
    .unwrap_or_else(|| panic!("{group}.{name} is not a list"))
}
fn text(v: &Value) -> &str {
  v.as_str().unwrap_or_else(|| panic!("not a string: {v}"))
}
fn int(v: &Value) -> i64 {
  v.as_i64().unwrap_or_else(|| panic!("not an integer: {v}"))
}
fn index(v: &Value) -> usize {
  usize::try_from(int(v)).unwrap()
}
fn flag(v: &Value) -> bool {
  v.as_bool().unwrap_or_else(|| panic!("not a boolean: {v}"))
}
/// A decimal string as `u64`; `None` when it is negative or too large.
fn opt_u64(v: &Value) -> Option<u64> {
  text(v).parse().ok()
}
fn u64_of(v: &Value) -> u64 {
  opt_u64(v).unwrap_or_else(|| panic!("not a u64: {v}"))
}
fn opt_u128(v: &Value) -> Option<u128> {
  text(v).parse().ok()
}
fn u256(v: &Value) -> U256 {
  U256::from_dec_str(text(v)).unwrap_or_else(|| panic!("not a uint256: {v}"))
}
fn strings(v: &Value) -> Vec<String> {
  v.as_array().unwrap().iter().map(|x| text(x).to_string()).collect()
}
fn decimals<T: ToString>(list: &[T]) -> Vec<String> {
  list.iter().map(ToString::to_string).collect()
}
fn network(v: &Value) -> Network {
  Network::parse(text(v)).unwrap()
}
fn key(i: &Value) -> &'static str {
  TEST_KEYS[index(i)]
}

/// `{ ok: value }` or `{ throws: { name, message } }`, as the exporter writes what a call does.
fn outcome<T>(r: Result<T>, f: impl FnOnce(T) -> Value) -> Value {
  match r {
    Ok(v) => json!({ "ok": f(v) }),
    Err(e) => json!({ "throws": { "name": e.name(), "message": e.to_string() } }),
  }
}

/// Counts what a test compared and collects what differed.
struct Tally {
  group: &'static str,
  checked: usize,
  skipped: usize,
  by_design: Vec<(&'static str, usize)>,
  diffs: Vec<(String, String)>,
}

impl Tally {
  fn new(group: &'static str) -> Tally {
    Tally {
      group,
      checked: 0,
      skipped: 0,
      by_design: Vec::new(),
      diffs: Vec::new(),
    }
  }
  /// One comparison: the TypeScript result and the Rust result of case `case`.
  fn same<T: PartialEq + std::fmt::Debug + ?Sized>(&mut self, case: &str, ts: &T, rs: &T) {
    self.checked += 1;
    if ts != rs {
      self
        .diffs
        .push((case.to_string(), format!("TypeScript: {ts:?}\n    Rust:       {rs:?}")));
    }
  }
  /// A case whose input cannot be written in the Rust types.
  fn skip(&mut self) {
    self.skipped += 1;
  }
  /// A case of a named class in which the two differ by design (the caller has asserted how).
  fn by_design(&mut self, class: &'static str) {
    match self.by_design.iter_mut().find(|(name, _)| *name == class) {
      Some((_, n)) => *n += 1,
      None => self.by_design.push((class, 1)),
    }
  }
  /// Fails unless at least `at_least` comparisons were made and the differences are exactly the `known` ones.
  fn finish(self, at_least: usize, known: &[(&str, &str)]) {
    eprintln!(
      "golden {}: {} comparisons, {} cases skipped (input not expressible in the Rust types), {} known differences{}",
      self.group,
      self.checked,
      self.skipped,
      known.len(),
      self
        .by_design
        .iter()
        .map(|(class, n)| format!(", {n} x {class}"))
        .collect::<String>(),
    );
    let unexpected: Vec<String> = self
      .diffs
      .iter()
      .filter(|(case, _)| !known.iter().any(|(k, _)| k == case))
      .map(|(case, detail)| format!("  {case}\n    {detail}"))
      .collect();
    let stale: Vec<&str> = known
      .iter()
      .map(|(k, _)| *k)
      .filter(|k| !self.diffs.iter().any(|(case, _)| case == k))
      .collect();
    assert!(
      unexpected.is_empty(),
      "golden {}: {} results differ from TypeScript:\n{}",
      self.group,
      unexpected.len(),
      unexpected.join("\n")
    );
    assert!(
      stale.is_empty(),
      "golden {}: listed as known differences, but equal now (remove them from the list): {stale:?}",
      self.group
    );
    assert!(
      self.checked >= at_least,
      "golden {}: only {} comparisons, expected at least {at_least}",
      self.group,
      self.checked
    );
  }
}

// =====================================================================================================
// 1. withdrawals/plan.rs
// =====================================================================================================
fn vault_of(v: &Value) -> VaultKeys {
  VaultKeys {
    address: text(&v["address"]).to_string(),
    spend_pub: text(&v["spendPub"]).to_string(),
    view_priv: text(&v["viewPriv"]).to_string(),
  }
}

fn full_output(v: &Value) -> VaultOutput {
  VaultOutput {
    pubkey: text(&v["pubkey"]).to_string(),
    amount: u64_of(&v["amount"]),
    txid: text(&v["txid"]).to_string(),
    major: int(&v["major"]),
    minor: int(&v["minor"]),
    block_height: int(&v["blockHeight"]),
    global_index: int(&v["globalIndex"]),
    key_image: text(&v["keyImage"]).to_string(),
    spent: flag(&v["spent"]),
    unlocked: flag(&v["unlocked"]),
    frozen: flag(&v["frozen"]),
    unlock_time: v["unlockTime"].as_str().map(|t| t.parse().unwrap()),
    transfer_type: v["transferType"].as_str().map(str::to_string),
    double_spend_seen: v["doubleSpendSeen"].as_bool(),
  }
}

/// Puts the strings of `verifyTransferStrings` back in place of their `@<index>` references.
fn deref(v: &Value, table: &[Value]) -> Value {
  match v {
    Value::String(s) => match s.strip_prefix('@') {
      Some(n) => table[n.parse::<usize>().unwrap()].clone(),
      None => v.clone(),
    },
    Value::Array(a) => Value::Array(a.iter().map(|x| deref(x, table)).collect()),
    Value::Object(o) => Value::Object(o.iter().map(|(k, x)| (k.clone(), deref(x, table))).collect()),
    _ => v.clone(),
  }
}

struct VerifyCase {
  descriptions: Vec<TransferDescription>,
  plan: SetPlan,
  vault_address: String,
  network: Network,
  outputs: Vec<VaultOutput>,
  max_fee_per_payout: u64,
  max_self_payments: i64,
  min_split_amount: u64,
}

/// The input of one `verifyTransfer` case; `None` when an amount does not fit the Rust types.
fn verify_case(input: &Value) -> Option<VerifyCase> {
  let mut descriptions = Vec::new();
  for d in input["descriptions"].as_array().unwrap() {
    let mut recipients = Vec::new();
    for r in d["recipients"].as_array().unwrap() {
      recipients.push(Recipient {
        address: text(&r[0]).to_string(),
        amount: opt_u64(&r[1])?,
      });
    }
    let mut sources = Vec::new();
    for s in d["sources"].as_array().unwrap() {
      sources.push(Source {
        pubkey: text(&s[0]).to_string(),
        amount: opt_u64(&s[1])?,
        global_index: int(&s[2]),
      });
    }
    descriptions.push(TransferDescription {
      amount_in: opt_u64(&d["amountIn"])?,
      amount_out: opt_u64(&d["amountOut"])?,
      change_address: text(&d["changeAddress"]).to_string(),
      change_amount: opt_u64(&d["changeAmount"])?,
      dummy_outputs: int(&d["dummyOutputs"]),
      extra: text(&d["extra"]).to_string(),
      fee: opt_u64(&d["fee"])?,
      payment_id: text(&d["paymentId"]).to_string(),
      recipients,
      ring_size: int(&d["ringSize"]),
      sources,
      unlock_time: opt_u64(&d["unlockTime"])?,
    });
  }
  let withdrawals = input["plan"]["withdrawals"]
    .as_array()
    .unwrap()
    .iter()
    .map(|w| PlanItem {
      id: text(&w[0]).to_string(),
      address: text(&w[1]).to_string(),
      amount: text(&w[2]).to_string(),
    })
    .collect();
  let mut outputs = Vec::new();
  for o in input["outputs"].as_array().unwrap() {
    let amount = opt_u64(&o[1])?;
    outputs.push(output(0, |x| {
      x.pubkey = text(&o[0]).to_string();
      x.amount = amount;
      x.key_image = text(&o[2]).to_string();
      x.spent = flag(&o[3]);
      x.unlocked = flag(&o[4]);
      x.frozen = flag(&o[5]);
    }));
  }
  Some(VerifyCase {
    descriptions,
    plan: SetPlan {
      withdrawals,
      self_payments: strings(&input["plan"]["selfPayments"]),
    },
    vault_address: text(&input["vaultAddress"]).to_string(),
    network: network(&input["network"]),
    outputs,
    max_fee_per_payout: opt_u64(&input["maxFeePerPayout"])?,
    max_self_payments: int(&input["maxSelfPayments"]),
    min_split_amount: opt_u64(&input["minSplitAmount"])?,
  })
}

fn run_verify(c: &VerifyCase) -> Result<VerifyResult> {
  verify_transfer(&VerifyInput {
    descriptions: &c.descriptions,
    plan: &c.plan,
    vault_address: &c.vault_address,
    network: c.network,
    outputs: &c.outputs,
    max_fee_per_payout: c.max_fee_per_payout,
    max_self_payments: c.max_self_payments,
    min_split_amount: c.min_split_amount,
  })
}

/// The result as the TypeScript object.
fn verify_json(r: VerifyResult) -> Value {
  match r {
    VerifyResult::Ok(v) => json!({
      "ok": true, "setId": v.set_id, "inputs": v.inputs.iter().map(|x| json!({ "pubkey": x.pubkey, "keyImage": x.key_image })).collect::<Vec<Value>>(),
      "fee": v.fee.to_string(), "extra": v.extra, "shares": decimals(&v.shares), "leftVault": v.left_vault.to_string(),
    }),
    VerifyResult::Bad { code, reason, severe } => {
      json!({ "ok": false, "code": code, "reason": reason, "severe": severe })
    }
  }
}

#[test]
fn golden_plan_small_functions() {
  let mut t = Tally::new("plan (feeShares, addressKey, isIntegrated, belongsToVault, decideWithdrawal, selectBatch, planSelfPayments, outputsDigest)");
  let vaults: Vec<VaultKeys> = list("plan", "vaults").iter().map(vault_of).collect();

  for (i, c) in list("plan", "feeShares").iter().enumerate() {
    // A fee below zero or above 2^64 - 1, a count below zero or with a fraction: not a `u64` / `usize`.
    let (Some(fee), Some(n)) = (
      opt_u64(&c["fee"]),
      c["n"].as_i64().and_then(|n| usize::try_from(n).ok()),
    ) else {
      t.skip();
      continue;
    };
    t.same(
      &format!("feeShares#{i}"),
      &c["result"],
      &outcome(fee_shares(fee, n), |shares| json!(decimals(&shares))),
    );
  }
  assert!(t.checked >= 100);

  for (i, c) in list("plan", "addressKey").iter().enumerate() {
    t.same(
      &format!("addressKey#{i}"),
      &c["result"],
      &outcome(address_key(text(&c["address"]), c["override"].as_str()), Value::from),
    );
  }
  for (i, c) in list("plan", "isIntegrated").iter().enumerate() {
    t.same(
      &format!("isIntegrated#{i}"),
      &c["result"],
      &outcome(is_integrated(text(&c["address"])), Value::from),
    );
  }
  for (i, c) in list("plan", "belongsToVault").iter().enumerate() {
    t.same(
      &format!("belongsToVault#{i}"),
      &c["result"],
      &outcome(
        belongs_to_vault(text(&c["address"]), &vaults[index(&c["vault"])]),
        Value::from,
      ),
    );
  }
  for (i, c) in list("plan", "decideWithdrawal").iter().enumerate() {
    let got = decide_withdrawal(
      text(&c["address"]),
      network(&c["network"]),
      &vaults[index(&c["vault"])],
      &u256(&c["amount"]),
      u64_of(&c["maxFeePerPayout"]),
    );
    let as_json = |d: Decision| match d {
      Decision::Pay => json!({ "decision": "pay" }),
      Decision::Refund { reason } => json!({ "decision": "refund", "reason": reason }),
    };
    t.same(&format!("decideWithdrawal#{i}"), &c["result"], &outcome(got, as_json));
  }

  // selectBatch: a candidate is [id, index of its address, amount].
  let pool = strings(&root()["plan"]["selectBatchAddresses"]);
  for (i, c) in list("plan", "selectBatch").iter().enumerate() {
    let candidates: Vec<Payable> = c["candidates"]
      .as_array()
      .unwrap()
      .iter()
      .map(|p| Payable {
        id: u256(&p[0]),
        address: pool[index(&p[1])].clone(),
        amount: u256(&p[2]),
      })
      .collect();
    let got = select_batch(&candidates, index(&c["maxCount"]));
    let as_json = |batch: Vec<Payable>| {
      Value::from(
        batch
          .iter()
          .map(|p| {
            json!([
              p.id.to_string(),
              pool.iter().position(|a| *a == p.address).unwrap(),
              p.amount.to_string()
            ])
          })
          .collect::<Vec<Value>>(),
      )
    };
    t.same(&format!("selectBatch#{i}"), &c["result"], &outcome(got, as_json));
  }

  // planSelfPayments: [spendableOutputs, unlockedBalance, payoutTotal, minOutputs, minSplitAmount, freeSlots, how many, each].
  for (i, c) in list("plan", "planSelfPayments").iter().enumerate() {
    let got = plan_self_payments(&SelfPaymentInput {
      spendable_outputs: int(&c[0]),
      unlocked_balance: u64_of(&c[1]),
      payout_total: u256(&c[2]),
      min_outputs: int(&c[3]),
      min_split_amount: u64_of(&c[4]),
      free_slots: int(&c[5]),
    });
    assert!(
      got.iter().all(|x| Some(x) == got.first()),
      "planSelfPayments#{i}: amounts differ"
    );
    t.same(
      &format!("planSelfPayments#{i}"),
      &(index(&c[6]), text(&c[7]).to_string()),
      &(got.len(), got.first().copied().unwrap_or(0).to_string()),
    );
  }

  for (i, c) in list("plan", "outputsDigest").iter().enumerate() {
    let outputs: Vec<VaultOutput> = c["outputs"].as_array().unwrap().iter().map(full_output).collect();
    t.same(
      &format!("outputsDigest#{i}"),
      text(&c["result"]),
      outputs_digest(&outputs).as_str(),
    );
  }
  t.finish(1000, &[]);
}

#[test]
fn golden_plan_belongs_to_vault_with_keys_no_vault_has() {
  let mut t = Tally::new("plan (belongsToVault with odd vault keys)");
  for (i, c) in list("plan", "belongsToVaultOddKeys").iter().enumerate() {
    t.same(
      &format!("belongsToVaultOddKeys#{i}"),
      &c["result"],
      &outcome(
        belongs_to_vault(text(&c["address"]), &vault_of(&c["vault"])),
        Value::from,
      ),
    );
  }
  t.finish(12, KNOWN_ODD_KEYS);
}

#[test]
fn golden_plan_verify_transfer() {
  let mut t = Tally::new("plan (verifyTransfer)");
  let table = list("plan", "verifyTransferStrings");
  let mut accepted = 0;
  let mut codes: Vec<String> = Vec::new();
  for (i, raw) in list("plan", "verifyTransfer").iter().enumerate() {
    let c = deref(raw, table);
    let Some(input) = verify_case(&c["input"]) else {
      t.skip();
      continue;
    };
    let got = verify_json(run_verify(&input).unwrap_or_else(|e| panic!("verifyTransfer#{i} {}: {e}", c["name"])));
    if got["ok"] == json!(true) {
      accepted += 1;
    } else if !codes.contains(&text(&got["code"]).to_string()) {
      codes.push(text(&got["code"]).to_string());
    }
    t.same(&format!("verifyTransfer#{i} {}", text(&c["name"])), &c["result"], &got);
  }
  // Every refusal code of the function is in the vectors, and many accepted transfers.
  for code in [
    "empty-plan",
    "too-many",
    "duplicate-id",
    "self-payments",
    "bad-address",
    "address-twice",
    "integrated-not-alone",
    "tx-count",
    "unlock-time",
    "shape",
    "fee-mismatch",
    "fee-too-high",
    "fee-exceeds-amount",
    "payment-id",
    "bad-recipient",
    "extra-recipient",
    "wrong-amount",
    "missing-recipient",
    "change-not-to-vault",
    "sum-mismatch",
    "unknown-input",
    "input-twice",
    "input-sum",
  ] {
    assert!(codes.iter().any(|c| c == code), "no case with the code {code}");
  }
  assert_eq!(codes.len(), 23);
  assert!(accepted >= 100, "{accepted} accepted cases");
  t.finish(300, &[]);
}

#[test]
fn golden_plan_verify_transfer_inputs_the_daemon_never_makes() {
  let mut t = Tally::new("plan (verifyTransfer, odd inputs)");
  let table = list("plan", "verifyTransferStrings");
  for (i, raw) in list("plan", "verifyTransferOddInputs").iter().enumerate() {
    let c = deref(raw, table);
    let Some(input) = verify_case(&c["input"]) else {
      t.skip();
      continue;
    };
    t.same(
      &format!("verifyTransferOddInputs#{i} {}", text(&c["name"])),
      &c["result"],
      &outcome(run_verify(&input), verify_json),
    );
  }
  t.finish(30, KNOWN_PLAN);
}

// =====================================================================================================
// 2. withdrawals/leader.rs
// =====================================================================================================
#[test]
fn golden_leader() {
  let mut t = Tally::new("leader");
  let sets: Vec<Vec<String>> = list("leader", "sets").iter().map(strings).collect();
  let senders = strings(&root()["leader"]["senders"]);

  for (i, c) in list("leader", "slotOf").iter().enumerate() {
    t.same(&format!("slotOf#{i}"), &int(&c[2]), &slot_of(int(&c[0]), int(&c[1])));
  }
  // The answer is a fraction: compared by the bits of the double.
  for (i, c) in list("leader", "secondsLeftInSlot").iter().enumerate() {
    let got = seconds_left_in_slot(int(&c[0]), int(&c[1]));
    t.same(
      &format!("secondsLeftInSlot#{i}"),
      text(&c[3]),
      format!("{:016x}", got.to_bits()).as_str(),
    );
    assert_eq!(
      c[2].as_f64().unwrap().to_bits(),
      u64::from_str_radix(text(&c[3]), 16).unwrap(),
      "secondsLeftInSlot#{i}: the file disagrees with itself"
    );
  }
  for (i, c) in list("leader", "leaderOf").iter().enumerate() {
    t.same(
      &format!("leaderOf#{i}"),
      &c[2],
      &outcome(leader_of(&sets[index(&c[0])], int(&c[1])), Value::from),
    );
  }
  for (i, c) in list("leader", "isLeaderNow").iter().enumerate() {
    t.same(
      &format!("isLeaderNow#{i}"),
      &c[4],
      &outcome(
        is_leader_now(&sets[index(&c[0])], text(&c[1]), int(&c[2]), int(&c[3])),
        Value::from,
      ),
    );
  }
  // [set, sender, slot, now, slot seconds, skew seconds, answer]
  for (i, c) in list("leader", "acceptsLeader").iter().enumerate() {
    // A slot with a fraction is not an `i64`.
    let Some(slot) = c[2].as_i64() else {
      t.skip();
      continue;
    };
    let set = &sets[index(&c[0])];
    let got = accepts_leader(set, &senders[index(&c[1])], slot, int(&c[3]), int(&c[4]), int(&c[5]));
    match &c[6] {
      // With an EMPTY signer set, TypeScript throws "empty signer set" for a slot inside the accepted range;
      // `accepts_leader` returns a plain `bool` and says false. Both refuse the sender. The set is never
      // empty in the daemon (the configuration holds at least this signer).
      Value::String(message) => {
        assert_eq!(message, "empty signer set", "acceptsLeader#{i}");
        assert!(set.is_empty() && !got, "acceptsLeader#{i}");
        t.by_design("acceptsLeader with an empty signer set: TypeScript throws, Rust answers false");
      }
      answer => t.same(&format!("acceptsLeader#{i}"), &flag(answer), &got),
    }
  }
  t.finish(1500, KNOWN_LEADER);
}

// =====================================================================================================
// 3. deposits/rules.rs
// =====================================================================================================
fn verdict_json(v: Verdict) -> Value {
  match v {
    Verdict::Ok => json!({ "ok": true }),
    Verdict::Rejected(reason) => json!({ "ok": false, "reason": reason }),
    Verdict::Retry(reason) => json!({ "ok": "retry", "reason": reason }),
  }
}

#[test]
fn golden_rules() {
  let mut t = Tally::new("rules");
  // [major, minor, amount, frozen, unlockTime, transferType, doubleSpendSeen, verdict]
  for (i, c) in list("rules", "firstSightChecks").iter().enumerate() {
    let o = output(1, |o| {
      o.major = int(&c[0]);
      o.minor = int(&c[1]);
      o.amount = u64_of(&c[2]);
      o.frozen = flag(&c[3]);
      o.unlock_time = c[4].as_str().map(|x| x.parse().unwrap());
      o.transfer_type = c[5].as_str().map(str::to_string);
      o.double_spend_seen = c[6].as_bool();
    });
    t.same(
      &format!("firstSightChecks#{i}"),
      &c[7],
      &verdict_json(first_sight_checks(&o)),
    );
  }
  // [amount, minDeposit, blockHeight, route first seen or null, verdict]
  for (i, c) in list("rules", "attestChecks").iter().enumerate() {
    t.same(
      &format!("attestChecks#{i}"),
      &c[4],
      &verdict_json(attest_checks(u64_of(&c[0]), &u256(&c[1]), int(&c[2]), c[3].as_i64())),
    );
  }
  for (i, c) in list("rules", "beats").iter().enumerate() {
    t.same(
      &format!("beats#{i}"),
      &flag(&c[2]),
      &beats((int(&c[0][0]), int(&c[0][1])), (int(&c[1][0]), int(&c[1][1]))),
    );
  }
  for (i, c) in list("rules", "confirmationsOf").iter().enumerate() {
    t.same(
      &format!("confirmationsOf#{i}"),
      &int(&c[2]),
      &confirmations_of(int(&c[0]), int(&c[1])),
    );
  }
  for (i, c) in list("rules", "lanes").iter().enumerate() {
    // [major, minor, amount, blockHeight]
    let outputs: Vec<VaultOutput> = c["outputs"]
      .as_array()
      .unwrap()
      .iter()
      .map(|row| {
        output(1, |o| {
          o.major = int(&row[0]);
          o.minor = int(&row[1]);
          o.amount = u64_of(&row[2]);
          o.block_height = int(&row[3]);
        })
      })
      .collect();
    let by_block = route_amounts_by_block(&outputs);
    let mut sorted: Vec<(i64, u128)> = by_block.iter().map(|(h, a)| (*h, *a)).collect();
    sorted.sort_unstable();
    let as_json = Value::from(
      sorted
        .iter()
        .map(|(h, a)| json!([h, a.to_string()]))
        .collect::<Vec<Value>>(),
    );
    t.same(&format!("routeAmountsByBlock#{i}"), &c["byBlock"], &as_json);
    let s = &c["settings"];
    let settings = LaneSettings {
      fast_confirmations: int(&s["fastConfirmations"]),
      slow_confirmations: int(&s["slowConfirmations"]),
      large_amount: u64_of(&s["largeAmount"]),
      window_blocks: int(&s["windowBlocks"]),
    };
    // [blockHeight, lane, required, windowAmount]
    for (k, want) in c["lanes"].as_array().unwrap().iter().enumerate() {
      let v = lane_of(int(&want[0]), &by_block, &settings);
      t.same(
        &format!("laneOf#{i}.{k}"),
        want,
        &json!([int(&want[0]), v.lane.as_str(), v.required, v.window_amount.to_string()]),
      );
    }
  }
  t.finish(900, KNOWN_RULES);
}

// =====================================================================================================
// 4. evm/eip712.rs
// =====================================================================================================
fn admin_of(m: &Value) -> Admin {
  Admin {
    nonce: u256(&m["nonce"]),
    deadline: u64_of(&m["deadline"]),
    epoch: u64_of(&m["epoch"]),
  }
}
fn hex_of(v: &Value) -> String {
  text(v).to_string()
}
fn small<T: TryFrom<i64>>(v: &Value) -> T {
  T::try_from(int(v)).unwrap_or_else(|_| panic!("out of range: {v}"))
}

fn message_of(primary_type: &str, m: &Value) -> BridgeMessage {
  match primary_type {
    "Mint" => BridgeMessage::Mint {
      out_pub_key: hex_of(&m["outPubKey"]),
      txid: hex_of(&m["txid"]),
      route_index: small(&m["routeIndex"]),
      recipient: hex_of(&m["recipient"]),
      amount: u256(&m["amount"]),
      attempt: small(&m["attempt"]),
      epoch: u64_of(&m["epoch"]),
    },
    "WithdrawalsPaid" => BridgeMessage::WithdrawalsPaid {
      requests_hash: hex_of(&m["requestsHash"]),
      xmr_txid: hex_of(&m["xmrTxid"]),
      epoch: u64_of(&m["epoch"]),
    },
    "Refund" => BridgeMessage::Refund {
      id: u256(&m["id"]),
      request_hash: hex_of(&m["requestHash"]),
      epoch: u64_of(&m["epoch"]),
    },
    "RotateSigners" => BridgeMessage::RotateSigners {
      signers_hash: hex_of(&m["signersHash"]),
      threshold: small(&m["threshold"]),
      admin: admin_of(m),
    },
    "RecoveryRotation" => BridgeMessage::RecoveryRotation {
      signers_hash: hex_of(&m["signersHash"]),
      threshold: small(&m["threshold"]),
      admin: admin_of(m),
    },
    "SetVaultKeys" => BridgeMessage::SetVaultKeys {
      spend_pub: hex_of(&m["spendPub"]),
      view_priv: hex_of(&m["viewPriv"]),
      admin: admin_of(m),
    },
    "SetLimits" => BridgeMessage::SetLimits {
      limits_hash: hex_of(&m["limitsHash"]),
      admin: admin_of(m),
    },
    "Unpause" => BridgeMessage::Unpause {
      pause_count: u64_of(&m["pauseCount"]),
      admin: admin_of(m),
    },
    "CancelRecovery" => BridgeMessage::CancelRecovery {
      id: u256(&m["id"]),
      admin: admin_of(m),
    },
    other => panic!("unknown message kind {other}"),
  }
}

#[test]
fn golden_eip712() {
  let mut t = Tally::new("eip712");
  let addresses = test_addresses();
  let domains: Vec<BridgeDomain> = list("eip712", "domains")
    .iter()
    .map(|d| BridgeDomain {
      chain_id: u64::try_from(int(&d["chainId"])).unwrap(),
      verifying_contract: hex_of(&d["verifyingContract"]),
    })
    .collect();
  assert_eq!(domains.len(), 2);

  let mut kinds: Vec<&str> = Vec::new();
  for (i, c) in list("eip712", "messages").iter().enumerate() {
    let primary_type = text(&c["primaryType"]);
    if !kinds.contains(&primary_type) {
      kinds.push(primary_type);
    }
    let d = &domains[index(&c["domain"])];
    let m = message_of(primary_type, &c["message"]);
    assert_eq!(m.primary_type(), primary_type);
    let case = format!("messages#{i} {primary_type}");
    t.same(&format!("{case} digest"), text(&c["digest"]), digest_of(d, &m).as_str());
    let signatures = c["signatures"].as_array().unwrap();
    assert_eq!(signatures.len(), 3);
    for (k, signature) in signatures.iter().enumerate() {
      // Signing here gives the bytes TypeScript made, and the TypeScript signature recovers to its signer.
      t.same(
        &format!("{case} signature by key {k}"),
        &outcome(Ok(hex_of(signature)), Value::from),
        &outcome(sign_message(TEST_KEYS[k], d, &m), Value::from),
      );
      t.same(
        &format!("{case} signer of signature {k}"),
        &outcome(Ok(addresses[k].clone()), Value::from),
        &outcome(recover_signer(d, &m, text(signature)), Value::from),
      );
    }
    // A signature made for the other domain recovers to some other address: the same one as in TypeScript.
    assert!(!addresses.iter().any(|a| a == text(&c["foreignRecovers"])), "{case}");
    t.same(
      &format!("{case} signer of the signature for the other domain"),
      &outcome(Ok(hex_of(&c["foreignRecovers"])), Value::from),
      &outcome(recover_signer(d, &m, text(&c["foreignSignature"])), Value::from),
    );
  }
  assert_eq!(kinds.len(), 9, "all nine message kinds");

  for (i, c) in list("eip712", "requestHash").iter().enumerate() {
    let r = WithdrawalRequest {
      requester: hex_of(&c["requester"]),
      amount: u256(&c["amount"]),
      xmr_address: hex_of(&c["xmrAddress"]),
      requested_at: u64_of(&c["requestedAt"]),
    };
    t.same(
      &format!("requestHash#{i}"),
      text(&c["result"]),
      request_hash(&r).as_str(),
    );
    assert_eq!(try_request_hash(&r).unwrap(), request_hash(&r));
  }
  for (i, c) in list("eip712", "requestsHash").iter().enumerate() {
    let items: Vec<(U256, String)> = c["items"]
      .as_array()
      .unwrap()
      .iter()
      .map(|x| (u256(&x["id"]), hex_of(&x["requestHash"])))
      .collect();
    t.same(
      &format!("requestsHash#{i}"),
      text(&c["result"]),
      requests_hash(&items).as_str(),
    );
  }
  for (i, c) in list("eip712", "signersHash").iter().enumerate() {
    t.same(
      &format!("signersHash#{i}"),
      text(&c["result"]),
      signers_hash(&strings(&c["signers"])).as_str(),
    );
  }
  for (i, c) in list("eip712", "limitsHash").iter().enumerate() {
    let l = &c["limits"];
    let limits = Limits {
      supply_cap: u256(&l["supplyCap"]),
      mint_window_cap: u256(&l["mintWindowCap"]),
      mint_window: u64_of(&l["mintWindow"]),
      instant_mint_max: u256(&l["instantMintMax"]),
      large_mint_delay: u64_of(&l["largeMintDelay"]),
      min_deposit: u256(&l["minDeposit"]),
      min_withdrawal: u256(&l["minWithdrawal"]),
    };
    t.same(
      &format!("limitsHash#{i}"),
      text(&c["result"]),
      limits_hash(&limits).as_str(),
    );
  }
  t.finish(72 * 8 + 40, KNOWN_EIP712);
}

// =====================================================================================================
// 5. peer/crypto.rs
// =====================================================================================================
fn routing_of(v: &Value) -> Routing {
  Routing {
    from: hex_of(&v["from"]),
    to: hex_of(&v["to"]),
    ts: int(&v["ts"]),
    nonce: hex_of(&v["nonce"]),
  }
}
fn direction_of(v: &Value) -> Direction {
  match text(v) {
    "req" => Direction::Req,
    "res" => Direction::Res,
    other => panic!("unknown direction {other}"),
  }
}
/// The 24-byte nonce a box starts with.
fn nonce_of(sealed: &str) -> [u8; 24] {
  <[u8; 24]>::try_from(hex::decode(&sealed[..48]).unwrap().as_slice()).unwrap()
}
fn envelope_of(v: &Value) -> Envelope {
  Envelope {
    from: hex_of(&v["from"]),
    to: hex_of(&v["to"]),
    ts: int(&v["ts"]),
    nonce: hex_of(&v["nonce"]),
    r#box: hex_of(&v["box"]),
    sig: hex_of(&v["sig"]),
  }
}
/// `null` or the public key, as `verifyEnvelope` answers.
fn verified_json(v: Option<String>) -> Value {
  v.map_or(Value::Null, Value::from)
}

#[test]
fn golden_peer() {
  let mut t = Tally::new("peer");
  let public_keys = strings(&root()["peer"]["publicKeys"]);
  assert_eq!(public_keys.len(), 4);
  for (i, want) in public_keys.iter().enumerate() {
    t.same(&format!("publicKeys#{i}"), want, &public_key_of(TEST_KEYS[i]).unwrap());
  }
  let pair = |me: &Value, peer: &Value| pair_key(key(me), &public_keys[index(peer)]).unwrap();

  let pairs = list("peer", "pairKeys");
  assert_eq!(pairs.len(), 12, "all pairs of the four keys");
  for (i, c) in pairs.iter().enumerate() {
    t.same(
      &format!("pairKeys#{i}"),
      text(&c["result"]),
      hex::encode(pair(&c["key"], &c["peer"])).as_str(),
    );
  }

  // Boxes: sealing with the nonce TypeScript used gives its bytes, and the receiver opens the TypeScript box.
  let boxes = list("peer", "boxes");
  let mut directions = (0, 0);
  for (i, c) in boxes.iter().enumerate() {
    let (routing, direction, path, sealed) = (
      routing_of(&c["routing"]),
      direction_of(&c["direction"]),
      text(&c["path"]),
      text(&c["box"]),
    );
    match direction {
      Direction::Req => directions.0 += 1,
      Direction::Res => directions.1 += 1,
    }
    assert_eq!(&sealed[..48], text(&c["nonce"]));
    let mine = pair(&c["key"], &c["peer"]);
    let theirs = pair(&c["peer"], &c["key"]);
    t.same(&format!("boxes#{i} pair key of both sides"), &mine, &theirs);
    t.same(
      &format!("boxes#{i} seal"),
      sealed,
      seal_with_nonce(
        &mine,
        direction,
        path,
        &routing,
        text(&c["plaintext"]),
        &nonce_of(sealed),
      )
      .unwrap()
      .as_str(),
    );
    t.same(
      &format!("boxes#{i} open"),
      &c["opened"],
      &outcome(open(&theirs, direction, path, &routing, sealed), Value::from),
    );
  }
  assert!(directions.0 >= 10 && directions.1 >= 10, "boxes for both directions");
  // What is opened differs from box `of` in the fields given.
  for (i, c) in list("peer", "openErrors").iter().enumerate() {
    let b = &boxes[index(&c["of"])];
    let over = |field: &str| if c[field].is_null() { &b[field] } else { &c[field] };
    // The receiver's key of the pair, or (`peer` given) the key the sender shares with somebody else.
    let k = if c["peer"].is_null() {
      pair(&b["peer"], &b["key"])
    } else {
      pair(&b["key"], &c["peer"])
    };
    let got = open(
      &k,
      direction_of(over("direction")),
      text(over("path")),
      &routing_of(over("routing")),
      text(over("box")),
    );
    t.same(
      &format!("openErrors#{i} {}", text(&c["what"])),
      &c["result"],
      &outcome(got, Value::from),
    );
  }

  for (i, c) in list("peer", "signingText").iter().enumerate() {
    t.same(
      &format!("signingText#{i}"),
      text(&c["result"]),
      signing_text(text(&c["path"]), &routing_of(c), text(&c["box"])).as_str(),
    );
  }

  // Whole envelopes, made by `makeEnvelope` of TypeScript with a fixed nonce and time.
  let envelopes = list("peer", "envelopes");
  assert_eq!(envelopes.len(), 12);
  for (i, c) in envelopes.iter().enumerate() {
    let case = format!("envelopes#{i}");
    let (path, plaintext) = (text(&c["path"]), text(&c["plaintext"]));
    let e = Envelope::from_value(&c["envelope"]).unwrap_or_else(|| panic!("{case}: not an envelope"));
    t.same(&format!("{case} read and written again"), &c["envelope"], &e.to_value());
    assert_eq!(e.ts, int(&c["now"]));
    let k = pair(&c["key"], &c["peer"]);
    t.same(
      &format!("{case} pair key"),
      text(&c["pairKey"]),
      hex::encode(k).as_str(),
    );
    // Made here with the same nonces: the same box and the same signature.
    let sealed = seal_with_nonce(&k, Direction::Req, path, &e.routing(), plaintext, &nonce_of(&e.r#box)).unwrap();
    t.same(&format!("{case} box"), e.r#box.as_str(), sealed.as_str());
    t.same(
      &format!("{case} signature"),
      e.sig.as_str(),
      eth::sign_message(key(&c["key"]), &signing_text(path, &e.routing(), &sealed))
        .unwrap()
        .as_str(),
    );
    // Received here: the signature is by the sender, and the receiver opens the body.
    t.same(
      &format!("{case} verified"),
      &c["verified"],
      &verified_json(verify_envelope(path, &e)),
    );
    assert_eq!(text(&c["verified"]), public_keys[index(&c["key"])]);
    let theirs = pair_key(key(&c["peer"]), text(&c["verified"])).unwrap();
    t.same(
      &format!("{case} opened"),
      &c["opened"],
      &outcome(open(&theirs, Direction::Req, path, &e.routing(), &e.r#box), Value::from),
    );
    // The answer of the receiver: opened by the sender, and sealed here to the same bytes.
    let answer = text(&c["answer"]);
    t.same(
      &format!("{case} answer opened"),
      text(&c["answerText"]),
      open(&k, Direction::Res, path, &e.routing(), answer).unwrap().as_str(),
    );
    t.same(
      &format!("{case} answer sealed"),
      answer,
      seal_with_nonce(
        &theirs,
        Direction::Res,
        path,
        &e.routing(),
        text(&c["answerText"]),
        &nonce_of(answer),
      )
      .unwrap()
      .as_str(),
    );
    t.same(
      &format!("{case} under another path"),
      &c["otherPath"],
      &verified_json(verify_envelope(&format!("{path}/x"), &e)),
    );
    // The envelope with one field changed.
    for v in c["variants"].as_array().unwrap() {
      let mut changed = c["envelope"].clone();
      for field in ["from", "to", "ts", "nonce", "box", "sig"] {
        if !v[field].is_null() {
          changed[field] = v[field].clone();
        }
      }
      t.same(
        &format!("{case} {}", text(&v["what"])),
        &v["verified"],
        &verified_json(verify_envelope(path, &envelope_of(&changed))),
      );
    }
  }
  t.finish(400, KNOWN_PEER);
}

// =====================================================================================================
// 6. settings every signer must share, the signer set, request hashes
// =====================================================================================================
#[test]
fn golden_settings_signer_set_and_request_hashes() {
  let mut t = Tally::new("settings");
  let configs = list("settings", "configs");
  let mut with_offline = 0;
  for c in configs {
    let name = text(&c["name"]);
    let env: Env = c["env"]
      .as_object()
      .unwrap()
      .iter()
      .map(|(k, v)| (k.clone(), text(v).to_string()))
      .collect();
    let cfg = load_config_from(&env).unwrap_or_else(|e| panic!("{name}: {e}"));
    if !cfg.offline_signers.is_empty() {
      with_offline += 1;
    }
    let settings = Value::from(
      sync_settings(&cfg)
        .into_iter()
        .map(|(k, v)| json!([k, v]))
        .collect::<Vec<Value>>(),
    );
    t.same(&format!("syncSettings of {name}"), &c["syncSettings"], &settings);
    t.same(
      &format!("ceremonyIdOf of {name}"),
      text(&c["ceremonyId"]),
      ceremony_id_of(&cfg).as_str(),
    );
    t.same(
      &format!("vaultParticipants of {name}"),
      &strings(&c["vaultParticipants"]),
      &vault_participants(&cfg),
    );
    t.same(
      &format!("configuredSigners of {name}"),
      &strings(&c["configuredSigners"]),
      &configured_signers(&cfg),
    );
    t.same(
      &format!("onlineSigners of {name}"),
      &strings(&c["onlineSigners"]),
      &online_signers(&cfg),
    );
  }
  assert!(
    configs.len() >= 12 && with_offline >= 4,
    "{} environments, {with_offline} with offline signers",
    configs.len()
  );

  for (i, c) in list("settings", "requestHashOf").iter().enumerate() {
    let w = WithdrawalRow {
      id: u256(&c["id"]),
      requester: hex_of(&c["requester"]),
      amount: u256(&c["amount"]),
      xmr_address: hex_of(&c["xmrAddress"]),
      block_number: u64_of(&c["blockNumber"]),
      requested_at: u64_of(&c["requestedAt"]),
      decision: StoredDecision::parse(text(&c["decision"])).unwrap(),
      reason: c["reason"].as_str().map(str::to_string),
      chain_status: ChainStatus::Pending,
      xmr_txid: None,
    };
    let got = request_hash_of(&w);
    match c["result"]["ok"].as_str() {
      Some(want) => t.same(&format!("requestHashOf#{i}"), want, got.as_str()),
      // A requester in mixed case with a wrong checksum: viem throws. `request_hash_of` returns a plain
      // `String` and gives the empty string, which equals no hash (see the module comment of evm/eip712.rs).
      // The store never holds such a requester: it comes from the bridge's event through `get_address`.
      None => {
        assert_eq!(
          text(&c["result"]["throws"]["name"]),
          "InvalidAddressError",
          "requestHashOf#{i}"
        );
        assert_eq!(got, "", "requestHashOf#{i}");
        t.by_design(
          "requestHashOf with a requester of a wrong checksum: TypeScript throws, Rust gives the empty string",
        );
      }
    }
  }
  t.finish(15 * 5 + 20, KNOWN_SETTINGS);
}

// =====================================================================================================
// 7. the conservation ledger and the payout bindings of the store
// =====================================================================================================
/// `payoutSet` of the exporter: the payout set a `recordSet` step names by its arguments.
fn payout_set(set_ids: &[String], addresses: &[String], step: &Value) -> NewPayoutSet {
  let role = SetRole::parse(text(&step["role"])).unwrap();
  let observer = role == SetRole::Observer;
  let ids = strings(&step["ids"]);
  let amounts = strings(&step["amounts"]);
  let first: u64 = ids[0].parse().unwrap();
  NewPayoutSet {
    set_id: set_ids[index(&step["set"])].clone(),
    role,
    leader: addresses[usize::from(role != SetRole::Leader)].clone(),
    slot: int(&step["slot"]),
    state: if observer {
      SetState::Confirmed
    } else {
      SetState::Signing
    },
    plan: SetPlan {
      withdrawals: ids
        .iter()
        .zip(&amounts)
        .map(|(id, amount)| PlanItem {
          id: id.clone(),
          address: xmr_address(id.parse().unwrap()),
          amount: amount.clone(),
        })
        .collect(),
      self_payments: Vec::new(),
    },
    inputs: vec![SetInput {
      pubkey: hex32(0x1000 + first),
      key_image: hex32(0x3000 + first),
    }],
    extra: "01ab".to_string(),
    fee: 30_000_000,
    txset: if observer { None } else { Some("d00d".to_string()) },
    complete: observer,
    txid: if observer { Some(hex32(0x7000 + first)) } else { None },
    txid_own: false,
    tx_key: None,
    conflict_txid: None,
    note: None,
  }
}

fn set_json(s: &NewPayoutSet) -> Value {
  json!({
    "setId": s.set_id, "role": s.role.as_str(), "leader": s.leader, "slot": s.slot, "state": s.state.as_str(), "plan": s.plan.to_value(),
    "inputs": s.inputs.iter().map(SetInput::to_value).collect::<Vec<Value>>(), "extra": s.extra, "fee": s.fee.to_string(), "txset": s.txset, "complete": s.complete, "txid": s.txid,
    "txidOwn": s.txid_own, "txKey": s.tx_key, "conflictTxid": s.conflict_txid, "note": s.note,
  })
}

#[test]
fn golden_ledger_and_payout_bindings() {
  let mut t = Tally::new("ledger");
  let ledger = &root()["ledger"];
  let set_ids = strings(&ledger["setIds"]);
  let withdrawal_ids: Vec<U256> = ledger["withdrawalIds"].as_array().unwrap().iter().map(u256).collect();
  let deposit_keys = strings(&ledger["depositKeys"]);
  let addresses = test_addresses();
  // The payout sets are named by their arguments in the file: this builder makes what the exporter made.
  for (i, example) in ledger["exampleSets"].as_array().unwrap().iter().enumerate() {
    assert_eq!(
      set_json(&payout_set(&set_ids, &addresses, example)),
      example["made"],
      "exampleSets#{i}"
    );
  }

  let mut outcomes: Vec<String> = Vec::new();
  let mut scenarios = 0;
  for (name, scenario) in ledger
    .as_object()
    .unwrap()
    .iter()
    .filter(|(name, _)| name.starts_with("scenario"))
  {
    scenarios += 1;
    let rows = scenario.as_array().unwrap();
    let summary = &rows[0];
    let now = Arc::new(AtomicI64::new(1_700_000_000_000));
    let clock: Clock = {
      let now = now.clone();
      Arc::new(move || now.load(Ordering::SeqCst))
    };
    let store = Store::new(":memory:", clock).unwrap();
    let entries_json = |store: &Store| -> Vec<Value> {
      let all = store.ledger_entries(None).unwrap();
      all.iter().map(|e| json!({ "seq": e.seq, "kind": e.kind.as_str(), "ref": e.r#ref, "amount": e.amount.to_string(), "note": e.note, "created": e.created })).collect()
    };
    let mut known = 0;
    let mut state = Value::Null;
    for (n, row) in rows.iter().enumerate().skip(1) {
      let case = format!("{name} ({}) step {n}", text(&summary["name"]));
      let step = &row["step"];
      now.fetch_add(1000, Ordering::SeqCst);
      if !row["state"].is_null() {
        state = row["state"].clone();
      }
      let op = text(&step["op"]);
      // A negative amount is not a `u128`. TypeScript refuses such a step (negative ledger amount, or a payout
      // that is not above zero) and changes nothing.
      let amount = if step["amount"].is_null() {
        Some(0)
      } else {
        opt_u128(&step["amount"])
      };
      let left_vault = if step["leftVault"].is_null() {
        Some(0)
      } else {
        opt_u128(&step["leftVault"])
      };
      let (Some(amount), Some(left_vault)) = (amount, left_vault) else {
        assert!(row["result"]["throws"].is_object(), "{case}");
        assert_eq!(row["added"], json!([]), "{case}");
        t.skip();
        continue;
      };
      let got = match op {
        "ledgerDeposit" => outcome(
          store.ledger_deposit(text(&step["outPubkey"]), amount, step["note"].as_str()),
          Value::from,
        ),
        "ledgerVoidDeposit" => outcome(
          store.ledger_void_deposit(text(&step["outPubkey"]), text(&step["note"])),
          Value::from,
        ),
        "ledgerFunding" => outcome(
          store.ledger_funding(text(&step["ref"]), amount, text(&step["note"])),
          Value::from,
        ),
        "ledgerFact" => outcome(
          store.ledger_fact(
            LedgerKind::parse(text(&step["kind"])).unwrap(),
            text(&step["ref"]),
            amount,
            step["note"].as_str(),
          ),
          Value::from,
        ),
        "recordSet" => outcome(
          store.record_set(&payout_set(&set_ids, &addresses, step), left_vault),
          |()| Value::Null,
        ),
        "rearmSet" => outcome(store.rearm_set(text(&step["setId"]), int(&step["slot"])), |()| {
          Value::Null
        }),
        "releaseSet" => outcome(
          store.release_set(
            text(&step["setId"]),
            SetState::parse(text(&step["state"])).unwrap(),
            text(&step["note"]),
          ),
          |()| Value::Null,
        ),
        "lockWithdrawal" => outcome(
          store.lock_withdrawal(&u256(&step["id"]), LockKind::parse(text(&step["kind"])).unwrap()),
          |()| Value::Null,
        ),
        other => panic!("{case}: unknown step {other}"),
      };
      let label = match got["throws"]["name"].as_str() {
        Some(error) => format!("{op}: {error}"),
        None => format!("{op}: ok"),
      };
      if !outcomes.contains(&label) {
        outcomes.push(label);
      }
      t.same(&format!("{case} {op} result"), &row["result"], &got);
      let totals = store.ledger_totals().unwrap();
      t.same(
        &format!("{case} {op} totals"),
        &row["totals"],
        &json!({ "verifiedIn": totals.verified_in.to_string(), "signedOut": totals.signed_out.to_string() }),
      );
      let entries = entries_json(&store);
      t.same(
        &format!("{case} {op} new ledger entries"),
        &row["added"],
        &Value::from(entries[known.min(entries.len())..].to_vec()),
      );
      known = entries.len();
      // The payout sets, the bindings and the locks: as after this step in TypeScript (written when they change).
      let sets: Vec<Value> = set_ids
        .iter()
        .map(|id| {
          store.get_set(id).unwrap().map_or(Value::Null, |s| {
            json!([s.role.as_str(), s.state.as_str(), s.slot, s.note, s.created, s.updated])
          })
        })
        .collect();
      let bound: Vec<Value> = withdrawal_ids
        .iter()
        .map(|id| {
          store.bound_set(id).unwrap().map_or(Value::Null, |s| {
            Value::from(set_ids.iter().position(|x| *x == s.set_id).unwrap())
          })
        })
        .collect();
      let locks: Vec<Value> = withdrawal_ids
        .iter()
        .map(|id| {
          store
            .withdrawal_lock(id)
            .unwrap()
            .map_or(Value::Null, |k| Value::from(k.as_str()))
        })
        .collect();
      t.same(
        &format!("{case} {op} sets, bindings and locks"),
        &state,
        &json!({ "sets": sets, "bound": bound, "locks": locks }),
      );
    }
    t.same(
      &format!("{name} all ledger entries"),
      &summary["entries"],
      &Value::from(entries_json(&store)),
    );
    let amounts: Vec<Value> = deposit_keys
      .iter()
      .map(|k| {
        store
          .ledger_deposit_amount(k)
          .unwrap()
          .map_or(Value::Null, |a| Value::from(a.to_string()))
      })
      .collect();
    t.same(
      &format!("{name} deposit amounts"),
      &summary["depositAmounts"],
      &Value::from(amounts),
    );
    t.same(
      &format!("{name} empty"),
      &flag(&summary["empty"]),
      &store.ledger_is_empty().unwrap(),
    );
    store.close().unwrap();
  }
  assert!(scenarios >= 10, "{scenarios} scenarios");
  // Every kind of outcome the task names is in the vectors.
  for label in [
    "ledgerDeposit: ok",
    "ledgerVoidDeposit: ok",
    "ledgerFunding: ok",
    "ledgerFact: ok",
    "recordSet: ok",
    "recordSet: LedgerRefusal",
    "recordSet: AlreadyBound",
    "recordSet: FailClosed",
    "rearmSet: ok",
    "rearmSet: LedgerRefusal",
    "rearmSet: AlreadyBound",
    "rearmSet: FailClosed",
    "releaseSet: ok",
    "releaseSet: FailClosed",
    "lockWithdrawal: ok",
    "lockWithdrawal: FailClosed",
  ] {
    assert!(
      outcomes.iter().any(|o| o == label),
      "no step with the outcome '{label}' (have {outcomes:?})"
    );
  }
  t.finish(2000, KNOWN_LEDGER);
}

// =====================================================================================================
// 8. api/signed.rs
// =====================================================================================================
#[test]
fn golden_signed_answers() {
  let mut t = Tally::new("signed");
  assert_eq!(text(&root()["signed"]["prefix"]), SIGNED_PREFIX);
  let addresses = test_addresses();
  for (i, c) in list("signed", "signAnswer").iter().enumerate() {
    let payload = AnswerPayload {
      chain_id: u64::try_from(int(&c["chainId"])).unwrap(),
      bridge: hex_of(&c["bridge"]),
      kind: AnswerKind::parse(text(&c["kind"])).unwrap(),
      issued_at: int(&c["issuedAt"]),
      body: c["body"].clone(),
    };
    let got = sign_answer(key(&c["key"]), &payload).unwrap();
    t.same(
      &format!("signAnswer#{i} signer"),
      text(&c["signer"]),
      got.signer.as_str(),
    );
    t.same(
      &format!("signAnswer#{i} payload"),
      text(&c["payload"]),
      got.payload.as_str(),
    );
    t.same(
      &format!("signAnswer#{i} signature"),
      text(&c["signature"]),
      got.signature.as_str(),
    );
    // The TypeScript answer is accepted as it is.
    let theirs = SignedAnswer {
      signer: hex_of(&c["signer"]),
      payload: hex_of(&c["payload"]),
      signature: hex_of(&c["signature"]),
    };
    t.same(
      &format!("signAnswer#{i} checked"),
      &Some(addresses[index(&c["key"])].clone()),
      &answer_signer(&theirs),
    );
  }
  t.finish(24 * 4, KNOWN_SIGNED);
}
