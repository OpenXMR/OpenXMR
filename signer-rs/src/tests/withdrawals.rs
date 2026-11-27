// SPDX-License-Identifier: GPL-3.0-or-later
//! A port of `signer/test/unit/withdrawals.test.ts`.
//! SG-14 to SG-20 with a mocked wallet: reader, refunds, leader, batching, fee split, the co-signer's
//! independent check, never-pay-twice (also across a restart), settlement.
//!
//! The rig at the top (`Rig`, `HookVault`, ...) is shared with `rounds.rs` and `review_findings.rs`.

use super::testkit::*;
use crate::config::configured_signers;
use crate::error::{Error, Result};
use crate::evm::eip712::{requests_hash, sign_message, to_bytes32};
use crate::evm::{
  AbiValue, AdminAction, BridgeMessage, BridgeStatic, ChainState, ChainWithdrawal, DepositChainState, Evm,
  MintQueuedEvent, Proposed, RouteRegistered, WithdrawalRequestedEvent, WithdrawalStatus,
};
use crate::rt::FifoLock;
use crate::store::{self, ChainStatus, LockKind, PayoutSet, PlanItem, SetPlan, SetRole, SetState};
use crate::u256::U256;
use crate::vault::backend::{
  Balance, BySigner, Destination, Heights, KeyState, Opened, OutgoingTransfer, OutputList, PoolEntry, ProposedTransfer,
  Recipient, SignedTransfer, Source, TransferDescription, TxInfo, TxKeyCheck, VaultBackend, VaultKeys, VaultOutput,
};
use crate::withdrawals::leader::{accepts_leader, is_leader_now, leader_of, slot_of};
use crate::withdrawals::plan::{
  belongs_to_vault, decide_withdrawal, fee_shares, outputs_digest, plan_self_payments, select_batch, verify_transfer,
  Decision, Payable, SelfPaymentInput, Verified, VerifyInput, VerifyResult, MAX_DESTINATIONS,
};
use crate::withdrawals::processor::{sync_settings_value, ProcessorHooks, WithdrawalProcessor};
use crate::withdrawals::reader::{request_hash_of, WithdrawalReader};
use crate::xmr::{derive_subaddress, AddressType, BytesLike, DeriveSubaddressParams, Network};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};

pub(super) const FEE: u64 = 3_000_000_001;
const MAX_FEE: u64 = 5_000_000_000;
pub(super) fn input() -> VaultOutput {
  output(1, |o| o.amount = 10 * XMR)
}

// ---------------------------------------------------------------------------------------------------
// Shared rig
// ---------------------------------------------------------------------------------------------------

type CommitFn = Arc<dyn Fn(&str) -> Result<String> + Send + Sync>;

/// The mock vault with two things a TypeScript test did by replacing a method: counting how often the
/// vault lock is taken (`vault.exclusive = ...`) and scripting `signCommit`.
pub(super) struct HookVault {
  inner: Arc<MockVault>,
  pub entered: AtomicI64,
  pub commit: Mutex<Option<CommitFn>>,
}

impl VaultBackend for HookVault {
  fn commit_round(&self) -> bool {
    self.inner.commit_round()
  }
  fn lock(&self) -> &FifoLock {
    self.entered.fetch_add(1, Ordering::SeqCst);
    self.inner.lock()
  }
  fn open(&self, create: bool) -> Result<Opened> {
    self.inner.open(create)
  }
  fn key_state(&self) -> Result<KeyState> {
    self.inner.key_state()
  }
  fn ceremony_step(&self, stage: i64, peer_messages: &[String]) -> Result<String> {
    self.inner.ceremony_step(stage, peer_messages)
  }
  fn get_keys(&self) -> Result<VaultKeys> {
    self.inner.get_keys()
  }
  fn persist(&self) -> Result<()> {
    self.inner.persist()
  }
  fn get_address(&self) -> Result<String> {
    self.inner.get_address()
  }
  fn get_height(&self) -> Result<Heights> {
    self.inner.get_height()
  }
  fn list_incoming_outputs(&self, detail_from: Option<i64>) -> Result<OutputList> {
    self.inner.list_incoming_outputs(detail_from)
  }
  fn get_balance(&self) -> Result<Balance> {
    self.inner.get_balance()
  }
  fn export_sync_data(&self) -> Result<String> {
    self.inner.export_sync_data()
  }
  fn import_sync_data(&self, blobs: &BySigner) -> Result<i64> {
    self.inner.import_sync_data(blobs)
  }
  fn propose_transfer(&self, destinations: &[Destination], fee_payers: &[i64]) -> Result<ProposedTransfer> {
    self.inner.propose_transfer(destinations, fee_payers)
  }
  fn describe_transfer(&self, tx_set: &str) -> Result<Vec<TransferDescription>> {
    self.inner.describe_transfer(tx_set)
  }
  fn sign_commit(&self, tx_set: &str) -> Result<String> {
    let scripted = self.commit.lock().unwrap().clone();
    match scripted {
      Some(f) => f(tx_set),
      None => self.inner.sign_commit(tx_set),
    }
  }
  fn sign_abort(&self, commitment: &str) -> Result<()> {
    self.inner.sign_abort(commitment)
  }
  fn release_transfer(&self, tx_set: &str) -> Result<bool> {
    self.inner.release_transfer(tx_set)
  }
  fn sign_transfer(&self, tx_set: &str, commitments: &BySigner) -> Result<SignedTransfer> {
    self.inner.sign_transfer(tx_set, commitments)
  }
  fn submit_transfer(&self, tx_set: &str, commitments: &BySigner, shares: &BySigner) -> Result<Vec<String>> {
    self.inner.submit_transfer(tx_set, commitments, shares)
  }
  fn ensure_subaddresses(&self, up_to: i64) -> Result<i64> {
    self.inner.ensure_subaddresses(up_to)
  }
  fn rescan_tx(&self, txid: &str) -> Result<()> {
    self.inner.rescan_tx(txid)
  }
  fn list_pool_incoming(&self) -> Result<Vec<PoolEntry>> {
    self.inner.list_pool_incoming()
  }
  fn list_outgoing(&self, above_height: i64) -> Result<Vec<OutgoingTransfer>> {
    self.inner.list_outgoing(above_height)
  }
  fn get_txs(&self, txids: &[String]) -> Result<Vec<TxInfo>> {
    self.inner.get_txs(txids)
  }
  fn block_hash(&self, height: i64) -> Result<String> {
    self.inner.block_hash(height)
  }
  fn key_images_spent(&self, key_images: &[String]) -> Result<Vec<i64>> {
    self.inner.key_images_spent(key_images)
  }
  fn get_tx_key(&self, txid: &str, tx_set: Option<&str>) -> Result<String> {
    self.inner.get_tx_key(txid, tx_set)
  }
  fn check_tx_key(&self, txid: &str, tx_key: &str, address: &str) -> Result<TxKeyCheck> {
    self.inner.check_tx_key(txid, tx_key, address)
  }
}

/// The fake bridge, recording the block ranges asked of `withdrawal_requests`.
pub(super) struct EvmSpy {
  inner: Arc<FakeEvm>,
  pub asked: Mutex<Vec<(u64, u64)>>,
}

impl Evm for EvmSpy {
  fn address(&self) -> String {
    self.inner.address()
  }
  fn bridge(&self) -> String {
    self.inner.bridge()
  }
  fn chain_id(&self) -> u64 {
    self.inner.chain_id()
  }
  fn init(&self) -> Result<BridgeStatic> {
    self.inner.init()
  }
  fn state(&self) -> Result<ChainState> {
    self.inner.state()
  }
  fn route_recipient(&self, index: i64, at_block: Option<u64>) -> Result<Option<String>> {
    self.inner.route_recipient(index, at_block)
  }
  fn deposit_state(&self, out_pub_key: &str) -> Result<DepositChainState> {
    self.inner.deposit_state(out_pub_key)
  }
  fn mint_attempt(&self, out_pub_key: &str) -> Result<i64> {
    self.inner.mint_attempt(out_pub_key)
  }
  fn queued_mint_epoch(&self, out_pub_key: &str) -> Result<u64> {
    self.inner.queued_mint_epoch(out_pub_key)
  }
  fn admin_action(&self, id: &U256) -> Result<AdminAction> {
    self.inner.admin_action(id)
  }
  fn withdrawal(&self, id: &U256, at_block: Option<u64>) -> Result<ChainWithdrawal> {
    self.inner.withdrawal(id, at_block)
  }
  fn withdrawal_requests(&self, from_block: u64, to_block: u64) -> Result<Vec<WithdrawalRequestedEvent>> {
    self.asked.lock().unwrap().push((from_block, to_block));
    self.inner.withdrawal_requests(from_block, to_block)
  }
  fn mint_queued_events(&self, from_block: u64, to_block: u64) -> Result<Vec<MintQueuedEvent>> {
    self.inner.mint_queued_events(from_block, to_block)
  }
  fn digest(&self, m: &BridgeMessage) -> String {
    self.inner.digest(m)
  }
  fn sign(&self, m: &BridgeMessage) -> Result<String> {
    self.inner.sign(m)
  }
  fn recover(&self, m: &BridgeMessage, signature: &str) -> Result<String> {
    self.inner.recover(m, signature)
  }
  fn mint(&self, out_pub_key: &str, txid: &str, route_index: i64, amount: &U256, sigs: &[String]) -> Result<String> {
    self.inner.mint(out_pub_key, txid, route_index, amount, sigs)
  }
  fn execute_queued_mint(&self, out_pub_key: &str) -> Result<String> {
    self.inner.execute_queued_mint(out_pub_key)
  }
  fn mark_withdrawals_paid(&self, ids: &[U256], xmr_txid: &str, sigs: &[String]) -> Result<String> {
    self.inner.mark_withdrawals_paid(ids, xmr_txid, sigs)
  }
  fn refund_withdrawal(&self, id: &U256, sigs: &[String]) -> Result<String> {
    self.inner.refund_withdrawal(id, sigs)
  }
  fn cancel_queued_mint(&self, out_pub_key: &str) -> Result<String> {
    self.inner.cancel_queued_mint(out_pub_key)
  }
  fn pause(&self) -> Result<String> {
    self.inner.pause()
  }
  fn propose_unpause(&self, deadline: u64, sigs: &[String]) -> Result<Proposed> {
    self.inner.propose_unpause(deadline, sigs)
  }
  fn propose_admin(&self, function: &str, args: &[AbiValue]) -> Result<Proposed> {
    self.inner.propose_admin(function, args)
  }
  fn execute_admin(&self, id: &U256) -> Result<String> {
    self.inner.execute_admin(id)
  }
  fn cancel_admin(&self, id: &U256) -> Result<String> {
    self.inner.cancel_admin(id)
  }
  fn cancel_recovery(&self, id: &U256, deadline: u64, sigs: &[String]) -> Result<String> {
    self.inner.cancel_recovery(id, deadline, sigs)
  }
  fn drop_stale_queued_mint(&self, out_pub_key: &str) -> Result<String> {
    self.inner.drop_stale_queued_mint(out_pub_key)
  }
  fn register_route(&self, recipient: &str) -> Result<RouteRegistered> {
    self.inner.register_route(recipient)
  }
}

