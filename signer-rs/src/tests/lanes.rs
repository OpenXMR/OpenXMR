// SPDX-License-Identifier: GPL-3.0-or-later
//! Confirmation lanes: 10 confirmations below 50 XMR of vault deposits in the 10-block window, 30 from
//! there on (port of `signer/test/unit/lanes.test.ts`).

use super::testkit::*;
use crate::api::server::{Api, ApiDeps};
use crate::config::load_config;
use crate::deposits::rules::{lane_of, route_amounts_by_block, Lane, LaneSettings, LaneVerdict};
use crate::deposits::watcher::DepositWatcher;
use crate::error::Error;
use crate::evm::{BridgeMessage, Evm};
use crate::log::{Level, Logger};
use crate::peer::transport::{PeerServer, PeerServerOptions};
use crate::relayer::Relayer;
use crate::store::{DepositRow, DepositState};
use crate::vault::backend::{Heights, VaultOutput};
use serde_json::json;
use std::collections::HashMap;
use std::sync::Arc;

const S: LaneSettings = LaneSettings {
  fast_confirmations: 10,
  slow_confirmations: 30,
  large_amount: 50 * XMR,
  window_blocks: 10,
};

fn blocks(entries: &[(i64, u64)]) -> HashMap<i64, u128> {
  entries
    .iter()
    .map(|(height, amount)| (*height, u128::from(*amount)))
    .collect()
}

/// An output with the fields the lane rule reads.
fn out(major: i64, minor: i64, amount: u64, block_height: i64) -> VaultOutput {
  output(1, |o| {
    o.major = major;
    o.minor = minor;
    o.amount = amount;
    o.block_height = block_height;
  })
}

// ------------------------------------------------------------------------------------------------
// lane rule (pure)
// ------------------------------------------------------------------------------------------------

#[test]
fn below_the_amount_fast_exactly_the_amount_slow() {
  assert_eq!(
    lane_of(100, &blocks(&[(100, 50 * XMR - 1)]), &S),
    LaneVerdict {
      lane: Lane::Fast,
      required: 10,
      window_amount: u128::from(50 * XMR - 1)
    }
  );
  assert_eq!(
    lane_of(100, &blocks(&[(100, 50 * XMR)]), &S),
    LaneVerdict {
      lane: Lane::Slow,
      required: 30,
      window_amount: u128::from(50 * XMR)
    }
  );
}

/// the sum of the window counts, not the deposit: a split over blocks and routes is slow for every part
#[test]
fn the_sum_of_the_window_counts_not_the_deposit() {
  // Ten parts of 5 XMR in ten consecutive blocks: one window holds all of them.
  let split: Vec<(i64, u64)> = (0..10).map(|i| (100 + i, 5 * XMR)).collect();
  let split = blocks(&split);
  for h in 100..110 {
    assert_eq!(lane_of(h, &split, &S).lane, Lane::Slow);
  }
}

/// a window is 10 consecutive blocks that contain the deposit: 9 blocks apart is inside, 10 blocks apart is not
#[test]
fn a_window_is_10_consecutive_blocks_that_contain_the_deposit() {
  let near = blocks(&[(100, 25 * XMR), (109, 25 * XMR)]);
  assert_eq!(lane_of(100, &near, &S).lane, Lane::Slow);
  assert_eq!(lane_of(109, &near, &S).lane, Lane::Slow);
  let far = blocks(&[(100, 25 * XMR), (110, 25 * XMR)]);
  assert_eq!(lane_of(100, &far, &S).lane, Lane::Fast);
  assert_eq!(lane_of(110, &far, &S).lane, Lane::Fast);
}

/// a deposit between two others is slow when either side fills a window with it, though no window holds all three
#[test]
fn a_deposit_between_two_others_is_slow_when_either_side_fills_a_window_with_it() {
  let three = blocks(&[(95, 30 * XMR), (100, 20 * XMR), (109, 30 * XMR)]);
  let middle = lane_of(100, &three, &S);
  assert_eq!((middle.lane, middle.window_amount), (Lane::Slow, u128::from(50 * XMR)));
  // 95 and 109 are 14 blocks apart; 95 is slow through 100, 109 is slow through 100.
  assert_eq!(lane_of(95, &three, &S).lane, Lane::Slow);
  assert_eq!(lane_of(109, &three, &S).lane, Lane::Slow);
}

