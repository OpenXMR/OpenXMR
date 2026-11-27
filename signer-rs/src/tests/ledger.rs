// SPDX-License-Identifier: GPL-3.0-or-later
//! A port of `signer/test/unit/ledger.test.ts`.
//! The per-signer conservation ledger: what counts as verified in and signed out, and every refusal.
//!
//! Three cases of that file need only the store and live in `store.rs` (`mod tests`):
//! `is_append_only_and_a_start_refuses_totals_that_do_not_match`,
//! `a_payout_is_counted_in_the_same_transaction_that_binds_its_withdrawals` and
//! `a_store_from_before_the_ledger_carries_over_what_it_attested_and_what_it_signed`.
//!
//! The helpers at the top (`input`, `describe_tx`, `slot_led`, ...) are shared with `topology.rs`.

use super::testkit::*;
use crate::api::server::{Api, ApiDeps};
use crate::audit::ledger::{fund_from_tx, rebuild_ledger, Funded, LedgerDeps};
use crate::config::configured_signers;
use crate::deposits::watcher::DepositWatcher;
use crate::error::{Error, Result};
use crate::evm::eip712::to_bytes32;
use crate::evm::{DepositChainState, Evm};
use crate::peer::transport::{PeerServer, PeerServerOptions};
use crate::relayer::Relayer;
use crate::store::{Decision, DepositState, LedgerKind, LedgerTotals, PlanItem, SetPlan, SetState};
use crate::u256::U256;
use crate::vault::backend::{
  Balance, Heights, OutgoingTransfer, ProposedTransfer, Recipient, Source, TransferDescription, TxInfo, VaultOutput,
};
use crate::withdrawals::leader::{leader_of, slot_of};
use crate::withdrawals::plan::{fee_shares, verify_transfer, VerifyInput, VerifyResult};
use crate::withdrawals::processor::{ProcessorHooks, WithdrawalProcessor};
use crate::withdrawals::reader::WithdrawalReader;
use crate::xmr::{AddressType, Network};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

pub(super) const FEE: u64 = 3_000_000_001;
/// The one spendable vault output: at the primary address, so the deposit watcher does not take it for a deposit.
pub(super) fn input() -> VaultOutput {
  output(1, |o| {
    o.amount = 10 * XMR;
    o.minor = 0;
  })
}
pub(super) const TOKEN: &str = "test-only-vault-token-0123456789abcdef";
pub(super) const OXIDE: [(&str, Option<&str>); 5] = [
  ("VAULT_BACKEND", Some("oxide")),
  ("VAULT_URL", Some("http://vault.test:7400")),
  ("VAULT_API_TOKEN", Some(TOKEN)),
  ("WALLET_PASSWORD", None),
  ("MONERO_WALLET_RPC_URL", None),
];
fn leader() -> String {
  test_address(0)
}
fn me() -> String {
  test_address(1)
}