pub(super) struct Rig {
  pub bed: TestBed,
  pub reader: Arc<WithdrawalReader>,
  pub processor: Arc<WithdrawalProcessor>,
  pub bad_proposals: Arc<Mutex<Vec<String>>>,
  pub synced: Arc<AtomicI64>,
  pub hooks: Arc<HookVault>,
  pub spy: Arc<EvmSpy>,
}

pub(super) type EnvList<'a> = &'a [(&'a str, Option<&'a str>)];

pub(super) fn rig_with(i: usize, env: EnvList<'_>, store_path: Option<String>) -> Rig {
  let hook_slot: Arc<Mutex<Option<Arc<HookVault>>>> = Arc::new(Mutex::new(None));
  let spy_slot: Arc<Mutex<Option<Arc<EvmSpy>>>> = Arc::new(Mutex::new(None));
  let (hook_out, spy_out) = (Arc::clone(&hook_slot), Arc::clone(&spy_slot));
  let bed = test_bed(BedOptions {
    i,
    env,
    store_path,
    wrap_vault: Some(Box::new(move |inner| {
      let hooks = Arc::new(HookVault {
        inner,
        entered: AtomicI64::new(0),
        commit: Mutex::new(None),
      });
      *hook_out.lock().unwrap() = Some(Arc::clone(&hooks));
      let out: Arc<dyn VaultBackend> = hooks;
      out
    })),
    wrap_evm: Some(Box::new(move |inner| {
      let spy = Arc::new(EvmSpy {
        inner,
        asked: Mutex::new(Vec::new()),
      });
      *spy_out.lock().unwrap() = Some(Arc::clone(&spy));
      let out: Arc<dyn Evm> = spy;
      out
    })),
    ..BedOptions::default()
  });
  let reader = Arc::new(WithdrawalReader::new(Arc::clone(&bed.ctx)));
  let bad_proposals: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
  let synced = Arc::new(AtomicI64::new(0));
  let (bad, count) = (Arc::clone(&bad_proposals), Arc::clone(&synced));
  let processor = Arc::new(WithdrawalProcessor::new(
    Arc::clone(&bed.ctx),
    Arc::clone(&reader),
    ProcessorHooks {
      on_synced: Arc::new(move || {
        count.fetch_add(1, Ordering::SeqCst);
      }),
      on_bad_proposal: Arc::new(move |_leader, code, _reason| {
        bad.lock().unwrap().push(code.to_string());
        Ok(())
      }),
    },
  ));
  {
    let mut v = bed.vault.s();
    v.outputs = vec![input()];
    v.balance = Balance {
      balance: 10 * XMR,
      unlocked: 10 * XMR,
      import_needed: false,
    };
  }
  let hooks = hook_slot.lock().unwrap().clone().unwrap();
  let spy = spy_slot.lock().unwrap().clone().unwrap();
  Rig {
    bed,
    reader,
    processor,
    bad_proposals,
    synced,
    hooks,
    spy,
  }
}

pub(super) fn rig(i: usize) -> Rig {
  rig_with(i, &[], None)
}

impl Rig {
  /// Calls the peer handler of `method` (`handlers.get(method)(body, from)`).
  pub fn call(&self, method: &str, body: &Value, from: &str) -> Result<Value> {
    self.processor.handle(method, body, from)
  }
  pub fn set(&self, set_id: &str) -> PayoutSet {
    self.bed.ctx.store.get_set(set_id).unwrap().unwrap()
  }
  /// The id of the set withdrawal `id` is bound to.
  pub fn bound(&self, id: u64) -> Option<String> {
    self
      .bed
      .ctx
      .store
      .bound_set(&U256::from_u64(id))
      .unwrap()
      .map(|s| s.set_id)
  }
  pub fn calls(&self) -> Vec<String> {
    self.bed.vault.calls()
  }
  pub fn calls_with(&self, f: impl Fn(&str) -> bool) -> Vec<String> {
    self.calls().into_iter().filter(|c| f(c)).collect()
  }
  /// 'sign' on the wallet-RPC shape, 'sign:<signers>' on a backend with a commitment round.
  pub fn sign_calls(&self) -> usize {
    self.calls_with(|c| c == "sign" || c.starts_with("sign:")).len()
  }
  /// Sets the clock and makes the chain snapshot fresh at that time.
  pub fn at(&self, t: i64) {
    self.bed.clock.set(t);
    self.bed.evm.s().chain.fetched_at = t;
    let chain = self.bed.evm.s().chain.clone();
    self.bed.ctx.set_chain(Some(chain));
  }
  pub fn set_status(&self, id: u64, status: WithdrawalStatus) {
    self
      .bed
      .evm
      .s()
      .withdrawals
      .get_mut(&U256::from_u64(id))
      .unwrap()
      .status = status;
  }
  pub fn chain_hash(&self, id: u64) -> String {
    self
      .bed
      .evm
      .s()
      .withdrawals
      .get(&U256::from_u64(id))
      .unwrap()
      .request_hash
      .clone()
  }
  pub fn has_error_log(&self, part: &str) -> bool {
    self
      .bed
      .logs()
      .iter()
      .any(|l| l["level"] == "error" && l["msg"].as_str().unwrap_or("").contains(part))
  }
}

/// A refusal: (code, message, data). Panics on anything else.
pub(super) fn refusal(res: Result<Value>) -> (String, String, Value) {
  match res {
    Err(Error::PeerRefusal { code, message, data }) => (code, message, data),
    other => panic!("expected a refusal, got {other:?}"),
  }
}
pub(super) fn code(res: Result<Value>) -> String {
  refusal(res).0
}

/// Moves the test clock to the middle of a slot whose leader is the signer with index `i`.
pub(super) fn slot_led_by(r: &Rig, i: usize) -> i64 {
  let sorted = configured_signers(&r.bed.ctx.cfg);
  loop {
    let slot = slot_of(r.bed.clock.get(), 60);
    if leader_of(&sorted, slot).unwrap() == test_address(i) {
      r.at(slot * 60_000 + 10_000);
      return slot;
    }
    r.bed.clock.advance(60_000);
  }
}

/// Adds Pending withdrawals (id, address number, amount) on the fake bridge and lets the reader take them in.
pub(super) fn requests(r: &Rig, items: &[(u64, u64, u64)]) {
  for (id, n, amount) in items {
    r.bed.evm.request(*id, U256::from_u64(*amount), &xmr_address(*n));
  }
  r.reader.sync().unwrap();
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

/// The description a wallet would give for a transaction that pays `plan` from the input.
pub(super) fn describe_tx(plan: &SetPlan, over: impl FnOnce(&mut TransferDescription)) -> TransferDescription {
  let input = input();
  let shares = fee_shares(FEE, plan.withdrawals.len().max(1)).unwrap();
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
    change_amount: amount_out.wrapping_sub(recipients.iter().map(|r| r.amount).sum::<u64>()),
    dummy_outputs: 0,
    extra: format!("01{}", "ab".repeat(32)),
    payment_id: String::new(),
    recipients,
    ring_size: 16,
    sources: vec![Source {
      pubkey: input.pubkey.clone(),
      amount: input.amount,
      global_index: input.global_index,
    }],
    unlock_time: 0,
  };
  over(&mut d);
  d
}

pub(super) fn check_with(
  plan: &SetPlan,
  descriptions: &[TransferDescription],
  outputs: &[VaultOutput],
  max_fee_per_payout: u64,
) -> VerifyResult {
  verify_transfer(&VerifyInput {
    descriptions,
    plan,
    vault_address: &vault_keys().address,
    network: Network::Mainnet,
    outputs,
    max_fee_per_payout,
    max_self_payments: 3,
    min_split_amount: XMR / 10,
  })
  .unwrap()
}
pub(super) fn check(plan: &SetPlan, d: &TransferDescription) -> VerifyResult {
  check_with(plan, std::slice::from_ref(d), &[input()], 10_000_000_000)
}
pub(super) fn set_id_of(plan: &SetPlan, d: &TransferDescription) -> String {
  match check(plan, d) {
    VerifyResult::Ok(v) => v.set_id,
    VerifyResult::Bad { .. } => "bad".to_string(),
  }
}
fn ok(v: VerifyResult) -> Verified {
  match v {
    VerifyResult::Ok(v) => v,
    VerifyResult::Bad { code, reason, .. } => panic!("expected ok, got {code}: {reason}"),
  }
}
fn bad(v: VerifyResult) -> (String, bool) {
  match v {
    VerifyResult::Bad { code, severe, .. } => (code, severe),
    VerifyResult::Ok(_) => panic!("expected a refusal of the check"),
  }
}
fn bad_code(v: VerifyResult) -> String {
  bad(v).0
}

/// A proposal as a leader would send it.
pub(super) struct Proposal {
  pub slot: i64,
  pub set_id: String,
  pub tx_set: String,
  pub ids: Vec<String>,
  pub selfs: Vec<String>,
}
impl Proposal {
  pub fn body(&self) -> Value {
    json!({ "slot": self.slot, "setId": self.set_id, "txSet": self.tx_set, "withdrawalIds": self.ids, "selfPayments": self.selfs })
  }
  pub fn req(&self) -> CoSignRequest {
    CoSignRequest {
      slot: self.slot,
      set_id: self.set_id.clone(),
      tx_set: self.tx_set.clone(),
      withdrawal_ids: self.ids.clone(),
      self_payments: self.selfs.clone(),
    }
  }
}

/// A proposal for `plan` as a leader would send it; registers its description in the mock wallet.
pub(super) fn proposal_as(
  r: &Rig,
  plan: &SetPlan,
  slot: i64,
  tx_set: &str,
  over: impl FnOnce(&mut TransferDescription),
) -> Proposal {
  let d = describe_tx(plan, over);
  r.bed.vault.s().descriptions.insert(tx_set.to_string(), vec![d.clone()]);
  Proposal {
    slot,
    set_id: set_id_of(plan, &d),
    tx_set: tx_set.to_string(),
    ids: plan.withdrawals.iter().map(|w| w.id.clone()).collect(),
    selfs: plan.self_payments.clone(),
  }
}
pub(super) fn proposal(r: &Rig, plan: &SetPlan, slot: i64) -> Proposal {
  proposal_as(r, plan, slot, "c0ffee", |_| {})
}

