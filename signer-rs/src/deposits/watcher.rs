// SPDX-License-Identifier: GPL-3.0-or-later
//! Deposit watcher (SPEC 5.2, tasks SG-07 to SG-09; port of `signer/src/deposits/watcher.ts`): scans the
//! vault wallet, applies the deposit rules, and signs one `Mint` message per accepted output, epoch and
//! attempt.
//!
//! An output is signed only when all of this holds at the same moment: wallet and node are at the same
//! height; the output has the confirmations of its lane (10 or 30 by default, decided by the sum of all
//! vault deposits in the block window around it, see rules.rs); the first-sight and bridge rules pass; its
//! block is not older than the moment this signer first saw its route registered; the wallet still reports
//! exactly the data that was recorded; the node still has the transaction in the block that was recorded
//! (reorg guard); the bridge is not paused and its signer set is the configured one.
//!
//! Bridge v2: the message names the recipient of the route and the attempt number of the deposit. After a
//! veto (`cancelQueuedMint`) the attempt number rises and a deposit this signer still holds as valid is
//! signed again, at most MAX_MINT_ATTEMPTS times. After a signer rotation a queued mint of the old epoch
//! is dropped (`dropStaleQueuedMint`) and the deposit is signed for the new epoch.

use crate::context::{running, Ctx, Running};
use crate::deposits::rules::{
  attest_checks, beats, confirmations_of, first_sight_checks, lane_of, lane_settings, reasons, route_amounts_by_block,
  Verdict, PARKED,
};
use crate::error::{Error, Result};
use crate::evm::eip712::to_bytes32;
use crate::evm::{BridgeMessage, DepositChainState};
use crate::store::{DepositRow, DepositState, NewDeposit};
use crate::u256::U256;
use crate::util::u128_num;
use crate::vault::backend::{exclusive, get_tx, Heights, VaultOutput};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;

const CONFIRMED_ROUTES: &str = "confirmed_next_route";

/// A number this program wrote into the meta table itself, read back as JavaScript `Number(text)` reads
/// it. `None` stands for a text that is not a whole number (`NaN` there: every comparison with it is false).
fn meta_number(text: &str) -> Option<i64> {
  text.trim().parse::<i64>().ok()
}

/// `chain.block - EVM_CONFIRMATIONS`: the newest block that counts as final. `None` when it is below zero.
fn confirmed_block(r: &Running, ctx: &Ctx) -> Option<u64> {
  let at = i128::from(r.chain.block).checked_sub(i128::from(ctx.cfg.evm_confirmations))?;
  u64::try_from(at).ok()
}

/// The `Mint` message of a deposit. The route index and the attempt number are `uint32` on the bridge: a
/// value outside that range is never signed.
fn mint_message(d: &DepositRow, key: &str, recipient: &str, attempt: i64, epoch: u64) -> Result<BridgeMessage> {
  Ok(BridgeMessage::Mint {
    out_pub_key: key.to_string(),
    txid: to_bytes32(&d.txid)?,
    route_index: u32::try_from(d.minor).map_err(|_| Error::fail_closed("Mint: route index out of the uint32 range"))?,
    recipient: recipient.to_string(),
    amount: U256::from_u64(d.amount),
    attempt: u32::try_from(attempt).map_err(|_| Error::fail_closed("Mint: attempt number out of the uint32 range"))?,
    epoch,
  })
}

pub struct DepositWatcher {
  ctx: Arc<Ctx>,
}

impl DepositWatcher {
  pub fn new(ctx: Arc<Ctx>) -> DepositWatcher {
    DepositWatcher { ctx }
  }

