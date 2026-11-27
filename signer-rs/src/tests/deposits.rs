// SPDX-License-Identifier: GPL-3.0-or-later
//! SG-07, SG-08, SG-09: deposit rules with a mocked wallet (port of `signer/test/unit/deposits.test.ts`).
//! Every rule of SPEC 5.2 has a named test.

use super::testkit::*;
use crate::deposits::rules::{beats, reasons};
use crate::deposits::watcher::DepositWatcher;
use crate::evm::eip712::{sign_message, to_bytes32};
use crate::evm::{BridgeMessage, DepositChainState, Evm};
use crate::relayer::{notes, Relayer};
use crate::store::{DepositRow, DepositState, NewQueuedMint, QueuedMintPatch, QueuedMintState};
use crate::u256::U256;
use crate::vault::backend::{Heights, VaultOutput};
use serde_json::{json, Value};

struct T {
  bed: TestBed,
  watcher: DepositWatcher,
}

/// `beforeEach` of deposits.test.ts.
fn setup() -> T {
  let bed = test_bed(BedOptions::default());
  let watcher = DepositWatcher::new(bed.ctx.clone());
  T { bed, watcher }
}

impl T {
  /// Puts one output into the mock wallet at `confirmations` and registers its transaction on the mock node.
  fn seed(&self, n: u64, confirmations: i64, over: impl FnOnce(&mut VaultOutput)) -> VaultOutput {
    let daemon = self.bed.vault.s().heights.daemon;
    let o = output(n, |o| {
      o.block_height = daemon - confirmations;
      over(o);
    });
    self.bed.vault.s().outputs.push(o.clone());
    self.bed.vault.confirm(&o);
    o
  }
  fn signed_mints(&self) -> Vec<BridgeMessage> {
    self
      .bed
      .evm
      .s()
      .signed_messages
      .iter()
      .filter(|m| m.primary_type() == "Mint")
      .cloned()
      .collect()
  }
  fn row(&self, o: &VaultOutput) -> Option<DepositRow> {
    self.bed.ctx.store.live_deposit(&o.pubkey).unwrap()
  }
  fn state(&self, o: &VaultOutput) -> DepositState {
    self.row(o).unwrap().state
  }
  /// Two scans: the first records an output, the second may attest it.
  fn scan_twice(&self) {
    self.watcher.scan().unwrap();
    self.watcher.scan().unwrap();
  }
  fn heights(&self, daemon: i64) {
    self.bed.vault.s().heights = Heights {
      wallet: daemon,
      daemon,
      synced: true,
    };
  }
  fn attempts(&self) -> Vec<u32> {
    self.signed_mints().iter().map(|m| mint_fields(m).1).collect()
  }
  fn amounts(&self) -> Vec<U256> {
    self.signed_mints().iter().map(|m| mint_fields(m).0).collect()
  }
  fn epochs(&self) -> Vec<u64> {
    self.signed_mints().iter().map(|m| mint_fields(m).2).collect()
  }
}

/// (amount, attempt, epoch) of a Mint message.
fn mint_fields(m: &BridgeMessage) -> (U256, u32, u64) {
  match m {
    BridgeMessage::Mint {
      amount, attempt, epoch, ..
    } => (*amount, *attempt, *epoch),
    other => panic!("not a Mint message: {other:?}"),
  }
}

fn out_pub_key(m: &BridgeMessage) -> String {
  match m {
    BridgeMessage::Mint { out_pub_key, .. } => out_pub_key.clone(),
    other => panic!("not a Mint message: {other:?}"),
  }
}

fn b32(hex: &str) -> String {
  to_bytes32(hex).unwrap()
}

// --- deposit watcher: acceptance -----------------------------------------------------------------

#[test]
fn attests_an_output_only_after_deposit_confirmations() {
  let t = setup();
  let o = t.seed(1, 9, |_| {});
  t.scan_twice();
  assert_eq!(t.state(&o), DepositState::Confirming);
  assert_eq!(t.signed_mints().len(), 0);

  t.heights(101);
  t.bed.vault.confirm(&o);
  t.watcher.scan().unwrap();
  let row = t.row(&o).unwrap();
  assert_eq!((row.state, row.reason), (DepositState::Attested, None));
  assert_eq!(
    t.signed_mints(),
    vec![BridgeMessage::Mint {
      out_pub_key: b32(&o.pubkey),
      txid: b32(&o.txid),
      route_index: 1,
      recipient: test_address(3),
      amount: U256::from_u64(2 * XMR),
      attempt: 0,
      epoch: 1,
    }]
  );
  let signature = t.bed.ctx.store.attestation(&o.pubkey, 1, 0).unwrap().unwrap();
  assert_eq!(
    t.bed.evm.recover(&t.signed_mints()[0], &signature).unwrap(),
    test_address(0)
  );
}

