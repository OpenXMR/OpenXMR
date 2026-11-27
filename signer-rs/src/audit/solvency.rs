// SPDX-License-Identifier: GPL-3.0-or-later
//! Solvency auditor (SPEC 5.2, SG-21) and reserve reporting (SG-22), a port of
//! `signer/src/audit/solvency.ts`.
//!
//! Check: vault balance + payouts in flight >= OXMR supply + pending withdrawals.
//!
//! - balance: the wallet's full balance of account 0 (locked change included). It is only used when
//!   `multisig_import_needed` is false and wallet and node heights agree; otherwise the audit is skipped,
//!   because a signer that missed an info exchange cannot see spends.
//! - payouts in flight: XMR that already left the wallet's balance for withdrawals the bridge still has
//!   as Pending. It is taken from the wallet's own books, not from messages of other signers: for every
//!   outgoing transaction of the vault wallet (in a block or still in the pool),
//!   what left the vault with it, minus the amounts of the withdrawals the bridge has as Paid by that txid.
//!   This holds for a signer that took no part in a payout as well: its wallet sees the spend as soon as
//!   the transaction is in the pool. It relies on two rules enforced elsewhere: the fee is always paid by
//!   the payouts (the vault sends out exactly the burned amounts), and a withdrawal to one of the vault's
//!   own addresses is refunded, never paid (the wallet would not count it as outgoing).
//! - SPEC 5.2 subtracts "deposits attested but not yet minted" on the right-hand side. Those deposits are
//!   in the balance and not in the supply, so subtracting them only weakens the check; the figure is
//!   reported but not subtracted.
//!
//! On a violation that lasts AUDIT_GRACE_SECONDS the signer calls `pause()` and logs at error level.
//!
//! Numbers: the balance is a Monero amount (`u64`); "in flight" and "attested, not minted" are sums of
//! Monero amounts (`u128`); supply and pending withdrawals are `uint256` of the bridge.

use crate::audit::queue_watcher::pause_bridge;
use crate::context::{running, Ctx, ReserveOutput, ReservesSnapshot, SpentInfo};
use crate::error::{Error, Result};
use crate::store::{DepositState, OutgoingTx};
use crate::u256::U256;
use crate::util::{big_num, u128_num};
use crate::vault::backend::{exclusive, Balance, OutgoingTransfer, OutputList, VaultOutput};
use serde_json::json;
use std::collections::HashSet;
use std::sync::{Arc, Mutex, PoisonError};

/// What one audit found. Fields that the TypeScript result left out are `None`.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct AuditResult {
  pub evaluated: bool,
  pub why: Option<String>,
  pub balance: Option<u64>,
  pub in_flight: Option<u128>,
  pub supply: Option<U256>,
  pub pending: Option<U256>,
  pub solvent: Option<bool>,
  pub paused: Option<bool>,
}

/// Outgoing transactions at or below this height are final and read from the store, not from the wallet.
const CHECKPOINT: &str = "out_checkpoint_height";

/// An outgoing transaction that is not in a block yet, with what left the vault with it.
struct PendingOut {
  txid: String,
  left: u64,
}

struct View {
  list: OutputList,
  balance: Balance,
  pending: Vec<PendingOut>,
}

fn overflow() -> Error {
  Error::fail_closed("solvency audit: amount out of range")
}

pub struct SolvencyAuditor {
  ctx: Arc<Ctx>,
  violation_since: Mutex<Option<i64>>,
}

impl SolvencyAuditor {
  pub fn new(ctx: Arc<Ctx>) -> SolvencyAuditor {
    SolvencyAuditor {
      ctx,
      violation_since: Mutex::new(None),
    }
  }