  /// Remembers every route once it is registered at EVM_CONFIRMATIONS depth, with its recipient and the
  /// Monero height of that moment. A deposit in an older block is not credited (rule "predates route"),
  /// and `GET /v1/routes/:index` reports a route as registered from here on.
  pub fn track_routes(&self) -> Result<()> {
    let ctx = &*self.ctx;
    let Some(r) = running(ctx) else {
      return Ok(());
    };
    let at = confirmed_block(&r, ctx);
    let next = meta_number(ctx.store.get_meta(CONFIRMED_ROUTES)?.as_deref().unwrap_or("1"));
    let Some(at) = at else {
      return Ok(());
    };
    if next.is_some_and(|n| n >= r.chain.next_route_index) {
      return Ok(());
    }
    let height = exclusive(&*ctx.vault, || ctx.vault.get_height())?.daemon;
    // A stored value that is not a number: nothing is recorded (the loop of watcher.ts does not run).
    let Some(mut next) = next else {
      return Ok(());
    };
    while next < r.chain.next_route_index {
      let Some(recipient) = r.evm.route_recipient(next, Some(at))? else {
        break;
      };
      let following = next
        .checked_add(1)
        .ok_or_else(|| Error::fail_closed("route index out of range"))?;
      ctx.store.tx(|| {
        ctx.store.record_route(next, &recipient, height)?;
        ctx.store.set_meta(CONFIRMED_ROUTES, &following.to_string())
      })?;
      next = following;
    }
    Ok(())
  }

  /// Extends the wallet's subaddress table to `nextRouteIndex + ROUTE_MARGIN`. A wallet only recognises
  /// outputs for subaddresses inside its table, so this has to happen before a route is shown to a user.
  pub fn cover_routes(&self) -> Result<()> {
    let ctx = &*self.ctx;
    let Some(r) = running(ctx) else {
      return Ok(());
    };
    let target = r
      .chain
      .next_route_index
      .checked_add(ctx.cfg.route_margin)
      .ok_or_else(|| Error::fail_closed("route index out of range"))?;
    let known = meta_number(ctx.store.get_meta("covered_index")?.as_deref().unwrap_or("0"));
    if known.is_some_and(|k| k >= target) {
      return Ok(());
    }
    let covered = exclusive(&*ctx.vault, || ctx.vault.ensure_subaddresses(target))?;
    ctx.store.set_meta("covered_index", &covered.to_string())?;
    ctx.log.info("subaddress table extended", json!({ "covered": covered }));
    Ok(())
  }

  /// Re-processes one transaction in the wallet: rescue of a deposit to a route that was not covered in time.
  pub fn rescan(&self, txid: &str) -> Result<()> {
    let ctx = &*self.ctx;
    exclusive(&*ctx.vault, || ctx.vault.rescan_tx(txid))?;
    ctx
      .log
      .info("transaction rescanned on request", json!({ "txid": txid }));
    Ok(())
  }

  pub fn scan(&self) -> Result<()> {
    let ctx = &*self.ctx;
    exclusive(&*ctx.vault, || {
      let mut list = ctx.vault.list_incoming_outputs(None)?;
      let mut fresh_from: Option<i64> = None;
      for o in &list.outputs {
        if !ctx.store.has_deposit_record(&o.pubkey, &o.txid, o.global_index)? {
          fresh_from = Some(fresh_from.map_or(o.block_height, |h| h.min(o.block_height)));
        }
      }
      if let Some(from) = fresh_from {
        list = ctx.vault.list_incoming_outputs(Some(from))?;
      }
      ctx.set_heights(Some(list.heights));
      if !list.heights.synced {
        ctx.log.warn(
          "wallet and node heights differ: no deposit is processed",
          json!({ "wallet": list.heights.wallet, "daemon": list.heights.daemon, "synced": list.heights.synced }),
        );
        return Ok(());
      }
      let r = running(ctx);
      // The lane of every deposit is decided from this one, complete list: all of the vault's outputs on
      // the signer's own chain view at one height.
      let by_block = route_amounts_by_block(&list.outputs);
      for o in &list.outputs {
        if let Err(e) = self.process(o, &list.heights, r.as_ref(), &by_block) {
          ctx.log.error(
            "deposit processing failed for one output; it is left untouched",
            json!({ "outPubKey": o.pubkey, "err": e.to_string() }),
          );
        }
      }
      if let Some(r) = &r {
        self.follow_attested(r)?;
      }
      self.reconcile_ledger(&list.outputs)?;
      ctx.set_pool(ctx.vault.list_pool_incoming()?);
      Ok(())
    })
  }