// 'signs exactly once per epoch, signs again after a signer rotation, and follows the mint'
#[test]
fn signs_exactly_once_per_epoch_signs_again_after_a_signer_rotation_and_follows_the_mint() {
  let t = setup();
  let o = t.seed(1, 12, |_| {});
  t.scan_twice();
  t.watcher.scan().unwrap();
  t.watcher.scan().unwrap();
  assert_eq!(t.signed_mints().len(), 1);
  assert_eq!(t.bed.ctx.store.attestation_count(&o.pubkey).unwrap(), 1);

  t.bed.evm.s().chain.epoch = 2;
  refresh_chain(&t.bed);
  t.watcher.scan().unwrap();
  t.watcher.scan().unwrap();
  assert_eq!(t.signed_mints().len(), 2);
  assert_ne!(
    t.bed.ctx.store.attestation(&o.pubkey, 1, 0).unwrap(),
    t.bed.ctx.store.attestation(&o.pubkey, 2, 0).unwrap()
  );
  assert_eq!(t.bed.ctx.store.attestation_count(&o.pubkey).unwrap(), 2);

  t.bed.evm.s().deposits.insert(b32(&o.pubkey), DepositChainState::Minted);
  t.bed.evm.s().chain.epoch = 3;
  refresh_chain(&t.bed);
  t.watcher.scan().unwrap();
  assert_eq!(t.state(&o), DepositState::Minted);
  assert_eq!(t.signed_mints().len(), 2);
}

#[test]
fn two_outputs_of_one_transaction_are_two_deposits() {
  let t = setup();
  let a = t.seed(1, 12, |_| {});
  let b = t.seed(2, 12, |o| {
    o.txid = a.txid.clone();
    o.amount = XMR;
  });
  t.scan_twice();
  assert_eq!(
    t.signed_mints().iter().map(out_pub_key).collect::<Vec<_>>(),
    vec![b32(&a.pubkey), b32(&b.pubkey)]
  );
}

// --- deposit watcher: outputs that are recorded with a reason and never signed ---------------------

fn expect_rejected(t: &T, o: &VaultOutput, reason: &str) {
  t.scan_twice();
  t.watcher.scan().unwrap();
  let row = t.row(o).unwrap();
  assert_eq!(row.state, DepositState::Rejected);
  assert!(row.reason.unwrap().contains(reason));
  assert_eq!(t.signed_mints().len(), 0);
  assert_eq!(t.bed.ctx.store.attestation_count(&o.pubkey).unwrap(), 0);
}

// 'non-zero unlock time (time-locked output)'
#[test]
fn non_zero_unlock_time_time_locked_output() {
  let t = setup();
  let o = t.seed(1, 50, |o| {
    o.unlock_time = Some(756);
    o.unlocked = false;
  });
  expect_rejected(&t, &o, reasons::LOCKED);
}

#[test]
fn a_coinbase_output() {
  let t = setup();
  let o = t.seed(1, 80, |o| {
    o.transfer_type = Some("block".to_string());
    o.unlock_time = Some(0);
  });
  expect_rejected(&t, &o, reasons::COINBASE);
}

#[test]
fn below_min_deposit() {
  let t = setup();
  let o = t.seed(1, 12, |o| o.amount = XMR / 1000 - 1);
  expect_rejected(&t, &o, reasons::BELOW_MIN);
}

#[test]
fn account_other_than_0() {
  let t = setup();
  let o = t.seed(1, 12, |o| o.major = 1);
  expect_rejected(&t, &o, reasons::ACCOUNT);
}

// 'subaddress index 0 (the vault primary address)'
#[test]
fn subaddress_index_0_the_vault_primary_address() {
  let t = setup();
  let o = t.seed(1, 12, |o| o.minor = 0);
  expect_rejected(&t, &o, reasons::INDEX0);
}