/// only route addresses count: the vault primary address (change) and other accounts are left out
#[test]
fn only_route_addresses_count() {
  let by_block = route_amounts_by_block(&[
    out(0, 0, 900 * XMR, 100),
    out(1, 3, 900 * XMR, 100),
    out(0, 1, 20 * XMR, 100),
    out(0, 7, 29 * XMR, 100),
  ]);
  assert_eq!(by_block.get(&100), Some(&u128::from(49 * XMR)));
  assert_eq!(lane_of(100, &by_block, &S).lane, Lane::Fast);
}

#[test]
fn is_deterministic_the_order_of_the_outputs_does_not_matter() {
  let outs = vec![
    out(0, 1, 20 * XMR, 100),
    out(0, 2, 20 * XMR, 104),
    out(0, 3, 10 * XMR, 108),
  ];
  let a = lane_of(104, &route_amounts_by_block(&outs), &S);
  let reversed: Vec<VaultOutput> = outs.iter().rev().cloned().collect();
  let b = lane_of(104, &route_amounts_by_block(&reversed), &S);
  assert_eq!(a, b);
  assert_eq!(a.lane, Lane::Slow);
}

// ------------------------------------------------------------------------------------------------
// lane configuration
// ------------------------------------------------------------------------------------------------

fn no_files(_path: &str) -> std::io::Result<String> {
  Err(std::io::Error::other("no files in unit tests"))
}

/// defaults: 10 and 30 confirmations, 50 XMR, a window of 10 blocks
#[test]
fn defaults_10_and_30_confirmations_50_xmr_a_window_of_10_blocks() {
  let c = load_config(&test_env(0, &[("DEPOSIT_CONFIRMATIONS", None)]), &no_files).unwrap();
  assert_eq!(
    (
      c.deposit_confirmations,
      c.deposit_confirmations_large,
      c.deposit_large_amount,
      c.deposit_window_blocks
    ),
    (10, 30, 50 * XMR, 10)
  );
}

/// refuses a slow lane below the fast one, a window longer than the fast lane, and an amount of zero
#[test]
fn refuses_a_slow_lane_below_the_fast_one_a_window_longer_than_the_fast_lane_and_an_amount_of_zero() {
  let bad = |env: &[(&str, Option<&str>)]| match load_config(&test_env(0, env), &no_files) {
    Ok(_) => String::new(),
    Err(Error::Config(problems)) => problems.join("; "),
    Err(e) => panic!("{e}"),
  };
  assert!(bad(&[
    ("DEPOSIT_CONFIRMATIONS", Some("20")),
    ("DEPOSIT_CONFIRMATIONS_LARGE", Some("19"))
  ])
  .contains("DEPOSIT_CONFIRMATIONS_LARGE"));
  assert!(bad(&[
    ("DEPOSIT_CONFIRMATIONS", Some("10")),
    ("DEPOSIT_WINDOW_BLOCKS", Some("11"))
  ])
  .contains("DEPOSIT_WINDOW_BLOCKS"));
  assert!(bad(&[("DEPOSIT_LARGE_AMOUNT", Some("0"))]).contains("DEPOSIT_LARGE_AMOUNT"));
  assert!(bad(&[("DEPOSIT_WINDOW_BLOCKS", Some("0"))]).contains("DEPOSIT_WINDOW_BLOCKS"));
  assert_eq!(
    bad(&[
      ("DEPOSIT_CONFIRMATIONS", Some("12")),
      ("DEPOSIT_CONFIRMATIONS_LARGE", Some("12")),
      ("DEPOSIT_WINDOW_BLOCKS", Some("12"))
    ]),
    ""
  );
}

// ------------------------------------------------------------------------------------------------
// deposit watcher: lanes
// ------------------------------------------------------------------------------------------------

