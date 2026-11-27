// SPDX-License-Identifier: GPL-3.0-or-later
//! SG-13 (queue watcher veto), SG-21 (solvency auditor), SG-22 (reserve report), SG-24 (signing failures).
//! A port of `signer/test/unit/audit.test.ts`, test for test and in the same order.

use super::testkit::{hex32, output, refresh_chain, test_address, test_bed, xmr_address, BedOptions, TestBed, XMR};
use crate::audit::queue_watcher::QueueWatcher;
use crate::audit::solvency::{AuditResult, SolvencyAuditor};
use crate::context::{record_peer, PeerFailures, PeerOutcome, ReserveOutput, SpentInfo};
use crate::deposits::watcher::DepositWatcher;
use crate::error::Result;
use crate::evm::eip712::to_bytes32;
use crate::evm::{DepositChainState, Evm, MintQueuedEvent};
use crate::store::{
  ChainStatus, Decision, DepositState, NewPayoutSet, NewWithdrawal, PlanItem, QueuedMintRow, QueuedMintState, SetInput,
  SetPlan, SetRole, SetState,
};
use crate::u256::U256;
use crate::vault::backend::{Balance, Heights, OutgoingTransfer, TxInfo, VaultOutput};
use serde_json::json;
use std::sync::Arc;

/// What `beforeEach` of audit.test.ts builds.
struct Fx {
  bed: TestBed,
  deposits: Arc<DepositWatcher>,
  queue: QueueWatcher,
}

fn fx() -> Fx {
  let bed = test_bed(BedOptions::default());
  let deposits = Arc::new(DepositWatcher::new(Arc::clone(&bed.ctx)));
  let scanner = Arc::clone(&deposits);
  let queue = QueueWatcher::new(Arc::clone(&bed.ctx), Arc::new(move || scanner.scan()));
  bed.ctx.store.set_meta("covered_index", "50").unwrap();
  Fx { bed, deposits, queue }
}

impl Fx {
  /// An attested deposit in this signer's own store (output 1, 200 XMR).
  fn attested_deposit(&self) -> VaultOutput {
    let o = output(1, |o| {
      o.amount = 200 * XMR;
      o.block_height = 60;
    });
    self.bed.vault.s().outputs.push(o.clone());
    self.bed.vault.confirm(&o);
    self.deposits.scan().unwrap();
    self.deposits.scan().unwrap();
    assert_eq!(
      self.bed.ctx.store.live_deposit(&o.pubkey).unwrap().unwrap().state,
      DepositState::Attested
    );
    o
  }
  /// A MintQueued event on the fake bridge.
  fn queued(&self, out_pubkey: &str, txid: &str, amount: U256, route: i64) {
    let key = to_bytes32(out_pubkey).unwrap();
    let mut s = self.bed.evm.s();
    let event = MintQueuedEvent {
      out_pub_key: key.clone(),
      route_index: route,
      amount,
      txid: to_bytes32(txid).unwrap(),
      executable_at: u64::try_from(s.chain.block_time + 600).unwrap(),
      block_number: s.chain.block,
    };
    s.queued.push(event);
    s.deposits.insert(key, DepositChainState::Queued);
  }
  fn sent_fns(&self) -> Vec<String> {
    self.bed.evm.sent_functions()
  }
  fn queued_row(&self, key: &str) -> Option<QueuedMintRow> {
    let all = [
      QueuedMintState::Open,
      QueuedMintState::Approved,
      QueuedMintState::Vetoed,
      QueuedMintState::Executed,
      QueuedMintState::Cancelled,
    ];
    self
      .bed
      .ctx
      .store
      .queued_mints(&all)
      .unwrap()
      .into_iter()
      .find(|q| q.out_pubkey == key)
  }
  fn state_of(&self, key: &str) -> QueuedMintState {
    self.queued_row(key).unwrap().state
  }
}

const CANCEL_THEN_PAUSE: [&str; 2] = ["cancelQueuedMint", "pause"];

// ---------------------------------------------------------------------------------------------------
// queue watcher (SG-13)
// ---------------------------------------------------------------------------------------------------