#[test]
fn unknown_route() {
  let t = setup();
  let o = t.seed(1, 12, |o| o.minor = 7);
  expect_rejected(&t, &o, reasons::NO_ROUTE);
}

#[test]
fn zero_amount() {
  let t = setup();
  let o = t.seed(1, 12, |o| o.amount = 0);
  expect_rejected(&t, &o, reasons::ZERO);
}

// 'duplicate output key (burning bug): a deposit that is attested keeps its place; the later output is rejected'
#[test]
fn duplicate_output_key_burning_bug_an_attested_deposit_keeps_its_place() {
  let t = setup();
  let first = t.seed(1, 12, |_| {});
  t.scan_twice();
  assert_eq!(t.state(&first), DepositState::Attested);
  // The wallet now reports another, larger output under the same one-time key.
  t.bed.vault.s().outputs = vec![output(1, |o| {
    o.txid = hex32(0xdead);
    o.global_index = 999;
    o.amount = 50 * XMR;
    o.block_height = 95;
  })];
  t.scan_twice();
  let rows = t.bed.ctx.store.deposits_by_route(1).unwrap();
  assert_eq!(rows.len(), 2);
  let duplicate = rows.iter().find(|r| r.duplicate).unwrap();
  assert_eq!(
    (duplicate.state, duplicate.reason.as_deref(), duplicate.amount),
    (DepositState::Rejected, Some("duplicate output key"), 50 * XMR)
  );
  let row = t.row(&first).unwrap();
  assert_eq!((row.state, row.txid), (DepositState::Attested, first.txid.clone()));
  assert_eq!(t.signed_mints().len(), 1);
  assert!(t
    .bed
    .logs()
    .iter()
    .any(|l| l["level"] == "error" && l["msg"].as_str().unwrap().contains("second output")));
}

// 'duplicate output key before attestation: the first on the chain is credited, the one the vault can spend; a later, LARGER one is rejected'
#[test]
fn duplicate_output_key_before_attestation_the_first_on_the_chain_is_credited() {
  let t = setup();
  let first = t.seed(1, 3, |_| {});
  t.watcher.scan().unwrap();
  // The vault daemon lists both and marks the later one as not spendable, whatever its amount.
  let large = output(1, |o| {
    o.txid = hex32(0xdead);
    o.global_index = 999;
    o.amount = 50 * XMR;
    o.block_height = 98;
    o.frozen = true;
  });
  t.bed.vault.s().outputs.push(large.clone());
  t.bed.vault.confirm(&large);
  t.scan_twice();
  let rows = t.bed.ctx.store.deposits_by_route(1).unwrap();
  let loser = rows.iter().find(|r| r.txid == large.txid).unwrap();
  assert_eq!(
    (loser.state, loser.duplicate, loser.reason.as_deref(), loser.amount),
    (DepositState::Rejected, true, Some("duplicate output key"), 50 * XMR)
  );
  let row = t.row(&first).unwrap();
  assert_eq!(
    (row.state, row.txid, row.amount),
    (DepositState::Confirming, first.txid.clone(), 2 * XMR)
  );
  assert_eq!(t.signed_mints().len(), 0);
  t.heights(128);
  let outputs = t.bed.vault.s().outputs.clone();
  for o in &outputs {
    t.bed.vault.confirm(o);
  }
  t.scan_twice();
  assert_eq!(t.state(&first), DepositState::Attested);
  // Exactly the spendable amount is credited: 2 XMR, never the 50 XMR the vault cannot pay out.
  assert_eq!(t.amounts(), vec![U256::from_u64(2 * XMR)]);
  assert_eq!(
    t.bed
      .ctx
      .store
      .deposits_by_route(1)
      .unwrap()
      .iter()
      .filter(|r| r.state != DepositState::Rejected)
      .count(),
    1
  );
}

