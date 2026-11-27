// SPDX-License-Identifier: GPL-3.0-or-later
//! SG-02 (store): the `store` cases of `signer/test/unit/rpc-store.test.ts`, one for one, and a check that
//! a store file written by the TypeScript signer reads the same here. The Monero RPC cases of that file
//! are in `rpc_store_rpc.rs`.

use crate::error::Error;
use crate::rt::system_clock;
use crate::store::{
  ChainStatus, Decision, DepositState, LatestAttestation, LedgerKind, LedgerTotals, LockKind, NewDeposit, NewPayoutSet,
  NewQueuedMint, NewWithdrawal, OutgoingTx, PlanItem, QueuedMintPatch, QueuedMintState, RouteRow, SetInput, SetPatch,
  SetPlan, SetRole, SetState, Store,
};
use crate::u256::U256;
use std::sync::atomic::{AtomicU64, Ordering};

fn hex32(n: u64) -> String {
  format!("{n:064x}")
}
fn u(n: u64) -> U256 {
  U256::from_u64(n)
}
fn memory() -> Store {
  Store::new(":memory:", system_clock()).unwrap()
}
/// A fresh path in the temporary directory (`mkdtempSync` + `signer.sqlite`).
fn temp_file(tag: &str) -> String {
  static NEXT: AtomicU64 = AtomicU64::new(0);
  let unique = format!(
    "{tag}-{}-{}-{}",
    std::process::id(),
    system_clock()(),
    NEXT.fetch_add(1, Ordering::SeqCst)
  );
  std::env::temp_dir()
    .join(unique)
    .join("signer.sqlite")
    .to_string_lossy()
    .into_owned()
}

fn set(id: &str, withdrawals: &[&str]) -> NewPayoutSet {
  NewPayoutSet {
    set_id: id.to_string(),
    role: SetRole::Cosigner,
    leader: "0xleader".to_string(),
    slot: 1,
    state: SetState::Signing,
    plan: SetPlan {
      withdrawals: withdrawals
        .iter()
        .map(|w| PlanItem {
          id: (*w).to_string(),
          address: "A".to_string(),
          amount: "1".to_string(),
        })
        .collect(),
      self_payments: vec![],
    },
    inputs: vec![SetInput {
      pubkey: hex32(1),
      key_image: hex32(2),
    }],
    extra: "01".to_string(),
    fee: 5,
    txset: None,
    complete: false,
    txid: None,
    txid_own: false,
    tx_key: None,
    conflict_txid: None,
    note: None,
  }
}
/// Records a set; what leaves the vault with it is the sum of its withdrawals (1 each in these tests).
fn put(s: &Store, x: &NewPayoutSet) -> crate::error::Result<()> {
  s.record_set(x, x.plan.withdrawals.len() as u128)
}
fn deposit(n: u64) -> NewDeposit {
  NewDeposit {
    out_pubkey: hex32(n),
    txid: hex32(100 + n),
    global_index: n as i64,
    major: 0,
    minor: 1,
    amount: u64::MAX,
    block_height: 10,
    block_hash: hex32(7),
    unlock_time: 0,
    state: DepositState::Confirming,
    reason: None,
    duplicate: false,
  }
}
fn withdrawal(id: u64) -> NewWithdrawal {
  NewWithdrawal {
    id: u(id),
    requester: "0xr".to_string(),
    amount: u(5),
    xmr_address: "A".to_string(),
    block_number: 3,
    requested_at: 0,
    decision: Decision::Pay,
    reason: None,
  }
}

#[test]
fn creates_the_schema_and_a_second_open_of_the_same_file_keeps_everything() {
  // creates the schema, and a second open of the same file keeps everything (restart safety)
  let file = temp_file("sg-store");
  let a = Store::new(&file, system_clock()).unwrap();
  assert_eq!(a.schema_version().unwrap(), 4);
  a.ledger_funding("opening", 100, "test").unwrap();
  a.set_meta("withdrawal_cursor", "41").unwrap();
  a.insert_deposit(&deposit(1)).unwrap();
  a.put_attestation(&hex32(1), 1, 0, "0xsig").unwrap();
  a.insert_withdrawal(&withdrawal(7)).unwrap();
  put(&a, &set("s1", &["7"])).unwrap();
  a.close().unwrap();
  let b = Store::new(&file, system_clock()).unwrap();
  assert_eq!(b.schema_version().unwrap(), 4);
  assert_eq!(b.get_meta("withdrawal_cursor").unwrap().as_deref(), Some("41"));
  let d = b.live_deposit(&hex32(1)).unwrap().unwrap();
  assert_eq!((d.amount, d.state), (u64::MAX, DepositState::Confirming));
  assert_eq!(b.attestation(&hex32(1), 1, 0).unwrap().as_deref(), Some("0xsig"));
  let w = b.withdrawal(&u(7)).unwrap().unwrap();
  assert_eq!(
    (w.amount, w.decision, w.chain_status),
    (u(5), Decision::Pay, ChainStatus::Pending)
  );
  assert_eq!(b.bound_set(&u(7)).unwrap().unwrap().set_id, "s1");
  b.close().unwrap();
}