  pub fn audit(&self) -> Result<AuditResult> {
    let ctx = &self.ctx;
    let store = &ctx.store;
    let vault = &*ctx.vault;
    let Some(r) = running(ctx) else {
      return Ok(AuditResult {
        evaluated: false,
        why: Some("not running".to_string()),
        ..AuditResult::default()
      });
    };

    let view = exclusive(vault, || -> Result<View> {
      let list = vault.list_incoming_outputs(None)?;
      let balance = vault.get_balance()?;
      let checkpoint = match store.get_meta(CHECKPOINT)? {
        Some(text) => text
          .parse::<i64>()
          .map_err(|_| Error::fail_closed("the outgoing checkpoint in the store is not a height"))?,
        None => 0,
      };
      let outgoing = vault.list_outgoing(checkpoint)?;
      self.resolve_spends(&list.outputs, &outgoing)?;
      let pending = self.record_outgoing(checkpoint, &outgoing, list.heights.daemon)?;
      Ok(View { list, balance, pending })
    })?;
    ctx.set_heights(Some(view.list.heights));
    ctx.set_import_needed(Some(view.balance.import_needed));

    // The bridge is read after the wallet. A payout marked paid in between only raises "in flight".
    let chain = r.evm.state()?;
    let in_flight = self.in_flight(&view.pending)?;
    let mut attested: u128 = 0;
    for d in store.deposits_in_state(DepositState::Attested)? {
      attested = attested.checked_add(u128::from(d.amount)).ok_or_else(overflow)?;
    }
    let trusted = view.list.heights.synced && !view.balance.import_needed;
    let have = U256::from_u128(
      u128::from(view.balance.balance)
        .checked_add(in_flight)
        .ok_or_else(overflow)?,
    );
    let owed = chain
      .total_supply
      .checked_add(&chain.pending_withdrawals)
      .ok_or_else(overflow)?;
    let solvent = have >= owed;

    let spends = store.spends()?;
    let outputs: Vec<ReserveOutput> = view
      .list
      .outputs
      .iter()
      .map(|o| {
        let spend = if o.spent && !o.key_image.is_empty() {
          spends.get(&o.key_image)
        } else {
          None
        };
        ReserveOutput {
          output_key: o.pubkey.clone(),
          amount: o.amount.to_string(),
          height: o.block_height,
          txid: o.txid.clone(),
          route: o.minor,
          is_spent: o.spent,
          spent: spend.map(|s| SpentInfo {
            key_image: o.key_image.clone(),
            txid: s.txid.clone(),
          }),
        }
      })
      .collect();
    ctx.set_reserves(Some(ReservesSnapshot {
      height: view.list.heights.wallet,
      vault_balance: view.balance.balance.to_string(),
      unlocked_balance: view.balance.unlocked.to_string(),
      supply: chain.total_supply.to_string(),
      pending_withdrawals: chain.pending_withdrawals.to_string(),
      queued_mints: chain.queued.to_string(),
      in_flight: in_flight.to_string(),
      attested_not_minted: attested.to_string(),
      trusted,
      solvent: if trusted { Some(solvent) } else { None },
      updated_at: ctx.now(),
      outputs,
    }));

    if !trusted {
      let why = if view.balance.import_needed {
        "outputs await an info exchange"
      } else {
        "wallet and node heights differ"
      };
      return Ok(AuditResult {
        evaluated: false,
        why: Some(why.to_string()),
        ..AuditResult::default()
      });
    }
    let figures = AuditResult {
      evaluated: true,
      why: None,
      balance: Some(view.balance.balance),
      in_flight: Some(in_flight),
      supply: Some(chain.total_supply),
      pending: Some(chain.pending_withdrawals),
      solvent: Some(solvent),
      paused: None,
    };
    // From the first failed check on, this signer proposes and co-signs no payout (also inside the grace period).
    ctx.set_solvency_alarm(!solvent);
    if solvent {
      *self.violation_since.lock().unwrap_or_else(PoisonError::into_inner) = None;
      return Ok(figures);
    }
    let now = ctx.now();
    let since = *self
      .violation_since
      .lock()
      .unwrap_or_else(PoisonError::into_inner)
      .get_or_insert(now);
    let lasted = ctx.now().saturating_sub(since);
    let shortfall = owed.checked_sub(&have).ok_or_else(overflow)?;
    let fields = json!({
      "balance": view.balance.balance, "inFlight": u128_num(in_flight), "supply": big_num(&chain.total_supply),
      "pending": big_num(&chain.pending_withdrawals), "attestedNotMinted": u128_num(attested), "shortfall": big_num(&shortfall), "lastedMs": lasted,
    });
    if lasted < ctx.cfg.audit_grace_seconds.saturating_mul(1000) {
      ctx.log.error(
        "SOLVENCY: vault balance is below supply plus pending withdrawals; pausing if it persists",
        fields,
      );
      return Ok(AuditResult {
        paused: Some(false),
        ..figures
      });
    }
    ctx.log.error(
      "SOLVENCY VIOLATION: vault balance is below supply plus pending withdrawals",
      fields,
    );
    if !chain.paused {
      pause_bridge(ctx, &r, "solvency violation")?;
    }
    Ok(AuditResult {
      paused: Some(true),
      ..figures
    })
  }