// 'duplicate output key: an EARLIER output found later (rescan, reorganisation) takes the place of one that is not attested yet, also when it is smaller'
#[test]
fn duplicate_output_key_an_earlier_output_found_later_takes_the_place() {
  let t = setup();
  let later = t.seed(1, 3, |o| o.amount = 50 * XMR);
  t.watcher.scan().unwrap();
  assert_eq!(t.state(&later), DepositState::Confirming);
  let earlier = output(1, |o| {
    o.txid = hex32(0xdead);
    o.global_index = 5;
    o.amount = XMR;
    o.block_height = 80;
  });
  let mut frozen = later.clone();
  frozen.frozen = true;
  t.bed.vault.s().outputs = vec![earlier.clone(), frozen];
  t.bed.vault.confirm(&earlier);
  t.scan_twice();
  let row = t.row(&earlier).unwrap();
  assert_eq!(
    (row.state, row.txid, row.amount),
    (DepositState::Attested, earlier.txid.clone(), XMR)
  );
  let rows = t.bed.ctx.store.deposits_by_route(1).unwrap();
  let loser = rows.iter().find(|r| r.txid == later.txid).unwrap();
  assert_eq!((loser.state, loser.duplicate), (DepositState::Rejected, true));
  assert_eq!(t.amounts(), vec![U256::from_u64(XMR)]);
}

// 'an output the vault reports as not spendable is never credited, also when it is the only one this signer sees with that key'
#[test]
fn an_output_the_vault_reports_as_not_spendable_is_never_credited() {
  let t = setup();
  let o = t.seed(1, 40, |o| {
    o.frozen = true;
    o.amount = 9 * XMR;
  });
  t.scan_twice();
  let row = t.row(&o).unwrap();
  assert_eq!(
    (row.state, row.reason.as_deref()),
    (DepositState::Rejected, Some(reasons::UNSPENDABLE))
  );
  assert_eq!(t.signed_mints().len(), 0);
}

// 'duplicate output key before attestation: a smaller second output loses; both in one listing give one credit'
#[test]
fn duplicate_output_key_before_attestation_a_smaller_second_output_loses() {
  let t = setup();
  let large = t.seed(1, 12, |o| o.amount = 9 * XMR);
  t.bed.vault.s().outputs.push(output(1, |o| {
    o.txid = hex32(0xbeef);
    o.global_index = 801;
    o.amount = XMR;
    o.block_height = large.block_height;
  }));
  t.scan_twice();
  t.watcher.scan().unwrap();
  let row = t.row(&large).unwrap();
  assert_eq!((row.state, row.amount), (DepositState::Attested, 9 * XMR));
  let duplicates: Vec<DepositRow> = t
    .bed
    .ctx
    .store
    .deposits_by_route(1)
    .unwrap()
    .into_iter()
    .filter(|r| r.duplicate)
    .collect();
  assert_eq!(duplicates.len(), 1);
  assert_eq!(
    (
      duplicates[0].amount,
      duplicates[0].state,
      duplicates[0].reason.as_deref()
    ),
    (XMR, DepositState::Rejected, Some("duplicate output key"))
  );
  assert_eq!(t.signed_mints().len(), 1);
}

// 'duplicate output key: the first on the chain wins (lowest height, then lowest global index), as in the vault daemon; the amount plays no part'
#[test]
fn duplicate_output_key_the_first_on_the_chain_wins() {
  let a = (10, 50);
  assert!(beats((9, 99), a));
  assert!(!beats((11, 1), a));
  assert!(beats((10, 49), a));
  assert!(!beats((10, 51), a));
  assert!(!beats(a, a));
}

// 'a deposit in a block older than the moment its route was first seen registered ("deposit predates route")'
#[test]
fn a_deposit_in_a_block_older_than_its_route_deposit_predates_route() {
  let t = setup();
  t.bed.ctx.store.record_route(2, &test_address(3), 95).unwrap();
  t.bed.evm.s().routes.insert(2, test_address(3));
  let early = t.seed(1, 12, |o| o.minor = 2);
  let later = t.seed(2, 12, |o| {
    o.minor = 2;
    o.block_height = 95;
  });
  t.heights(106);
  t.bed.vault.confirm(&early);
  t.bed.vault.confirm(&later);
  t.scan_twice();
  let row = t.row(&early).unwrap();
  assert_eq!(
    (row.state, row.reason.as_deref()),
    (DepositState::Rejected, Some(reasons::PREDATES_ROUTE))
  );
  assert_eq!(t.state(&later), DepositState::Attested);
  assert_eq!(t.signed_mints().len(), 1);
}

#[test]
fn wallet_data_that_changes_after_the_first_sighting() {
  let t = setup();
  let o = t.seed(1, 3, |_| {});
  t.watcher.scan().unwrap();
  let mut changed = o.clone();
  changed.amount = 9 * XMR;
  t.bed.vault.s().outputs = vec![changed];
  t.watcher.scan().unwrap();
  let row = t.row(&o).unwrap();
  assert_eq!(
    (row.state, row.reason.as_deref(), row.amount),
    (DepositState::Rejected, Some(reasons::CHANGED), 2 * XMR)
  );
  assert_eq!(t.signed_mints().len(), 0);
}