// approves a queued mint that matches a deposit this signer accepted: same key, route, amount and txid
#[test]
fn approves_a_queued_mint_that_matches_a_deposit_this_signer_accepted() {
  let f = fx();
  let o = f.attested_deposit();
  f.queued(&o.pubkey, &o.txid, U256::from_u64(o.amount), 1);
  f.queue.run().unwrap();
  assert_eq!(f.state_of(&o.pubkey), QueuedMintState::Approved);
  assert!(f.sent_fns().is_empty());
}

// vetoes a queued mint whose amount, route or transaction differs from the recorded deposit: cancel, then pause
#[test]
fn vetoes_a_queued_mint_whose_amount_route_or_transaction_differs_cancel_then_pause() {
  for forge in ["amount", "route", "txid"] {
    let f = fx();
    f.bed.evm.s().routes.insert(2, test_address(3));
    let o = f.attested_deposit();
    let txid = if forge == "txid" { hex32(0xbad) } else { o.txid.clone() };
    let amount = if forge == "amount" { o.amount + 1 } else { o.amount };
    f.queued(
      &o.pubkey,
      &txid,
      U256::from_u64(amount),
      if forge == "route" { 2 } else { 1 },
    );
    f.queue.run().unwrap();
    assert_eq!(f.sent_fns(), CANCEL_THEN_PAUSE, "{forge}");
    assert_eq!(
      f.bed.evm.sent()[0].args,
      vec![json!(to_bytes32(&o.pubkey).unwrap())],
      "{forge}"
    );
    assert_eq!(f.state_of(&o.pubkey), QueuedMintState::Vetoed, "{forge}");
    assert!(
      f.bed
        .logs()
        .iter()
        .any(|l| l["level"] == "error" && l["msg"].as_str().unwrap().starts_with("VETO")),
      "{forge}"
    );
  }
}

#[test]
fn vetoes_a_queued_mint_for_a_deposit_this_signer_rejected() {
  let f = fx();
  let o = output(1, |o| {
    o.amount = 200 * XMR;
    o.block_height = 60;
    o.unlock_time = Some(5000);
  });
  f.bed.vault.s().outputs.push(o.clone());
  f.deposits.scan().unwrap();
  f.queued(&o.pubkey, &o.txid, U256::from_u64(o.amount), 1);
  f.queue.run().unwrap();
  assert_eq!(f.sent_fns(), CANCEL_THEN_PAUSE);
}

// does not veto a deposit it rejected only for "deposit predates route": that says when this signer looked, not what the deposit is
#[test]
fn does_not_veto_a_deposit_it_rejected_only_for_deposit_predates_route() {
  let f = fx();
  f.bed.ctx.store.record_route(2, &test_address(3), 95).unwrap();
  f.bed.evm.s().routes.insert(2, test_address(3));
  let o = output(1, |o| {
    o.amount = 200 * XMR;
    o.block_height = 60;
    o.minor = 2;
  });
  f.bed.vault.s().outputs.push(o.clone());
  f.bed.vault.confirm(&o);
  f.deposits.scan().unwrap();
  f.deposits.scan().unwrap();
  let d = f.bed.ctx.store.live_deposit(&o.pubkey).unwrap().unwrap();
  assert_eq!(
    (d.state, d.reason.as_deref()),
    (DepositState::Rejected, Some("deposit predates route"))
  );
  f.queued(&o.pubkey, &o.txid, U256::from_u64(o.amount), 2);
  f.queue.run().unwrap();
  assert!(f.sent_fns().is_empty());
  assert_eq!(f.state_of(&o.pubkey), QueuedMintState::Open);
}