/// A payout of `plan` from the input: the fee is taken from the payouts, the rest returns to the vault.
pub(super) fn describe_tx(plan: &SetPlan, over: impl FnOnce(&mut TransferDescription)) -> TransferDescription {
  let input = input();
  let shares = fee_shares(FEE, plan.withdrawals.len()).unwrap();
  let mut recipients: Vec<Recipient> = plan
    .withdrawals
    .iter()
    .enumerate()
    .map(|(i, w)| Recipient {
      address: w.address.clone(),
      amount: w.amount.parse::<u64>().unwrap() - shares[i],
    })
    .collect();
  let self_total: u64 = plan.self_payments.iter().map(|x| x.parse::<u64>().unwrap()).sum();
  if self_total > 0 {
    recipients.push(Recipient {
      address: vault_keys().address,
      amount: self_total,
    });
  }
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
pub(super) fn plan_of(items: &[(&str, u64, u64)]) -> SetPlan {
  SetPlan {
    withdrawals: items
      .iter()
      .map(|(id, n, amount)| PlanItem {
        id: (*id).to_string(),
        address: xmr_address(*n),
        amount: amount.to_string(),
      })
      .collect(),
    self_payments: Vec::new(),
  }
}
pub(super) fn verified(plan: &SetPlan, d: &TransferDescription) -> VerifyResult {
  verify_transfer(&VerifyInput {
    descriptions: std::slice::from_ref(d),
    plan,
    vault_address: &vault_keys().address,
    network: Network::Mainnet,
    outputs: &[input()],
    max_fee_per_payout: 10_000_000_000,
    max_self_payments: 3,
    min_split_amount: XMR / 10,
  })
  .unwrap()
}
pub(super) fn set_id_of(plan: &SetPlan, d: &TransferDescription) -> String {
  match verified(plan, d) {
    VerifyResult::Ok(v) => v.set_id,
    VerifyResult::Bad { .. } => "bad".to_string(),
  }
}

/// A refusal: (code, message). Panics on anything else.
pub(super) fn refusal(res: Result<Value>) -> (String, String) {
  match res {
    Err(Error::PeerRefusal { code, message, .. }) => (code, message),
    other => panic!("expected a refusal, got {other:?}"),
  }
}
pub(super) fn code(res: Result<Value>) -> String {
  refusal(res).0
}

/// Moves the clock into the next slot led by `who` among `sorted` and makes the chain snapshot fresh.
pub(super) fn slot_led(bed: &TestBed, sorted: &[String], who: &str) -> i64 {
  loop {
    let slot = slot_of(bed.clock.get(), 60);
    if leader_of(sorted, slot).unwrap() == who {
      let t = slot * 60_000 + 10_000;
      bed.clock.set(t);
      bed.evm.s().chain.fetched_at = t;
      let chain = bed.evm.s().chain.clone();
      bed.ctx.set_chain(Some(chain));
      return slot;
    }
    bed.clock.advance(60_000);
  }
}

/// A processor with hooks that do nothing, as the TypeScript rigs make it.
pub(super) fn quiet_processor(bed: &TestBed, reader: &Arc<WithdrawalReader>) -> Arc<WithdrawalProcessor> {
  Arc::new(WithdrawalProcessor::new(
    Arc::clone(&bed.ctx),
    Arc::clone(reader),
    ProcessorHooks {
      on_synced: Arc::new(|| {}),
      on_bad_proposal: Arc::new(|_, _, _| Ok(())),
    },
  ))
}

/// What `createApi` needs besides the context. The TypeScript tests pass empty objects for the peer
/// server and the relayer; here they are real ones that nothing calls.
pub(super) fn api_of(bed: &TestBed, watcher: Arc<DepositWatcher>) -> Arc<Api> {
  let peer_server = Arc::new(PeerServer::new(PeerServerOptions {
    key: bed.cfg.signer_key.clone(),
    address: bed.cfg.signer_address.clone(),
    peers: bed.cfg.peers.clone(),
    store: Arc::clone(&bed.ctx.store) as Arc<dyn crate::peer::NonceStore>,
    now: bed.clock.clock(),
    log: bed.ctx.log.clone(),
    on_chain_signers: Box::new(|| None),
  }));
  Api::new(ApiDeps {
    ctx: Arc::clone(&bed.ctx),
    peer_server,
    relayer: Arc::new(Relayer::new(Arc::clone(&bed.ctx))),
    watcher,
    healthy: Arc::new(|| true),
    signed: None,
  })
}

struct Rig {
  bed: TestBed,
  reader: Arc<WithdrawalReader>,
  processor: Arc<WithdrawalProcessor>,
  watcher: Arc<DepositWatcher>,
}

/// A signer with an EMPTY ledger on the oxide shape (commitment round), with one spendable vault output.
fn rig(i: usize) -> Rig {
  let mut env = OXIDE.to_vec();
  env.push(("MIN_UNLOCKED_OUTPUTS", Some("1")));
  let bed = test_bed(BedOptions {
    i,
    empty_ledger: true,
    env: &env,
    ..BedOptions::default()
  });
  let reader = Arc::new(WithdrawalReader::new(Arc::clone(&bed.ctx)));
  let processor = quiet_processor(&bed, &reader);
  {
    let mut v = bed.vault.s();
    v.commit_round = true;
    v.outputs = vec![input()];
    v.balance = Balance {
      balance: 10 * XMR,
      unlocked: 10 * XMR,
      import_needed: false,
    };
  }
  let watcher = Arc::new(DepositWatcher::new(Arc::clone(&bed.ctx)));
  Rig {
    bed,
    reader,
    processor,
    watcher,
  }
}

impl Rig {
  fn call(&self, method: &str, body: &Value, from: &str) -> Result<Value> {
    self.processor.handle(method, body, from)
  }
  fn slot_led_by(&self, i: usize) -> i64 {
    slot_led(&self.bed, &configured_signers(&self.bed.ctx.cfg), &test_address(i))
  }
  /// Pending withdrawals (id, address number, amount) on the bridge, taken in by the reader.
  fn requests(&self, items: &[(u64, u64, u64)]) {
    for (id, n, amount) in items {
      self.bed.evm.request(*id, U256::from_u64(*amount), &xmr_address(*n));
    }
    self.reader.sync().unwrap();
  }
  /// A deposit of `amount` on route 1 that this signer sees with `confirmations`; two scans record and attest it.
  fn deposit_with(&self, n: u64, amount: u64, confirmations: i64) -> VaultOutput {
    let daemon = self.bed.vault.s().heights.daemon;
    let o = output(100 + n, |o| {
      o.amount = amount;
      o.block_height = daemon - confirmations;
    });
    self.bed.vault.s().outputs.push(o.clone());
    self.bed.vault.confirm(&o);
    self.watcher.scan().unwrap();
    self.watcher.scan().unwrap();
    o
  }
  fn deposit(&self, n: u64, amount: u64) -> VaultOutput {
    self.deposit_with(n, amount, 40)
  }
  fn totals(&self) -> LedgerTotals {
    self.bed.ctx.store.ledger_totals().unwrap()
  }
  fn verified_in(&self) -> u128 {
    self.totals().verified_in
  }
  fn signed_out(&self) -> u128 {
    self.totals().signed_out
  }
  /// The error lines of the conservation ledger.
  fn errors(&self) -> usize {
    self
      .bed
      .logs()
      .iter()
      .filter(|l| l["level"] == "error" && l["msg"].as_str().unwrap_or("").starts_with("CONSERVATION LEDGER"))
      .count()
  }
  fn kinds(&self, reference: Option<&str>) -> Vec<LedgerKind> {
    self
      .bed
      .ctx
      .store
      .ledger_entries(reference)
      .unwrap()
      .iter()
      .map(|e| e.kind)
      .collect()
  }
  fn calls_with(&self, f: impl Fn(&str) -> bool) -> Vec<String> {
    self.bed.vault.calls().into_iter().filter(|c| f(c)).collect()
  }
  fn deps(&self) -> LedgerDeps<'_> {
    LedgerDeps {
      cfg: &self.bed.ctx.cfg,
      store: &self.bed.ctx.store,
      vault: &*self.bed.vault,
    }
  }
  fn rebuild(&self) -> Result<crate::audit::ledger::RebuildResult> {
    rebuild_ledger(&self.deps(), &|k| self.bed.evm.deposit_state(k))
  }
}