// --- deposit watcher: fail closed ------------------------------------------------------------------

// 'reorg guard: not signed while the transaction is at another block hash, missing, or in the pool'
#[test]
fn reorg_guard_not_signed_while_the_transaction_is_at_another_block_hash_missing_or_in_the_pool() {
  let t = setup();
  let o = t.seed(1, 12, |_| {});
  t.watcher.scan().unwrap();
  let tx = t.bed.vault.s().txs.get(&o.txid).cloned().unwrap();
  let mut moved = tx.clone();
  moved.block_hash = Some(hex32(0xf00d));
  t.bed.vault.s().txs.insert(o.txid.clone(), moved.clone());
  t.watcher.scan().unwrap();
  assert_eq!(t.signed_mints().len(), 0);
  let row = t.row(&o).unwrap();
  assert_eq!((row.state, row.block_hash), (DepositState::Confirming, hex32(0xf00d)));
  assert!(t.bed.log_messages().iter().any(|m| m.starts_with("reorg guard")));

  t.bed.vault.s().txs.remove(&o.txid);
  t.watcher.scan().unwrap();
  let mut pooled = tx.clone();
  pooled.in_pool = true;
  pooled.block_height = None;
  pooled.block_hash = None;
  pooled.confirmations = 0;
  t.bed.vault.s().txs.insert(o.txid.clone(), pooled);
  t.watcher.scan().unwrap();
  assert_eq!(t.signed_mints().len(), 0);

  // Back in the chain at the block that is now recorded: attested.
  t.bed.vault.s().txs.insert(o.txid.clone(), moved);
  t.watcher.scan().unwrap();
  assert_eq!(t.state(&o), DepositState::Attested);
}

// 'reorg: an output that moves to another block is counted again from the new block'
#[test]
fn reorg_an_output_that_moves_to_another_block_is_counted_again_from_the_new_block() {
  let t = setup();
  let o = t.seed(1, 12, |_| {});
  t.watcher.scan().unwrap();
  let mut moved = o.clone();
  moved.block_height = 97;
  t.bed.vault.s().outputs = vec![moved.clone()];
  t.bed.vault.confirm(&moved);
  t.scan_twice();
  let row = t.row(&o).unwrap();
  assert_eq!((row.state, row.block_height), (DepositState::Confirming, 97));
  assert_eq!(t.signed_mints().len(), 0);
}

// 'a double-spend flag or a time lock reported by the node stops the signature'
#[test]
fn a_double_spend_flag_or_a_time_lock_reported_by_the_node_stops_the_signature() {
  let t = setup();
  let o = t.seed(1, 12, |_| {});
  t.watcher.scan().unwrap();
  let tx = t.bed.vault.s().txs.get(&o.txid).cloned().unwrap();
  let mut flagged = tx.clone();
  flagged.double_spend_seen = true;
  t.bed.vault.s().txs.insert(o.txid.clone(), flagged);
  t.watcher.scan().unwrap();
  let mut locked = tx.clone();
  locked.unlock_time = 5;
  t.bed.vault.s().txs.insert(o.txid.clone(), locked);
  t.watcher.scan().unwrap();
  assert_eq!(t.signed_mints().len(), 0);
}

#[test]
fn nothing_is_processed_while_wallet_and_node_heights_differ() {
  let t = setup();
  let o = t.seed(1, 12, |_| {});
  t.bed.vault.s().heights = Heights {
    wallet: 99,
    daemon: 100,
    synced: false,
  };
  t.scan_twice();
  assert!(t.row(&o).is_none());
  assert_eq!(t.signed_mints().len(), 0);
}