#[test]
fn uniqueness_one_live_deposit_per_output_key() {
  // uniqueness: one live deposit per output key; a second output with the key can only be a rejected duplicate
  let s = memory();
  s.insert_deposit(&deposit(1)).unwrap();
  let other = NewDeposit {
    txid: hex32(999),
    global_index: 50,
    ..deposit(1)
  };
  assert_eq!(
    s.insert_deposit(&other).unwrap_err().to_string(),
    "UNIQUE constraint failed: deposits.out_pubkey"
  );
  assert_eq!(
    s.insert_deposit(&NewDeposit {
      duplicate: true,
      ..other.clone()
    })
    .unwrap_err()
    .to_string(),
    "CHECK constraint failed: duplicate = 0 OR state = 'rejected'"
  );
  s.insert_deposit(&NewDeposit {
    duplicate: true,
    state: DepositState::Rejected,
    reason: Some("dup".to_string()),
    ..other
  })
  .unwrap();
  assert_eq!(s.live_deposit(&hex32(1)).unwrap().unwrap().txid, hex32(101));
  assert_eq!(s.deposits_by_route(1).unwrap().len(), 2);
}

#[test]
fn uniqueness_one_signature_per_output_key_and_epoch_one_per_withdrawal_and_epoch() {
  // uniqueness: one signature per output key and epoch, one per withdrawal and epoch
  let s = memory();
  assert_eq!(s.put_attestation(&hex32(1), 1, 0, "0xfirst").unwrap(), "0xfirst");
  assert_eq!(s.put_attestation(&hex32(1), 1, 0, "0xsecond").unwrap(), "0xfirst");
  assert_eq!(s.put_attestation(&hex32(1), 2, 0, "0xnext").unwrap(), "0xnext");
  assert_eq!(
    s.latest_attestation(&hex32(1)).unwrap(),
    Some(LatestAttestation {
      epoch: 2,
      attempt: 0,
      signature: "0xnext".to_string()
    })
  );
  // Bridge v2: a veto raises the attempt number; each attempt has its own signature.
  assert_eq!(s.put_attestation(&hex32(1), 2, 1, "0xagain").unwrap(), "0xagain");
  assert_eq!(s.attestation(&hex32(1), 2, 0).unwrap().as_deref(), Some("0xnext"));
  assert_eq!(
    s.latest_attestation(&hex32(1)).unwrap(),
    Some(LatestAttestation {
      epoch: 2,
      attempt: 1,
      signature: "0xagain".to_string()
    })
  );
  assert_eq!(s.attestation_count(&hex32(1)).unwrap(), 3);
  assert_eq!(s.put_refund_sig(&u(9), 1, "0xa").unwrap(), "0xa");
  assert_eq!(s.put_refund_sig(&u(9), 1, "0xb").unwrap(), "0xa");
  assert!(s.has_refund_sig(&u(9)).unwrap());
}

#[test]
fn uniqueness_a_withdrawal_id_is_stored_once() {
  // uniqueness: a withdrawal id is stored once
  let s = memory();
  let w = withdrawal(1);
  assert!(s.insert_withdrawal(&w).unwrap());
  assert!(!s
    .insert_withdrawal(&NewWithdrawal {
      amount: u(6),
      decision: Decision::Refund,
      ..w
    })
    .unwrap());
  let stored = s.withdrawal(&u(1)).unwrap().unwrap();
  assert_eq!((stored.amount, stored.decision), (u(5), Decision::Pay));
  assert_eq!(s.paid_by(&hex32(4)).unwrap(), u(0));
  s.set_withdrawal_status(&u(1), ChainStatus::Paid, Some(&hex32(4)))
    .unwrap();
  assert_eq!(s.paid_by(&hex32(4)).unwrap(), u(5));
  assert_eq!(s.paid_by(&hex32(5)).unwrap(), u(0));
  assert_eq!(s.pending_withdrawals(Decision::Pay).unwrap(), vec![]);
}

#[test]
fn never_pay_twice_a_withdrawal_id_is_bound_to_one_payout_set() {
  // never pay twice: a withdrawal id is bound to one payout set, all or nothing, until the set is released
  let s = memory();
  s.ledger_funding("opening", 100, "test").unwrap();
  put(&s, &set("s1", &["1", "2"])).unwrap();
  let e = put(&s, &set("s2", &["3", "2"])).unwrap_err();
  assert_eq!(
    e,
    Error::AlreadyBound {
      withdrawal_id: "2".to_string(),
      set_id: "s1".to_string()
    }
  );
  assert_eq!(e.to_string(), "withdrawal 2 is already bound to payout set s1");
  assert_eq!(s.get_set("s2").unwrap(), None);
  assert_eq!(s.bound_set(&u(3)).unwrap(), None);
  let e = s
    .update_set(
      "s1",
      &SetPatch {
        state: Some(SetState::Failed),
        ..SetPatch::default()
      },
    )
    .unwrap_err();
  assert!(e.is_fail_closed());
  assert_eq!(e.to_string(), "use releaseSet to unbind a payout set");
  s.update_set(
    "s1",
    &SetPatch {
      state: Some(SetState::Signed),
      txset: Some(Some("aa".to_string())),
      complete: Some(true),
      txid: Some(Some(hex32(5))),
      txid_own: Some(true),
      ..SetPatch::default()
    },
  )
  .unwrap();
  let got = s.get_set("s1").unwrap().unwrap();
  assert_eq!((got.state, got.complete, got.txid_own), (SetState::Signed, true, true));
  assert_eq!(s.leader_set_by_txid(&hex32(5)).unwrap(), None);
  s.release_set("s1", SetState::Released, "operator").unwrap();
  assert_eq!(s.bound_set(&u(2)).unwrap(), None);
  put(&s, &set("s2", &["3", "2"])).unwrap();
  assert_eq!(s.bound_set(&u(2)).unwrap().unwrap().set_id, "s2");
}