pub(super) fn leader() -> String {
  test_address(0)
}
/// The request that asks a co-signer to verify and bind a proposal: one message on the wallet-RPC backend,
/// the first of two on a backend with a commitment round.
fn entry() -> &'static str {
  if rounds() {
    "payout/prepare"
  } else {
    "payout/sign"
  }
}
pub(super) fn co_sign_as(r: &Rig, p: &Proposal, me: usize) -> Result<Value> {
  co_sign(&|m, b, f| r.call(m, b, f), &p.req(), &leader(), &test_address(me))
}
pub(super) fn no_conflicts(r: &Rig) {
  r.bed.peers.set("payout/conflicts", |_, _| Ok(json!({ "bound": [] })));
}
pub(super) fn tx_info(txid: &str, extra: &str) -> TxInfo {
  TxInfo {
    txid: txid.to_string(),
    in_pool: false,
    block_height: Some(99),
    block_hash: Some(hex32(1)),
    confirmations: 1,
    key_images: vec![input().key_image],
    extra: extra.to_string(),
    fee: FEE,
    unlock_time: 0,
    double_spend_seen: false,
  }
}
pub(super) fn temp_store(name: &str) -> String {
  let nanos = std::time::SystemTime::now()
    .duration_since(std::time::UNIX_EPOCH)
    .unwrap()
    .as_nanos();
  let dir = std::env::temp_dir().join(format!("{name}-{}-{nanos}", std::process::id()));
  std::fs::create_dir_all(&dir).unwrap();
  dir.join("signer.sqlite").to_string_lossy().into_owned()
}
fn u(n: u64) -> U256 {
  U256::from_u64(n)
}
fn export_body(r: &Rig, slot: i64, height: i64, digest: &str, plan_ids: &[&str]) -> Value {
  json!({ "slot": slot, "height": height, "digest": digest, "planIds": plan_ids, "settings": sync_settings_value(&r.bed.ctx.cfg) })
}

// ---------------------------------------------------------------------------------------------------
// fee split, batching, change splitting (SG-16, SG-17)
// ---------------------------------------------------------------------------------------------------

// fee is split equally; the first payouts carry the remainder (the wallet rule, example of the RPC document)
#[test]
fn fee_is_split_equally_the_first_payouts_carry_the_remainder() {
  assert_eq!(
    fee_shares(2_634_000_000, 2).unwrap(),
    vec![1_317_000_000, 1_317_000_000]
  );
  assert_eq!(1_500_000_000_000u64 - 1_317_000_000, 1_498_683_000_000);
  assert_eq!(fee_shares(10, 3).unwrap(), vec![4, 3, 3]);
  assert_eq!(fee_shares(11, 3).unwrap(), vec![4, 4, 3]);
  assert_eq!(fee_shares(7, 1).unwrap(), vec![7]);
  assert_eq!(fee_shares(FEE, 15).unwrap().iter().sum::<u64>(), FEE);
}

#[test]
fn a_batch_holds_at_most_15_payouts_oldest_first_one_per_address() {
  let many: Vec<Payable> = (0..40u64)
    .map(|i| Payable {
      id: u(40 - i),
      address: xmr_address(i % 6),
      amount: u(XMR),
    })
    .collect();
  let batch = select_batch(&many, MAX_DESTINATIONS).unwrap();
  assert!(batch.len() <= 15);
  let mut addresses: Vec<&String> = batch.iter().map(|b| &b.address).collect();
  addresses.sort();
  addresses.dedup();
  assert_eq!(addresses.len(), batch.len());
  assert_eq!(batch[0].id, u(1));
  let distinct: Vec<Payable> = (0..20u64)
    .map(|i| Payable {
      id: u(i + 1),
      address: xmr_address_of(
        i % 6,
        Network::Mainnet,
        if i < 6 {
          AddressType::Standard
        } else {
          AddressType::Subaddress
        },
      ),
      amount: u(XMR),
    })
    .collect();
  assert_eq!(
    select_batch(&distinct, MAX_DESTINATIONS)
      .unwrap()
      .iter()
      .map(|b| b.id)
      .collect::<Vec<_>>(),
    (1..=12).map(u).collect::<Vec<_>>()
  );
  assert_eq!(select_batch(&many, 4).unwrap().len(), 4);
}

#[test]
fn a_payout_to_an_integrated_address_goes_alone() {
  let list = vec![
    Payable {
      id: u(1),
      address: xmr_address(0),
      amount: u(XMR),
    },
    Payable {
      id: u(2),
      address: integrated_address(1),
      amount: u(XMR),
    },
    Payable {
      id: u(3),
      address: xmr_address(2),
      amount: u(XMR),
    },
  ];
  assert_eq!(
    select_batch(&list, 15)
      .unwrap()
      .iter()
      .map(|b| b.id)
      .collect::<Vec<_>>(),
    vec![u(1), u(3)]
  );
  assert_eq!(
    select_batch(&list[1..], 15)
      .unwrap()
      .iter()
      .map(|b| b.id)
      .collect::<Vec<_>>(),
    vec![u(2)]
  );
}

// self-payments restore MIN_UNLOCKED_OUTPUTS and are skipped when they would be dust
#[test]
fn self_payments_restore_min_unlocked_outputs_and_are_skipped_when_dust() {
  let base = |spendable_outputs: i64, unlocked_balance: u64, free_slots: i64| SelfPaymentInput {
    spendable_outputs,
    unlocked_balance,
    payout_total: u(XMR),
    min_outputs: 3,
    min_split_amount: XMR / 10,
    free_slots,
  };
  assert_eq!(plan_self_payments(&base(1, 7 * XMR, 14)), vec![2 * XMR, 2 * XMR]);
  assert_eq!(plan_self_payments(&base(2, 7 * XMR, 14)), vec![(6 * XMR) / 4]);
  assert_eq!(plan_self_payments(&base(3, 7 * XMR, 14)), Vec::<u64>::new());
  assert_eq!(plan_self_payments(&base(1, 7 * XMR, 1)).len(), 1);
  assert_eq!(plan_self_payments(&base(1, XMR + XMR / 4, 14)), vec![XMR / 8]);
  assert_eq!(plan_self_payments(&base(1, XMR + XMR / 20, 14)), Vec::<u64>::new());
  assert_eq!(plan_self_payments(&base(0, 7 * XMR, 14)), Vec::<u64>::new());
}

// ---------------------------------------------------------------------------------------------------
// leader per time slot (SG-16)
// ---------------------------------------------------------------------------------------------------

fn sorted_set() -> Vec<String> {
  vec![test_address(2), test_address(1), test_address(0)]
}

// exactly one signer is leader in every slot, and the role rotates through the sorted set
#[test]
fn exactly_one_signer_is_leader_in_every_slot_and_the_role_rotates() {
  let sorted = sorted_set();
  for slot in 0..30i64 {
    let t = slot * 60_000 + 5_000;
    assert_eq!(
      test_addresses()[..3]
        .iter()
        .filter(|a| is_leader_now(&sorted, a, t, 60).unwrap())
        .count(),
      1
    );
    assert_eq!(leader_of(&sorted, slot_of(t, 60)).unwrap(), sorted[(slot % 3) as usize]);
  }
}

// a proposal is accepted only from the leader of the current slot, with a small clock tolerance
#[test]
fn a_proposal_is_accepted_only_from_the_leader_of_the_current_slot() {
  let sorted = sorted_set();
  let now = 100 * 60_000 + 30_000;
  let of = |slot: i64| leader_of(&sorted, slot).unwrap();
  assert!(accepts_leader(&sorted, &of(100), 100, now, 60, 2));
  assert!(!accepts_leader(&sorted, &of(101), 100, now, 60, 2));
  assert!(!accepts_leader(&sorted, &of(101), 101, now, 60, 2));
  assert!(!accepts_leader(&sorted, &of(99), 99, now, 60, 2));
  assert!(accepts_leader(&sorted, &of(101), 101, 101 * 60_000 - 1_000, 60, 2));
  assert!(!accepts_leader(&sorted, &of(101), 101, 101 * 60_000 - 3_000, 60, 2));
}

// ---------------------------------------------------------------------------------------------------
// address validation (SG-15)
// ---------------------------------------------------------------------------------------------------

fn decide(address: &str, amount: u64) -> Decision {
  decide_withdrawal(address, Network::Mainnet, &vault_keys(), &u(amount), MAX_FEE).unwrap()
}
fn refund_reason(d: Decision) -> String {
  match d {
    Decision::Refund { reason } => reason,
    Decision::Pay => panic!("expected a refund"),
  }
}

#[test]
fn a_wrong_network_address_a_bad_checksum_and_a_malformed_string_are_refunded() {
  assert!(refund_reason(decide(&xmr_address_of(0, Network::Testnet, AddressType::Standard), XMR)).contains("testnet"));
  refund_reason(decide(
    &xmr_address_of(0, Network::Stagenet, AddressType::Standard),
    XMR,
  ));
  let good = xmr_address(0);
  let bad = format!(
    "{}{}",
    &good[..good.len() - 1],
    if good.ends_with('1') { '2' } else { '1' }
  );
  assert!(refund_reason(decide(&bad, XMR)).contains("checksum"));
  refund_reason(decide(&"4".repeat(95), XMR));
  assert_eq!(decide(&good, XMR), Decision::Pay);
  assert_eq!(decide(&integrated_address(2), XMR), Decision::Pay);
  assert_eq!(
    decide(&xmr_address_of(1, Network::Mainnet, AddressType::Subaddress), XMR),
    Decision::Pay
  );
}

#[test]
fn a_withdrawal_whose_amount_does_not_exceed_the_largest_fee_share_is_refunded() {
  assert!(refund_reason(decide(&xmr_address(0), MAX_FEE)).contains("fee share"));
  assert_eq!(decide(&xmr_address(0), MAX_FEE + 1), Decision::Pay);
}

// an address of the vault itself (primary or any subaddress) is refunded, never paid
#[test]
fn an_address_of_the_vault_itself_is_refunded_never_paid() {
  let keys = vault_keys();
  let route = derive_subaddress(&DeriveSubaddressParams {
    spend_pub: BytesLike::Hex(&keys.spend_pub),
    view_priv: BytesLike::Hex(&keys.view_priv),
    major: 0,
    minor: 5,
    network: Network::Mainnet,
  })
  .unwrap();
  assert!(belongs_to_vault(&route, &keys).unwrap());
  assert!(belongs_to_vault(&keys.address, &keys).unwrap());
  assert!(!belongs_to_vault(&xmr_address_of(1, Network::Mainnet, AddressType::Subaddress), &keys).unwrap());
  refund_reason(decide(&route, XMR));
  refund_reason(decide(&keys.address, XMR));
}

