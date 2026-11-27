// SPDX-License-Identifier: GPL-3.0-or-later
//! Queue watcher (SPEC 5.2, SG-13), a port of `signer/src/audit/queueWatcher.ts`.
//!
//! Every `MintQueued` event is compared with this signer's own store. A queued mint for a deposit this
//! signer has not seen and accepted with the same output key, route, amount and transaction id is
//! vetoed: `cancelQueuedMint`, then `pause()`, logged at error level. This is what makes the delay queue
//! a defence against stolen signer keys.
//!
//! A veto raises the deposit's attempt number (bridge v2): signatures over the old number are dead, and
//! the signers that still hold the deposit as valid sign again for the new one. It is cast only when the
//! deposit is definitely not acceptable here:
//! - the store has the output with different data, or has rejected it; or
//! - the store does not have it, and the wallet is fully synchronised, the route is covered by the
//!   wallet's subaddress table, and either the signer's node does not know the transaction or a rescan
//!   of that transaction did not produce the output.
//!
//! A deposit that is known but still gathering confirmations is neither vetoed nor approved.

use crate::context::{running, Ctx, Running};
use crate::deposits::rules::LOCAL_ONLY_REASONS;
use crate::error::{Error, Result};
use crate::evm::eip712::to_bytes32;
use crate::evm::DepositChainState;
use crate::store::{DepositState, NewQueuedMint, QueuedMintPatch, QueuedMintRow, QueuedMintState, Store};
use crate::u256::U256;
use crate::util::big_num;
use crate::vault::backend::{exclusive, get_tx};
use serde_json::json;
use std::sync::Arc;

const CURSOR: &str = "queue_cursor";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum QueueVerdict {
  Approve,
  /// Neither approved nor vetoed yet, with the reason.
  Wait(String),
  Veto(String),
}

/// A meta value as JavaScript `Number(store.getMeta(key) ?? fallback)` read it: an empty text is 0, a
/// text that is not a number is NaN (every comparison with it is false).
pub(crate) fn meta_number(store: &Store, key: &str, fallback: &str) -> Result<f64> {
  let text = store.get_meta(key)?.unwrap_or_else(|| fallback.to_string());
  let text = text.trim();
  if text.is_empty() {
    return Ok(0.0);
  }
  let plain = text
    .bytes()
    .all(|b| b.is_ascii_digit() || matches!(b, b'.' | b'-' | b'+' | b'e' | b'E'));
  Ok(if plain {
    text.parse::<f64>().unwrap_or(f64::NAN)
  } else {
    f64::NAN
  })
}

/// An index or height as a double, for a comparison with `meta_number`.
#[allow(clippy::cast_precision_loss)]
pub(crate) fn as_f64(v: i64) -> f64 {
  v as f64
}

/// `text.slice(2)`: the text without its first two characters (the `0x` of an event field).
fn slice2(text: &str) -> String {
  text.get(2..).unwrap_or("").to_string()
}

pub struct QueueWatcher {
  ctx: Arc<Ctx>,
  /// Runs a deposit scan now (after a rescan).
  scan_deposits: Arc<dyn Fn() -> Result<()> + Send + Sync>,
}

impl QueueWatcher {
  pub fn new(ctx: Arc<Ctx>, scan: Arc<dyn Fn() -> Result<()> + Send + Sync>) -> QueueWatcher {
    QueueWatcher {
      ctx,
      scan_deposits: scan,
    }
  }

