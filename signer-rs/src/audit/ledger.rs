// SPDX-License-Identifier: GPL-3.0-or-later
//! Conservation ledger: the operator actions that add to it from chain data (a port of
//! `signer/src/audit/ledger.ts`). The entries of normal operation are written where they arise: a deposit
//! when it is attested (deposits/watcher.rs), a payout in the same store transaction that binds its
//! withdrawals (`Store::record_set`). Nothing here, and nothing anywhere, takes a figure from another signer.
//!
//! - `fund_from_tx`: counts a transfer to the vault's PRIMARY address that this signer verifies on its own
//!   node. The primary address is not a route, so nothing sent there is minted or counted by itself. It is
//!   how a new vault is opened by a recovery sweep, and how an operator replaces the fee a sweep cost.
//! - `rebuild_ledger`: a signer whose store is new although the vault is in use (a restored or replaced
//!   signer) starts with an empty ledger and would sign nothing. It rebuilds the totals from its own vault
//!   daemon and its own nodes: route outputs the bridge has minted, and everything that left the vault.

use crate::config::Config;
use crate::deposits::rules::{beats, confirmations_of, first_sight_checks, Verdict};
use crate::error::{Error, Result};
use crate::evm::eip712::to_bytes32;
use crate::evm::DepositChainState;
use crate::store::{LedgerKind, Store};
use crate::util::is_lower_hex_of;
use crate::vault::backend::{exclusive, get_tx, VaultBackend, VaultOutput};
use indexmap::IndexMap;

/// What the ledger commands work on. Of `cfg` only `deposit_confirmations_large` is used.
pub struct LedgerDeps<'a> {
  pub cfg: &'a Config,
  pub store: &'a Store,
  pub vault: &'a dyn VaultBackend,
}

/// Meta key: an outgoing transaction that `rebuild_ledger` already counted as having left the vault.
pub fn rebuilt_tx_key(txid: &str) -> String {
  format!("ledger_rebuilt_tx:{txid}")
}

/// The vault's books at one height, usable only when they are complete.
struct Books {
  outputs: Vec<VaultOutput>,
  daemon: i64,
}

fn complete_books(vault: &dyn VaultBackend) -> Result<Books> {
  let list = vault.list_incoming_outputs(Some(0))?;
  if !list.heights.synced {
    return Err(Error::other(
      "vault and node heights differ; try again when the vault has caught up",
    ));
  }
  if vault.get_balance()?.import_needed {
    return Err(Error::other(
      "some vault outputs have no key image yet, so spends cannot be seen; wait for the next exchange of sync data between the signers",
    ));
  }
  Ok(Books {
    outputs: list.outputs,
    daemon: list.heights.daemon,
  })
}

/// One output `fund_from_tx` looked at: its ledger reference, its amount, and whether this call counted
/// it (false: it was counted before).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Funded {
  pub r#ref: String,
  pub amount: u64,
  pub counted: bool,
}

/// Counts the outputs of transaction `txid` that pay the vault's primary address. Every condition is
/// checked on this signer's own vault daemon and node:
/// the output is listed for account 0, index 0; it is a plain transfer with unlock time 0 and not a
/// repeated one-time key; it has the slow lane's confirmations and the node has the transaction in that
/// block; and the transaction does not spend from this vault (then the output would be the vault's own
/// change, which never left and must not be counted twice).
pub fn fund_from_tx(d: &LedgerDeps<'_>, txid: &str) -> Result<Vec<Funded>> {
  if !is_lower_hex_of(txid, 32) {
    return Err(Error::other("txid must be 32 bytes of lower-case hex"));
  }
  exclusive(d.vault, || {
    let books = complete_books(d.vault)?;
    let outs: Vec<&VaultOutput> = books
      .outputs
      .iter()
      .filter(|o| o.txid == txid && o.major == 0 && o.minor == 0)
      .collect();
    if outs.is_empty() {
      return Err(Error::other(
        "this signer's vault sees no output of that transaction to the vault's primary address",
      ));
    }
    if d.vault.list_outgoing(0)?.iter().any(|t| t.txid == txid) {
      return Err(Error::other("that transaction spends from this vault: its output to the primary address is the vault's own change, not funding"));
    }
    let need = d.cfg.deposit_confirmations_large;
    let tx = get_tx(d.vault, txid)?;
    for o in &outs {
      if let Some(first) = first_sight_checks_for_funding(o) {
        return Err(Error::other(format!("output {} cannot be counted: {first}", o.pubkey)));
      }
      let confirmations = confirmations_of(books.daemon, o.block_height);
      if confirmations < need {
        return Err(Error::other(format!(
          "output {} has {confirmations} confirmations; {need} are needed",
          o.pubkey
        )));
      }
      let confirmed = tx.as_ref().is_some_and(|tx| {
        !tx.in_pool
          && tx.block_height == Some(o.block_height)
          && tx.confirmations >= need
          && !tx.double_spend_seen
          && tx.unlock_time == 0
      });
      if !confirmed {
        return Err(Error::other(
          "this signer's node does not have the transaction confirmed in the block the vault names",
        ));
      }
    }
    let mut counted = Vec::new();
    for o in &outs {
      let reference = format!("{txid}:{}", o.pubkey);
      let fresh = d.store.ledger_funding(
        &reference,
        u128::from(o.amount),
        &format!("funding verified at height {}", books.daemon),
      )?;
      counted.push(Funded {
        r#ref: reference,
        amount: o.amount,
        counted: fresh,
      });
    }
    Ok(counted)
  })
}