// ---------------------------------------------------------------------------------------------------
// the check before co-signing (SG-18)
// ---------------------------------------------------------------------------------------------------

fn two() -> SetPlan {
  plan_of(&[("1", 0, 2 * XMR), ("2", 1, 3 * XMR)])
}
fn same(_: &mut TransferDescription) {}

// accepts a set that pays exactly the plan: amount - feeShare each, change to the vault
#[test]
fn accepts_a_set_that_pays_exactly_the_plan() {
  let plan = two();
  let r = ok(check(&plan, &describe_tx(&plan, same)));
  assert_eq!(r.fee, FEE);
  assert_eq!(r.shares, vec![1_500_000_001, 1_500_000_000]);
  assert_eq!(
    r.inputs,
    vec![store::SetInput {
      pubkey: input().pubkey,
      key_image: input().key_image
    }]
  );
  // The id identifies the proposal: recipients in another order give the same id, another extra a different one.
  let reordered = ok(check(&plan, &describe_tx(&plan, |d| d.recipients.reverse())));
  assert_eq!(r.set_id, reordered.set_id);
  let other_key = ok(check(
    &plan,
    &describe_tx(&plan, |d| d.extra = format!("01{}", "cd".repeat(32))),
  ));
  assert_ne!(r.set_id, other_key.set_id);
}

#[test]
fn refuses_an_extra_recipient() {
  let plan = two();
  let d = describe_tx(&plan, |d| {
    d.recipients.push(Recipient {
      address: xmr_address(3),
      amount: XMR,
    });
    d.change_amount -= XMR;
  });
  assert_eq!(bad(check(&plan, &d)), ("extra-recipient".to_string(), true));
}

// refuses a wrong amount (more or less than amount - feeShare)
#[test]
fn refuses_a_wrong_amount() {
  let plan = two();
  let more = describe_tx(&plan, |d| {
    d.recipients[0].amount += 1;
    d.change_amount -= 1;
  });
  assert_eq!(bad(check(&plan, &more)), ("wrong-amount".to_string(), true));
  let less = describe_tx(&plan, |d| {
    d.recipients[0].amount -= 1;
    d.change_amount += 1;
  });
  assert_eq!(bad(check(&plan, &less)), ("wrong-amount".to_string(), true));
}

#[test]
fn refuses_a_set_that_leaves_a_planned_payout_out() {
  let plan = two();
  let d = describe_tx(&plan, |d| {
    let dropped = d.recipients.pop().unwrap();
    d.change_amount += dropped.amount;
  });
  assert_eq!(bad_code(check(&plan, &d)), "missing-recipient");
}

#[test]
fn refuses_a_fee_above_max_fee_per_payout_and_a_payout_the_fee_would_consume() {
  let plan = two();
  assert_eq!(
    bad(check_with(
      &plan,
      &[describe_tx(&plan, same)],
      &[input()],
      1_500_000_000
    )),
    ("fee-too-high".to_string(), false)
  );
  let tiny = plan_of(&[("1", 0, FEE)]);
  assert_eq!(bad_code(check(&tiny, &describe_tx(&tiny, same))), "fee-exceeds-amount");
}

#[test]
fn refuses_change_that_does_not_return_to_the_vault() {
  let plan = two();
  assert_eq!(
    bad(check(&plan, &describe_tx(&plan, |d| d.change_address = xmr_address(3)))),
    ("change-not-to-vault".to_string(), true)
  );
}

// refuses the vault address as a recipient unless self-payments are planned, and bounds them
#[test]
fn refuses_the_vault_address_as_a_recipient_unless_self_payments_are_planned() {
  let plan = two();
  let with_self = SetPlan {
    self_payments: vec![(XMR / 2).to_string()],
    ..plan.clone()
  };
  ok(check(&with_self, &describe_tx(&with_self, same)));
  assert_eq!(
    bad_code(check(&plan, &describe_tx(&with_self, same))),
    "extra-recipient"
  );
  assert_eq!(
    bad_code(check(&with_self, &describe_tx(&plan, same))),
    "missing-recipient"
  );
  let dust = SetPlan {
    self_payments: vec!["1000".to_string()],
    ..plan.clone()
  };
  assert_eq!(bad_code(check(&dust, &describe_tx(&dust, same))), "self-payments");
  let many = SetPlan {
    self_payments: vec![XMR.to_string(); 4],
    ..plan.clone()
  };
  assert_eq!(bad_code(check(&many, &describe_tx(&many, same))), "self-payments");
}

// refuses inputs that are not spendable vault outputs in the signer's own wallet
#[test]
fn refuses_inputs_that_are_not_spendable_vault_outputs() {
  let plan = two();
  let d = describe_tx(&plan, same);
  let with = |outputs: &[VaultOutput]| bad_code(check_with(&plan, std::slice::from_ref(&d), outputs, 10_000_000_000));
  assert_eq!(with(&[]), "unknown-input");
  assert_eq!(
    with(&[output(1, |o| {
      o.amount = 10 * XMR;
      o.spent = true;
    })]),
    "unknown-input"
  );
  assert_eq!(
    with(&[output(1, |o| {
      o.amount = 10 * XMR;
      o.key_image = String::new();
    })]),
    "unknown-input"
  );
  assert_eq!(with(&[output(1, |o| o.amount = 11 * XMR)]), "unknown-input");
  let twice = describe_tx(&plan, |d| {
    let again = d.sources.clone();
    d.sources.extend(again);
  });
  assert_eq!(bad_code(check(&plan, &twice)), "input-twice");
}

// refuses a time lock, two transactions in one set, an odd ring size, a fee that is not inputs minus outputs
#[test]
fn refuses_a_time_lock_two_transactions_an_odd_ring_size_a_wrong_fee() {
  let plan = two();
  assert_eq!(
    bad(check(&plan, &describe_tx(&plan, |d| d.unlock_time = 100))),
    ("unlock-time".to_string(), true)
  );
  let d = describe_tx(&plan, same);
  assert_eq!(
    bad(check_with(&plan, &[d.clone(), d], &[input()], 10_000_000_000)),
    ("tx-count".to_string(), true)
  );
  assert_eq!(bad_code(check_with(&plan, &[], &[input()], 10_000_000_000)), "tx-count");
  assert_eq!(
    bad_code(check(&plan, &describe_tx(&plan, |d| d.ring_size = 11))),
    "shape"
  );
  assert_eq!(
    bad_code(check(&plan, &describe_tx(&plan, |d| d.fee = FEE - 1))),
    "fee-mismatch"
  );
}

// refuses a plan with a wrong-network address, the same address twice, too many destinations, or no withdrawal
#[test]
fn refuses_a_plan_with_a_wrong_network_address_the_same_address_twice_too_many_or_none() {
  let wrong = SetPlan {
    withdrawals: vec![PlanItem {
      id: "1".to_string(),
      address: xmr_address_of(0, Network::Testnet, AddressType::Standard),
      amount: XMR.to_string(),
    }],
    self_payments: Vec::new(),
  };
  assert_eq!(bad_code(check(&wrong, &describe_tx(&wrong, same))), "bad-address");
  let twice = plan_of(&[("1", 0, XMR), ("2", 0, XMR)]);
  assert_eq!(bad_code(check(&twice, &describe_tx(&twice, same))), "address-twice");
  let same_id = plan_of(&[("1", 0, XMR), ("1", 1, XMR)]);
  assert_eq!(bad_code(check(&same_id, &describe_tx(&same_id, same))), "duplicate-id");
  let sixteen = SetPlan {
    withdrawals: (0..16u64)
      .map(|i| PlanItem {
        id: (i + 1).to_string(),
        address: xmr_address(i),
        amount: XMR.to_string(),
      })
      .collect(),
    self_payments: Vec::new(),
  };
  assert_eq!(bad_code(check(&sixteen, &describe_tx(&sixteen, same))), "too-many");
  let none = SetPlan {
    withdrawals: Vec::new(),
    self_payments: vec![XMR.to_string()],
  };
  assert_eq!(bad_code(check(&none, &describe_tx(&two(), same))), "empty-plan");
}

#[test]
fn an_integrated_address_must_be_alone_and_carry_its_own_payment_id() {
  let alone = SetPlan {
    withdrawals: vec![PlanItem {
      id: "1".to_string(),
      address: integrated_address(0),
      amount: (2 * XMR).to_string(),
    }],
    self_payments: Vec::new(),
  };
  ok(check(
    &alone,
    &describe_tx(&alone, |d| d.payment_id = "0102030405060708".to_string()),
  ));
  ok(check(&alone, &describe_tx(&alone, same)));
  assert_eq!(
    bad_code(check(
      &alone,
      &describe_tx(&alone, |d| d.payment_id = "ffffffffffffffff".to_string())
    )),
    "payment-id"
  );
  let mut mixed = alone.clone();
  mixed.withdrawals.push(PlanItem {
    id: "2".to_string(),
    address: xmr_address(1),
    amount: XMR.to_string(),
  });
  assert_eq!(
    bad_code(check(&mixed, &describe_tx(&mixed, same))),
    "integrated-not-alone"
  );
  let plan = two();
  assert_eq!(
    bad_code(check(
      &plan,
      &describe_tx(&plan, |d| d.payment_id = "0102030405060708".to_string())
    )),
    "payment-id"
  );
}

// ---------------------------------------------------------------------------------------------------
// withdrawal reader (SG-14, SG-15)
// ---------------------------------------------------------------------------------------------------

#[test]
fn takes_a_request_only_after_evm_confirmations() {
  let r = rig(0);
  r.bed.evm.request_at(1, u(XMR), &xmr_address(0), 998);
  r.reader.sync().unwrap();
  assert!(r.bed.ctx.store.withdrawal(&u(1)).unwrap().is_none());
  r.bed.evm.s().chain.block = 1001;
  refresh_chain(&r.bed);
  r.reader.sync().unwrap();
  let w = r.bed.ctx.store.withdrawal(&u(1)).unwrap().unwrap();
  assert_eq!(
    (w.amount, w.decision, w.chain_status),
    (u(XMR), store::Decision::Pay, ChainStatus::Pending)
  );
}