  /// Conservation ledger and reorganisations. A deposit this signer attested is counted as long as its
  /// output is on this signer's chain. When the vault no longer lists the output (a reorganisation deeper
  /// than its lane removed it) the entry is taken back, so that nothing can be signed out against XMR
  /// that is not there; when the same output is listed again with the same amount it is counted again.
  /// `outputs` is the vault's complete list at a height where vault and node agree.
  fn reconcile_ledger(&self, outputs: &[VaultOutput]) -> Result<()> {
    let (store, log) = (&self.ctx.store, &self.ctx.log);
    // An output the vault reports as not spendable (a repeated one-time key that lost its place) is not there for this purpose.
    let mut on_chain: HashMap<String, u64> = HashMap::new();
    for o in outputs.iter().filter(|o| !o.frozen) {
      on_chain.insert(format!("{}:{}", o.pubkey, o.txid), o.amount);
    }
    let mut deposits = store.deposits_in_state(DepositState::Attested)?;
    deposits.extend(store.deposits_in_state(DepositState::Minted)?);
    for d in &deposits {
      let seen = on_chain.get(&format!("{}:{}", d.out_pubkey, d.txid)).copied();
      let counted = store.ledger_deposit_amount(&d.out_pubkey)?;
      if counted.is_some() && seen.map(u128::from) != counted {
        let note = match seen {
          None => "the output left the chain or the vault cannot spend it".to_string(),
          Some(amount) => format!("the output now carries {amount}"),
        };
        store.ledger_void_deposit(&d.out_pubkey, &note)?;
        log.error(
          "CONSERVATION LEDGER: an attested deposit is no longer on this signer's chain; it no longer counts as received (README.md, \"Conservation ledger\")",
          json!({ "outPubKey": d.out_pubkey, "txid": d.txid, "amount": d.amount, "state": d.state.as_str() }),
        );
      } else if counted.is_none() && seen == Some(d.amount) && !store.ledger_entries(Some(&d.out_pubkey))?.is_empty() {
        store.ledger_deposit(
          &d.out_pubkey,
          u128::from(d.amount),
          Some("the output is on the chain again"),
        )?;
        log.warn(
          "conservation ledger: an attested deposit is on the chain again and counts again",
          json!({ "outPubKey": d.out_pubkey, "txid": d.txid, "amount": d.amount }),
        );
      }
    }
    Ok(())
  }

  fn record(&self, o: &VaultOutput, duplicate: bool) -> Result<()> {
    let (store, log, vault) = (&self.ctx.store, &self.ctx.log, &self.ctx.vault);
    let verdict = if duplicate {
      Verdict::Rejected(reasons::DUPLICATE.to_string())
    } else {
      first_sight_checks(o)
    };
    let reason = match &verdict {
      Verdict::Retry(reason) => {
        log.warn(
          "deposit not recorded yet",
          json!({ "outPubKey": o.pubkey, "reason": reason }),
        );
        return Ok(());
      }
      Verdict::Ok => None,
      Verdict::Rejected(reason) => Some(reason.clone()),
    };
    store.insert_deposit(&NewDeposit {
      out_pubkey: o.pubkey.clone(),
      txid: o.txid.clone(),
      global_index: o.global_index,
      major: o.major,
      minor: o.minor,
      amount: o.amount,
      block_height: o.block_height,
      block_hash: vault.block_hash(o.block_height)?,
      unlock_time: o.unlock_time.unwrap_or(0),
      state: if reason.is_none() {
        DepositState::Confirming
      } else {
        DepositState::Rejected
      },
      reason: reason.clone(),
      duplicate,
    })?;
    match reason {
      None => log.info(
        "deposit seen",
        json!({ "outPubKey": o.pubkey, "txid": o.txid, "route": o.minor, "amount": o.amount }),
      ),
      Some(reason) if o.minor != 0 => log.warn(
        "deposit rejected",
        json!({ "outPubKey": o.pubkey, "txid": o.txid, "reason": reason }),
      ),
      Some(_) => {}
    }
    Ok(())
  }