#[test]
fn a_deposit_that_was_attested_can_no_longer_be_rejected_minted_only_follows_attested() {
  // a deposit that was attested can no longer be rejected; minted only follows attested
  let s = memory();
  let d = s.insert_deposit(&deposit(1)).unwrap();
  s.set_deposit_state(d.id, DepositState::Minted, None).unwrap();
  let e = s.insert_deposit(&deposit(2)).unwrap();
  s.set_deposit_state(e.id, DepositState::Attested, None).unwrap();
  let err = s
    .set_deposit_state(e.id, DepositState::Rejected, Some("late"))
    .unwrap_err();
  assert!(err.is_fail_closed());
  assert_eq!(
    err.to_string(),
    format!("deposit {}: illegal state change to rejected", e.id)
  );
  s.set_deposit_state(e.id, DepositState::Minted, None).unwrap();
  assert!(s
    .set_deposit_state(e.id, DepositState::Attested, None)
    .unwrap_err()
    .is_fail_closed());
}

#[test]
fn peer_nonces_are_single_use_per_sender_a_monero_txid_settles_one_list_of_withdrawals() {
  // peer nonces are single-use per sender; a Monero txid settles one list of withdrawals
  let s = memory();
  assert!(s.use_nonce("0xA", "n1", 100).unwrap());
  assert!(!s.use_nonce("0xa", "n1", 101).unwrap());
  assert!(s.use_nonce("0xB", "n1", 100).unwrap());
  s.prune_nonces(1000).unwrap();
  assert!(s.use_nonce("0xA", "n1", 2000).unwrap());
  assert!(s.bind_paid_txid("t1", "h1").unwrap());
  assert!(s.bind_paid_txid("t1", "h1").unwrap());
  assert!(!s.bind_paid_txid("t1", "h2").unwrap());
}

#[test]
fn outgoing_vault_transactions_recent_ones_are_replaced_older_ones_are_kept_settled_ones_drop_out() {
  // outgoing vault transactions: recent ones are replaced, older ones are kept, settled ones drop out
  let s = memory();
  let out = |txid: &str, height: i64, left: u64| OutgoingTx {
    txid: txid.to_string(),
    height,
    left,
  };
  s.replace_outgoing_above(0, &[out("a", 10, 5), out("b", 20, 7)])
    .unwrap();
  s.replace_outgoing_above(15, &[out("c", 21, 9)]).unwrap();
  assert_eq!(s.unsettled_outgoing().unwrap(), vec![out("a", 10, 5), out("c", 21, 9)]);
  s.settle_outgoing("a").unwrap();
  assert_eq!(
    s.unsettled_outgoing()
      .unwrap()
      .iter()
      .map(|o| o.txid.as_str())
      .collect::<Vec<_>>(),
    vec!["c"]
  );
}

#[test]
fn refund_and_payout_exclude_each_other_for_good_also_when_the_payout_set_is_released_later() {
  // refund and payout exclude each other for good, also when the payout set is released later
  let s = memory();
  s.ledger_funding("opening", 100, "test").unwrap();
  s.lock_withdrawal(&u(1), LockKind::Refund).unwrap();
  s.lock_withdrawal(&u(1), LockKind::Refund).unwrap();
  let e = s.lock_withdrawal(&u(1), LockKind::Payout).unwrap_err();
  assert!(e.is_fail_closed());
  assert_eq!(
    e.to_string(),
    "withdrawal 1 is already committed to a refund, not a payout"
  );
  assert!(put(&s, &set("s1", &["2", "1"])).unwrap_err().is_fail_closed());
  assert_eq!(s.get_set("s1").unwrap(), None);
  assert_eq!(s.withdrawal_lock(&u(2)).unwrap(), None);
  put(&s, &set("s2", &["2"])).unwrap();
  s.release_set("s2", SetState::Failed, "x").unwrap();
  assert_eq!(s.withdrawal_lock(&u(2)).unwrap(), Some(LockKind::Payout));
  assert!(s.lock_withdrawal(&u(2), LockKind::Refund).unwrap_err().is_fail_closed());
  // A signer that only observed a payout of others is not committed by it.
  put(
    &s,
    &NewPayoutSet {
      role: SetRole::Observer,
      ..set("s3", &["3"])
    },
  )
  .unwrap();
  assert_eq!(s.withdrawal_lock(&u(3)).unwrap(), None);
}