#[test]
fn survives_a_restart_without_loss_or_duplication() {
  let store_path = temp_store("sg-reader");
  let a = rig_with(0, &[], Some(store_path.clone()));
  a.bed.evm.request_at(1, u(XMR), &xmr_address(0), 900);
  a.bed.evm.request_at(2, u(XMR), &xmr_address(1), 998);
  a.reader.sync().unwrap();
  assert_eq!(
    a.bed.ctx.store.get_meta("withdrawal_cursor").unwrap().as_deref(),
    Some("997")
  );
  a.bed.ctx.store.close().unwrap();

  let b = rig_with(0, &[], Some(store_path));
  let (requests, withdrawals) = {
    let s = a.bed.evm.s();
    (s.requests.clone(), s.withdrawals.clone())
  };
  {
    let mut s = b.bed.evm.s();
    s.requests = requests;
    s.withdrawals = withdrawals;
  }
  b.bed.evm.request_at(3, u(XMR), &xmr_address(2), 999);
  b.bed.evm.s().chain.block = 1010;
  refresh_chain(&b.bed);
  b.reader.sync().unwrap();
  b.reader.sync().unwrap();
  assert_eq!(*b.spy.asked.lock().unwrap(), vec![(998, 1007)]);
  assert_eq!(
    b.bed
      .ctx
      .store
      .pending_withdrawals(store::Decision::Pay)
      .unwrap()
      .iter()
      .map(|w| w.id)
      .collect::<Vec<_>>(),
    vec![u(1), u(2), u(3)]
  );
}

// signs Refund for an unpayable address, once per epoch, and only while the request is Pending and unchanged
#[test]
fn signs_refund_for_an_unpayable_address_once_per_epoch_only_while_pending_and_unchanged() {
  let r = rig(0);
  let store = &r.bed.ctx.store;
  r.bed
    .evm
    .request(1, u(XMR), &xmr_address_of(0, Network::Testnet, AddressType::Standard));
  r.bed.evm.request(2, u(XMR), &xmr_address(1));
  r.bed.evm.request(3, u(XMR), &vault_keys().address);
  r.reader.sync().unwrap();
  r.reader.sync().unwrap();
  let w1 = store.withdrawal(&u(1)).unwrap().unwrap();
  assert_eq!(w1.decision, store::Decision::Refund);
  let signed = r.bed.evm.s().signed_messages.clone();
  let hash3 = r.chain_hash(3);
  assert_eq!(
    signed,
    vec![
      BridgeMessage::Refund {
        id: u(1),
        request_hash: request_hash_of(&w1),
        epoch: 1
      },
      BridgeMessage::Refund {
        id: u(3),
        request_hash: hash3,
        epoch: 1
      },
    ]
  );
  // The hash this signer computes is the hash the bridge stores; the ids are committed to a refund for good.
  assert_eq!(request_hash_of(&w1), r.chain_hash(1));
  assert_eq!(store.withdrawal_lock(&u(1)).unwrap(), Some(LockKind::Refund));
  assert_eq!(store.withdrawal_lock(&u(2)).unwrap(), None);
  assert_eq!(store.refund_sig(&u(2), 1).unwrap(), None);

  // A request whose on-chain data differs from the event that was read is not refunded.
  r.bed.evm.request_at(
    4,
    u(XMR),
    &xmr_address_of(0, Network::Stagenet, AddressType::Standard),
    999,
  );
  r.bed.evm.s().chain.block = 1010;
  refresh_chain(&r.bed);
  r.reader.sync().unwrap();
  r.bed.evm.s().chain.epoch = 2;
  r.bed.evm.s().withdrawals.get_mut(&u(1)).unwrap().amount = u(2 * XMR);
  r.set_status(3, WithdrawalStatus::Refunded);
  refresh_chain(&r.bed);
  r.reader.sync().unwrap();
  assert_eq!(store.refund_sig(&u(1), 2).unwrap(), None);
  assert_eq!(store.refund_sig(&u(3), 2).unwrap(), None);
  assert!(store.refund_sig(&u(4), 2).unwrap().is_some());
  assert_eq!(
    store.withdrawal(&u(3)).unwrap().unwrap().chain_status,
    ChainStatus::Refunded
  );
}

// ---------------------------------------------------------------------------------------------------
// co-signer (SG-18, SG-19)
// ---------------------------------------------------------------------------------------------------

/// `beforeEach` of the co-signer tests.
fn cosigner_with(env: EnvList<'_>, store_path: Option<String>) -> (Rig, i64) {
  let r = rig_with(1, env, store_path);
  let slot = slot_led_by(&r, 0);
  requests(&r, &[(1, 0, 2 * XMR), (2, 1, 3 * XMR), (3, 2, XMR)]);
  no_conflicts(&r);
  (r, slot)
}
fn cosigner() -> (Rig, i64) {
  cosigner_with(&[], None)
}

// signs a set that passes, and the record exists before the wallet is asked to sign
#[test]
fn signs_a_set_that_passes_and_the_record_exists_before_the_wallet_is_asked_to_sign() {
  if rounds() {
    return;
  }
  let (r, slot) = cosigner();
  let p = proposal(&r, &two(), slot);
  let (store, set_id) = (Arc::clone(&r.bed.ctx.store), p.set_id.clone());
  r.bed.vault.s().on_sign = Some(Arc::new(move || {
    let s = store.get_set(&set_id).unwrap().unwrap();
    assert_eq!((s.state, s.role), (SetState::Signing, SetRole::Cosigner));
    assert_eq!(store.bound_set(&u(1)).unwrap().unwrap().set_id, set_id);
    assert_eq!(store.bound_set(&u(2)).unwrap().unwrap().set_id, set_id);
  }));
  assert_eq!(
    r.call(entry(), &p.body(), &leader()).unwrap(),
    json!({ "txSet": "c0ffeeaa", "txid": hex32(0x7777) })
  );
  let s = r.set(&p.set_id);
  assert_eq!(
    (s.state, s.txset.as_deref(), s.complete, s.txid_own, s.fee),
    (SetState::Signed, Some("c0ffeeaa"), true, true, FEE)
  );
  assert_eq!(r.sign_calls(), 1);
}

#[test]
fn refuses_a_proposal_from_anyone_but_the_leader_of_the_current_slot() {
  let (r, slot) = cosigner();
  let p = proposal(&r, &two(), slot);
  assert_eq!(code(r.call(entry(), &p.body(), &test_address(2))), "not-leader");
  let mut later = p.body();
  later["slot"] = json!(slot + 1);
  assert_eq!(code(r.call(entry(), &later, &leader())), "not-leader");
  assert_eq!(
    code(r.call("sync/export", &export_body(&r, slot, 100, "x", &[]), &test_address(2))),
    "not-leader"
  );
  assert_eq!(r.sign_calls(), 0);
}

#[test]
fn refuses_a_set_with_an_extra_recipient_and_reports_the_leader() {
  let (r, slot) = cosigner();
  let plan = two();
  let d = describe_tx(&plan, |d| {
    d.recipients.push(Recipient {
      address: xmr_address(4 + 1),
      amount: XMR,
    });
    d.change_amount -= XMR;
  });
  let p = proposal(&r, &plan, slot);
  r.bed.vault.s().descriptions.insert(p.tx_set.clone(), vec![d]);
  assert_eq!(code(r.call(entry(), &p.body(), &leader())), "extra-recipient");
  assert_eq!(*r.bad_proposals.lock().unwrap(), vec!["extra-recipient"]);
  assert_eq!(r.sign_calls(), 0);
  assert_eq!(r.bound(1), None);
}

// refuses a wrong amount, a fee above the maximum, and change that leaves the vault
#[test]
fn refuses_a_wrong_amount_a_fee_above_the_maximum_and_change_that_leaves_the_vault() {
  let (r, slot) = cosigner();
  let plan = two();
  let too_much = describe_tx(&plan, |d| {
    d.recipients[0].amount += 5;
    d.change_amount -= 5;
  });
  let p = proposal(&r, &plan, slot);
  r.bed.vault.s().descriptions.insert(p.tx_set.clone(), vec![too_much]);
  assert_eq!(code(r.call(entry(), &p.body(), &leader())), "wrong-amount");
  r.bed.vault.s().descriptions.insert(
    p.tx_set.clone(),
    vec![describe_tx(&plan, |d| d.change_address = xmr_address(3))],
  );
  assert_eq!(code(r.call(entry(), &p.body(), &leader())), "change-not-to-vault");
  let strict = rig_with(1, &[("MAX_FEE_PER_PAYOUT", Some("1000"))], None);
  let strict_slot = slot_led_by(&strict, 0);
  requests(&strict, &[(1, 0, 2 * XMR), (2, 1, 3 * XMR)]);
  assert_eq!(
    code(strict.call(entry(), &proposal(&strict, &plan, strict_slot).body(), &leader())),
    "fee-too-high"
  );
  assert!(strict.bad_proposals.lock().unwrap().is_empty());
  assert_eq!(r.sign_calls(), 0);
}

// refuses an unknown withdrawal, one that is not Pending, one whose data changed, and one this signer refunds
#[test]
fn refuses_an_unknown_withdrawal_one_not_pending_one_changed_and_one_this_signer_refunds() {
  let (r, slot) = cosigner();
  let plan = two();
  let unknown = plan_of(&[("1", 0, 2 * XMR), ("9", 3, XMR)]);
  let (c, _, data) = refusal(r.call(entry(), &proposal(&r, &unknown, slot).body(), &leader()));
  assert_eq!((c.as_str(), &data["ids"]), ("plan", &json!(["9"])));

  r.set_status(2, WithdrawalStatus::Paid);
  let (c, _, data) = refusal(r.call(entry(), &proposal(&r, &plan, slot).body(), &leader()));
  assert_eq!((c.as_str(), &data["ids"]), ("plan", &json!(["2"])));
  r.set_status(2, WithdrawalStatus::Pending);
  r.bed.evm.s().withdrawals.get_mut(&u(2)).unwrap().amount = u(4 * XMR);
  let (c, _, data) = refusal(r.call(entry(), &proposal(&r, &plan, slot).body(), &leader()));
  assert_eq!((c.as_str(), &data["ids"]), ("plan", &json!(["2"])));

  r.bed
    .evm
    .request(5, u(XMR), &xmr_address_of(0, Network::Testnet, AddressType::Standard));
  r.reader.sync().unwrap();
  let body = json!({ "slot": slot, "setId": "x", "txSet": "c0ffee", "withdrawalIds": ["5"], "selfPayments": [] });
  assert_eq!(code(r.call(entry(), &body, &leader())), "plan");
  assert_eq!(r.sign_calls(), 0);
}

// the co-signer uses its own amount and address for each id, not the leader's
#[test]
fn the_co_signer_uses_its_own_amount_and_address_for_each_id_not_the_leaders() {
  let (r, slot) = cosigner();
  // The leader "plans" id 1 with a larger amount; the transaction pays that larger amount.
  let inflated = plan_of(&[("1", 0, 5 * XMR)]);
  let p = proposal(&r, &inflated, slot);
  assert_eq!(code(r.call(entry(), &p.body(), &leader())), "wrong-amount");
  assert_eq!(*r.bad_proposals.lock().unwrap(), vec!["wrong-amount"]);
}