  fn process(
    &self,
    o: &VaultOutput,
    heights: &Heights,
    r: Option<&Running>,
    by_block: &HashMap<i64, u128>,
  ) -> Result<()> {
    let (store, log, cfg, vault) = (&self.ctx.store, &self.ctx.log, &self.ctx.cfg, &self.ctx.vault);
    let Some(live) = store.live_deposit(&o.pubkey)? else {
      return self.record(o, false);
    };

    if live.txid != o.txid || live.global_index != o.global_index {
      // Another output with a one-time key that is already recorded. Only one of them can ever be spent,
      // so exactly one is credited: the first on the chain, which is the one the vault can spend. A
      // deposit that was attested already keeps its place (the ledger takes it back if the vault stops
      // listing it as spendable).
      if store.has_deposit_record(&o.pubkey, &o.txid, o.global_index)? {
        return Ok(());
      }
      if first_sight_checks(o).is_retry() {
        return Ok(());
      }
      let new_wins = matches!(live.state, DepositState::Confirming | DepositState::Rejected)
        && beats((o.block_height, o.global_index), (live.block_height, live.global_index));
      if new_wins {
        store.demote_deposit(live.id, reasons::DUPLICATE)?;
      }
      self.record(o, !new_wins)?;
      log.error(
        "second output with a known output key",
        json!({
          "outPubKey": o.pubkey,
          "kept": if new_wins { &o.txid } else { &live.txid },
          "rejected": if new_wins { &live.txid } else { &o.txid },
        }),
      );
      return Ok(());
    }

    if live.state != DepositState::Confirming {
      return Ok(());
    }
    if live.amount != o.amount || live.major != o.major || live.minor != o.minor {
      store.set_deposit_state(live.id, DepositState::Rejected, Some(reasons::CHANGED))?;
      log.error(
        "wallet data of a recorded deposit changed: rejected",
        json!({ "outPubKey": o.pubkey }),
      );
      return Ok(());
    }
    if live.block_height != o.block_height {
      // The transaction moved to another block (reorganisation): record the new place and count again.
      store.move_deposit(live.id, o.block_height, &vault.block_hash(o.block_height)?)?;
      log.warn(
        "deposit moved to another block",
        json!({ "outPubKey": o.pubkey, "from": live.block_height, "to": o.block_height }),
      );
      return Ok(());
    }
    // Decided again on every scan until the deposit is attested: a reorganisation or an output found late
    // (rescan) changes the window, and the newest answer counts.
    let lane = lane_of(o.block_height, by_block, &lane_settings(cfg));
    if live.required_confirmations != Some(lane.required)
      || live.window_amount.map(u128::from) != Some(lane.window_amount)
    {
      // The store column holds 64 bits; a sum above that (more XMR than exists) is kept as the largest value.
      store.set_deposit_lane(
        live.id,
        lane.required,
        u64::try_from(lane.window_amount).unwrap_or(u64::MAX),
      )?;
      if let Some(before) = live.required_confirmations {
        if before != lane.required {
          log.warn(
            "deposit changed its confirmation lane",
            json!({ "outPubKey": o.pubkey, "from": before, "to": lane.required, "windowAmount": u128_num(lane.window_amount) }),
          );
        }
      }
    }
    if confirmations_of(heights.daemon, o.block_height) < lane.required {
      return Ok(());
    }
    let Some(r) = r else {
      return Ok(());
    };
    if r.chain.paused {
      return Ok(());
    }

    let route = store.route(o.minor)?;
    let verdict = attest_checks(
      o.amount,
      &r.chain.limits.min_deposit,
      o.block_height,
      route.as_ref().map(|x| x.first_seen_height),
    );
    let rejected = match (&verdict, &route) {
      (Verdict::Rejected(reason) | Verdict::Retry(reason), _) => Some(reason.clone()),
      (Verdict::Ok, None) => Some(reasons::NO_ROUTE.to_string()),
      (Verdict::Ok, Some(_)) => None,
    };
    let route = match (rejected, route) {
      (None, Some(route)) => route,
      (rejected, _) => {
        let reason = rejected.unwrap_or_else(|| reasons::NO_ROUTE.to_string());
        store.set_deposit_state(live.id, DepositState::Rejected, Some(&reason))?;
        log.warn(
          "deposit rejected",
          json!({ "outPubKey": o.pubkey, "txid": o.txid, "reason": reason }),
        );
        return Ok(());
      }
    };
    if self.sign(r, &live, &route.recipient, lane.required)? {
      store.set_deposit_state(live.id, DepositState::Attested, None)?;
      log.info(
        "deposit attested",
        json!({ "outPubKey": o.pubkey, "txid": o.txid, "route": o.minor, "amount": o.amount, "epoch": r.chain.epoch }),
      );
    }
    Ok(())
  }