  /// What left the vault with one outgoing transaction.
  fn left_vault(&self, t: &OutgoingTransfer) -> Result<u64> {
    // The wallet that built a payout may report its self-payments as part of the outgoing amount while
    // its balance still counts them (observed in the TypeScript integration tests). For a payout this
    // signer built, what left the vault is known exactly: the amounts of the withdrawals it pays.
    match self.ctx.store.leader_set_by_txid(&t.txid)? {
      Some(own) => {
        let mut total = U256::ZERO;
        for w in &own.plan.withdrawals {
          let amount = U256::from_dec_str(&w.amount)
            .ok_or_else(|| Error::other(format!("Cannot convert {} to a BigInt", w.amount)))?;
          total = total.checked_add(&amount).ok_or_else(overflow)?;
        }
        total.to_u64().ok_or_else(overflow)
      }
      None => t.amount.checked_add(t.fee).ok_or_else(overflow),
    }
  }

  /// Stores the confirmed outgoing transactions (those above the checkpoint are replaced on every audit,
  /// because a reorganisation can still change them) and moves the checkpoint up. Returns the transactions
  /// that are not in a block yet; they are never stored.
  fn record_outgoing(
    &self,
    checkpoint: i64,
    outgoing: &[OutgoingTransfer],
    daemon_height: i64,
  ) -> Result<Vec<PendingOut>> {
    let store = &self.ctx.store;
    let mut confirmed = Vec::new();
    for t in outgoing {
      if let Some(height) = t.height {
        confirmed.push(OutgoingTx {
          txid: t.txid.clone(),
          height,
          left: self.left_vault(t)?,
        });
      }
    }
    store.replace_outgoing_above(checkpoint, &confirmed)?;
    let settled_height =
      daemon_height.saturating_sub(self.ctx.cfg.deposit_confirmations_large.saturating_mul(3).max(100));
    if settled_height > checkpoint {
      store.set_meta(CHECKPOINT, &settled_height.to_string())?;
    }
    let mut pending = Vec::new();
    for t in outgoing {
      if t.height.is_none() {
        pending.push(PendingOut {
          txid: t.txid.clone(),
          left: self.left_vault(t)?,
        });
      }
    }
    Ok(pending)
  }

  /// Sum over the vault's outgoing transactions of what they sent out and the bridge has not marked Paid.
  fn in_flight(&self, pending: &[PendingOut]) -> Result<u128> {
    let store = &self.ctx.store;
    let mut total: u128 = 0;
    // `left - paid` for a transaction whose withdrawals are not all Paid; `None` when they are.
    let open = |txid: &str, left: u64| -> Result<Option<u64>> {
      let paid = store.paid_by(txid)?;
      if paid >= U256::from_u64(left) {
        return Ok(None);
      }
      Ok(Some(left.saturating_sub(paid.to_u64().unwrap_or(u64::MAX))))
    };
    for t in store.unsettled_outgoing()? {
      match open(&t.txid, t.left)? {
        None => store.settle_outgoing(&t.txid)?,
        Some(rest) => total = total.checked_add(u128::from(rest)).ok_or_else(overflow)?,
      }
    }
    for t in pending {
      if let Some(rest) = open(&t.txid, t.left)? {
        total = total.checked_add(u128::from(rest)).ok_or_else(overflow)?;
      }
    }
    Ok(total)
  }

  /// Finds, for spent outputs, the transaction that spent them (for `GET /v1/reserves` and the payout tracker).
  fn resolve_spends(&self, outputs: &[VaultOutput], outgoing: &[OutgoingTransfer]) -> Result<()> {
    let store = &self.ctx.store;
    let vault = &*self.ctx.vault;
    let known = store.spends()?;
    if !outputs
      .iter()
      .any(|o| o.spent && !o.key_image.is_empty() && !known.contains_key(&o.key_image))
    {
      return Ok(());
    }
    let seen: HashSet<&str> = known.values().map(|v| v.txid.as_str()).collect();
    let txids: Vec<String> = outgoing
      .iter()
      .filter(|t| t.height.is_some() && !seen.contains(t.txid.as_str()))
      .map(|t| t.txid.clone())
      .collect();
    for tx in vault.get_txs(&txids)? {
      if tx.in_pool {
        continue;
      }
      for k in &tx.key_images {
        store.put_spend(k, &tx.txid, tx.block_height)?;
      }
    }
    Ok(())
  }
}