// never pays twice: a second set for a withdrawal already signed for is refused, also after a restart
#[test]
fn never_pays_twice_a_second_set_is_refused_also_after_a_restart() {
  let store_path = temp_store("sg-twice");
  let (r, slot) = cosigner_with(&[], Some(store_path.clone()));
  let plan = two();
  co_sign_as(&r, &proposal(&r, &plan, slot), 1).unwrap();
  assert_eq!(r.sign_calls(), 1);

  // A replacement that pays withdrawal 2 again, together with a new one.
  let second = plan_of(&[("2", 1, 3 * XMR), ("3", 2, XMR)]);
  let other_extra = |d: &mut TransferDescription| d.extra = format!("01{}", "cd".repeat(32));
  let (c, _, data) = refusal(r.call(
    entry(),
    &proposal_as(&r, &second, slot, "beef", other_extra).body(),
    &leader(),
  ));
  assert_eq!((c.as_str(), &data), ("bound", &json!({ "ids": ["2"] })));
  assert_eq!(
    code(r.call("sync/export", &export_body(&r, slot, 100, "x", &["2"]), &leader())),
    "outputs-differ"
  );
  r.bed.ctx.store.close().unwrap();

  let again = rig_with(1, &[], Some(store_path));
  let later_slot = slot_led_by(&again, 0);
  let withdrawals = r.bed.evm.s().withdrawals.clone();
  again.bed.evm.s().withdrawals = withdrawals;
  no_conflicts(&again);
  let (c, _, data) = refusal(again.call(
    entry(),
    &proposal_as(&again, &second, later_slot, "beef", other_extra).body(),
    &leader(),
  ));
  assert_eq!((c.as_str(), &data), ("bound", &json!({ "ids": ["2"] })));
  assert!(again
    .calls_with(|c| c.starts_with("sign") || c.starts_with("commit"))
    .is_empty());
  assert_eq!(again.bound(3), None);
  // Asked by another signer, it reports the binding.
  assert_eq!(
    again
      .call(
        "payout/conflicts",
        &json!({ "setId": "other", "ids": ["1", "2", "3"] }),
        &test_address(2)
      )
      .unwrap(),
    json!({ "bound": ["1", "2"] })
  );
}

// the same proposal again gets the stored signed set back; the wallet is not asked twice
#[test]
fn the_same_proposal_again_gets_the_stored_signed_set_back() {
  if rounds() {
    return;
  }
  let (r, slot) = cosigner();
  let p = proposal(&r, &two(), slot);
  let first = r.call(entry(), &p.body(), &leader()).unwrap();
  assert_eq!(r.call(entry(), &p.body(), &leader()).unwrap(), first);
  assert_eq!(r.sign_calls(), 1);
}

#[test]
fn refuses_when_another_signer_reports_the_withdrawals_bound_to_a_different_set() {
  let (r, slot) = cosigner();
  r.bed
    .peers
    .set("payout/conflicts", |_, _| Ok(json!({ "bound": ["1"] })));
  assert_eq!(
    code(r.call(entry(), &proposal(&r, &two(), slot).body(), &leader())),
    "peer-conflict"
  );
  assert_eq!(r.sign_calls(), 0);
  assert_eq!(r.bound(1), None);
}

#[test]
fn with_payout_require_all_peers_an_unreachable_signer_stops_the_signature() {
  let strict = rig_with(1, &[("PAYOUT_REQUIRE_ALL_PEERS", Some("true"))], None);
  let s = slot_led_by(&strict, 0);
  requests(&strict, &[(1, 0, 2 * XMR), (2, 1, 3 * XMR)]);
  assert_eq!(
    code(strict.call(entry(), &proposal(&strict, &two(), s).body(), &leader())),
    "peer-unreachable"
  );
}

// when the wallet refuses to sign, nothing stays bound; while the bridge is paused nothing is signed
#[test]
fn when_the_wallet_refuses_to_sign_nothing_stays_bound_while_paused_nothing_is_signed() {
  if rounds() {
    return;
  }
  let (r, slot) = cosigner();
  let plan = two();
  let p = proposal(&r, &plan, slot);
  r.bed.vault.fail("sign_transfer", Error::other("stale data"));
  assert_eq!(code(r.call(entry(), &p.body(), &leader())), "sign-failed");
  assert_eq!(r.set(&p.set_id).state, SetState::Failed);
  assert_eq!(r.bound(1), None);

  r.bed.evm.s().chain.paused = true;
  refresh_chain(&r.bed);
  assert_eq!(
    code(r.call(entry(), &proposal_as(&r, &plan, slot, "feed", same).body(), &leader())),
    "paused"
  );
}

// refund and payout exclude each other: an id this signer committed to a refund is never co-signed, and the reverse
#[test]
fn refund_and_payout_exclude_each_other() {
  let (r, slot) = cosigner();
  let store = &r.bed.ctx.store;
  store.lock_withdrawal(&u(2), LockKind::Refund).unwrap();
  let (c, _, data) = refusal(r.call(entry(), &proposal(&r, &two(), slot).body(), &leader()));
  assert_eq!((c.as_str(), &data["ids"]), ("plan", &json!(["2"])));
  assert_eq!(r.sign_calls(), 0);
  let single = plan_of(&[("1", 0, 2 * XMR)]);
  r.call(entry(), &proposal_as(&r, &single, slot, "feed", same).body(), &leader())
    .unwrap();
  assert_eq!(store.withdrawal_lock(&u(1)).unwrap(), Some(LockKind::Payout));
  assert!(store.lock_withdrawal(&u(1), LockKind::Refund).is_err());
}

// signs no payout while its own solvency alarm is raised, and reports the plan as objected
#[test]
fn signs_no_payout_while_its_own_solvency_alarm_is_raised_and_reports_the_plan_as_objected() {
  let (r, slot) = cosigner();
  r.bed.ctx.set_solvency_alarm(true);
  assert_eq!(
    code(r.call(entry(), &proposal(&r, &two(), slot).body(), &leader())),
    "solvency-alarm"
  );
  let digest = outputs_digest(&r.bed.vault.s().outputs);
  assert_eq!(
    r.call(
      "sync/export",
      &export_body(&r, slot, 100, &digest, &["1", "2"]),
      &leader()
    )
    .unwrap(),
    json!({ "info": "ab", "objections": ["1", "2"] })
  );
  assert_eq!(r.sign_calls(), 0);
}

// info exchange: exports once per slot, only at the leader's height and with identical outputs
#[test]
fn info_exchange_exports_once_per_slot_only_at_the_leaders_height_and_with_identical_outputs() {
  let (r, slot) = cosigner();
  let l = leader();
  let digest = outputs_digest(&r.bed.vault.s().outputs);
  assert_eq!(
    code(r.call("sync/export", &export_body(&r, slot, 99, &digest, &[]), &l)),
    "height"
  );
  assert_eq!(
    code(r.call("sync/export", &export_body(&r, slot, 100, "other", &[]), &l)),
    "outputs-differ"
  );
  // Withdrawals this signer would not co-sign are reported, but the exchange itself still happens.
  assert_eq!(
    r.call("sync/export", &export_body(&r, slot, 100, &digest, &["1", "9"]), &l)
      .unwrap(),
    json!({ "info": "ab", "objections": ["9"] })
  );
  assert_eq!(
    code(r.call("sync/export", &export_body(&r, slot, 100, &digest, &[]), &l)),
    "already-exported"
  );
  // Sync data is keyed by the signer it comes from; anything else is refused.
  assert!(r
    .call("sync/import", &json!({ "slot": slot, "infos": ["ab"] }), &l)
    .is_err());
  assert_eq!(
    code(r.call(
      "sync/import",
      &json!({ "slot": slot, "infos": { "0x00000000000000000000000000000000000000aa": "ab" } }),
      &l
    )),
    "malformed"
  );
  assert_eq!(
    code(r.call(
      "sync/import",
      &json!({ "slot": slot, "infos": { l.as_str(): "not hex" } }),
      &l
    )),
    "malformed"
  );
  assert_eq!(
    code(r.call("sync/import", &json!({ "slot": slot, "infos": {} }), &l)),
    "infos"
  );
  assert_eq!(r.synced.load(Ordering::SeqCst), 0);
  assert_eq!(
    r.call(
      "sync/import",
      &json!({ "slot": slot, "infos": { l.as_str(): "ab" } }),
      &l
    )
    .unwrap(),
    json!({ "outputs": 1 })
  );
  assert_eq!(r.synced.load(Ordering::SeqCst), 1);
  assert_eq!(
    code(r.call(
      "sync/import",
      &json!({ "slot": slot + 3, "infos": { l.as_str(): "ab" } }),
      &l
    )),
    "not-leader"
  );
}

// ---------------------------------------------------------------------------------------------------
// leader round (SG-16, SG-19, SG-20)
// ---------------------------------------------------------------------------------------------------

const SIGNED_SET: &str = "c0ffeeaa";

fn leader_rig(count: u64) -> (Rig, i64) {
  let r = rig_with(0, &[("MIN_UNLOCKED_OUTPUTS", Some("1"))], None);
  let slot = slot_led_by(&r, 0);
  let items: Vec<(u64, u64, u64)> = (0..count).map(|i| (i + 1, i, XMR / 2)).collect();
  requests(&r, &items);
  (r, slot)
}
fn half_plan(n: u64) -> SetPlan {
  SetPlan {
    withdrawals: (0..n)
      .map(|i| PlanItem {
        id: (i + 1).to_string(),
        address: xmr_address(i),
        amount: (XMR / 2).to_string(),
      })
      .collect(),
    self_payments: Vec::new(),
  }
}
/// Scripts the mock wallet for a payout of the first `n` withdrawals; returns the set id.
fn script(r: &Rig, n: u64) -> String {
  let plan = half_plan(n);
  let d = describe_tx(&plan, same);
  let mut v = r.bed.vault.s();
  v.descriptions.insert("c0ffee".to_string(), vec![d.clone()]);
  v.descriptions.insert(SIGNED_SET.to_string(), vec![d.clone()]);
  v.propose_result = Ok(ProposedTransfer {
    tx_set: "c0ffee".to_string(),
    fee: FEE,
    amounts_by_dest: d.recipients.iter().map(|x| x.amount).collect(),
    key_images: vec![input().key_image],
  });
  set_id_of(&plan, &d)
}
fn online(r: &Rig) {
  r.bed.peers.set("sync/export", |_, _| Ok(json!({ "info": "ab" })));
  r.bed.peers.set("sync/import", |_, _| Ok(json!({ "outputs": 1 })));
}
fn proposes(r: &Rig) -> usize {
  r.calls_with(|c| c.starts_with("propose")).len()
}