  pub fn run(&self) -> Result<()> {
    let ctx = &self.ctx;
    let Some(r) = running(ctx) else {
      return Ok(());
    };
    let store = &ctx.store;
    let cursor: i128 = match store.get_meta(CURSOR)? {
      Some(text) => text
        .parse::<i128>()
        .map_err(|_| Error::other(format!("Cannot convert {text} to a BigInt")))?,
      None => i128::from(ctx.cfg.bridge_deploy_block).saturating_sub(1),
    };
    if i128::from(r.chain.block) > cursor {
      // Read at the chain head: a veto has to land before the delay runs out.
      let from =
        u64::try_from(cursor.saturating_add(1)).map_err(|_| Error::fail_closed("queue cursor is out of range"))?;
      let events = r.evm.mint_queued_events(from, r.chain.block)?;
      store.tx(|| {
        for e in &events {
          store.insert_queued_mint(&NewQueuedMint {
            out_pubkey: slice2(&e.out_pub_key),
            route: e.route_index,
            amount: e.amount,
            txid: slice2(&e.txid),
            executable_at: i64::try_from(e.executable_at)
              .map_err(|_| Error::fail_closed("executableAt of a queued mint is out of range"))?,
          })?;
        }
        store.set_meta(CURSOR, &r.chain.block.to_string())
      })?;
    }
    for q in store.queued_mints(&[QueuedMintState::Open, QueuedMintState::Approved])? {
      if let Err(e) = self.check(&r, &q) {
        ctx.log.error(
          "queued mint could not be checked",
          json!({ "outPubKey": q.out_pubkey, "err": e.to_string() }),
        );
      }
    }
    Ok(())
  }

  fn check(&self, r: &Running, q: &QueuedMintRow) -> Result<()> {
    let store = &self.ctx.store;
    let log = &self.ctx.log;
    let key = to_bytes32(&q.out_pubkey)?;
    let state = r.evm.deposit_state(&key)?;
    if state != DepositChainState::Queued {
      let closed = if state == DepositChainState::Minted {
        QueuedMintState::Executed
      } else {
        QueuedMintState::Cancelled
      };
      store.update_queued_mint(
        &q.out_pubkey,
        &QueuedMintPatch {
          state: Some(closed),
          ..QueuedMintPatch::default()
        },
      )?;
      return Ok(());
    }
    let why = match self.judge(r, q)? {
      QueueVerdict::Approve => {
        if q.state != QueuedMintState::Approved {
          store.update_queued_mint(
            &q.out_pubkey,
            &QueuedMintPatch {
              state: Some(QueuedMintState::Approved),
              rescan_tried: None,
              note: Some(None),
            },
          )?;
        }
        return Ok(());
      }
      QueueVerdict::Wait(why) => {
        if q.note.as_deref() != Some(why.as_str()) {
          store.update_queued_mint(
            &q.out_pubkey,
            &QueuedMintPatch {
              state: Some(QueuedMintState::Open),
              rescan_tried: None,
              note: Some(Some(why.clone())),
            },
          )?;
          log.warn(
            "queued mint is neither approved nor vetoed yet",
            json!({ "outPubKey": q.out_pubkey, "why": why }),
          );
        }
        return Ok(());
      }
      QueueVerdict::Veto(why) => why,
    };
    log.error(
      "VETO: queued mint does not match a deposit accepted by this signer; cancelling and pausing",
      json!({ "outPubKey": q.out_pubkey, "route": q.route, "amount": big_num(&q.amount), "txid": q.txid, "why": why }),
    );
    match r.evm.cancel_queued_mint(&key) {
      Ok(cancel_tx) => log.error(
        "queued mint cancelled",
        json!({ "outPubKey": q.out_pubkey, "tx": cancel_tx }),
      ),
      // Another signer may have cancelled it in the same moment. The pause follows in every case.
      Err(Error::EvmRevert { error_name, .. }) => {
        log.error(
          "cancelQueuedMint was refused by the bridge",
          json!({ "outPubKey": q.out_pubkey, "error": error_name }),
        );
      }
      Err(e) => return Err(e),
    }
    store.update_queued_mint(
      &q.out_pubkey,
      &QueuedMintPatch {
        state: Some(QueuedMintState::Vetoed),
        rescan_tried: None,
        note: Some(Some(why.clone())),
      },
    )?;
    pause_bridge(&self.ctx, r, &format!("veto of queued mint {}: {why}", q.out_pubkey))
  }