// after a veto the bridge can queue the same deposit again (next attempt); it is checked again
#[test]
fn after_a_veto_the_bridge_can_queue_the_same_deposit_again_it_is_checked_again() {
  let f = fx();
  f.queued(&hex32(0xf0), &hex32(0xf1), U256::from_u64(500 * XMR), 1);
  f.queue.run().unwrap();
  assert_eq!(f.state_of(&hex32(0xf0)), QueuedMintState::Vetoed);
  assert_eq!(f.bed.evm.mint_attempt(&to_bytes32(&hex32(0xf0)).unwrap()).unwrap(), 1);
  {
    let mut s = f.bed.evm.s();
    s.chain.paused = false;
    s.chain.block += 5;
  }
  // `queued` names the block of the chain as it is now.
  f.queued(&hex32(0xf0), &hex32(0xf1), U256::from_u64(500 * XMR), 1);
  let head = f.bed.evm.s().chain.block;
  assert_eq!(f.bed.evm.s().queued[1].block_number, head);
  refresh_chain(&f.bed);
  f.queue.run().unwrap();
  assert_eq!(f.sent_fns(), ["cancelQueuedMint", "pause", "cancelQueuedMint", "pause"]);
}

// vetoes a queued mint whose transaction this signer's node does not have (forged with stolen keys)
#[test]
fn vetoes_a_queued_mint_whose_transaction_this_signers_node_does_not_have() {
  let f = fx();
  f.queued(&hex32(0xf0), &hex32(0xf1), U256::from_u64(500 * XMR), 1);
  f.queue.run().unwrap();
  assert_eq!(f.sent_fns(), CANCEL_THEN_PAUSE);
  let row = f.queued_row(&hex32(0xf0)).unwrap();
  assert_eq!(row.state, QueuedMintState::Vetoed);
  assert!(row.note.unwrap().contains("does not exist"));
}

// does not veto while it cannot be sure: wallet not synchronised, or route not yet covered
#[test]
fn does_not_veto_while_it_cannot_be_sure() {
  let f = fx();
  f.queued(&hex32(0xf0), &hex32(0xf1), U256::from_u64(500 * XMR), 1);
  f.bed.vault.s().heights = Heights {
    wallet: 99,
    daemon: 100,
    synced: false,
  };
  f.queue.run().unwrap();
  let row = f.queued_row(&hex32(0xf0)).unwrap();
  assert_eq!(row.state, QueuedMintState::Open);
  assert!(row.note.unwrap().contains("not synchronised"));
  f.bed.vault.s().heights = Heights {
    wallet: 100,
    daemon: 100,
    synced: true,
  };
  f.bed.ctx.store.set_meta("covered_index", "0").unwrap();
  f.queue.run().unwrap();
  let row = f.queued_row(&hex32(0xf0)).unwrap();
  assert_eq!(row.state, QueuedMintState::Open);
  assert!(row.note.unwrap().contains("not covered"));
  assert!(f.sent_fns().is_empty());
  f.bed.ctx.store.set_meta("covered_index", "50").unwrap();
  f.queue.run().unwrap();
  assert_eq!(f.sent_fns(), CANCEL_THEN_PAUSE);
}

// neither vetoes nor approves a deposit it knows with the same data but has not accepted yet
#[test]
fn neither_vetoes_nor_approves_a_deposit_it_knows_but_has_not_accepted_yet() {
  let f = fx();
  let o = output(1, |o| {
    o.amount = 200 * XMR;
    o.block_height = 96;
  });
  f.bed.vault.s().outputs.push(o.clone());
  f.bed.vault.confirm(&o);
  f.deposits.scan().unwrap();
  f.queued(&o.pubkey, &o.txid, U256::from_u64(o.amount), 1);
  f.queue.run().unwrap();
  assert_eq!(f.state_of(&o.pubkey), QueuedMintState::Open);
  assert!(f.sent_fns().is_empty());
  // Once its own confirmations are reached it attests, and then approves.
  f.bed.vault.s().heights = Heights {
    wallet: 126,
    daemon: 126,
    synced: true,
  };
  f.bed.vault.confirm(&o);
  f.deposits.scan().unwrap();
  f.queue.run().unwrap();
  assert_eq!(f.state_of(&o.pubkey), QueuedMintState::Approved);
}