#[test]
fn routes_are_remembered_with_the_height_at_which_they_were_first_seen() {
  // routes are remembered with the height at which they were first seen; a duplicate that wins replaces the live deposit
  let s = memory();
  s.record_route(4, "0xrecipient", 120).unwrap();
  s.record_route(4, "0xother", 300).unwrap();
  assert_eq!(
    s.route(4).unwrap(),
    Some(RouteRow {
      recipient: "0xrecipient".to_string(),
      first_seen_height: 120
    })
  );
  assert_eq!(s.route(5).unwrap(), None);
  let first = s.insert_deposit(&deposit(1)).unwrap();
  s.demote_deposit(first.id, "duplicate output key").unwrap();
  let winner = s
    .insert_deposit(&NewDeposit {
      txid: hex32(999),
      global_index: 50,
      ..deposit(1)
    })
    .unwrap();
  assert_eq!(s.live_deposit(&hex32(1)).unwrap().unwrap().id, winner.id);
  s.set_deposit_state(winner.id, DepositState::Attested, None).unwrap();
  let e = s.demote_deposit(winner.id, "x").unwrap_err();
  assert!(e.is_fail_closed());
  assert_eq!(
    e.to_string(),
    format!(
      "deposit {}: only a deposit that is not attested yet can lose to a duplicate",
      winner.id
    )
  );
  s.set_deposit_recipient(winner.id, "0xrecipient").unwrap();
  assert_eq!(
    s.live_deposit(&hex32(1)).unwrap().unwrap().recipient.as_deref(),
    Some("0xrecipient")
  );
}

#[test]
fn a_transaction_rolls_back_completely() {
  let s = memory();
  let out: crate::error::Result<()> = s.tx(|| {
    s.set_meta("k", "v")?;
    Err(Error::other("stop"))
  });
  assert_eq!(out.unwrap_err(), Error::other("stop"));
  assert_eq!(s.get_meta("k").unwrap(), None);
}

// --- a store file written by the TypeScript signer --------------------------------------------------

/// Written by the TypeScript `Store` (`signer/src/store/store.ts`, Node 24 `node:sqlite`) with a clock
/// that starts at 1700000000000 and adds one per call. What was written is stated by the asserts below.
const TS_STORE: &[u8] = include_bytes!("vectors/store-ts.sqlite.bin");

/// (type, name, sql) of every object of the schema.
fn schema_of(file: &str) -> Vec<(String, String, Option<String>)> {
  let db = rusqlite::Connection::open(file).unwrap();
  let mut stmt = db
    .prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name")
    .unwrap();
  let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap();
  rows.map(|r| r.unwrap()).collect()
}