#[test]
fn only_the_leader_of_the_slot_proposes_and_only_one_round_per_slot() {
  let rigs: Vec<Rig> = (0..3)
    .map(|i| rig_with(i, &[("MIN_UNLOCKED_OUTPUTS", Some("1"))], None))
    .collect();
  slot_led_by(&rigs[0], 2);
  let t = rigs[0].bed.clock.get();
  for x in &rigs {
    x.at(t);
    requests(x, &[(1, 0, XMR / 2)]);
    online(x);
    script(x, 1);
    x.bed.peers.set("payout/sign", |_, _| {
      Ok(json!({ "txSet": SIGNED_SET, "txid": hex32(0x7777) }))
    });
    x.processor.leader_round().unwrap();
    x.processor.leader_round().unwrap();
  }
  assert_eq!(rigs.iter().map(proposes).collect::<Vec<_>>(), vec![0, 0, 1]);
  assert_eq!(
    rigs
      .iter()
      .map(|x| x.calls_with(|c| c == "export").len())
      .collect::<Vec<_>>(),
    vec![0, 0, 1]
  );
}

// pays a batch of at most 15, with the fee charged to the payouts only, and submits after M signatures
#[test]
fn pays_a_batch_of_at_most_15_fee_charged_to_the_payouts_only_and_submits_after_m_signatures() {
  if rounds() {
    return;
  }
  let (r, _) = leader_rig(20);
  online(&r);
  let set_id = script(&r, 15);
  let asked: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
  let (seen, want) = (Arc::clone(&asked), set_id.clone());
  r.bed.peers.set("payout/sign", move |to, body| {
    seen.lock().unwrap().push(to.to_string());
    assert_eq!(body["setId"], json!(want));
    assert_eq!(body["txSet"], "c0ffee");
    assert_eq!(
      body["withdrawalIds"],
      json!((1..=15).map(|i| i.to_string()).collect::<Vec<_>>())
    );
    assert_eq!(body["selfPayments"], json!([]));
    Ok(json!({ "txSet": SIGNED_SET, "txid": hex32(0x7777) }))
  });
  r.processor.leader_round().unwrap();
  let payers: Vec<String> = (0..15).map(|i| i.to_string()).collect();
  assert!(r.calls().contains(&format!("propose:15:{}", payers.join(","))));
  assert_eq!(asked.lock().unwrap().len(), 1);
  assert_eq!(r.calls_with(|c| c == "submit").len(), 1);
  let s = r.set(&set_id);
  assert_eq!(
    (s.role, s.state, s.complete, s.txid, s.tx_key),
    (
      SetRole::Leader,
      SetState::Signed,
      true,
      Some(hex32(0x7777)),
      Some("cd".repeat(32))
    )
  );
  assert_eq!(r.bound(15), Some(set_id));
  assert_eq!(r.bound(16), None);
  assert_eq!(r.synced.load(Ordering::SeqCst), 1);
}

// abandons a set every co-signer refused; keeps the withdrawals bound when an answer is unknown
#[test]
fn abandons_a_set_every_co_signer_refused_keeps_the_withdrawals_bound_when_an_answer_is_unknown() {
  if rounds() {
    return;
  }
  let (a, _) = leader_rig(1);
  online(&a);
  let sa = script(&a, 1);
  a.bed
    .peers
    .set("payout/sign", |_, _| Err(Error::refusal("height", "not synced")));
  a.processor.leader_round().unwrap();
  assert_eq!(a.set(&sa).state, SetState::Failed);
  assert_eq!(a.bound(1), None);
  assert!(!a.calls().contains(&"submit".to_string()));

  let (b, _) = leader_rig(1);
  online(&b);
  let sb = script(&b, 1);
  let n = AtomicI64::new(0);
  b.bed.peers.set("payout/sign", move |_, _| {
    if n.fetch_add(1, Ordering::SeqCst) == 0 {
      return Err(Error::other("timeout"));
    }
    Err(Error::refusal("height", "not synced"))
  });
  b.processor.leader_round().unwrap();
  let s = b.set(&sb);
  assert_eq!((s.state, s.complete), (SetState::Signed, false));
  assert_eq!(b.bound(1), Some(sb));
  // Bound: the next round leaves the withdrawal alone.
  slot_led_by(&b, 0);
  b.bed.clock.advance(180_000);
  slot_led_by(&b, 0);
  b.bed.vault.clear_calls();
  b.processor.leader_round().unwrap();
  assert_eq!(proposes(&b), 0);
}

// does not send a set that fails its own check, and does not accept a different set back
#[test]
fn does_not_send_a_set_that_fails_its_own_check_and_does_not_accept_a_different_set_back() {
  if rounds() {
    return;
  }
  let (a, _) = leader_rig(1);
  online(&a);
  script(&a, 1);
  a.bed.vault.s().descriptions.insert(
    "c0ffee".to_string(),
    vec![describe_tx(&plan_of(&[("1", 0, XMR / 2)]), |d| {
      d.change_address = xmr_address(3)
    })],
  );
  let asked = Arc::new(AtomicI64::new(0));
  let count = Arc::clone(&asked);
  a.bed.peers.set("payout/sign", move |_, _| {
    count.fetch_add(1, Ordering::SeqCst);
    Ok(json!({ "txSet": SIGNED_SET }))
  });
  a.processor.leader_round().unwrap();
  assert_eq!(asked.load(Ordering::SeqCst), 0);
  assert_eq!(a.bound(1), None);

  let (b, _) = leader_rig(1);
  online(&b);
  let sb = script(&b, 1);
  b.bed.vault.s().descriptions.insert(
    "0ddba11".to_string(),
    vec![describe_tx(&plan_of(&[("1", 3, XMR / 2)]), same)],
  );
  b.bed.peers.set("payout/sign", |_, _| Ok(json!({ "txSet": "0ddba11" })));
  b.processor.leader_round().unwrap();
  assert!(!b.calls().contains(&"submit".to_string()));
  let s = b.set(&sb);
  assert_eq!((s.state, s.complete), (SetState::Signed, false));
}

// leaves out withdrawals a peer reports as bound, and proposes nothing while paused
#[test]
fn leaves_out_withdrawals_a_peer_reports_as_bound_and_proposes_nothing_while_paused() {
  let (r, _) = leader_rig(2);
  r.bed.peers.set("sync/export", |to, _| {
    Ok(json!({ "info": "ab", "objections": if to == test_address(1) { json!(["1"]) } else { json!([]) } }))
  });
  r.bed.peers.set("sync/import", |_, _| Ok(json!({ "outputs": 1 })));
  let plan = SetPlan {
    withdrawals: vec![PlanItem {
      id: "2".to_string(),
      address: xmr_address(1),
      amount: (XMR / 2).to_string(),
    }],
    self_payments: Vec::new(),
  };
  let d = describe_tx(&plan, same);
  {
    let mut v = r.bed.vault.s();
    v.descriptions.insert("c0ffee".to_string(), vec![d.clone()]);
    v.descriptions.insert(SIGNED_SET.to_string(), vec![d.clone()]);
    v.propose_result = Ok(ProposedTransfer {
      tx_set: "c0ffee".to_string(),
      fee: FEE,
      amounts_by_dest: vec![d.recipients[0].amount],
      key_images: vec![input().key_image],
    });
  }
  // The plan travels in the first signing request of either backend shape.
  let first = |_: &str, body: &Value| {
    assert_eq!(body["withdrawalIds"], json!(["2"]));
    Ok(json!({ "txSet": SIGNED_SET, "txid": hex32(0x7777), "commitment": "bb" }))
  };
  r.bed.peers.set("payout/prepare", first);
  if rounds() {
    r.bed.peers.set("payout/sign", |_, _| Ok(json!({ "share": "ee" })));
  } else {
    r.bed.peers.set("payout/sign", first);
  }
  r.processor.leader_round().unwrap();
  assert_eq!(r.bound(1), None);
  assert!(r.bound(2).is_some());

  let (paused, _) = leader_rig(1);
  online(&paused);
  script(&paused, 1);
  paused.bed.evm.s().chain.paused = true;
  refresh_chain(&paused.bed);
  paused.processor.leader_round().unwrap();
  assert!(paused
    .calls_with(|c| c.starts_with("propose") || c == "export")
    .is_empty());

  // The same while this signer's own solvency alarm is raised.
  let (alarmed, _) = leader_rig(1);
  online(&alarmed);
  script(&alarmed, 1);
  alarmed.bed.ctx.set_solvency_alarm(true);
  alarmed.processor.leader_round().unwrap();
  assert_eq!(proposes(&alarmed), 0);
}

#[test]
fn submits_a_refund_once_m_signers_signed_it() {
  let r = rig(0);
  slot_led_by(&r, 0);
  r.bed
    .evm
    .request(1, u(XMR), &xmr_address_of(0, Network::Testnet, AddressType::Standard));
  r.reader.sync().unwrap();
  let store = &r.bed.ctx.store;
  let w = store.withdrawal(&u(1)).unwrap().unwrap();
  let peer_sig = sign_message(
    TEST_KEYS[2],
    &r.bed.evm.domain,
    &BridgeMessage::Refund {
      id: u(1),
      request_hash: request_hash_of(&w),
      epoch: 1,
    },
  )
  .unwrap();
  let answer = peer_sig.clone();
  r.bed.peers.set("sigs/refund", move |to, _| {
    Ok(json!({ "signature": if to == test_address(2) { json!(answer) } else { Value::Null } }))
  });
  r.processor.leader_round().unwrap();
  let mine = store.refund_sig(&u(1), 1).unwrap().unwrap();
  assert_eq!(
    r.bed.evm.sent(),
    vec![Sent {
      function: "refundWithdrawal".to_string(),
      args: vec![json!("1"), json!([peer_sig, mine])]
    }]
  );
}

// ---------------------------------------------------------------------------------------------------
// settlement: WithdrawalsPaid (SG-20)
// ---------------------------------------------------------------------------------------------------

fn txid() -> String {
  hex32(0x7777)
}
fn signed_rig() -> (Rig, Proposal, TxInfo) {
  let r = rig(1);
  let slot = slot_led_by(&r, 0);
  requests(&r, &[(1, 0, 2 * XMR), (2, 1, 3 * XMR), (3, 2, XMR)]);
  no_conflicts(&r);
  let plan = two();
  let p = proposal(&r, &plan, slot);
  co_sign_as(&r, &p, 1).unwrap();
  let d = describe_tx(&plan, same);
  let tx = tx_info(&txid(), &d.extra);
  let shares = fee_shares(FEE, 2).unwrap();
  {
    let mut v = r.bed.vault.s();
    v.txs.insert(txid(), tx.clone());
    v.tx_key_payments.insert(xmr_address(0), 2 * XMR - shares[0]);
    v.tx_key_payments.insert(xmr_address(1), 3 * XMR - shares[1]);
  }
  (r, p, tx)
}
fn paid_request(set_id: &str, ids: &[&str], tx_key: Option<&str>) -> Value {
  json!({ "setId": set_id, "ids": ids, "txid": txid(), "txKey": tx_key, "epoch": "1" })
}
fn key() -> String {
  "cd".repeat(32)
}
fn put_tx(r: &Rig, tx: TxInfo) {
  r.bed.vault.s().txs.insert(tx.txid.clone(), tx);
}