// a transaction that exists but is unknown to the wallet is rescanned first; a missed deposit is rescued, not vetoed
#[test]
fn a_transaction_unknown_to_the_wallet_is_rescanned_first_a_missed_deposit_is_rescued() {
  let bed = test_bed(BedOptions::default());
  let deposits = Arc::new(DepositWatcher::new(Arc::clone(&bed.ctx)));
  bed.ctx.store.set_meta("covered_index", "50").unwrap();
  let o = output(1, |o| {
    o.amount = 200 * XMR;
    o.block_height = 60;
  });
  // The wallet "finds" the output only after the rescan. The TypeScript test replaced `vault.rescanTx`
  // by a function that adds the output; here the output is added when the queue watcher asks for the
  // deposit scan that follows the rescan, which is the next thing it does.
  let (scanner, vault, found) = (Arc::clone(&deposits), Arc::clone(&bed.vault), o.clone());
  let scan = move || -> Result<()> {
    {
      let mut s = vault.s();
      if s.calls.contains(&format!("rescan:{}", found.txid)) && !s.outputs.iter().any(|x| x.pubkey == found.pubkey) {
        s.outputs.push(found.clone());
      }
    }
    scanner.scan()
  };
  let f = Fx {
    queue: QueueWatcher::new(Arc::clone(&bed.ctx), Arc::new(scan)),
    bed,
    deposits,
  };
  f.bed.vault.confirm(&o);
  f.queued(&o.pubkey, &o.txid, U256::from_u64(o.amount), 1);
  f.queue.run().unwrap();
  assert!(f.bed.vault.calls().contains(&format!("rescan:{}", o.txid)));
  assert!(f.sent_fns().is_empty());
  assert_eq!(f.state_of(&o.pubkey), QueuedMintState::Open);
  // The deposit watcher's next pass attests the rescued output; the queue watcher then approves.
  f.deposits.scan().unwrap();
  f.queue.run().unwrap();
  assert_eq!(
    f.bed.ctx.store.live_deposit(&o.pubkey).unwrap().unwrap().state,
    DepositState::Attested
  );
  assert_eq!(f.state_of(&o.pubkey), QueuedMintState::Approved);
  assert_eq!(
    f.bed.vault.calls().iter().filter(|c| c.starts_with("rescan")).count(),
    1
  );
}

#[test]
fn a_transaction_that_exists_but_holds_no_such_output_is_vetoed_after_the_rescan() {
  let f = fx();
  let o = output(1, |o| {
    o.amount = 200 * XMR;
    o.block_height = 60;
  });
  f.bed.vault.confirm(&o);
  f.queued(&hex32(0xabc), &o.txid, U256::from_u64(o.amount), 1);
  f.queue.run().unwrap();
  assert!(f.sent_fns().is_empty());
  f.queue.run().unwrap();
  assert_eq!(f.sent_fns(), CANCEL_THEN_PAUSE);
}

// a queued mint that was executed or cancelled meanwhile is closed without a transaction; no second pause
#[test]
fn a_queued_mint_executed_or_cancelled_meanwhile_is_closed_without_a_transaction_no_second_pause() {
  let f = fx();
  f.queued(&hex32(0xf0), &hex32(0xf1), U256::from_u64(500 * XMR), 1);
  f.bed
    .evm
    .s()
    .deposits
    .insert(to_bytes32(&hex32(0xf0)).unwrap(), DepositChainState::None);
  f.queue.run().unwrap();
  assert_eq!(f.state_of(&hex32(0xf0)), QueuedMintState::Cancelled);
  f.queued(&hex32(0xf2), &hex32(0xf3), U256::from_u64(500 * XMR), 1);
  {
    let mut s = f.bed.evm.s();
    s.chain.block += 1;
    let block = s.chain.block;
    s.queued[1].block_number = block;
    s.chain.paused = true;
  }
  refresh_chain(&f.bed);
  f.queue.run().unwrap();
  assert_eq!(f.sent_fns(), ["cancelQueuedMint"]);
}

// ---------------------------------------------------------------------------------------------------
// solvency auditor (SG-21) and reserves (SG-22)
// ---------------------------------------------------------------------------------------------------