  /// Signs `Mint` for the deposit's current attempt number in the current epoch, after the reorg guard and a
  /// check that the route still has the recorded recipient. Returns false when nothing was signed.
  fn sign(&self, r: &Running, d: &DepositRow, recipient: &str, required: i64) -> Result<bool> {
    let (store, log, cfg) = (&self.ctx.store, &self.ctx.log, &self.ctx.cfg);
    let key = to_bytes32(&d.out_pubkey)?;
    let attempt = r.evm.mint_attempt(&key)?;
    if store.attestation(&d.out_pubkey, r.chain.epoch, attempt)?.is_some() {
      return Ok(true);
    }
    // Vetoes are counted per epoch. After MAX_MINT_ATTEMPTS in one epoch the deposit is parked, not given up:
    // it is signed again as soon as the epoch changes (a rotation removed the signer that kept vetoing).
    if let Some(first) = store.first_attempt(&d.out_pubkey, r.chain.epoch)? {
      let vetoes = attempt.saturating_sub(first);
      if vetoes >= cfg.max_mint_attempts {
        let note = format!(
          "{PARKED}: vetoed {vetoes} times in epoch {} (MAX_MINT_ATTEMPTS); signed again after a signer rotation",
          r.chain.epoch
        );
        if d.note.as_deref() != Some(note.as_str()) {
          store.set_deposit_note(d.id, Some(&note))?;
          log.error(
            "PARKED DEPOSIT: valid for this signer but vetoed too often in this epoch; operators must act (RUNBOOK.md)",
            json!({ "outPubKey": d.out_pubkey, "route": d.minor, "amount": d.amount, "attempt": attempt }),
          );
        }
        return Ok(false);
      }
    }
    // watcher.ts hands a negative block number to the bridge client, which refuses it.
    let at = confirmed_block(r, &self.ctx)
      .ok_or_else(|| Error::other("the bridge chain is shorter than EVM_CONFIRMATIONS"))?;
    let on_chain = r.evm.route_recipient(d.minor, Some(at))?;
    if !on_chain.is_some_and(|a| a.eq_ignore_ascii_case(recipient)) {
      log.error(
        "the route of a deposit has another recipient on the bridge than recorded; not signing",
        json!({ "outPubKey": d.out_pubkey, "route": d.minor }),
      );
      return Ok(false);
    }
    if !self.reorg_guard(d, required)? {
      return Ok(false);
    }
    let signature = r.evm.sign(&mint_message(d, &key, recipient, attempt, r.chain.epoch)?)?;
    store.tx(|| {
      store.put_attestation(&d.out_pubkey, r.chain.epoch, attempt, &signature)?;
      // Conservation ledger: XMR this signer itself verified entering the vault, at the amount it saw. Counted once.
      store.ledger_deposit(&d.out_pubkey, u128::from(d.amount), None)?;
      store.set_deposit_recipient(d.id, recipient)?;
      if d.note.as_deref().is_some_and(|n| n.starts_with(PARKED)) {
        store.set_deposit_note(d.id, None)?;
      }
      Ok(())
    })?;
    Ok(true)
  }