fn totals(verified_in: u64, signed_out: u64) -> LedgerTotals {
  LedgerTotals {
    verified_in: u128::from(verified_in),
    signed_out: u128::from(signed_out),
  }
}
fn x(amount: u64) -> u128 {
  u128::from(amount)
}
fn commitments() -> Value {
  let mut map = serde_json::Map::new();
  map.insert(leader().to_lowercase(), json!("aa"));
  map.insert(me().to_lowercase(), json!("c0"));
  Value::Object(map)
}

struct Proposal {
  slot: i64,
  set_id: String,
  request: Value,
}
impl Proposal {
  fn share_request(&self) -> Value {
    json!({ "slot": self.slot, "setId": self.set_id, "commitments": commitments() })
  }
}

/// Co-signer `me` is asked by `leader` to prepare a payout of `plan`.
fn proposal_with(r: &Rig, plan: &SetPlan, over: impl FnOnce(&mut TransferDescription)) -> Proposal {
  let slot = r.slot_led_by(0);
  r.bed.peers.set("payout/conflicts", |_, _| Ok(json!({ "bound": [] })));
  let d = describe_tx(plan, over);
  r.bed
    .vault
    .s()
    .descriptions
    .insert("c0ffee".to_string(), vec![d.clone()]);
  let set_id = set_id_of(plan, &d);
  let ids: Vec<&String> = plan.withdrawals.iter().map(|w| &w.id).collect();
  let request = json!({ "slot": slot, "setId": set_id, "txSet": "c0ffee", "withdrawalIds": ids, "selfPayments": plan.self_payments });
  Proposal { slot, set_id, request }
}
fn proposal(r: &Rig, plan: &SetPlan) -> Proposal {
  proposal_with(r, plan, |_| {})
}
fn other_extra(d: &mut TransferDescription) {
  d.extra = format!("01{}", "cd".repeat(32));
}

// ---------------------------------------------------------------------------------------------------
// conservation ledger: what counts as verified in
// ---------------------------------------------------------------------------------------------------

// a deposit counts when this signer attests it, at the amount it saw, and once (a new epoch signs again but does not count again)
#[test]
fn a_deposit_counts_when_this_signer_attests_it_at_the_amount_it_saw_and_once() {
  let r = rig(1);
  let young = r.deposit_with(1, 3 * XMR, 9);
  assert_eq!(r.totals(), totals(0, 0));
  assert_eq!(
    r.bed.ctx.store.live_deposit(&young.pubkey).unwrap().unwrap().state,
    DepositState::Confirming
  );
  let o = r.deposit(2, 4 * XMR);
  assert_eq!(
    r.bed.ctx.store.live_deposit(&o.pubkey).unwrap().unwrap().state,
    DepositState::Attested
  );
  assert_eq!(r.totals(), totals(4 * XMR, 0));
  let entries = r.bed.ctx.store.ledger_entries(Some(&o.pubkey)).unwrap();
  assert_eq!(entries.len(), 1);
  assert_eq!((entries[0].kind, entries[0].amount), (LedgerKind::Deposit, x(4 * XMR)));
  r.bed.evm.s().chain.epoch = 2;
  refresh_chain(&r.bed);
  r.watcher.scan().unwrap();
  assert_eq!(r.bed.ctx.store.attestation_count(&o.pubkey).unwrap(), 2);
  assert_eq!(r.verified_in(), x(4 * XMR));
}

// outputs this signer does not attest never count: rejected, to the primary address, or not confirmed
#[test]
fn outputs_this_signer_does_not_attest_never_count() {
  let r = rig(1);
  r.deposit_with(1, 5 * XMR, 40);
  let before = r.verified_in();
  let overs: [fn(&mut VaultOutput); 5] = [
    |o| {
      o.unlock_time = Some(99);
      o.unlocked = false;
    },
    |o| o.minor = 0,
    |o| o.minor = 9,
    |o| o.transfer_type = Some("block".to_string()),
    |o| o.amount = 1,
  ];
  for over in overs {
    let n = 200 + r.bed.vault.s().outputs.len() as u64;
    let o = output(n, |o| {
      o.amount = 7 * XMR;
      o.block_height = 50;
      over(o);
    });
    r.bed.vault.s().outputs.push(o.clone());
    r.bed.vault.confirm(&o);
  }
  r.watcher.scan().unwrap();
  r.watcher.scan().unwrap();
  assert_eq!(r.verified_in(), before);
}

// the liquidity-bootstrap deposit is an ordinary route deposit: counted when attested, in its lane
#[test]
fn the_liquidity_bootstrap_deposit_is_an_ordinary_route_deposit() {
  let r = rig(1);
  let o = r.deposit_with(1, 500 * XMR, 29);
  assert_eq!(r.verified_in(), 0);
  r.bed.vault.s().heights = Heights {
    wallet: 101,
    daemon: 101,
    synced: true,
  };
  r.bed.vault.confirm(&o);
  r.watcher.scan().unwrap();
  assert_eq!(r.verified_in(), x(500 * XMR));
}