fn vault_holds(bed: &TestBed, amount: u64, import_needed: bool) {
  let mut s = bed.vault.s();
  s.outputs = vec![output(1, |o| o.amount = amount)];
  s.balance = Balance {
    balance: amount,
    unlocked: amount,
    import_needed,
  };
}
fn auditor(f: &Fx) -> SolvencyAuditor {
  SolvencyAuditor::new(Arc::clone(&f.bed.ctx))
}
fn set_supply(bed: &TestBed, supply: u64, pending: u64) {
  let mut s = bed.evm.s();
  s.chain.total_supply = U256::from_u64(supply);
  s.chain.pending_withdrawals = U256::from_u64(pending);
}
fn withdrawal(id: u64, amount: u64, block_number: u64) -> NewWithdrawal {
  NewWithdrawal {
    id: U256::from_u64(id),
    requester: "0xr".to_string(),
    amount: U256::from_u64(amount),
    xmr_address: xmr_address(id),
    block_number,
    requested_at: 0,
    decision: Decision::Pay,
    reason: None,
  }
}
/// `solvent` and `paused` of an audit that was evaluated.
fn verdict(r: &AuditResult) -> (Option<bool>, Option<bool>) {
  assert!(r.evaluated);
  (r.solvent, r.paused)
}

// balance >= supply + pending: solvent, no pause, and the reserve report lists every output
#[test]
fn balance_at_least_supply_plus_pending_solvent_no_pause_and_the_report_lists_every_output() {
  let f = fx();
  let a = auditor(&f);
  vault_holds(&f.bed, 10 * XMR, false);
  set_supply(&f.bed, 7 * XMR, 3 * XMR);
  let r = a.audit().unwrap();
  assert_eq!(
    r,
    AuditResult {
      evaluated: true,
      why: None,
      balance: Some(10 * XMR),
      in_flight: Some(0),
      supply: Some(U256::from_u64(7 * XMR)),
      pending: Some(U256::from_u64(3 * XMR)),
      solvent: Some(true),
      paused: None,
    }
  );
  assert!(f.sent_fns().is_empty());
  let reserves = f.bed.ctx.reserves().unwrap();
  assert_eq!((reserves.trusted, reserves.solvent), (true, Some(true)));
  assert_eq!(reserves.vault_balance, (10 * XMR).to_string());
  assert_eq!(reserves.supply, (7 * XMR).to_string());
  assert_eq!(reserves.pending_withdrawals, (3 * XMR).to_string());
  assert_eq!(reserves.outputs.len(), 1);
  let listed = &reserves.outputs[0];
  assert_eq!(
    (
      listed.output_key.as_str(),
      listed.amount.as_str(),
      listed.height,
      listed.is_spent,
      &listed.spent
    ),
    (
      hex32(0x1001).as_str(),
      (10 * XMR).to_string().as_str(),
      90,
      false,
      &None
    )
  );
}

// forced mismatch: balance + in flight < supply + pending -> pause() after the grace period, logged at error level
#[test]
fn forced_mismatch_pause_after_the_grace_period_logged_at_error_level() {
  let f = fx();
  let a = auditor(&f);
  vault_holds(&f.bed, 10 * XMR, false);
  set_supply(&f.bed, 10 * XMR + 1, 0);
  assert_eq!(verdict(&a.audit().unwrap()), (Some(false), Some(false)));
  assert!(f.sent_fns().is_empty());
  // The alarm is raised from the first failed check: no payout is proposed or co-signed, also inside the grace period.
  assert!(f.bed.ctx.solvency_alarm());
  f.bed.clock.advance(29_000);
  assert_eq!(verdict(&a.audit().unwrap()), (Some(false), Some(false)));
  f.bed.clock.advance(2_000);
  assert_eq!(verdict(&a.audit().unwrap()), (Some(false), Some(true)));
  assert_eq!(f.sent_fns(), ["pause"]);
  let violations: Vec<_> = f
    .bed
    .logs()
    .into_iter()
    .filter(|l| l["level"] == "error" && l["msg"].as_str().unwrap().starts_with("SOLVENCY VIOLATION"))
    .collect();
  assert_eq!(violations.len(), 1);
  // The figures of the log line are bare numbers, as the TypeScript logger writes a bigint.
  let line = &violations[0];
  assert_eq!(
    (
      &line["balance"],
      &line["inFlight"],
      &line["supply"],
      &line["pending"],
      &line["attestedNotMinted"],
      &line["shortfall"],
      &line["lastedMs"]
    ),
    (
      &json!(10 * XMR),
      &json!(0),
      &json!(10 * XMR + 1),
      &json!(0),
      &json!(0),
      &json!(1),
      &json!(31_000)
    )
  );
  // Already paused: no second transaction.
  f.bed.clock.advance(5_000);
  a.audit().unwrap();
  assert_eq!(f.sent_fns(), ["pause"]);
}