// 'nothing is signed while the bridge is paused, the signer set differs from the configuration, or the chain view is stale'
#[test]
fn nothing_is_signed_while_the_bridge_is_paused_the_signer_set_differs_or_the_chain_view_is_stale() {
  let t = setup();
  let o = t.seed(1, 12, |_| {});
  t.bed.evm.s().chain.paused = true;
  refresh_chain(&t.bed);
  t.scan_twice();
  assert_eq!(t.state(&o), DepositState::Confirming);

  t.bed.evm.s().chain.paused = false;
  t.bed.evm.s().chain.signers = vec![test_address(0), test_address(1), test_address(3)];
  refresh_chain(&t.bed);
  t.scan_twice();
  t.bed.evm.s().chain.signers = test_addresses()[..3].to_vec();
  t.bed.evm.s().chain.threshold = 3;
  refresh_chain(&t.bed);
  t.scan_twice();
  t.bed.evm.s().chain.threshold = 2;
  refresh_chain(&t.bed);
  t.bed.clock.advance(10 * 60_000);
  t.scan_twice();
  assert_eq!(t.signed_mints().len(), 0);

  refresh_chain(&t.bed);
  t.watcher.scan().unwrap();
  assert_eq!(t.state(&o), DepositState::Attested);
}

#[test]
fn an_output_without_transfer_details_is_not_decided_at_all() {
  let t = setup();
  let o = t.seed(1, 12, |o| {
    o.unlock_time = None;
    o.transfer_type = None;
    o.double_spend_seen = None;
  });
  t.scan_twice();
  assert!(t.row(&o).is_none());
  assert_eq!(t.signed_mints().len(), 0);
}

// 'route coverage: the wallet table is extended to nextRouteIndex + ROUTE_MARGIN'
#[test]
fn route_coverage_the_wallet_table_is_extended_to_next_route_index_plus_route_margin() {
  let t = setup();
  t.bed.evm.s().chain.next_route_index = 12;
  refresh_chain(&t.bed);
  t.watcher.cover_routes().unwrap();
  assert_eq!(t.bed.vault.s().covered, 62);
  assert_eq!(
    t.bed.ctx.store.get_meta("covered_index").unwrap().as_deref(),
    Some("62")
  );
}

// --- relayer ---------------------------------------------------------------------------------------

/// Moves the test clock into a slot in which signer 1 (index 0) is leader, so the relayer acts at once.
fn to_my_slot(bed: &TestBed) {
  while (bed.clock.get() / 60_000) % 3 != 2 {
    bed.clock.advance(60_000);
  }
}

/// `relayerBed` of deposits.test.ts.
fn relayer_bed() -> (T, Relayer) {
  let bed = test_bed(BedOptions {
    env: &[("RELAYER_ENABLED", Some("true"))],
    ..BedOptions::default()
  });
  let watcher = DepositWatcher::new(bed.ctx.clone());
  to_my_slot(&bed);
  bed.evm.s().chain.fetched_at = bed.clock.get();
  let chain = bed.evm.s().chain.clone();
  bed.ctx.set_chain(Some(chain));
  let relayer = Relayer::new(bed.ctx.clone());
  (T { bed, watcher }, relayer)
}

impl T {
  fn attested(&self) -> VaultOutput {
    let o = self.seed(1, 12, |_| {});
    self.scan_twice();
    o
  }
  /// The signature of test signer `i` over the first signed Mint message.
  fn peer_signature(&self, i: usize) -> String {
    sign_message(TEST_KEYS[i], &self.bed.evm.domain, &self.signed_mints()[0]).unwrap()
  }
  fn note(&self, o: &VaultOutput) -> Option<String> {
    self.row(o).unwrap().note
  }
}

// 'submits mint with exactly M signatures, sorted by signer address, each checked first'
#[test]
fn submits_mint_with_exactly_m_signatures_sorted_by_signer_address_each_checked_first() {
  let (t, relayer) = relayer_bed();
  let o = t.attested();
  let good = t.peer_signature(1);
  let (peer, answer) = (test_address(1), good.clone());
  t.bed.peers.set("sigs/mint", move |to, _| {
    Ok(json!({ "signature": if to == peer { json!(answer) } else { Value::Null } }))
  });
  relayer.run().unwrap();
  let sent = t.bed.evm.sent();
  let mint = sent.iter().find(|s| s.function == "mint").unwrap();
  assert_eq!(
    mint.args[..4],
    [
      json!(b32(&o.pubkey)),
      json!(b32(&o.txid)),
      json!(1),
      json!((2 * XMR).to_string())
    ]
  );
  // 0x7099... (signer 2) sorts before 0xf39F... (signer 1).
  assert_eq!(
    mint.args[4],
    json!([good, t.bed.ctx.store.attestation(&o.pubkey, 1, 0).unwrap().unwrap()])
  );
}