// a reorganisation that removes an attested deposit takes it back, and counts it again when it is mined again
#[test]
fn a_reorganisation_that_removes_an_attested_deposit_takes_it_back_and_counts_it_again() {
  let r = rig(1);
  let o = r.deposit(1, 6 * XMR);
  assert_eq!(r.verified_in(), x(6 * XMR));
  r.bed.vault.s().outputs.retain(|v| v.pubkey != o.pubkey);
  r.watcher.scan().unwrap();
  assert_eq!(r.verified_in(), 0);
  assert_eq!(r.errors(), 1);
  assert_eq!(
    r.kinds(Some(&o.pubkey)),
    vec![LedgerKind::Deposit, LedgerKind::DepositVoid]
  );
  // A payout is now refused although the deposit row still says "attested".
  r.requests(&[(1, 0, XMR)]);
  let p = proposal(&r, &plan_of(&[("1", 0, XMR)]));
  assert_eq!(code(r.call("payout/prepare", &p.request, &leader())), "ledger");
  r.bed.vault.s().outputs.push(o.clone());
  r.watcher.scan().unwrap();
  assert_eq!(r.verified_in(), x(6 * XMR));
  assert_eq!(
    r.kinds(Some(&o.pubkey)),
    vec![LedgerKind::Deposit, LedgerKind::DepositVoid, LedgerKind::Deposit]
  );
  // The same output with another amount is not the deposit that was attested.
  r.bed
    .vault
    .s()
    .outputs
    .iter_mut()
    .find(|v| v.pubkey == o.pubkey)
    .unwrap()
    .amount = 60 * XMR;
  r.watcher.scan().unwrap();
  assert_eq!(r.verified_in(), 0);
}

// an attested deposit that the vault later reports as not spendable (an earlier output with its key appeared) no longer counts
#[test]
fn an_attested_deposit_that_the_vault_later_reports_as_not_spendable_no_longer_counts() {
  let r = rig(1);
  let o = r.deposit(1, 6 * XMR);
  r.bed
    .vault
    .s()
    .outputs
    .iter_mut()
    .find(|v| v.pubkey == o.pubkey)
    .unwrap()
    .frozen = true;
  r.watcher.scan().unwrap();
  assert_eq!(r.verified_in(), 0);
  assert_eq!(r.errors(), 1);
}

#[test]
fn a_vault_that_is_not_at_the_nodes_height_changes_nothing() {
  let r = rig(1);
  let o = r.deposit(1, 6 * XMR);
  r.bed.vault.s().outputs.retain(|v| v.pubkey != o.pubkey);
  r.bed.vault.s().heights = Heights {
    wallet: 99,
    daemon: 100,
    synced: false,
  };
  r.watcher.scan().unwrap();
  assert_eq!(r.verified_in(), x(6 * XMR));
}

// ---------------------------------------------------------------------------------------------------
// conservation ledger: checked before every payout signature
// ---------------------------------------------------------------------------------------------------

// co-signer: refuses a payout that takes out more than it verified in; nothing is bound and the vault is not asked
#[test]
fn co_signer_refuses_a_payout_that_takes_out_more_than_it_verified_in() {
  let r = rig(1);
  r.deposit(1, 2 * XMR);
  r.requests(&[(1, 0, XMR), (2, 1, 2 * XMR)]);
  let p = proposal(&r, &plan_of(&[("1", 0, XMR), ("2", 1, 2 * XMR)]));
  let (code_, message) = refusal(r.call("payout/prepare", &p.request, &leader()));
  assert_eq!(code_, "ledger");
  assert!(
    message.contains(&format!(
      "signed out 0 + this payout {} would exceed verified in {}",
      3 * XMR,
      2 * XMR
    )),
    "{message}"
  );
  assert!(r
    .calls_with(|c| c.starts_with("commit") || c.starts_with("sign"))
    .is_empty());
  assert!(r.bed.ctx.store.get_set(&p.set_id).unwrap().is_none());
  assert!(r.bed.ctx.store.bound_set(&U256::from_u64(1)).unwrap().is_none());
  assert_eq!(r.totals(), totals(2 * XMR, 0));
  assert_eq!(r.errors(), 1);
  // No share either, whatever the leader sends.
  assert_eq!(
    code(r.call("payout/sign", &p.share_request(), &leader())),
    "not-prepared"
  );
}

// co-signer on the wallet-RPC shape: the same refusal, and the wallet is not asked to sign
#[test]
fn co_signer_on_the_wallet_rpc_shape_the_same_refusal() {
  let r = rig(1);
  r.bed.vault.s().commit_round = false;
  r.deposit(1, 2 * XMR);
  r.requests(&[(1, 0, XMR), (2, 1, 2 * XMR)]);
  let p = proposal(&r, &plan_of(&[("1", 0, XMR), ("2", 1, 2 * XMR)]));
  assert_eq!(code(r.call("payout/sign", &p.request, &leader())), "ledger");
  assert!(!r.bed.vault.calls().contains(&"sign".to_string()));
  assert!(r.bed.ctx.store.bound_set(&U256::from_u64(1)).unwrap().is_none());
}