#[test]
fn a_violation_that_disappears_inside_the_grace_period_does_not_pause() {
  let f = fx();
  let a = auditor(&f);
  vault_holds(&f.bed, 10 * XMR, false);
  set_supply(&f.bed, 11 * XMR, 0);
  a.audit().unwrap();
  f.bed.clock.advance(20_000);
  set_supply(&f.bed, 10 * XMR, 0);
  assert_eq!(a.audit().unwrap().solvent, Some(true));
  assert!(!f.bed.ctx.solvency_alarm());
  f.bed.clock.advance(20_000);
  set_supply(&f.bed, 11 * XMR, 0);
  assert_eq!(verdict(&a.audit().unwrap()), (Some(false), Some(false)));
  assert!(f.sent_fns().is_empty());
}

// the balance is not trusted while outputs await an info exchange or heights differ: no verdict, no pause
#[test]
fn the_balance_is_not_trusted_while_outputs_await_an_info_exchange_or_heights_differ() {
  let f = fx();
  let a = auditor(&f);
  vault_holds(&f.bed, XMR, true);
  set_supply(&f.bed, 100 * XMR, 0);
  f.bed.clock.advance(100_000);
  refresh_chain(&f.bed);
  let r = a.audit().unwrap();
  assert!(!r.evaluated);
  assert!(r.why.unwrap().contains("info exchange"));
  vault_holds(&f.bed, XMR, false);
  f.bed.vault.s().heights = Heights {
    wallet: 99,
    daemon: 100,
    synced: false,
  };
  let r = a.audit().unwrap();
  assert!(!r.evaluated);
  assert!(r.why.unwrap().contains("heights"));
  let reserves = f.bed.ctx.reserves().unwrap();
  assert_eq!((reserves.trusted, reserves.solvent), (false, None));
  assert!(f.sent_fns().is_empty());
}

#[test]
fn payouts_of_an_earlier_vault_do_not_disturb_the_books_of_this_one_signer_rotation() {
  let f = fx();
  let a = auditor(&f);
  let store = &f.bed.ctx.store;
  // 50 XMR were paid long ago from another vault: Paid on the bridge, unknown to this wallet.
  store.insert_withdrawal(&withdrawal(1, 50 * XMR, 1)).unwrap();
  store
    .set_withdrawal_status(&U256::from_u64(1), ChainStatus::Paid, Some(&hex32(0x777)))
    .unwrap();
  store.insert_withdrawal(&withdrawal(2, XMR, 2)).unwrap();
  vault_holds(&f.bed, 9 * XMR, false);
  f.bed.vault.s().outgoing = vec![OutgoingTransfer {
    txid: hex32(0x52),
    height: Some(99),
    amount: XMR - 7,
    fee: 7,
  }];
  set_supply(&f.bed, 9 * XMR, XMR);
  let r = a.audit().unwrap();
  assert_eq!((r.solvent, r.in_flight), (Some(true), Some(u128::from(XMR))));
}