#[test]
fn does_not_use_a_peer_signature_that_does_not_recover_to_that_peer() {
  let (t, relayer) = relayer_bed();
  let o = t.attested();
  let forged = t.peer_signature(3);
  t.bed
    .peers
    .set("sigs/mint", move |_, _| Ok(json!({ "signature": forged })));
  relayer.run().unwrap();
  assert_eq!(t.bed.evm.sent().len(), 0);
  assert!(t.note(&o).unwrap().contains("waiting for signatures (1 of 2)"));
  assert_eq!(t.bed.ctx.failures().get(&test_address(1)).unwrap().failed, 1);
}

// 'reports "waiting for capacity" instead of submitting a mint that would exceed the supply cap'
#[test]
fn reports_waiting_for_capacity_instead_of_submitting_a_mint_that_would_exceed_the_supply_cap() {
  let (t, relayer) = relayer_bed();
  let o = t.attested();
  {
    let mut s = t.bed.evm.s();
    s.chain.total_supply = s.chain.limits.supply_cap.checked_sub(&U256::from_u64(XMR)).unwrap();
    s.chain.pending_withdrawals = U256::from_u64(XMR / 2);
  }
  refresh_chain(&t.bed);
  let signature = t.peer_signature(1);
  t.bed
    .peers
    .set("sigs/mint", move |_, _| Ok(json!({ "signature": signature })));
  relayer.run().unwrap();
  assert_eq!(t.note(&o).as_deref(), Some(notes::CAPACITY));
  assert_eq!(t.bed.evm.sent().len(), 0);
  // It keeps waiting and is submitted when capacity returns (review S-2).
  {
    let mut s = t.bed.evm.s();
    s.chain.pending_withdrawals = U256::ZERO;
    s.chain.total_supply = U256::ZERO;
  }
  t.bed.clock.advance(60_000);
  refresh_chain(&t.bed);
  to_my_slot(&t.bed);
  refresh_chain(&t.bed);
  relayer.run().unwrap();
  assert_eq!(t.bed.evm.sent_functions(), vec!["mint"]);
  assert_eq!(t.note(&o), None);
}

#[test]
fn submits_nothing_while_the_bridge_is_paused() {
  let (t, relayer) = relayer_bed();
  let o = t.attested();
  t.bed.evm.s().chain.paused = true;
  refresh_chain(&t.bed);
  relayer.run().unwrap();
  assert_eq!(t.note(&o).as_deref(), Some(notes::PAUSED));
  assert_eq!(t.bed.evm.sent().len(), 0);
}

// 'after a veto the deposit is signed again for the next attempt and relayed with those signatures'
#[test]
fn after_a_veto_the_deposit_is_signed_again_for_the_next_attempt_and_relayed_with_those_signatures() {
  let (t, relayer) = relayer_bed();
  let o = t.attested();
  t.bed.evm.s().attempts.insert(b32(&o.pubkey), 1);
  t.watcher.scan().unwrap();
  assert_eq!(t.attempts(), vec![0, 1]);
  let peer = sign_message(TEST_KEYS[1], &t.bed.evm.domain, &t.signed_mints()[1]).unwrap();
  let (address, answer) = (test_address(1), peer.clone());
  t.bed.peers.set("sigs/mint", move |to, _| {
    Ok(json!({ "signature": if to == address { json!(answer) } else { Value::Null } }))
  });
  relayer.run().unwrap();
  // `asked[0]`: the body of the first request.
  let asked = t.bed.peers.calls();
  assert_eq!(asked[0].1, "sigs/mint");
  assert_eq!(asked[0].2, json!({ "outPubKey": o.pubkey, "epoch": "1", "attempt": 1 }));
  let sent = t.bed.evm.sent();
  let mint = sent.iter().find(|s| s.function == "mint").unwrap();
  assert_eq!(
    mint.args[4],
    json!([peer, t.bed.ctx.store.attestation(&o.pubkey, 1, 1).unwrap().unwrap()])
  );
}