// a payout of exactly what is left is signed; the next piconero is not. Fee, change and self-payments are counted as what they are
#[test]
fn a_payout_of_exactly_what_is_left_is_signed_the_next_piconero_is_not() {
  let r = rig(1);
  r.deposit(1, 3 * XMR);
  r.requests(&[(1, 0, XMR), (2, 1, 2 * XMR), (3, 2, XMR)]);
  let mut plan = plan_of(&[("1", 0, XMR), ("2", 1, 2 * XMR)]);
  plan.self_payments = vec![XMR.to_string()];
  let d = describe_tx(&plan, |_| {});
  // What leaves the vault: the two payouts after their fee shares, plus the fee. Change (10 - 3 - 1 XMR)
  // and the self-payment (1 XMR) stay in the vault and are not counted.
  match verified(&plan, &d) {
    VerifyResult::Ok(v) => assert_eq!(v.left_vault, x(3 * XMR)),
    VerifyResult::Bad { code, reason, .. } => panic!("{code}: {reason}"),
  }
  assert_eq!(d.change_amount, 6 * XMR);
  assert_eq!(d.recipients.iter().map(|r| r.amount).sum::<u64>() + FEE, 4 * XMR);
  let p = proposal(&r, &plan);
  assert_eq!(
    r.call("payout/prepare", &p.request, &leader()).unwrap(),
    json!({ "commitment": "c0" })
  );
  assert_eq!(r.totals(), totals(3 * XMR, 3 * XMR));
  assert_eq!(
    r.call("payout/sign", &p.share_request(), &leader()).unwrap(),
    json!({ "share": "ee" })
  );
  // Nothing is left: the smallest further payout is refused.
  r.bed.clock.advance(180_000);
  let q = proposal_with(&r, &plan_of(&[("3", 2, XMR)]), other_extra);
  assert_eq!(code(r.call("payout/prepare", &q.request, &leader())), "ledger");
  assert_eq!(r.signed_out(), x(3 * XMR));
}

// a set under which no signature left gives its amount back; a set this signer signed for keeps it
#[test]
fn a_set_under_which_no_signature_left_gives_its_amount_back() {
  let r = rig(1);
  r.deposit(1, 2 * XMR);
  r.requests(&[(1, 0, 2 * XMR), (2, 1, 2 * XMR)]);
  let p = proposal(&r, &plan_of(&[("1", 0, 2 * XMR)]));
  // The backend makes no commitment: nothing was signed, the record is released, the ledger gives the amount back.
  r.bed.vault.s().commit_result = Err(Error::other("no-session"));
  assert_eq!(code(r.call("payout/prepare", &p.request, &leader())), "commit-failed");
  assert_eq!(
    r.kinds(Some(&p.set_id)),
    vec![LedgerKind::Payout, LedgerKind::PayoutVoid]
  );
  assert_eq!(r.signed_out(), 0);
  // The same proposal again: counted again, then signed. From now on the amount stays counted.
  r.bed.vault.s().commit_result = Ok("c0".to_string());
  r.call("payout/prepare", &p.request, &leader()).unwrap();
  r.call("payout/sign", &p.share_request(), &leader()).unwrap();
  assert_eq!(
    r.kinds(Some(&p.set_id)),
    vec![LedgerKind::Payout, LedgerKind::PayoutVoid, LedgerKind::Payout]
  );
  assert_eq!(r.signed_out(), x(2 * XMR));
  // Another proposal for other withdrawals finds nothing left.
  r.bed.clock.advance(180_000);
  let q = proposal_with(&r, &plan_of(&[("2", 1, 2 * XMR)]), other_extra);
  assert_eq!(code(r.call("payout/prepare", &q.request, &leader())), "ledger");
  // Only an operator's release of the signed set (it can never be mined) gives its amount back.
  r.bed
    .ctx
    .store
    .release_set(&p.set_id, SetState::Released, "operator: the set is dead")
    .unwrap();
  assert_eq!(r.signed_out(), 0);
  let mut again = q.request.clone();
  again["slot"] = json!(r.slot_led_by(0));
  assert_eq!(
    r.call("payout/prepare", &again, &leader()).unwrap(),
    json!({ "commitment": "c0" })
  );
}

#[test]
fn a_share_is_only_given_for_a_set_that_is_counted() {
  let r = rig(1);
  r.deposit(1, 2 * XMR);
  r.requests(&[(1, 0, 2 * XMR)]);
  let p = proposal(&r, &plan_of(&[("1", 0, 2 * XMR)]));
  r.call("payout/prepare", &p.request, &leader()).unwrap();
  assert!(r.bed.ctx.store.ledger_active(LedgerKind::Payout, &p.set_id).unwrap());
  // A record that is bound but whose ledger entry was taken back cannot arise through the program; it is
  // written here directly to show that the share round checks the ledger itself, not only the binding.
  r.bed
    .ctx
    .store
    .ledger_insert(LedgerKind::PayoutVoid, &p.set_id, x(2 * XMR), Some("test"))
    .unwrap();
  assert_eq!(code(r.call("payout/sign", &p.share_request(), &leader())), "ledger");
  assert!(r.calls_with(|c| c.starts_with("sign")).is_empty());
  assert_eq!(
    r.bed.ctx.store.get_set(&p.set_id).unwrap().unwrap().state,
    SetState::Signing
  );
}