fn first_sight_checks_for_funding(o: &VaultOutput) -> Option<&'static str> {
  let (Some(unlock_time), Some(transfer_type)) = (o.unlock_time, o.transfer_type.as_deref()) else {
    return Some("no transfer details for this output");
  };
  if transfer_type != "in" {
    return Some("not a plain incoming transfer");
  }
  if unlock_time != 0 {
    return Some("it has a non-zero unlock time");
  }
  if o.amount == 0 {
    return Some("zero amount");
  }
  if o.frozen {
    return Some("the vault cannot spend it (repeated one-time key)");
  }
  None
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Skipped {
  pub out_pub_key: String,
  pub why: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RebuildResult {
  pub height: i64,
  pub deposits: i64,
  pub verified_in: u128,
  pub left_vault: u128,
  pub skipped: Vec<Skipped>,
}

fn overflow() -> Error {
  Error::fail_closed("conservation ledger: amount out of range")
}

/// Rebuilds an EMPTY ledger from chain data this signer re-verifies itself.
///
/// In: every output to a route address that its own vault daemon lists, that passes the first-sight
/// rules (plain transfer, unlock time 0, non-zero), has the slow lane's confirmations, and that the
/// bridge, read from this signer's own EVM node (`deposit_state`, by `0x` output key), has minted. Of
/// several outputs with one one-time key exactly one counts (the rule of the deposit watcher). Out:
/// everything the vault's own books show as having left it (payments and fees of every spending
/// transaction; change and self-payments stay).
///
/// Not rebuilt: funding entries (run `ledger-fund` again for each such transaction), and signatures this
/// signer may have given before its store was lost for a payout that is not on the chain yet. The
/// runbook, "Lost or damaged state", says when a rebuilt signer may sign again.
pub fn rebuild_ledger(
  d: &LedgerDeps<'_>,
  deposit_state: &dyn Fn(&str) -> Result<DepositChainState>,
) -> Result<RebuildResult> {
  if !d.store.ledger_is_empty()? {
    return Err(Error::other(
      "the conservation ledger of this store is not empty; it is only rebuilt for a new store",
    ));
  }
  exclusive(d.vault, || {
    let books = complete_books(d.vault)?;
    let mut best: IndexMap<&str, &VaultOutput> = IndexMap::new();
    for o in &books.outputs {
      if o.major != 0 || o.minor == 0 {
        continue;
      }
      let wins = match best.get(o.pubkey.as_str()) {
        None => true,
        Some(known) => beats(
          (o.block_height, o.global_index),
          (known.block_height, known.global_index),
        ),
      };
      if wins {
        best.insert(o.pubkey.as_str(), o);
      }
    }
    let mut counted: Vec<&VaultOutput> = Vec::new();
    let mut skipped: Vec<Skipped> = Vec::new();
    for o in best.values() {
      let skip = |why: &str| Skipped {
        out_pub_key: o.pubkey.clone(),
        why: why.to_string(),
      };
      match first_sight_checks(o) {
        Verdict::Rejected(reason) | Verdict::Retry(reason) => skipped.push(skip(&reason)),
        Verdict::Ok => {
          if confirmations_of(books.daemon, o.block_height) < d.cfg.deposit_confirmations_large {
            skipped.push(skip(
              "not enough confirmations yet; it is counted when this signer attests it",
            ));
          } else if deposit_state(&to_bytes32(&o.pubkey)?)? != DepositChainState::Minted {
            skipped.push(skip("the bridge has not minted it"));
          } else {
            counted.push(o);
          }
        }
      }
    }
    let outgoing = d.vault.list_outgoing(0)?;
    let mut left_vault: u128 = 0;
    for t in &outgoing {
      left_vault = left_vault
        .checked_add(u128::from(t.amount))
        .and_then(|v| v.checked_add(u128::from(t.fee)))
        .ok_or_else(overflow)?;
    }
    d.store.tx(|| {
      for o in &counted {
        d.store.ledger_deposit(
          &o.pubkey,
          u128::from(o.amount),
          Some(&format!("rebuilt from the chain at height {}", books.daemon)),
        )?;
      }
      d.store.ledger_fact(
        LedgerKind::RebuiltOut,
        &format!("height:{}", books.daemon),
        left_vault,
        Some(&format!("{} outgoing transactions", outgoing.len())),
      )?;
      for t in &outgoing {
        d.store.set_meta(&rebuilt_tx_key(&t.txid), &books.daemon.to_string())?;
      }
      Ok(())
    })?;
    let mut verified_in: u128 = 0;
    for o in &counted {
      verified_in = verified_in.checked_add(u128::from(o.amount)).ok_or_else(overflow)?;
    }
    Ok(RebuildResult {
      height: books.daemon,
      deposits: crate::util::to_i64(counted.len()),
      verified_in,
      left_vault,
      skipped,
    })
  })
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
  use crate::tests::testkit::{hex32, output, test_bed, BedOptions, TestBed, XMR};
  use crate::vault::backend::{Balance, Heights, OutgoingTransfer};

  fn txid() -> String {
    hex32(0x5001)
  }
  /// A bed with an empty conservation ledger (the deposit watcher is not needed for these commands).
  fn bed() -> TestBed {
    test_bed(BedOptions {
      i: 1,
      empty_ledger: true,
      ..BedOptions::default()
    })
  }
  fn deps(bed: &TestBed) -> LedgerDeps<'_> {
    LedgerDeps {
      cfg: &bed.ctx.cfg,
      store: &bed.ctx.store,
      vault: &*bed.vault,
    }
  }
  /// A sweep or top-up: an output of the transaction to the vault's primary address.
  fn funded(bed: &TestBed, confirmations: i64, over: impl FnOnce(&mut VaultOutput)) -> VaultOutput {
    let daemon = bed.vault.s().heights.daemon;
    let o = output(50, |o| {
      o.txid = txid();
      o.minor = 0;
      o.amount = 8 * XMR;
      o.block_height = daemon - confirmations;
      over(o);
    });
    bed.vault.s().outputs.push(o.clone());
    bed.vault.confirm(&o);
    o
  }
  fn verified_in(bed: &TestBed) -> u128 {
    bed.ctx.store.ledger_totals().unwrap().verified_in
  }

  #[test]
  fn counts_an_output_to_the_primary_address_once() {
    let bed = bed();
    let o = funded(&bed, 30, |_| {});
    let reference = format!("{}:{}", txid(), o.pubkey);
    assert_eq!(
      fund_from_tx(&deps(&bed), &txid()).unwrap(),
      vec![Funded {
        r#ref: reference.clone(),
        amount: 8 * XMR,
        counted: true
      }]
    );
    assert_eq!(verified_in(&bed), u128::from(8 * XMR));
    assert_eq!(
      fund_from_tx(&deps(&bed), &txid()).unwrap(),
      vec![Funded {
        r#ref: reference.clone(),
        amount: 8 * XMR,
        counted: false
      }]
    );
    assert_eq!(verified_in(&bed), u128::from(8 * XMR));
    let entries = bed.ctx.store.ledger_entries(Some(&reference)).unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(
      (entries[0].kind, entries[0].note.as_deref()),
      (LedgerKind::Funding, Some("funding verified at height 100"))
    );
  }

  #[test]
  fn refuses_what_it_cannot_verify() {
    type Arrange = fn(&TestBed);
    let cases: Vec<(&str, Arrange, &str)> = vec![
      ("a transaction the vault does not see", |_| {}, "this signer's vault sees no output of that transaction to the vault's primary address"),
      ("an output to a route address", |b| drop(funded(b, 30, |o| o.minor = 1)), "sees no output"),
      ("fewer confirmations than the slow lane", |b| drop(funded(b, 29, |_| {})), "has 29 confirmations; 30 are needed"),
      ("a time-locked output", |b| drop(funded(b, 30, |o| o.unlock_time = Some(700))), "cannot be counted: it has a non-zero unlock time"),
      ("a coinbase output", |b| drop(funded(b, 30, |o| o.transfer_type = Some("block".to_string()))), "cannot be counted: not a plain incoming transfer"),
      ("no transfer details", |b| drop(funded(b, 30, |o| o.unlock_time = None)), "cannot be counted: no transfer details for this output"),
      ("a zero amount", |b| drop(funded(b, 30, |o| o.amount = 0)), "cannot be counted: zero amount"),
      ("a repeated one-time key", |b| drop(funded(b, 30, |o| o.frozen = true)), "cannot be counted: the vault cannot spend it (repeated one-time key)"),
      (
        "the vault's own change",
        |b| {
          funded(b, 30, |_| {});
          b.vault.s().outgoing = vec![OutgoingTransfer { txid: txid(), height: Some(70), amount: XMR, fee: 1 }];
        },
        "that transaction spends from this vault: its output to the primary address is the vault's own change, not funding",
      ),
      (
        "a transaction its node has in another block",
        |b| {
          let o = funded(b, 30, |_| {});
          b.vault.s().txs.get_mut(&txid()).unwrap().block_height = Some(o.block_height + 1);
        },
        "this signer's node does not have the transaction confirmed in the block the vault names",
      ),
      (
        "a transaction its node does not have",
        |b| {
          funded(b, 30, |_| {});
          b.vault.s().txs.remove(&txid());
        },
        "does not have the transaction confirmed",
      ),
      (
        "a transaction its node has in the pool, with a double spend, or time-locked",
        |b| {
          funded(b, 30, |_| {});
          b.vault.s().txs.get_mut(&txid()).unwrap().double_spend_seen = true;
        },
        "does not have the transaction confirmed",
      ),
      (
        "books without all key images",
        |b| {
          funded(b, 30, |_| {});
          b.vault.s().balance = Balance { balance: 0, unlocked: 0, import_needed: true };
        },
        "some vault outputs have no key image yet, so spends cannot be seen; wait for the next exchange of sync data between the signers",
      ),
      (
        "a vault behind its node",
        |b| {
          funded(b, 30, |_| {});
          b.vault.s().heights = Heights { wallet: 99, daemon: 100, synced: false };
        },
        "vault and node heights differ; try again when the vault has caught up",
      ),
    ];
    for (name, arrange, message) in cases {
      let bed = bed();
      arrange(&bed);
      let e = fund_from_tx(&deps(&bed), &txid()).unwrap_err();
      assert!(matches!(e, Error::Other(_)), "{name}: {e:?}");
      assert!(e.to_string().contains(message), "{name}: {e}");
      assert_eq!(verified_in(&bed), 0, "{name}");
    }
  }

  #[test]
  fn refuses_a_malformed_transaction_id() {
    let bed = bed();
    for bad in [
      "xyz".to_string(),
      "A".repeat(64),
      format!("0x{}", hex32(1)),
      hex32(1).chars().skip(1).collect(),
      String::new(),
    ] {
      assert_eq!(
        fund_from_tx(&deps(&bed), &bad).unwrap_err().to_string(),
        "txid must be 32 bytes of lower-case hex"
      );
    }
    assert!(bed.vault.calls().is_empty());
  }

  /// Vault outputs as the chain holds them; `minted` says what the bridge credited.
  fn chain(
    bed: &TestBed,
    n: u64,
    amount: u64,
    minted: bool,
    confirmations: i64,
    over: impl FnOnce(&mut VaultOutput),
  ) -> VaultOutput {
    let daemon = bed.vault.s().heights.daemon;
    let o = output(300 + n, |o| {
      o.amount = amount;
      o.block_height = daemon - confirmations;
      over(o);
    });
    bed.vault.s().outputs.push(o.clone());
    if minted {
      bed
        .evm
        .s()
        .deposits
        .insert(to_bytes32(&o.pubkey).unwrap(), DepositChainState::Minted);
    }
    o
  }
  fn rebuild(bed: &TestBed) -> Result<RebuildResult> {
    rebuild_ledger(&deps(bed), &|key| bed.evm.deposit_state(key))
  }

  #[test]
  fn rebuild_counts_minted_route_outputs_in_and_what_left_the_vault_out() {
    let bed = bed();
    chain(&bed, 1, 5 * XMR, true, 40, |_| {});
    chain(&bed, 2, 7 * XMR, true, 40, |_| {});
    chain(&bed, 3, 100 * XMR, false, 40, |_| {});
    chain(&bed, 4, 50 * XMR, true, 40, |o| o.unlock_time = Some(9));
    chain(&bed, 5, 50 * XMR, true, 40, |o| o.minor = 0);
    chain(&bed, 6, 3 * XMR, true, 29, |_| {});
    bed.vault.s().outgoing = vec![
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
    let res = rebuild(&bed).unwrap();
    assert_eq!(
      (res.height, res.deposits, res.verified_in, res.left_vault),
      (100, 2, u128::from(12 * XMR), u128::from(3 * XMR + 7))
    );
    let why: Vec<&str> = res.skipped.iter().map(|s| s.why.as_str()).collect();
    assert_eq!(
      why,
      vec![
        "the bridge has not minted it",
        "output has a non-zero unlock time (9)",
        "not enough confirmations yet; it is counted when this signer attests it"
      ]
    );
    assert_eq!(res.skipped[0].out_pub_key, hex32(0x1000 + 303));
    let totals = bed.ctx.store.ledger_totals().unwrap();
    assert_eq!(
      (totals.verified_in, totals.signed_out),
      (u128::from(12 * XMR), u128::from(3 * XMR + 7))
    );
    let entries = bed.ctx.store.ledger_entries(None).unwrap();
    let seen: Vec<(LedgerKind, &str, Option<&str>)> = entries
      .iter()
      .map(|e| (e.kind, e.r#ref.as_str(), e.note.as_deref()))
      .collect();
    let (first, second) = (hex32(0x1000 + 301), hex32(0x1000 + 302));
    assert_eq!(
      seen,
      vec![
        (
          LedgerKind::Deposit,
          first.as_str(),
          Some("rebuilt from the chain at height 100")
        ),
        (
          LedgerKind::Deposit,
          second.as_str(),
          Some("rebuilt from the chain at height 100")
        ),
        (LedgerKind::RebuiltOut, "height:100", Some("2 outgoing transactions")),
      ]
    );
    assert_eq!(
      bed
        .ctx
        .store
        .get_meta(&rebuilt_tx_key(&hex32(0x71)))
        .unwrap()
        .as_deref(),
      Some("100")
    );
    assert_eq!(bed.ctx.store.meta_with_prefix("ledger_rebuilt_tx:").unwrap().len(), 2);
    // It is done once: a ledger with entries is never rebuilt over.
    assert_eq!(
      rebuild(&bed).unwrap_err().to_string(),
      "the conservation ledger of this store is not empty; it is only rebuilt for a new store"
    );
  }

  #[test]
  fn of_two_outputs_with_one_one_time_key_exactly_one_counts() {
    let bed = bed();
    let first = chain(&bed, 1, 5 * XMR, true, 40, |_| {});
    let mut later = first.clone();
    later.txid = hex32(0xdddd);
    later.global_index = 9999;
    later.amount = 20 * XMR;
    later.frozen = true;
    bed.vault.s().outputs.push(later);
    // The first on the chain is the one the vault can spend; the later, larger one never counts.
    assert_eq!(rebuild(&bed).unwrap().verified_in, u128::from(5 * XMR));
  }

  #[test]
  fn rebuild_refuses_while_its_books_are_incomplete() {
    let bed = bed();
    chain(&bed, 1, 5 * XMR, true, 40, |_| {});
    bed.vault.s().balance.import_needed = true;
    assert!(rebuild(&bed).unwrap_err().to_string().contains("no key image yet"));
    bed.vault.s().balance.import_needed = false;
    bed.vault.s().heights = Heights {
      wallet: 99,
      daemon: 100,
      synced: false,
    };
    assert!(rebuild(&bed).unwrap_err().to_string().contains("heights differ"));
    assert!(bed.ctx.store.ledger_is_empty().unwrap());
    // No peer was asked for anything.
    assert!(bed.peers.calls().is_empty());
  }
}