  /// True when the node still has the transaction, unlocked, in the block recorded for the deposit.
  fn reorg_guard(&self, d: &DepositRow, required: i64) -> Result<bool> {
    let (vault, store, log) = (&self.ctx.vault, &self.ctx.store, &self.ctx.log);
    let tx = get_tx(&**vault, &d.txid)?;
    let ok = tx.as_ref().is_some_and(|tx| {
      !tx.in_pool
        && tx.block_height == Some(d.block_height)
        && tx.block_hash.as_deref() == Some(d.block_hash.as_str())
        && !tx.double_spend_seen
        && tx.unlock_time == 0
        && tx.confirmations >= required
    });
    if ok {
      return Ok(true);
    }
    let now = match &tx {
      Some(tx) => {
        json!({ "inPool": tx.in_pool, "height": tx.block_height, "hash": tx.block_hash, "confirmations": tx.confirmations })
      }
      None => Value::Null,
    };
    log.warn(
      "reorg guard: transaction is not where it was recorded; not signing",
      json!({ "outPubKey": d.out_pubkey, "txid": d.txid, "recordedHeight": d.block_height, "recordedHash": d.block_hash, "now": now }),
    );
    if let (DepositState::Confirming, Some(tx)) = (d.state, &tx) {
      if let (false, Some(height), Some(hash)) = (tx.in_pool, tx.block_height, tx.block_hash.as_deref()) {
        if hash != d.block_hash {
          store.move_deposit(d.id, height, hash)?;
        }
      }
    }
    Ok(false)
  }

  /// Follows attested deposits: marks them minted; drops a queued mint that a signer rotation left behind;
  /// signs again when the epoch or the attempt number changed while the deposit is not minted.
  fn follow_attested(&self, r: &Running) -> Result<()> {
    let (store, log) = (&self.ctx.store, &self.ctx.log);
    for d in store.deposits_in_state(DepositState::Attested)? {
      let key = to_bytes32(&d.out_pubkey)?;
      let state = r.evm.deposit_state(&key)?;
      if state == DepositChainState::Minted {
        store.set_deposit_state(d.id, DepositState::Minted, None)?;
        store.set_deposit_note(d.id, None)?;
        log.info("deposit minted", json!({ "outPubKey": d.out_pubkey }));
        continue;
      }
      if r.chain.paused {
        continue;
      }
      if state == DepositChainState::Queued {
        if r.evm.queued_mint_epoch(&key)? == r.chain.epoch {
          continue;
        }
        match r.evm.drop_stale_queued_mint(&key) {
          Ok(tx) => log.warn(
            "queued mint of an earlier epoch dropped; the deposit is signed again",
            json!({ "outPubKey": d.out_pubkey, "tx": tx }),
          ),
          Err(e) if e.is_evm_revert() => {}
          Err(e) => return Err(e),
        }
        continue;
      }
      let recipient = match &d.recipient {
        Some(recipient) => Some(recipient.clone()),
        None => store.route(d.minor)?.map(|route| route.recipient),
      };
      let Some(recipient) = recipient else {
        continue;
      };
      let before = store.attestation_count(&d.out_pubkey)?;
      // An attested deposit is signed again with the confirmations it was attested with (it only has more now).
      let required = d
        .required_confirmations
        .unwrap_or(self.ctx.cfg.deposit_confirmations_large);
      if self.sign(r, &d, &recipient, required)? && store.attestation_count(&d.out_pubkey)? > before {
        log.info(
          "deposit attested again (new epoch or new attempt)",
          json!({ "outPubKey": d.out_pubkey, "epoch": r.chain.epoch }),
        );
      }
    }
    Ok(())
  }
}