// leader: does not propose beyond its own ledger; nothing is sent to a peer and nothing is bound
#[test]
fn leader_does_not_propose_beyond_its_own_ledger() {
  let r = rig(0);
  r.deposit(1, XMR / 4);
  let slot = r.slot_led_by(0);
  r.requests(&[(1, 0, XMR / 2)]);
  r.bed.peers.set("sync/export", |_, _| Ok(json!({ "info": "ab" })));
  r.bed.peers.set("sync/import", |_, _| Ok(json!({ "outputs": 1 })));
  let asked: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
  let seen = Arc::clone(&asked);
  r.bed.peers.set("payout/prepare", move |_, _| {
    seen.lock().unwrap().push("prepare".to_string());
    Ok(Value::Null)
  });
  let plan = plan_of(&[("1", 0, XMR / 2)]);
  let d = describe_tx(&plan, |_| {});
  {
    let mut v = r.bed.vault.s();
    v.descriptions.insert("c0ffee".to_string(), vec![d.clone()]);
    v.propose_result = Ok(ProposedTransfer {
      tx_set: "c0ffee".to_string(),
      fee: FEE,
      amounts_by_dest: d.recipients.iter().map(|x| x.amount).collect(),
      key_images: vec![input().key_image],
    });
  }
  r.processor.leader_round().unwrap();
  assert!(asked.lock().unwrap().is_empty());
  assert!(r
    .calls_with(|c| c.starts_with("commit") || c.starts_with("submit"))
    .is_empty());
  assert!(r.bed.ctx.store.get_set(&set_id_of(&plan, &d)).unwrap().is_none());
  assert!(r.bed.ctx.store.bound_set(&U256::from_u64(1)).unwrap().is_none());
  assert_eq!(r.errors(), 1);
  assert!(slot > 0);
  // With the deposit that backs it, the same round goes through.
  r.deposit(2, XMR / 4);
  r.bed.clock.advance(180_000);
  r.slot_led_by(0);
  r.bed
    .peers
    .set("payout/prepare", |_, _| Ok(json!({ "commitment": "bb" })));
  r.bed.peers.set("payout/sign", |_, _| Ok(json!({ "share": "ee" })));
  r.processor.leader_round().unwrap();
  assert_eq!(
    r.bed.ctx.store.get_set(&set_id_of(&plan, &d)).unwrap().unwrap().state,
    SetState::Signed
  );
  assert_eq!(r.totals(), totals(XMR / 2, XMR / 2));
}

// a refund writes nothing: no XMR leaves the vault with it
#[test]
fn a_refund_writes_nothing() {
  let r = rig(1);
  r.deposit(1, 2 * XMR);
  r.bed.evm.request(
    1,
    U256::from_u64(XMR),
    &xmr_address_of(0, Network::Testnet, AddressType::Standard),
  );
  r.reader.sync().unwrap();
  assert_eq!(
    r.bed
      .ctx
      .store
      .withdrawal(&U256::from_u64(1))
      .unwrap()
      .unwrap()
      .decision,
    Decision::Refund
  );
  assert!(r.bed.ctx.store.refund_sig(&U256::from_u64(1), 1).unwrap().is_some());
  assert_eq!(r.totals(), totals(2 * XMR, 0));
  assert_eq!(r.kinds(None), vec![LedgerKind::Deposit]);
}

// a payout by other signers that this signer verified on its own node counts as out, also beyond its own in (and is reported)
#[test]
fn a_payout_by_other_signers_that_this_signer_verified_on_its_own_node_counts_as_out() {
  let r = rig(2);
  r.requests(&[(1, 0, XMR)]);
  let plan = plan_of(&[("1", 0, XMR)]);
  let txid = hex32(0x9001);
  {
    let mut v = r.bed.vault.s();
    v.txs.insert(
      txid.clone(),
      TxInfo {
        txid: txid.clone(),
        in_pool: false,
        block_height: Some(99),
        block_hash: Some(hex32(1)),
        confirmations: 3,
        key_images: vec![hex32(0x77)],
        extra: format!("01{}", "ab".repeat(32)),
        fee: FEE,
        unlock_time: 0,
        double_spend_seen: false,
      },
    );
    v.tx_key_payments.insert(xmr_address(0), XMR - FEE);
  }
  let ids: Vec<&String> = plan.withdrawals.iter().map(|w| &w.id).collect();
  let res = r
    .call(
      "sigs/paid",
      &json!({ "setId": "ab".repeat(32), "ids": ids, "txid": txid, "txKey": "cd".repeat(32), "epoch": "1" }),
      &leader(),
    )
    .unwrap();
  assert_eq!(res, json!({ "signature": null, "observed": true }));
  assert_eq!(r.totals(), totals(0, XMR));
  let entries = r.bed.ctx.store.ledger_entries(Some(&"ab".repeat(32))).unwrap();
  assert_eq!(entries.len(), 1);
  assert_eq!((entries[0].kind, entries[0].amount), (LedgerKind::Observed, x(XMR)));
  assert_eq!(r.errors(), 1);
}

// ---------------------------------------------------------------------------------------------------
// conservation ledger: the record itself
// (the three store-only cases of this group are in store.rs)
// ---------------------------------------------------------------------------------------------------

#[test]
fn the_public_api_states_the_totals_and_nothing_else_of_the_ledger() {
  let r = rig(1);
  r.deposit(1, 3 * XMR);
  let api = api_of(&r.bed, Arc::clone(&r.watcher));
  let status = api.handle("GET", "/v1/status", "", "c").body;
  assert_eq!(
    status["ledger"],
    json!({ "verifiedIn": (3 * XMR).to_string(), "signedOut": "0", "available": (3 * XMR).to_string() })
  );
}

// ---------------------------------------------------------------------------------------------------
// conservation ledger: funding the vault through its primary address
// ---------------------------------------------------------------------------------------------------