  /// What this signer's own store says about the queued mint; `None` when the store does not have the output.
  fn matches(&self, q: &QueuedMintRow) -> Result<Option<QueueVerdict>> {
    let Some(d) = self.ctx.store.live_deposit(&q.out_pubkey)? else {
      return Ok(None);
    };
    let same = d.major == 0 && d.minor == q.route && U256::from_u64(d.amount) == q.amount && d.txid == q.txid;
    if !same {
      return Ok(Some(QueueVerdict::Veto(
        "this signer recorded the output with a different route, amount or transaction".to_string(),
      )));
    }
    if d.state == DepositState::Rejected {
      // "Predates route" and "route not registered" only say when this signer looked; they are no evidence against the deposit.
      let reason = d.reason.as_deref();
      if LOCAL_ONLY_REASONS.contains(&reason.unwrap_or("")) {
        return Ok(Some(QueueVerdict::Wait(format!(
          "not accepted here ({}); no veto on that ground",
          reason.unwrap_or("null")
        ))));
      }
      return Ok(Some(QueueVerdict::Veto(format!(
        "this signer rejected the deposit: {}",
        reason.unwrap_or("no reason recorded")
      ))));
    }
    if d.state == DepositState::Confirming {
      return Ok(Some(QueueVerdict::Wait(
        "known here but not yet accepted (confirmations)".to_string(),
      )));
    }
    Ok(Some(QueueVerdict::Approve))
  }

  /// Decides from this signer's own store and wallet. Public for unit tests.
  pub fn judge(&self, _r: &Running, q: &QueuedMintRow) -> Result<QueueVerdict> {
    let ctx = &self.ctx;
    let store = &ctx.store;
    let vault = &*ctx.vault;
    if let Some(known) = self.matches(q)? {
      return Ok(known);
    }

    // Not in the store. Rule out every way this signer could simply have missed a real deposit.
    let heights = exclusive(vault, || vault.get_height())?;
    if !heights.synced {
      return Ok(QueueVerdict::Wait(
        "wallet is not synchronised with the node".to_string(),
      ));
    }
    let covered = meta_number(store, "covered_index", "0")?;
    if as_f64(q.route) > covered {
      return Ok(QueueVerdict::Wait("route is not covered by the wallet yet".to_string()));
    }
    let Some(tx) = get_tx(vault, &q.txid)? else {
      return Ok(QueueVerdict::Veto(
        "the transaction does not exist on this signer's node".to_string(),
      ));
    };
    if tx.in_pool {
      return Ok(QueueVerdict::Veto(
        "the transaction is not confirmed on this signer's node".to_string(),
      ));
    }
    if !q.rescan_tried {
      // The route may have been covered only after the wallet scanned that block: look at the transaction again.
      store.update_queued_mint(
        &q.out_pubkey,
        &QueuedMintPatch {
          state: None,
          rescan_tried: Some(true),
          note: None,
        },
      )?;
      exclusive(vault, || vault.rescan_tx(&q.txid))?;
      (self.scan_deposits)()?;
      return Ok(
        self
          .matches(q)?
          .unwrap_or_else(|| QueueVerdict::Wait("rescanned the transaction; deciding on the next pass".to_string())),
      );
    }
    (self.scan_deposits)()?;
    Ok(self.matches(q)?.unwrap_or_else(|| {
      QueueVerdict::Veto("the transaction exists but holds no such output for the vault".to_string())
    }))
  }
}

/// `pause()` by this signer alone. Safe to call when already paused. Never fails: what goes wrong is
/// logged. It reads the bridge itself and leaves `ctx.chain` as it is (the bridge-state task brings the
/// pause into the context).
pub fn pause_bridge(ctx: &Ctx, r: &Running, reason: &str) -> Result<()> {
  let why = reason;
  let attempt = || -> Result<()> {
    let state = r.evm.state()?;
    if state.paused {
      ctx.log.error("bridge is already paused", json!({ "why": why }));
      return Ok(());
    }
    let tx = r.evm.pause()?;
    ctx
      .log
      .error("BRIDGE PAUSED by this signer", json!({ "why": why, "tx": tx }));
    Ok(())
  };
  if let Err(e) = attempt() {
    match &e {
      Error::EvmRevert { error_name, .. } if error_name == "AlreadyPaused" => {
        ctx.log.error(
          "bridge was paused by another signer at the same time",
          json!({ "why": why }),
        );
      }
      _ => ctx.log.error(
        "pause() FAILED: the bridge is NOT paused by this signer",
        json!({ "why": why, "err": e.to_string() }),
      ),
    }
  }
  Ok(())
}