#[test]
fn a_store_file_written_by_the_typescript_signer_reads_the_same_here() {
  let file = temp_file("sg-store-ts");
  std::fs::create_dir_all(std::path::Path::new(&file).parent().unwrap()).unwrap();
  std::fs::write(&file, TS_STORE).unwrap();
  let s = Store::new(&file, system_clock()).unwrap();
  assert_eq!(s.schema_version().unwrap(), 4);

  // meta, ceremony, nonces
  assert_eq!(s.get_meta("withdrawal_cursor").unwrap().as_deref(), Some("41"));
  let peers: Vec<(String, String)> = s
    .meta_with_prefix("peer:")
    .unwrap()
    .into_iter()
    .map(|m| (m.key, m.value))
    .collect();
  assert_eq!(
    peers,
    vec![
      ("peer:a".to_string(), "1".to_string()),
      ("peer:b".to_string(), "2".to_string())
    ]
  );
  assert_eq!(s.ceremony_infos().unwrap(), vec!["info-0", "info-1"]);
  assert!(!s.use_nonce("0xABCD", "n1", 5).unwrap());
  assert!(s.use_nonce("0xABCD", "n2", 5).unwrap());

  // deposits
  let d1 = s.live_deposit(&hex32(1)).unwrap().unwrap();
  assert_eq!(
    (d1.id, d1.txid.clone(), d1.global_index, d1.major, d1.minor),
    (1, hex32(101), 1, 0, 1)
  );
  assert_eq!(
    (d1.amount, d1.block_height, d1.block_hash.clone(), d1.unlock_time),
    (u64::MAX, 10, hex32(7), 0)
  );
  assert_eq!(
    (
      d1.state,
      d1.reason.clone(),
      d1.note.clone(),
      d1.recipient.clone(),
      d1.duplicate
    ),
    (DepositState::Confirming, None, None, None, false)
  );
  assert_eq!(
    (d1.required_confirmations, d1.window_amount),
    (Some(30), Some(12_345_678_901_234_567_890))
  );
  assert_eq!((d1.first_seen, d1.updated), (1_700_000_000_001, 1_700_000_000_001));
  let d2 = s.live_deposit(&hex32(2)).unwrap().unwrap();
  assert_eq!(
    (d2.state, d2.amount, d2.note.as_deref(), d2.recipient.as_deref()),
    (
      DepositState::Attested,
      3_000_000_000_000,
      Some("parked: test"),
      Some("0xRecipient")
    )
  );
  assert_eq!((d2.required_confirmations, d2.window_amount), (None, None));
  assert_eq!(
    s.deposits_with_note("parked:")
      .unwrap()
      .iter()
      .map(|d| d.id)
      .collect::<Vec<_>>(),
    vec![2]
  );
  let all = s.deposits_by_route(1).unwrap();
  assert_eq!(all.len(), 3);
  assert_eq!(
    (
      all[2].duplicate,
      all[2].state,
      all[2].reason.as_deref(),
      all[2].txid.clone()
    ),
    (true, DepositState::Rejected, Some("dup"), hex32(999))
  );
  assert_eq!(s.deposits_in_state(DepositState::Attested).unwrap().len(), 1);
  assert!(s.has_deposit_record(&hex32(1), &hex32(999), 50).unwrap());

  // signatures: epochs are SQLite integers
  assert_eq!(s.attestation(&hex32(2), 1, 0).unwrap().as_deref(), Some("0xsig-1-0"));
  assert_eq!(s.attestation(&hex32(2), 2, 1).unwrap().as_deref(), Some("0xsig-2-1"));
  assert_eq!(s.first_attempt(&hex32(2), 2).unwrap(), Some(0));
  assert_eq!(s.first_attempt(&hex32(2), 3).unwrap(), None);
  assert_eq!(s.attestation_count(&hex32(2)).unwrap(), 3);
  assert_eq!(
    s.latest_attestation(&hex32(2)).unwrap(),
    Some(LatestAttestation {
      epoch: 2,
      attempt: 1,
      signature: "0xsig-2-1".to_string()
    })
  );
  // An epoch above 2^53: stored and found as an integer; `latestAttestation` of store.ts cannot read it
  // back (node:sqlite refuses the number), and neither does this port.
  assert_eq!(
    s.attestation(&hex32(3), 9_007_199_254_740_997, 0).unwrap().as_deref(),
    Some("0xsig-big")
  );
  assert_eq!(
    s.attestation(&hex32(3), i64::MAX as u64, 0).unwrap().as_deref(),
    Some("0xsig-max")
  );
  assert_eq!(
    s.latest_attestation(&hex32(3)).unwrap_err(),
    Error::Range("Value is too large to be represented as a JavaScript number: 9223372036854775807".to_string())
  );
  assert_eq!(
    s.put_attestation(&hex32(3), u64::MAX, 0, "x").unwrap_err().to_string(),
    "BigInt value is too large to bind."
  );
  let big_id = U256::from_dec_str("1606938044258990275541962092341162602522202993782792835301376").unwrap(); // 2^200
  assert_eq!(s.refund_sig(&big_id, 2).unwrap().as_deref(), Some("0xrefund"));
  assert!(s.has_refund_sig(&big_id).unwrap());
  assert_eq!(s.withdrawal_lock(&big_id).unwrap(), Some(LockKind::Refund));

  // withdrawals
  let w = s.withdrawal(&big_id).unwrap().unwrap();
  assert_eq!(
    (
      w.requester.as_str(),
      w.xmr_address.as_str(),
      w.block_number,
      w.requested_at
    ),
    ("0xRequester", "addr-refund", u64::MAX, 1_700_000_123)
  );
  assert_eq!(w.amount, U256::MAX);
  assert_eq!(
    (w.decision, w.reason.as_deref(), w.chain_status, w.xmr_txid.clone()),
    (Decision::Refund, Some("bad address"), ChainStatus::Pending, None)
  );
  assert_eq!(
    s.pending_withdrawals(Decision::Pay)
      .unwrap()
      .iter()
      .map(|w| w.id)
      .collect::<Vec<_>>(),
    vec![u(8), u(10)]
  );
  assert_eq!(s.withdrawal(&u(7)).unwrap().unwrap().chain_status, ChainStatus::Paid);
  assert_eq!(s.paid_by(&hex32(0x55)).unwrap(), u(1_500_000_000_000));

  // payout sets and bindings
  let s1 = s.get_set("s1").unwrap().unwrap();
  assert_eq!(
    (s1.role, s1.leader.as_str(), s1.slot, s1.state),
    (SetRole::Leader, "0xLeader", 28_333_333, SetState::Signed)
  );
  assert_eq!(
    s1.plan,
    SetPlan {
      withdrawals: vec![
        PlanItem {
          id: "7".to_string(),
          address: "addr-7".to_string(),
          amount: "1500000000000".to_string()
        },
        PlanItem {
          id: "8".to_string(),
          address: "addr-8".to_string(),
          amount: "500000000000".to_string()
        },
      ],
      self_payments: vec!["250000000000".to_string(), "250000000000".to_string()],
    }
  );
  assert_eq!(
    s1.inputs,
    vec![
      SetInput {
        pubkey: hex32(0x11),
        key_image: hex32(0x12)
      },
      SetInput {
        pubkey: hex32(0x13),
        key_image: hex32(0x14)
      }
    ]
  );
  assert_eq!(
    (s1.extra.as_str(), s1.fee, s1.txset.as_deref(), s1.complete),
    ("01ab", 18_446_744_073_709_551_615, Some("c0ffee"), true)
  );
  assert_eq!(
    (
      s1.txid.clone(),
      s1.txid_own,
      s1.tx_key.as_deref(),
      s1.conflict_txid.clone(),
      s1.note.as_deref()
    ),
    (Some(hex32(0x55)), true, Some("key"), None, Some("a note"))
  );
  assert_eq!(s.bound_set(&u(7)).unwrap().unwrap().set_id, "s1");
  assert_eq!(s.bound_set(&u(8)).unwrap().unwrap().set_id, "s1");
  assert_eq!(s.leader_set_by_txid(&hex32(0x55)).unwrap().unwrap().set_id, "s1");
  assert_eq!(s.withdrawal_lock(&u(7)).unwrap(), Some(LockKind::Payout));
  let seen = s.get_set("seen").unwrap().unwrap();
  assert_eq!(
    (seen.role, seen.state, seen.txid.clone()),
    (SetRole::Observer, SetState::Confirmed, Some(hex32(0x66)))
  );
  assert_eq!(s.withdrawal_lock(&u(9)).unwrap(), None);
  let dead = s.get_set("dead").unwrap().unwrap();
  assert_eq!((dead.state, dead.note.as_deref()), (SetState::Failed, Some("no share")));
  assert_eq!(s.bound_set(&u(10)).unwrap(), None);
  assert_eq!(
    s.sets_in_state(&crate::store::LIVE_SET_STATES)
      .unwrap()
      .iter()
      .map(|x| x.set_id.clone())
      .collect::<Vec<_>>(),
    vec!["s1", "seen"]
  );
  assert!(s.bind_paid_txid(&hex32(0x55), "hash-1").unwrap());
  assert!(!s.bind_paid_txid(&hex32(0x55), "hash-2").unwrap());

  // conservation ledger
  assert_eq!(
    s.ledger_totals().unwrap(),
    LedgerTotals {
      verified_in: 13_000_000_000_000,
      signed_out: 2_300_000_000_000
    }
  );
  let entries: Vec<(i64, &str, String, u128, Option<String>)> = s
    .ledger_entries(None)
    .unwrap()
    .into_iter()
    .map(|e| (e.seq, e.kind.as_str(), e.r#ref, e.amount, e.note))
    .collect();
  assert_eq!(
    entries,
    vec![
      (
        1,
        "funding",
        "opening".to_string(),
        10_000_000_000_000,
        Some("test".to_string())
      ),
      (2, "deposit", hex32(2), 3_000_000_000_000, None),
      (3, "deposit", hex32(4), 7, Some("gone soon".to_string())),
      (4, "deposit-void", hex32(4), 7, Some("reorganised".to_string())),
      (5, "payout", "s1".to_string(), 2_000_000_000_000, None),
      (6, "observed", "seen".to_string(), 300_000_000_000, Some(hex32(0x66))),
      (7, "payout", "dead".to_string(), 1, None),
      (8, "payout-void", "dead".to_string(), 1, Some("no share".to_string())),
    ]
  );
  assert!(s.ledger_active(LedgerKind::Payout, "s1").unwrap());
  assert!(!s.ledger_active(LedgerKind::Payout, "dead").unwrap());
  assert_eq!(s.ledger_deposit_amount(&hex32(2)).unwrap(), Some(3_000_000_000_000));
  assert_eq!(s.ledger_deposit_amount(&hex32(4)).unwrap(), None);

  // queued mints, spends, routes, outgoing
  let q = s
    .queued_mints(&[QueuedMintState::Open, QueuedMintState::Vetoed])
    .unwrap();
  assert_eq!(q.len(), 2);
  assert_eq!(
    (
      q[0].out_pubkey.clone(),
      q[0].route,
      q[0].amount,
      q[0].txid.clone(),
      q[0].executable_at
    ),
    (hex32(2), 1, U256::MAX, hex32(102), 1_700_000_100)
  );
  assert_eq!(
    (q[0].state, q[0].rescan_tried, q[0].note.clone()),
    (QueuedMintState::Open, false, None)
  );
  assert_eq!(
    (q[1].state, q[1].rescan_tried, q[1].note.as_deref()),
    (QueuedMintState::Vetoed, true, Some("vetoed by 0xabc"))
  );
  let spends = s.spends().unwrap();
  assert_eq!(
    spends.keys().cloned().collect::<Vec<_>>(),
    vec![hex32(0x12), hex32(0x14)]
  );
  assert_eq!(
    (spends[&hex32(0x12)].txid.clone(), spends[&hex32(0x12)].block_height),
    (hex32(0x55), Some(700))
  );
  assert_eq!(spends[&hex32(0x14)].block_height, None);
  assert_eq!(
    s.route(4).unwrap(),
    Some(RouteRow {
      recipient: "0xRecipient".to_string(),
      first_seen_height: 120
    })
  );
  assert_eq!(
    s.unsettled_outgoing().unwrap(),
    vec![OutgoingTx {
      txid: "c".to_string(),
      height: 21,
      left: u64::MAX
    }]
  );

  // This program writes into it, closes it, and finds everything again.
  s.insert_deposit(&deposit(50)).unwrap();
  put(&s, &set("s9", &["10"])).unwrap();
  s.close().unwrap();
  let again = Store::new(&file, system_clock()).unwrap();
  assert_eq!(again.bound_set(&u(10)).unwrap().unwrap().set_id, "s9");
  assert_eq!(again.ledger_totals().unwrap().signed_out, 2_300_000_000_001);
  again.close().unwrap();
}

#[test]
fn the_schema_text_is_the_one_the_typescript_signer_writes() {
  let ts = temp_file("sg-schema-ts");
  std::fs::create_dir_all(std::path::Path::new(&ts).parent().unwrap()).unwrap();
  std::fs::write(&ts, TS_STORE).unwrap();
  let rs = temp_file("sg-schema-rs");
  Store::new(&rs, system_clock()).unwrap().close().unwrap();
  let (a, b) = (schema_of(&ts), schema_of(&rs));
  assert!(a.len() > 25);
  assert_eq!(a, b);
}

/// Makes, with this port, the store that `store-ts.sqlite.bin` holds: the same calls in the same order
/// with the same clock (also the calls that fail, because they read the clock).
fn write_like_the_typescript_signer(file: &str) {
  const XMR: u64 = 1_000_000_000_000;
  let ticks = std::sync::Arc::new(std::sync::atomic::AtomicI64::new(1_700_000_000_000));
  let s = Store::new(file, std::sync::Arc::new(move || ticks.fetch_add(1, Ordering::SeqCst))).unwrap();
  s.ledger_funding("opening", 10 * u128::from(XMR), "test").unwrap();
  let d1 = s.insert_deposit(&deposit(1)).unwrap();
  s.set_deposit_lane(d1.id, 30, 12_345_678_901_234_567_890).unwrap();
  let d2 = s
    .insert_deposit(&NewDeposit {
      amount: 3 * XMR,
      ..deposit(2)
    })
    .unwrap();
  s.set_deposit_state(d2.id, DepositState::Attested, None).unwrap();
  s.set_deposit_recipient(d2.id, "0xRecipient").unwrap();
  s.set_deposit_note(d2.id, Some("parked: test")).unwrap();
  s.insert_deposit(&NewDeposit {
    txid: hex32(999),
    global_index: 50,
    duplicate: true,
    state: DepositState::Rejected,
    reason: Some("dup".to_string()),
    ..deposit(1)
  })
  .unwrap();
  assert!(s
    .insert_deposit(&NewDeposit {
      txid: hex32(998),
      global_index: 51,
      ..deposit(1)
    })
    .is_err());
  assert!(s
    .insert_deposit(&NewDeposit {
      txid: hex32(998),
      global_index: 51,
      duplicate: true,
      ..deposit(1)
    })
    .is_err());
  s.put_attestation(&hex32(2), 1, 0, "0xsig-1-0").unwrap();
  s.put_attestation(&hex32(2), 2, 0, "0xsig-2-0").unwrap();
  s.put_attestation(&hex32(2), 2, 1, "0xsig-2-1").unwrap();
  s.put_attestation(&hex32(3), (1 << 53) + 5, 0, "0xsig-big").unwrap();
  s.put_attestation(&hex32(3), i64::MAX as u64, 0, "0xsig-max").unwrap();
  assert!(s.latest_attestation(&hex32(3)).is_err());
  assert!(s.put_attestation(&hex32(3), u64::MAX, 0, "x").is_err());
  assert!(s.attestation(&hex32(3), 1 << 63, 0).is_err());
  s.ledger_deposit(&hex32(2), 3 * u128::from(XMR), None).unwrap();
  s.ledger_deposit(&hex32(4), 7, Some("gone soon")).unwrap();
  s.ledger_void_deposit(&hex32(4), "reorganised").unwrap();
  let big_id = U256::from_dec_str("1606938044258990275541962092341162602522202993782792835301376").unwrap(); // 2^200
  s.insert_withdrawal(&NewWithdrawal {
    id: big_id,
    requester: "0xRequester".to_string(),
    amount: U256::MAX,
    xmr_address: "addr-refund".to_string(),
    block_number: u64::MAX,
    requested_at: 1_700_000_123,
    decision: Decision::Refund,
    reason: Some("bad address".to_string()),
  })
  .unwrap();
  s.lock_withdrawal(&big_id, LockKind::Refund).unwrap();
  s.put_refund_sig(&big_id, 2, "0xrefund").unwrap();
  let pay = |id: u64, amount: u64| {
    s.insert_withdrawal(&NewWithdrawal {
      id: u(id),
      requester: "0xr".to_string(),
      amount: u(amount),
      xmr_address: format!("addr-{id}"),
      block_number: 3,
      requested_at: 5,
      decision: Decision::Pay,
      reason: None,
    })
    .unwrap();
  };
  pay(10, 1);
  pay(8, XMR / 2);
  pay(7, 3 * XMR / 2);
  pay(9, 3 * XMR / 10);
  let base = |id: &str, role: SetRole, items: &[(&str, &str)]| NewPayoutSet {
    set_id: id.to_string(),
    role,
    leader: "0xLeader".to_string(),
    slot: 28_333_333,
    state: SetState::Signing,
    plan: SetPlan {
      withdrawals: items
        .iter()
        .map(|(w, amount)| PlanItem {
          id: (*w).to_string(),
          address: format!("addr-{w}"),
          amount: (*amount).to_string(),
        })
        .collect(),
      self_payments: vec![],
    },
    inputs: vec![],
    extra: "01".to_string(),
    fee: 5,
    txset: None,
    complete: false,
    txid: None,
    txid_own: false,
    tx_key: None,
    conflict_txid: None,
    note: None,
  };
  let mut s1 = base("s1", SetRole::Leader, &[("7", "1500000000000"), ("8", "500000000000")]);
  s1.fee = u64::MAX;
  s1.extra = "01ab".to_string();
  s1.plan.self_payments = vec!["250000000000".to_string(), "250000000000".to_string()];
  s1.inputs = vec![
    SetInput {
      pubkey: hex32(0x11),
      key_image: hex32(0x12),
    },
    SetInput {
      pubkey: hex32(0x13),
      key_image: hex32(0x14),
    },
  ];
  s.record_set(&s1, 2 * u128::from(XMR)).unwrap();
  let text = |v: &str| Some(Some(v.to_string()));
  s.update_set(
    "s1",
    &SetPatch {
      state: Some(SetState::Signed),
      txset: text("c0ffee"),
      complete: Some(true),
      txid: Some(Some(hex32(0x55))),
      txid_own: Some(true),
      tx_key: text("key"),
      note: text("a note"),
      ..SetPatch::default()
    },
  )
  .unwrap();
  s.set_withdrawal_status(&u(7), ChainStatus::Paid, Some(&hex32(0x55)))
    .unwrap();
  s.bind_paid_txid(&hex32(0x55), "hash-1").unwrap();
  let seen = NewPayoutSet {
    state: SetState::Confirmed,
    txid: Some(hex32(0x66)),
    ..base("seen", SetRole::Observer, &[("9", "300000000000")])
  };
  s.record_set(&seen, 3 * u128::from(XMR) / 10).unwrap();
  s.set_withdrawal_status(&u(9), ChainStatus::Paid, Some(&hex32(0x66)))
    .unwrap();
  s.record_set(&base("dead", SetRole::Cosigner, &[("10", "1")]), 1)
    .unwrap();
  s.release_set("dead", SetState::Failed, "no share").unwrap();
  let queued = |n: u64, route: i64, amount: U256, at: i64| NewQueuedMint {
    out_pubkey: hex32(n),
    route,
    amount,
    txid: hex32(100 + n),
    executable_at: at,
  };
  s.insert_queued_mint(&queued(2, 1, U256::MAX, 1_700_000_100)).unwrap();
  s.insert_queued_mint(&queued(5, 2, u(5), 1_700_000_200)).unwrap();
  s.update_queued_mint(
    &hex32(5),
    &QueuedMintPatch {
      state: Some(QueuedMintState::Vetoed),
      rescan_tried: Some(true),
      note: text("vetoed by 0xabc"),
    },
  )
  .unwrap();
  s.insert_queued_mint(&queued(6, 2, u(5), 50)).unwrap();
  s.update_queued_mint(
    &hex32(6),
    &QueuedMintPatch {
      state: Some(QueuedMintState::Executed),
      ..QueuedMintPatch::default()
    },
  )
  .unwrap();
  s.put_spend(&hex32(0x12), &hex32(0x55), Some(700)).unwrap();
  s.put_spend(&hex32(0x14), &hex32(0x77), None).unwrap();
  s.record_route(4, "0xRecipient", 120).unwrap();
  s.record_route(4, "0xother", 300).unwrap();
  let out = |txid: &str, height: i64, left: u64| OutgoingTx {
    txid: txid.to_string(),
    height,
    left,
  };
  s.replace_outgoing_above(0, &[out("a", 10, 5), out("b", 20, 7)])
    .unwrap();
  s.replace_outgoing_above(15, &[out("c", 21, u64::MAX)]).unwrap();
  s.settle_outgoing("a").unwrap();
  s.set_meta("withdrawal_cursor", "41").unwrap();
  s.set_meta("peer:a", "1").unwrap();
  s.set_meta("peer:b", "2").unwrap();
  s.set_meta("peers", "x").unwrap();
  s.put_ceremony(0, "info-0").unwrap();
  s.put_ceremony(1, "info-1").unwrap();
  s.use_nonce("0xAbCd", "n1", 5).unwrap();
  s.close().unwrap();
}

/// Every row of every table, with the SQLite type of each value (an INTEGER is not a TEXT here).
fn contents_of(file: &str) -> Vec<(String, Vec<Vec<rusqlite::types::Value>>)> {
  let db = rusqlite::Connection::open(file).unwrap();
  let mut tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .unwrap();
  let names: Vec<String> = tables
    .query_map([], |r| r.get(0))
    .unwrap()
    .map(|r| r.unwrap())
    .collect();
  let mut out = Vec::new();
  for name in names {
    let order = if name == "sqlite_sequence" { "name" } else { "rowid" };
    let mut stmt = db.prepare(&format!("SELECT * FROM {name} ORDER BY {order}")).unwrap();
    let width = stmt.column_count();
    let rows = stmt
      .query_map([], |r| {
        (0..width)
          .map(|i| r.get(i))
          .collect::<rusqlite::Result<Vec<rusqlite::types::Value>>>()
      })
      .unwrap();
    out.push((name, rows.map(|r| r.unwrap()).collect()));
  }
  out
}

#[test]
fn the_same_calls_write_the_same_rows_as_the_typescript_signer() {
  let ts = temp_file("sg-rows-ts");
  std::fs::create_dir_all(std::path::Path::new(&ts).parent().unwrap()).unwrap();
  std::fs::write(&ts, TS_STORE).unwrap();
  let rs = temp_file("sg-rows-rs");
  write_like_the_typescript_signer(&rs);
  let (a, b) = (contents_of(&ts), contents_of(&rs));
  assert_eq!(a.len(), 17);
  assert!(a.iter().map(|(_, rows)| rows.len()).sum::<usize>() >= 50);
  for (ts_table, rs_table) in a.iter().zip(&b) {
    assert_eq!(ts_table, rs_table);
  }
  assert_eq!(a.len(), b.len());
  // For the check in the other direction (the TypeScript store opens a file this port wrote), the file
  // is copied to where the caller asks.
  if let Ok(out) = std::env::var("OXMR_STORE_RS_OUT") {
    std::fs::copy(&rs, out).unwrap();
  }
}