fn funding_txid() -> String {
  hex32(0x5001)
}
/// A sweep or top-up: an output of the funding transaction to the vault's primary address.
fn funded_with(r: &Rig, over: impl FnOnce(&mut VaultOutput), confirmations: i64) -> VaultOutput {
  let daemon = r.bed.vault.s().heights.daemon;
  let o = output(50, |o| {
    o.txid = funding_txid();
    o.minor = 0;
    o.amount = 8 * XMR;
    o.block_height = daemon - confirmations;
    over(o);
  });
  r.bed.vault.s().outputs.push(o.clone());
  r.bed.vault.confirm(&o);
  o
}
fn funded(r: &Rig) -> VaultOutput {
  funded_with(r, |_| {}, 30)
}

// counts an output to the primary address that this signer verified on its own node, once
#[test]
fn counts_an_output_to_the_primary_address_that_this_signer_verified_on_its_own_node_once() {
  let r = rig(1);
  let o = funded(&r);
  // The watcher never counts it: the primary address is not a route.
  r.watcher.scan().unwrap();
  r.watcher.scan().unwrap();
  assert_eq!(r.verified_in(), 0);
  let reference = format!("{}:{}", funding_txid(), o.pubkey);
  assert_eq!(
    fund_from_tx(&r.deps(), &funding_txid()).unwrap(),
    vec![Funded {
      r#ref: reference.clone(),
      amount: 8 * XMR,
      counted: true
    }]
  );
  assert_eq!(r.verified_in(), x(8 * XMR));
  assert_eq!(
    fund_from_tx(&r.deps(), &funding_txid()).unwrap(),
    vec![Funded {
      r#ref: reference,
      amount: 8 * XMR,
      counted: false
    }]
  );
  assert_eq!(r.verified_in(), x(8 * XMR));
}

// refuses %s (11 cases)
#[test]
fn refuses_funding_that_this_signer_cannot_verify() {
  type Arrange = fn(&Rig);
  let cases: [(&str, Arrange, &str); 11] = [
    ("a transaction the vault does not see", |_| {}, "sees no output"),
    (
      "an output to a route address (that is a deposit)",
      |r| {
        funded_with(r, |o| o.minor = 1, 30);
      },
      "sees no output",
    ),
    (
      "fewer confirmations than the slow lane",
      |r| {
        funded_with(r, |_| {}, 29);
      },
      "29 confirmations; 30 are needed",
    ),
    (
      "a time-locked output",
      |r| {
        funded_with(r, |o| o.unlock_time = Some(700), 30);
      },
      "non-zero unlock time",
    ),
    (
      "a coinbase output",
      |r| {
        funded_with(r, |o| o.transfer_type = Some("block".to_string()), 30);
      },
      "not a plain incoming transfer",
    ),
    (
      "a repeated one-time key",
      |r| {
        funded_with(r, |o| o.frozen = true, 30);
      },
      "repeated one-time key",
    ),
    (
      "the vault's own change",
      |r| {
        funded(r);
        r.bed.vault.s().outgoing = vec![OutgoingTransfer {
          txid: funding_txid(),
          height: Some(70),
          amount: XMR,
          fee: 1,
        }];
      },
      "own change",
    ),
    (
      "a transaction its node has in another block",
      |r| {
        let o = funded(r);
        r.bed.vault.s().txs.get_mut(&funding_txid()).unwrap().block_height = Some(o.block_height + 1);
      },
      "does not have the transaction confirmed",
    ),
    (
      "a transaction its node does not have",
      |r| {
        funded(r);
        r.bed.vault.s().txs.remove(&funding_txid());
      },
      "does not have the transaction confirmed",
    ),
    (
      "books without all key images (spends could be hidden)",
      |r| {
        funded(r);
        r.bed.vault.s().balance.import_needed = true;
      },
      "no key image yet",
    ),
    (
      "a vault behind its node",
      |r| {
        funded(r);
        r.bed.vault.s().heights = Heights {
          wallet: 99,
          daemon: 100,
          synced: false,
        };
      },
      "heights differ",
    ),
  ];
  for (name, arrange, message) in cases {
    let r = rig(1);
    arrange(&r);
    let err = fund_from_tx(&r.deps(), &funding_txid()).unwrap_err().to_string();
    assert!(err.contains(message), "{name}: {err}");
    assert_eq!(r.verified_in(), 0, "{name}");
  }
}

#[test]
fn refuses_a_malformed_transaction_id() {
  let r = rig(1);
  assert!(fund_from_tx(&r.deps(), "xyz").unwrap_err().to_string().contains("txid"));
}

// ---------------------------------------------------------------------------------------------------
// conservation ledger: a restored or replaced signer rebuilds it from its own chain data
// ---------------------------------------------------------------------------------------------------

/// A vault output as the chain holds it; `minted` says what the bridge credited.
fn on_chain(r: &Rig, n: u64, amount: u64, minted: bool, confirmations: i64, over: impl FnOnce(&mut VaultOutput)) {
  let daemon = r.bed.vault.s().heights.daemon;
  let o = output(300 + n, |o| {
    o.amount = amount;
    o.block_height = daemon - confirmations;
    over(o);
  });
  if minted {
    r.bed
      .evm
      .s()
      .deposits
      .insert(to_bytes32(&o.pubkey).unwrap(), DepositChainState::Minted);
  }
  r.bed.vault.s().outputs.push(o);
}