struct T {
  bed: TestBed,
  watcher: Arc<DepositWatcher>,
}

/// `beforeEach` of the watcher tests in lanes.test.ts.
fn setup() -> T {
  let bed = test_bed(BedOptions::default());
  let watcher = Arc::new(DepositWatcher::new(bed.ctx.clone()));
  let recipient = bed.evm.address();
  bed.ctx.store.record_route(2, &recipient, 50).unwrap();
  {
    let mut s = bed.evm.s();
    s.routes.insert(2, recipient);
    s.chain.next_route_index = 3;
  }
  T { bed, watcher }
}

impl T {
  fn signed_mints(&self) -> usize {
    self
      .bed
      .evm
      .s()
      .signed_messages
      .iter()
      .filter(|m: &&BridgeMessage| m.primary_type() == "Mint")
      .count()
  }
  fn row(&self, o: &VaultOutput) -> Option<DepositRow> {
    self.bed.ctx.store.live_deposit(&o.pubkey).unwrap()
  }
  /// (state, requiredConfirmations) of the deposit.
  fn lane(&self, o: &VaultOutput) -> (DepositState, Option<i64>) {
    let row = self.row(o).unwrap();
    (row.state, row.required_confirmations)
  }
  fn state(&self, o: &VaultOutput) -> DepositState {
    self.row(o).unwrap().state
  }
  /// An output in block `height`; its transaction is known to the mock node.
  fn at(&self, n: u64, height: i64, amount: u64, over: impl FnOnce(&mut VaultOutput)) -> VaultOutput {
    let o = output(n, |o| {
      o.block_height = height;
      o.amount = amount;
      over(o);
    });
    self.bed.vault.s().outputs.push(o.clone());
    self.bed.vault.confirm(&o);
    o
  }
  fn tip(&self, daemon: i64) {
    self.bed.vault.s().heights = Heights {
      wallet: daemon,
      daemon,
      synced: true,
    };
    let outputs = self.bed.vault.s().outputs.clone();
    for o in &outputs {
      self.bed.vault.confirm(o);
    }
    self.watcher.scan().unwrap();
    self.watcher.scan().unwrap();
  }
}

fn route2(o: &mut VaultOutput) {
  o.minor = 2;
}
fn same(_: &mut VaultOutput) {}

use DepositState::{Attested, Confirming};

#[test]
fn a_deposit_of_50_xmr_is_attested_at_30_confirmations_not_at_10_and_not_at_29() {
  let t = setup();
  let o = t.at(1, 100, 50 * XMR, same);
  t.tip(110);
  let row = t.row(&o).unwrap();
  assert_eq!(
    (row.state, row.required_confirmations, row.window_amount),
    (Confirming, Some(30), Some(50 * XMR))
  );
  t.tip(129);
  assert_eq!(t.signed_mints(), 0);
  t.tip(130);
  assert_eq!(t.lane(&o), (Attested, Some(30)));
  assert_eq!(t.signed_mints(), 1);
}

#[test]
fn a_deposit_of_just_under_50_xmr_is_attested_at_10_confirmations() {
  let t = setup();
  let o = t.at(1, 100, 50 * XMR - 1, same);
  t.tip(109);
  assert_eq!(t.signed_mints(), 0);
  t.tip(110);
  assert_eq!(t.lane(&o), (Attested, Some(10)));
}

/// a split over transactions, routes and blocks gets no fast lane: every part waits 30
#[test]
fn a_split_over_transactions_routes_and_blocks_gets_no_fast_lane() {
  let t = setup();
  let parts = [
    t.at(1, 100, 10 * XMR, same),
    t.at(2, 100, 10 * XMR, route2),
    t.at(3, 103, 10 * XMR, same),
    t.at(4, 106, 10 * XMR, route2),
    t.at(5, 109, 10 * XMR, same),
  ];
  t.tip(125);
  for p in &parts {
    assert_eq!(t.lane(p), (Confirming, Some(30)));
  }
  assert_eq!(t.signed_mints(), 0);
  t.tip(130);
  assert_eq!(
    parts.iter().map(|p| t.state(p)).collect::<Vec<_>>(),
    vec![Attested, Attested, Confirming, Confirming, Confirming]
  );
  t.tip(139);
  assert_eq!(parts.iter().map(|p| t.state(p)).collect::<Vec<_>>(), vec![Attested; 5]);
}