// payouts in flight: what the wallet sent out minus what the bridge has as Paid
#[test]
fn payouts_in_flight_what_the_wallet_sent_out_minus_what_the_bridge_has_as_paid() {
  let f = fx();
  let a = auditor(&f);
  let store = &f.bed.ctx.store;
  for (id, amount, paid) in [(1, 2 * XMR, true), (2, XMR, false)] {
    store.insert_withdrawal(&withdrawal(id, amount, 1)).unwrap();
    if paid {
      store
        .set_withdrawal_status(&U256::from_u64(id), ChainStatus::Paid, Some(&hex32(0x51)))
        .unwrap();
    }
  }
  // 10 XMR came in; 2 XMR were paid and marked; 1 XMR is in the pool, its withdrawal still Pending.
  vault_holds(&f.bed, 7 * XMR, false);
  f.bed.vault.s().outgoing = vec![
    OutgoingTransfer {
      txid: hex32(0x51),
      height: Some(95),
      amount: 2 * XMR - 5,
      fee: 5,
    },
    OutgoingTransfer {
      txid: hex32(0x52),
      height: None,
      amount: XMR - 7,
      fee: 7,
    },
  ];
  set_supply(&f.bed, 7 * XMR, XMR);
  let r = a.audit().unwrap();
  assert_eq!((r.solvent, r.in_flight), (Some(true), Some(u128::from(XMR))));
  // Marked paid: the in-flight amount and the pending total fall together.
  store
    .set_withdrawal_status(&U256::from_u64(2), ChainStatus::Paid, Some(&hex32(0x52)))
    .unwrap();
  set_supply(&f.bed, 7 * XMR, 0);
  let r = a.audit().unwrap();
  assert_eq!((r.solvent, r.in_flight), (Some(true), Some(0)));
  // The same books expose a payout that no withdrawal explains.
  f.bed.vault.s().balance = Balance {
    balance: 6 * XMR,
    unlocked: 6 * XMR,
    import_needed: false,
  };
  assert_eq!(a.audit().unwrap().solvent, Some(false));
}

// for a payout this signer built, the amount that left the vault is taken from its own plan (self-payments stay inside)
#[test]
fn for_a_payout_this_signer_built_the_amount_that_left_is_taken_from_its_own_plan() {
  let f = fx();
  let a = auditor(&f);
  let store = &f.bed.ctx.store;
  store.insert_withdrawal(&withdrawal(1, XMR, 1)).unwrap();
  store
    .record_set(
      &NewPayoutSet {
        set_id: "s1".to_string(),
        role: SetRole::Leader,
        leader: test_address(0),
        slot: 1,
        state: SetState::Signed,
        plan: SetPlan {
          withdrawals: vec![PlanItem {
            id: "1".to_string(),
            address: xmr_address(1),
            amount: XMR.to_string(),
          }],
          self_payments: vec![(2 * XMR).to_string()],
        },
        inputs: vec![SetInput {
          pubkey: hex32(0x1001),
          key_image: hex32(0x3001),
        }],
        extra: "01".to_string(),
        fee: 9,
        txset: Some("aa".to_string()),
        complete: true,
        txid: Some(hex32(0x60)),
        txid_own: true,
        tx_key: None,
        conflict_txid: None,
        note: None,
      },
      u128::from(XMR),
    )
    .unwrap();
  vault_holds(&f.bed, 9 * XMR, false);
  // The building wallet reports amount = payout + self-payment while the transaction is young.
  f.bed.vault.s().outgoing = vec![OutgoingTransfer {
    txid: hex32(0x60),
    height: None,
    amount: 3 * XMR - 9,
    fee: 9,
  }];
  set_supply(&f.bed, 9 * XMR, XMR);
  let r = a.audit().unwrap();
  assert_eq!((r.solvent, r.in_flight), (Some(true), Some(u128::from(XMR))));
  set_supply(&f.bed, 9 * XMR + 1, XMR);
  assert_eq!(a.audit().unwrap().solvent, Some(false));
}

#[test]
fn outgoing_history_is_read_once_older_transactions_are_kept_as_a_checkpoint() {
  let f = fx();
  let a = auditor(&f);
  vault_holds(&f.bed, 10 * XMR, false);
  f.bed.vault.s().heights = Heights {
    wallet: 1000,
    daemon: 1000,
    synced: true,
  };
  f.bed.vault.s().outgoing = vec![
    OutgoingTransfer {
      txid: hex32(0x51),
      height: Some(500),
      amount: 3 * XMR,
      fee: 1,
    },
    OutgoingTransfer {
      txid: hex32(0x52),
      height: Some(990),
      amount: XMR,
      fee: 1,
    },
  ];
  let outgoing_calls = |f: &Fx| -> Vec<String> {
    f.bed
      .vault
      .calls()
      .into_iter()
      .filter(|c| c.starts_with("outgoing"))
      .collect()
  };
  assert_eq!(a.audit().unwrap().in_flight, Some(u128::from(4 * XMR + 2)));
  assert_eq!(outgoing_calls(&f), ["outgoing:0"]);
  assert_eq!(a.audit().unwrap().in_flight, Some(u128::from(4 * XMR + 2)));
  assert_eq!(outgoing_calls(&f), ["outgoing:0", "outgoing:900"]);
}