// in: route outputs on its own chain that the bridge minted. Out: what the vault's own books show as gone
#[test]
fn in_route_outputs_on_its_own_chain_that_the_bridge_minted_out_what_the_books_show_as_gone() {
  let r = rig(1);
  on_chain(&r, 1, 5 * XMR, true, 40, |_| {});
  on_chain(&r, 2, 7 * XMR, true, 40, |_| {});
  on_chain(&r, 3, 100 * XMR, false, 40, |_| {});
  on_chain(&r, 4, 50 * XMR, true, 40, |o| o.unlock_time = Some(9));
  on_chain(&r, 5, 50 * XMR, true, 40, |o| o.minor = 0);
  on_chain(&r, 6, 3 * XMR, true, 29, |_| {});
  r.bed.vault.s().outgoing = vec![
    OutgoingTransfer {
      txid: hex32(0x71),
      height: Some(80),
      amount: 2 * XMR - 5,
      fee: 5,
    },
    OutgoingTransfer {
      txid: hex32(0x72),
      height: None,
      amount: XMR,
      fee: 7,
    },
  ];
  let res = r.rebuild().unwrap();
  assert_eq!(
    (res.deposits, res.verified_in, res.left_vault),
    (2, x(12 * XMR), x(3 * XMR + 7))
  );
  let why: Vec<&str> = res.skipped.iter().map(|s| s.why.as_str()).collect();
  assert_eq!(why.len(), 3, "{why:?}");
  assert_eq!(why[0], "the bridge has not minted it");
  assert!(why[1].contains("unlock time"), "{}", why[1]);
  assert!(why[2].contains("not enough confirmations"), "{}", why[2]);
  assert_eq!(
    r.totals(),
    LedgerTotals {
      verified_in: x(12 * XMR),
      signed_out: x(3 * XMR + 7)
    }
  );
  // It is done once: a ledger with entries is never rebuilt over.
  assert!(r.rebuild().unwrap_err().to_string().contains("not empty"));
}

#[test]
fn of_two_outputs_with_one_one_time_key_exactly_one_counts() {
  let r = rig(1);
  on_chain(&r, 1, 5 * XMR, true, 40, |_| {});
  let mut twin = r.bed.vault.s().outputs.last().unwrap().clone();
  twin.txid = hex32(0xdddd);
  twin.global_index = 9999;
  twin.amount = 20 * XMR;
  twin.frozen = true;
  r.bed.vault.s().outputs.push(twin);
  // The first on the chain is the one the vault can spend; the later, larger one never counts.
  assert_eq!(r.rebuild().unwrap().verified_in, x(5 * XMR));
}

#[test]
fn refuses_while_its_books_are_incomplete_and_takes_nothing_from_a_peer() {
  let r = rig(1);
  on_chain(&r, 1, 5 * XMR, true, 40, |_| {});
  r.bed.vault.s().balance.import_needed = true;
  assert!(r.rebuild().unwrap_err().to_string().contains("no key image yet"));
  r.bed.vault.s().balance.import_needed = false;
  r.bed.vault.s().heights = Heights {
    wallet: 99,
    daemon: 100,
    synced: false,
  };
  assert!(r.rebuild().unwrap_err().to_string().contains("heights differ"));
  assert!(r.bed.ctx.store.ledger_is_empty().unwrap());
  // No peer was asked for anything (the test bed fails every peer call that is not scripted).
  assert!(r
    .bed
    .logs()
    .iter()
    .all(|l| !l["msg"].as_str().unwrap_or("").contains("peer")));
}

// afterwards the signer signs within the rebuilt totals; the watcher does not count a rebuilt deposit again; a payout the rebuild counted is not counted twice
#[test]
fn afterwards_the_signer_signs_within_the_rebuilt_totals() {
  let r = rig(2);
  on_chain(&r, 1, 5 * XMR, true, 40, |_| {});
  let paid_tx = hex32(0x71);
  r.bed.vault.s().outgoing = vec![OutgoingTransfer {
    txid: paid_tx.clone(),
    height: Some(80),
    amount: XMR - FEE,
    fee: FEE,
  }];
  r.rebuild().unwrap();
  assert_eq!(r.totals(), totals(5 * XMR, XMR));
  // The deposit watcher meets the same output in its new store.
  r.watcher.scan().unwrap();
  r.watcher.scan().unwrap();
  assert_eq!(r.verified_in(), x(5 * XMR));
  // The other signers ask this one to note the payout that is already part of the rebuilt total.
  r.requests(&[(1, 0, XMR)]);
  {
    let mut v = r.bed.vault.s();
    v.txs.insert(
      paid_tx.clone(),
      TxInfo {
        txid: paid_tx.clone(),
        in_pool: false,
        block_height: Some(80),
        block_hash: Some(hex32(1)),
        confirmations: 20,
        key_images: vec![hex32(0x77)],
        extra: format!("01{}", "ab".repeat(32)),
        fee: FEE,
        unlock_time: 0,
        double_spend_seen: false,
      },
    );
    v.tx_key_payments.insert(xmr_address(0), XMR - FEE);
  }
  r.call(
    "sigs/paid",
    &json!({ "setId": "ab".repeat(32), "ids": ["1"], "txid": paid_tx, "txKey": "cd".repeat(32), "epoch": "1" }),
    &leader(),
  )
  .unwrap();
  assert_eq!(r.signed_out(), x(XMR));
}