#[test]
fn a_signer_of_the_set_signs_withdrawals_paid_for_the_confirmed_transaction_of_that_set() {
  let (r, p, _) = signed_rig();
  let store = &r.bed.ctx.store;
  let res = r
    .call(
      "sigs/paid",
      &paid_request(&p.set_id, &["1", "2"], Some(&key())),
      &leader(),
    )
    .unwrap();
  assert_eq!(res["observed"], false);
  let hashes: Vec<(U256, String)> = [1, 2]
    .iter()
    .map(|id| (u(*id), request_hash_of(&store.withdrawal(&u(*id)).unwrap().unwrap())))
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
  let s = r.set(&p.set_id);
  assert_eq!((s.state, s.txid), (SetState::Confirmed, Some(txid())));
  assert_eq!(store.spends().unwrap().get(&input().key_image).unwrap().txid, txid());
}

// refuses: other ids or order, unconfirmed transaction, other inputs, other extra, payment not proven, reused txid
#[test]
fn refuses_other_ids_or_order_unconfirmed_other_inputs_other_extra_not_proven_reused_txid() {
  let (r, p, tx) = signed_rig();
  let l = leader();
  let k = key();
  let ask = |ids: &[&str]| code(r.call("sigs/paid", &paid_request(&p.set_id, ids, Some(&k)), &l));
  assert_eq!(ask(&["2", "1"]), "ids");
  assert_eq!(ask(&["1"]), "ids");
  let mut other_epoch = paid_request(&p.set_id, &["1", "2"], Some(&k));
  other_epoch["epoch"] = json!("2");
  assert_eq!(code(r.call("sigs/paid", &other_epoch, &l)), "epoch");
  put_tx(
    &r,
    TxInfo {
      in_pool: true,
      confirmations: 0,
      ..tx.clone()
    },
  );
  assert_eq!(ask(&["1", "2"]), "not-confirmed");
  put_tx(
    &r,
    TxInfo {
      key_images: vec![hex32(0xbad)],
      ..tx.clone()
    },
  );
  assert_eq!(ask(&["1", "2"]), "other-transaction");
  put_tx(
    &r,
    TxInfo {
      extra: format!("01{}", "ee".repeat(32)),
      ..tx.clone()
    },
  );
  assert_eq!(ask(&["1", "2"]), "other-transaction");
  put_tx(
    &r,
    TxInfo {
      fee: FEE + 1,
      ..tx.clone()
    },
  );
  assert_eq!(ask(&["1", "2"]), "other-transaction");
  put_tx(&r, tx.clone());
  r.bed.vault.s().tx_key_payments.insert(xmr_address(1), 1);
  assert_eq!(ask(&["1", "2"]), "not-paid");
  r.bed
    .vault
    .s()
    .tx_key_payments
    .insert(xmr_address(1), 3 * XMR - fee_shares(FEE, 2).unwrap()[1]);
  r.set_status(2, WithdrawalStatus::Refunded);
  assert_eq!(ask(&["1", "2"]), "not-pending");
  r.set_status(2, WithdrawalStatus::Pending);
  r.bed.ctx.store.bind_paid_txid(&txid(), "some-other-list").unwrap();
  assert_eq!(ask(&["1", "2"]), "txid-reused");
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
}

// a signer that took no part signs nothing; it verifies the payout by its transaction key and notes it
#[test]
fn a_signer_that_took_no_part_signs_nothing_it_verifies_the_payout_and_notes_it() {
  let r = rig(1);
  slot_led_by(&r, 0);
  requests(&r, &[(1, 0, 2 * XMR)]);
  let l = leader();
  put_tx(
    &r,
    TxInfo {
      key_images: vec![hex32(0xaa)],
      extra: "01".to_string(),
      ..tx_info(&txid(), "")
    },
  );
  assert_eq!(
    code(r.call("sigs/paid", &paid_request("foreign", &["1"], Some(&key())), &l)),
    "not-paid"
  );
  assert_eq!(
    code(r.call("sigs/paid", &paid_request("foreign", &["1"], None), &l)),
    "no-proof"
  );
  r.bed.vault.s().tx_key_payments.insert(xmr_address(0), 2 * XMR - FEE);
  assert_eq!(
    r.call("sigs/paid", &paid_request("foreign", &["1"], Some(&key())), &l)
      .unwrap(),
    json!({ "signature": null, "observed": true })
  );
  let s = r.set("foreign");
  assert_eq!(
    (s.role, s.state, s.txid),
    (SetRole::Observer, SetState::Confirmed, Some(txid()))
  );
  assert!(r.bed.evm.s().signed_messages.is_empty());
  // From now on this signer co-signs no other payout of that withdrawal.
  no_conflicts(&r);
  let p = proposal(&r, &plan_of(&[("1", 0, 2 * XMR)]), slot_of(r.bed.clock.get(), 60));
  assert_eq!(code(r.call(entry(), &p.body(), &l)), "bound");
}

// the leader of a set collects M signatures and submits markWithdrawalsPaid; later the set is closed
#[test]
fn the_leader_of_a_set_collects_m_signatures_and_submits_mark_withdrawals_paid() {
  let r = rig_with(0, &[("MIN_UNLOCKED_OUTPUTS", Some("1"))], None);
  slot_led_by(&r, 0);
  requests(&r, &[(1, 0, XMR / 2)]);
  online(&r);
  let one = plan_of(&[("1", 0, XMR / 2)]);
  let d = describe_tx(&one, same);
  {
    let mut v = r.bed.vault.s();
    v.descriptions.insert("c0ffee".to_string(), vec![d.clone()]);
    v.descriptions.insert("c0ffeeaa".to_string(), vec![d.clone()]);
    v.propose_result = Ok(ProposedTransfer {
      tx_set: "c0ffee".to_string(),
      fee: FEE,
      amounts_by_dest: vec![d.recipients[0].amount],
      key_images: vec![input().key_image],
    });
  }
  r.bed
    .peers
    .set("payout/prepare", |_, _| Ok(json!({ "commitment": "bb" })));
  r.bed.peers.set("payout/sign", |_, _| {
    Ok(json!({ "txSet": "c0ffeeaa", "txid": txid(), "share": "ee" }))
  });
  r.processor.leader_round().unwrap();

  put_tx(
    &r,
    TxInfo {
      in_pool: true,
      block_height: None,
      block_hash: None,
      confirmations: 0,
      ..tx_info(&txid(), &d.extra)
    },
  );
  r.processor.track().unwrap();
  assert!(r.bed.evm.sent().is_empty());
  put_tx(&r, tx_info(&txid(), &d.extra));
  r.bed.vault.s().tx_key_payments.insert(xmr_address(0), XMR / 2 - FEE);
  let w = r.bed.ctx.store.withdrawal(&u(1)).unwrap().unwrap();
  let message = BridgeMessage::WithdrawalsPaid {
    requests_hash: requests_hash(&[(u(1), request_hash_of(&w))]),
    xmr_txid: to_bytes32(&txid()).unwrap(),
    epoch: 1,
  };
  let peer_sig = sign_message(TEST_KEYS[2], &r.bed.evm.domain, &message).unwrap();
  let asked: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
  let seen = Arc::clone(&asked);
  r.bed.peers.set("sigs/paid", move |to, body| {
    seen.lock().unwrap().push(to.to_string());
    assert_eq!(
      (&body["ids"], &body["txid"], &body["txKey"], &body["epoch"]),
      (&json!(["1"]), &json!(txid()), &json!("cd".repeat(32)), &json!("1"))
    );
    Ok(if to == test_address(2) {
      json!({ "signature": peer_sig, "observed": false })
    } else {
      json!({ "signature": null, "observed": true })
    })
  });
  r.processor.track().unwrap();
  assert_eq!(asked.lock().unwrap().len(), 2);
  let sent = r.bed.evm.sent();
  let paid = sent.iter().find(|s| s.function == "markWithdrawalsPaid").unwrap();
  assert_eq!(paid.args[..2], [json!(["1"]), json!(to_bytes32(&txid()).unwrap())]);
  assert_eq!(paid.args[2].as_array().unwrap().len(), 2);

  r.set_status(1, WithdrawalStatus::Paid);
  r.processor.track().unwrap();
  assert_eq!(r.bed.ctx.store.sets_in_state(&[SetState::Paid]).unwrap().len(), 1);
}

// the mined transaction is recognised by inputs and transaction key; the encrypted dummy payment id in its extra may differ
#[test]
fn the_mined_transaction_is_recognised_by_inputs_and_transaction_key() {
  let (r, p, tx) = signed_rig();
  // Observed on regtest: a two-output transaction carries 8 bytes that differ between description and chain.
  put_tx(
    &r,
    TxInfo {
      extra: format!("{}020901{}", tx.extra, "77".repeat(8)),
      ..tx.clone()
    },
  );
  // With a commitment round a co-signer never holds the transaction id: it finds the transaction by the
  // spend of the set's inputs, which the auditor records from the vault's books.
  if rounds() {
    r.bed
      .ctx
      .store
      .put_spend(&input().key_image, &txid(), Some(99))
      .unwrap();
  }
  r.processor.track().unwrap();
  let s = r.set(&p.set_id);
  assert_eq!(
    (s.state, s.txid, s.txid_own),
    (SetState::Confirmed, Some(txid()), !rounds())
  );
}

// an input spent by a different transaction marks the set as conflicted and keeps the withdrawals bound
#[test]
fn an_input_spent_by_a_different_transaction_marks_the_set_as_conflicted() {
  let (r, p, tx) = signed_rig();
  let other = hex32(0x999);
  r.bed.vault.s().txs.remove(&txid());
  put_tx(
    &r,
    TxInfo {
      txid: other.clone(),
      extra: format!("01{}", "99".repeat(32)),
      ..tx
    },
  );
  r.bed.ctx.store.put_spend(&input().key_image, &other, Some(99)).unwrap();
  r.processor.track().unwrap();
  let s = r.set(&p.set_id);
  assert_eq!((s.state, s.conflict_txid), (SetState::Conflicted, Some(other)));
  assert_eq!(r.bound(1), Some(p.set_id));
  assert!(r.has_error_log("different transaction"));
}