#[test]
fn a_later_deposit_pushes_an_earlier_one_that_is_not_attested_yet_into_the_slow_lane() {
  let t = setup();
  let early = t.at(1, 100, 30 * XMR, same);
  t.tip(105);
  assert_eq!(t.lane(&early), (Confirming, Some(10)));
  let late = t.at(2, 107, 30 * XMR, route2);
  t.tip(110);
  let row = t.row(&early).unwrap();
  assert_eq!(
    (row.state, row.required_confirmations, row.window_amount),
    (Confirming, Some(30), Some(60 * XMR))
  );
  assert_eq!(t.signed_mints(), 0);
  assert!(t
    .bed
    .log_messages()
    .iter()
    .any(|m| m == "deposit changed its confirmation lane"));
  t.tip(130);
  assert_eq!(t.state(&early), Attested);
  assert_eq!(t.state(&late), Confirming);
}

/// a deposit in the first block outside every window does not change a deposit attested at 10 (the case cannot arise later)
#[test]
fn a_deposit_in_the_first_block_outside_every_window_does_not_change_a_deposit_attested_at_10() {
  let t = setup();
  let early = t.at(1, 100, 30 * XMR, same);
  t.tip(110);
  assert_eq!(t.lane(&early), (Attested, Some(10)));
  // Block 110 is the first one that can still appear after the attestation; it shares no window with block 100.
  let late = t.at(2, 110, 30 * XMR, route2);
  t.tip(111);
  assert_eq!(t.lane(&early), (Attested, Some(10)));
  assert_eq!(t.lane(&late), (Confirming, Some(10)));
  assert_eq!(t.signed_mints(), 1);
}

/// outputs that are never credited still count for the window (below the minimum, unknown route, time-locked)
#[test]
fn outputs_that_are_never_credited_still_count_for_the_window() {
  let t = setup();
  t.at(1, 100, 49 * XMR, |o| o.minor = 9);
  t.at(2, 101, XMR - 1, |o| {
    o.unlock_time = Some(500);
    o.unlocked = false;
  });
  let o = t.at(3, 102, 2, same);
  let p = t.at(4, 103, XMR, route2);
  t.tip(113);
  assert_eq!(t.lane(&p), (Confirming, Some(30)));
  assert_eq!(t.row(&o).unwrap().required_confirmations, Some(30));
  assert_eq!(t.signed_mints(), 0);
}

#[test]
fn change_returning_to_the_vault_primary_address_does_not_slow_deposits_down() {
  let t = setup();
  t.at(1, 100, 900 * XMR, |o| o.minor = 0);
  let o = t.at(2, 100, XMR, same);
  t.tip(110);
  assert_eq!(t.lane(&o), (Attested, Some(10)));
}

/// reorganisation: a deposit that moves next to another one is decided again from the new chain
#[test]
fn reorganisation_a_deposit_that_moves_next_to_another_one_is_decided_again_from_the_new_chain() {
  let t = setup();
  let a = t.at(1, 100, 30 * XMR, same);
  let b = t.at(2, 115, 30 * XMR, route2);
  t.tip(109);
  assert_eq!(t.row(&a).unwrap().required_confirmations, Some(10));
  // The chain is replaced from block 100 on: `a` is now in block 108, seven blocks from `b`.
  t.bed.vault.s().outputs[0].block_height = 108;
  t.tip(118);
  let row = t.row(&a).unwrap();
  assert_eq!(
    (row.state, row.block_height, row.required_confirmations),
    (Confirming, 108, Some(30))
  );
  assert_eq!(t.row(&b).and_then(|row| row.required_confirmations).unwrap_or(30), 30);
  assert_eq!(t.signed_mints(), 0);
  t.tip(138);
  assert_eq!(t.state(&a), Attested);
}