#[test]
fn reserve_report_a_spent_output_carries_its_key_image_and_the_spending_transaction() {
  let f = fx();
  let a = auditor(&f);
  let spent = output(1, |o| {
    o.amount = 3 * XMR;
    o.spent = true;
  });
  {
    let mut s = f.bed.vault.s();
    s.outputs = vec![spent.clone(), output(2, |o| o.amount = 4 * XMR)];
    s.balance = Balance {
      balance: 4 * XMR,
      unlocked: 4 * XMR,
      import_needed: false,
    };
    s.outgoing = vec![OutgoingTransfer {
      txid: hex32(0x51),
      height: Some(95),
      amount: 3 * XMR - 1,
      fee: 1,
    }];
    s.txs.insert(
      hex32(0x51),
      TxInfo {
        txid: hex32(0x51),
        in_pool: false,
        block_height: Some(95),
        block_hash: Some(hex32(9)),
        confirmations: 5,
        key_images: vec![spent.key_image.clone()],
        extra: "01".to_string(),
        fee: 1,
        unlock_time: 0,
        double_spend_seen: false,
      },
    );
  }
  a.audit().unwrap();
  assert_eq!(
    f.bed.ctx.reserves().unwrap().outputs,
    vec![
      ReserveOutput {
        output_key: spent.pubkey.clone(),
        amount: (3 * XMR).to_string(),
        height: 90,
        txid: spent.txid.clone(),
        route: 1,
        is_spent: true,
        spent: Some(SpentInfo {
          key_image: spent.key_image.clone(),
          txid: hex32(0x51)
        }),
      },
      ReserveOutput {
        output_key: hex32(0x1002),
        amount: (4 * XMR).to_string(),
        height: 90,
        txid: hex32(0x2002),
        route: 1,
        is_spent: false,
        spent: None
      },
    ]
  );
}

// ---------------------------------------------------------------------------------------------------
// signing-failure monitoring (SG-24)
// ---------------------------------------------------------------------------------------------------

// counts refused and failed rounds per peer and logs at error level from the threshold on
#[test]
fn counts_refused_and_failed_rounds_per_peer_and_logs_at_error_level_from_the_threshold_on() {
  let f = fx();
  let bed = &f.bed;
  let peer = test_address(1);
  let errors = |bed: &TestBed| {
    bed
      .logs()
      .into_iter()
      .filter(|l| l["level"] == "error")
      .collect::<Vec<_>>()
  };
  record_peer(&bed.ctx, &peer, PeerOutcome::Refused, "payout/sign: fee-too-high");
  record_peer(&bed.ctx, &peer, PeerOutcome::Failed, "payout/sign: timeout");
  assert_eq!(errors(bed).len(), 0);
  record_peer(&bed.ctx, &peer, PeerOutcome::Failed, "sync/export: timeout");
  assert_eq!(
    bed.ctx.failures().get(&peer),
    Some(&PeerFailures {
      refused: 1,
      failed: 2,
      consecutive: 3,
      objections: 0,
      consecutive_objections: 0,
      last_error: Some("sync/export: timeout".to_string())
    })
  );
  assert_eq!(errors(bed).iter().filter(|l| l["peer"] == json!(peer)).count(), 1);
  record_peer(&bed.ctx, &peer, PeerOutcome::Ok, "");
  let after = bed.ctx.failures().get(&peer).cloned().unwrap();
  assert_eq!((after.refused, after.failed, after.consecutive), (1, 2, 0));
  record_peer(&bed.ctx, &peer, PeerOutcome::Failed, "x");
  assert_eq!(errors(bed).len(), 1);
}