// 'stops signing a deposit after MAX_MINT_ATTEMPTS vetoes and logs at error level'
#[test]
fn stops_signing_a_deposit_after_max_mint_attempts_vetoes_and_logs_at_error_level() {
  let t = setup();
  let o = t.seed(1, 12, |_| {});
  t.scan_twice();
  for attempt in [1, 2, 3] {
    t.bed.evm.s().attempts.insert(b32(&o.pubkey), attempt);
    t.watcher.scan().unwrap();
    t.watcher.scan().unwrap();
  }
  assert_eq!(t.attempts(), vec![0, 1, 2]);
  assert!(t.note(&o).unwrap().contains("MAX_MINT_ATTEMPTS"));
  assert_eq!(
    t.bed
      .logs()
      .iter()
      .filter(|l| l["level"] == "error" && l["msg"].as_str().unwrap().contains("vetoed too often"))
      .count(),
    1
  );
  // Parked, not abandoned (review S-2): listed for the status, and signed again when the epoch changes.
  let parked: Vec<String> = t
    .bed
    .ctx
    .store
    .deposits_with_note("parked")
    .unwrap()
    .into_iter()
    .map(|d| d.out_pubkey)
    .collect();
  assert_eq!(parked, vec![o.pubkey.clone()]);
  assert_eq!(t.state(&o), DepositState::Attested);
  t.bed.evm.s().chain.epoch = 2;
  refresh_chain(&t.bed);
  t.watcher.scan().unwrap();
  let signed: Vec<(u64, u32)> = t.epochs().into_iter().zip(t.attempts()).collect();
  assert_eq!(signed, vec![(1, 0), (1, 1), (1, 2), (2, 3)]);
  assert_eq!(t.note(&o), None);
  assert!(t.bed.ctx.store.deposits_with_note("parked").unwrap().is_empty());
  // In the new epoch the count starts again: three more vetoes park it again.
  for attempt in [4, 5, 6] {
    t.bed.evm.s().attempts.insert(b32(&o.pubkey), attempt);
    t.watcher.scan().unwrap();
  }
  assert_eq!(t.signed_mints().len(), 6);
  assert!(t.note(&o).unwrap().contains("parked: vetoed 3 times in epoch 2"));
}

// 'after a signer rotation a queued mint of the old epoch is dropped and the deposit is signed for the new epoch'
#[test]
fn after_a_signer_rotation_a_queued_mint_of_the_old_epoch_is_dropped_and_the_deposit_is_signed_again() {
  let t = setup();
  let o = t.seed(1, 12, |_| {});
  t.scan_twice();
  let key = b32(&o.pubkey);
  t.bed.evm.s().deposits.insert(key.clone(), DepositChainState::Queued);
  t.bed.evm.s().queued_epochs.insert(key.clone(), 1);
  t.watcher.scan().unwrap();
  assert_eq!(t.bed.evm.sent(), vec![]);
  t.bed.evm.s().chain.epoch = 2;
  refresh_chain(&t.bed);
  t.watcher.scan().unwrap();
  assert_eq!(
    t.bed.evm.sent(),
    vec![Sent {
      function: "dropStaleQueuedMint".to_string(),
      args: vec![json!(key)]
    }]
  );
  t.watcher.scan().unwrap();
  assert_eq!(t.epochs(), vec![1, 2]);
}

// 'executes a queued mint only when it is due, still queued, and approved by this signer'
#[test]
fn executes_a_queued_mint_only_when_it_is_due_still_queued_and_approved_by_this_signer() {
  let (t, relayer) = relayer_bed();
  let key = hex32(0x51);
  let executable_at = t.bed.evm.s().chain.block_time + 100;
  t.bed
    .ctx
    .store
    .insert_queued_mint(&NewQueuedMint {
      out_pubkey: key.clone(),
      route: 1,
      amount: xmr(200),
      txid: hex32(0x52),
      executable_at,
    })
    .unwrap();
  t.bed.evm.s().deposits.insert(b32(&key), DepositChainState::Queued);
  relayer.run().unwrap();
  t.bed
    .ctx
    .store
    .update_queued_mint(
      &key,
      &QueuedMintPatch {
        state: Some(QueuedMintState::Approved),
        ..QueuedMintPatch::default()
      },
    )
    .unwrap();
  relayer.run().unwrap();
  assert_eq!(t.bed.evm.sent().len(), 0);
  t.bed.evm.s().chain.block_time += 100;
  refresh_chain(&t.bed);
  t.bed.clock.advance(60_000);
  refresh_chain(&t.bed);
  relayer.run().unwrap();
  assert_eq!(t.bed.evm.sent_functions(), vec!["executeQueuedMint"]);
}