/// reorganisation the other way: when the neighbour leaves the chain the deposit returns to the fast lane
#[test]
fn reorganisation_the_other_way_the_deposit_returns_to_the_fast_lane() {
  let t = setup();
  let a = t.at(1, 100, 30 * XMR, same);
  t.at(2, 104, 30 * XMR, route2);
  t.tip(108);
  assert_eq!(t.row(&a).unwrap().required_confirmations, Some(30));
  t.bed.vault.s().outputs.pop();
  t.tip(110);
  assert_eq!(t.lane(&a), (Attested, Some(10)));
}

/// the reorg guard uses the lane: a slow deposit whose transaction has fewer than 30 confirmations on the node is not signed
#[test]
fn the_reorg_guard_uses_the_lane() {
  let t = setup();
  let o = t.at(1, 100, 80 * XMR, same);
  {
    let mut s = t.bed.vault.s();
    s.heights = Heights {
      wallet: 130,
      daemon: 130,
      synced: true,
    };
    // The node reports the transaction with 12 confirmations only.
    s.txs.get_mut(&o.txid).unwrap().confirmations = 12;
  }
  t.watcher.scan().unwrap();
  t.watcher.scan().unwrap();
  assert_eq!(t.state(&o), Confirming);
  assert_eq!(t.signed_mints(), 0);
  assert!(t.bed.log_messages().iter().any(|m| m.starts_with("reorg guard")));
}

#[test]
fn the_public_api_shows_the_lane_and_the_confirmations_each_deposit_needs_and_the_rule() {
  let t = setup();
  let small = t.at(1, 60, XMR, same);
  let big = t.at(2, 100, 70 * XMR, route2);
  t.tip(112);
  // lanes.test.ts passes empty objects for the peer server and the relayer; here they are real and unused.
  let ctx = t.bed.ctx.clone();
  let peer_server = Arc::new(PeerServer::new(PeerServerOptions {
    key: t.bed.cfg.signer_key.clone(),
    address: t.bed.cfg.signer_address.clone(),
    peers: t.bed.cfg.peers.clone(),
    store: ctx.store.clone(),
    now: t.bed.clock.clock(),
    log: Logger::new(Level::Error, Some(Arc::new(|_: &str| {}))),
    on_chain_signers: Box::new(|| None),
  }));
  let api = Api::new(ApiDeps {
    ctx: ctx.clone(),
    peer_server,
    relayer: Arc::new(Relayer::new(ctx)),
    watcher: t.watcher.clone(),
    healthy: Arc::new(|| true),
    signed: None,
  });
  let lanes = json!({ "fast": { "confirmations": 10 }, "slow": { "confirmations": 30 }, "largeAmount": (50 * XMR).to_string(), "windowBlocks": 10 });
  let r1 = api.handle("GET", "/v1/deposits?route=1", "", "c").body;
  assert_eq!(r1["requiredConfirmations"], 10);
  assert_eq!(r1["lanes"], lanes);
  let d = &r1["deposits"][0];
  assert_eq!(
    (
      &d["outPubKey"],
      &d["lane"],
      &d["requiredConfirmations"],
      &d["windowAmount"],
      &d["state"]
    ),
    (
      &json!(small.pubkey),
      &json!("fast"),
      &json!(10),
      &json!(XMR.to_string()),
      &json!("attested")
    )
  );
  let r2 = api.handle("GET", "/v1/deposits?route=2", "", "c").body;
  let d = &r2["deposits"][0];
  assert_eq!(
    (
      &d["outPubKey"],
      &d["lane"],
      &d["requiredConfirmations"],
      &d["confirmations"],
      &d["windowAmount"],
      &d["state"]
    ),
    (
      &json!(big.pubkey),
      &json!("slow"),
      &json!(30),
      &json!(12),
      &json!((70 * XMR).to_string()),
      &json!("confirming")
    )
  );
  let status = api.handle("GET", "/v1/status", "", "c").body;
  assert_eq!(status["depositConfirmations"], 10);
  assert_eq!(status["depositLanes"], lanes);
}
