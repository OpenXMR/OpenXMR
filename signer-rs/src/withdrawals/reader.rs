// SPDX-License-Identifier: GPL-3.0-or-later
//! Withdrawal reader (port of `signer/src/withdrawals/reader.ts`; SG-14, SG-15): takes
//! `WithdrawalRequested` events once they are EVM_CONFIRMATIONS deep, decides pay or refund for each (a
//! decision that never changes), follows their on-chain status, and signs `Refund` for requests that
//! cannot be paid.
//!
//! Bridge v2: `Refund` and `WithdrawalsPaid` are signed over the hash of the request (requester, amount,
//! address, timestamp of its block). The hash is computed here from what this signer read and must equal
//! the hash the bridge stores; a request that differs is neither paid nor refunded.
//!
//! Refund and payout exclude each other for good: the store marks an id as "refund" before the first
//! `Refund` signature and as "payout" before the first payout set, and refuses the other kind afterwards.
//!
//! Restart safety: new requests and the block cursor are written in one transaction, and the request id
//! is the primary key, so a block range read twice adds nothing.

use crate::context::{running, Ctx, Running};
use crate::error::{Error, Result};
use crate::evm::eip712::{request_hash, WithdrawalRequest};
use crate::evm::{BridgeMessage, WithdrawalStatus};
use crate::store::{self, ChainStatus, LockKind, NewWithdrawal, WithdrawalRow};
use crate::util::big_num;
use crate::withdrawals::plan::{decide_withdrawal, Decision};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;

const CURSOR: &str = "withdrawal_cursor";

/// The request hash of a withdrawal as this signer recorded it.
pub fn request_hash_of(w: &WithdrawalRow) -> String {
  request_hash(&WithdrawalRequest {
    requester: w.requester.clone(),
    amount: w.amount,
    xmr_address: w.xmr_address.clone(),
    requested_at: w.requested_at,
  })
}

pub struct WithdrawalReader {
  ctx: Arc<Ctx>,
}

impl WithdrawalReader {
  pub fn new(ctx: Arc<Ctx>) -> WithdrawalReader {
    WithdrawalReader { ctx }
  }

  pub fn sync(&self) -> Result<()> {
    let Some(r) = running(&self.ctx) else { return Ok(()) };
    self.read_new(&r)?;
    self.follow_status(&r)?;
    self.sign_refunds(&r)
  }

  fn read_new(&self, r: &Running) -> Result<()> {
    let (store, cfg, log) = (&self.ctx.store, &self.ctx.cfg, &self.ctx.log);
    // Block numbers are bigints in the TypeScript signer and may go below zero here.
    let confirmed = i128::from(r.chain.block).saturating_sub(i128::from(cfg.evm_confirmations));
    let cursor = match store.get_meta(CURSOR)? {
      Some(text) => text
        .parse::<i128>()
        .map_err(|_| Error::other(format!("Cannot convert {text} to a BigInt")))?,
      None => i128::from(cfg.bridge_deploy_block).saturating_sub(1),
    };
    if confirmed <= cursor {
      return Ok(());
    }
    let out_of_range = || Error::fail_closed("withdrawal reader: block number out of range");
    let from_block = u64::try_from(cursor.saturating_add(1)).map_err(|_| out_of_range())?;
    let to_block = u64::try_from(confirmed).map_err(|_| out_of_range())?;
    let events = r.evm.withdrawal_requests(from_block, to_block)?;
    // The timestamp of the request is not in the event: it is read from the bridge at the same depth.
    let mut requested_at: HashMap<crate::u256::U256, u64> = HashMap::new();
    for e in &events {
      let chain = r.evm.withdrawal(&e.id, Some(to_block))?;
      if chain.requester.to_lowercase() != e.requester.to_lowercase()
        || chain.amount != e.amount
        || chain.xmr_address != e.xmr_address
      {
        return Err(Error::fail_closed(format!(
          "withdrawal {}: the bridge holds other data than its event",
          e.id
        )));
      }
      requested_at.insert(e.id, chain.requested_at);
    }
    store.tx(|| {
      for e in &events {
        let d = decide_withdrawal(&e.xmr_address, cfg.network, &r.keys, &e.amount, cfg.max_fee_per_payout)?;
        let (decision, reason) = match &d {
          Decision::Pay => (store::Decision::Pay, None),
          Decision::Refund { reason } => (store::Decision::Refund, Some(reason.clone())),
        };
        let added = store.insert_withdrawal(&NewWithdrawal {
          id: e.id,
          requester: e.requester.clone(),
          amount: e.amount,
          xmr_address: e.xmr_address.clone(),
          block_number: e.block_number,
          requested_at: requested_at.get(&e.id).copied().unwrap_or(0),
          decision,
          reason: reason.clone(),
        })?;
        if added {
          let mut fields = json!({ "id": big_num(&e.id), "amount": big_num(&e.amount), "decision": decision.as_str() });
          if let (Some(reason), Some(map)) = (reason, fields.as_object_mut()) {
            map.insert("reason".to_string(), Value::from(reason));
          }
          log.info("withdrawal request read", fields);
        }
      }
      store.set_meta(CURSOR, &confirmed.to_string())
    })
  }

  fn follow_status(&self, r: &Running) -> Result<()> {
    let (store, log) = (&self.ctx.store, &self.ctx.log);
    let mut list = store.pending_withdrawals(store::Decision::Pay)?;
    list.extend(store.pending_withdrawals(store::Decision::Refund)?);
    for w in &list {
      let chain = r.evm.withdrawal(&w.id, None)?;
      let status = match chain.status {
        WithdrawalStatus::Paid => ChainStatus::Paid,
        WithdrawalStatus::Refunded => ChainStatus::Refunded,
        _ => continue,
      };
      // `xmrTxid.slice(2)`: the id without its `0x`.
      let txid = if status == ChainStatus::Paid {
        Some(chain.xmr_txid.get(2..).unwrap_or(""))
      } else {
        None
      };
      store.set_withdrawal_status(&w.id, status, txid)?;
      log.info(
        &format!("withdrawal {}", status.as_str()),
        json!({ "id": big_num(&w.id) }),
      );
    }
    Ok(())
  }

  /// The request as the chain has it right now. An error unless it is Pending and identical to what was
  /// read from the event, including the request hash the bridge stores. Returns that hash.
  pub fn pending_on_chain(&self, r: &Running, w: &WithdrawalRow) -> Result<String> {
    let chain = r.evm.withdrawal(&w.id, None)?;
    if chain.status != WithdrawalStatus::Pending {
      return Err(Error::fail_closed(format!(
        "withdrawal {} is {} on chain",
        w.id,
        chain.status.as_str()
      )));
    }
    let hash = request_hash_of(w);
    if chain.requester.to_lowercase() != w.requester.to_lowercase()
      || chain.amount != w.amount
      || chain.xmr_address != w.xmr_address
      || chain.requested_at != w.requested_at
      || chain.request_hash.to_lowercase() != hash
    {
      return Err(Error::fail_closed(format!(
        "withdrawal {}: chain data differs from the recorded event",
        w.id
      )));
    }
    Ok(hash)
  }

  fn sign_refunds(&self, r: &Running) -> Result<()> {
    let (store, log) = (&self.ctx.store, &self.ctx.log);
    for w in store.pending_withdrawals(store::Decision::Refund)? {
      if store.refund_sig(&w.id, r.chain.epoch)?.is_some() {
        continue;
      }
      let signed: Result<()> = (|| {
        let hash = self.pending_on_chain(r, &w)?;
        // A request is either refunded or paid, never both: the mark is durable and comes before the signature.
        if store.bound_set(&w.id)?.is_some() {
          return Err(Error::fail_closed(format!(
            "withdrawal {} is bound to a payout set",
            w.id
          )));
        }
        store.lock_withdrawal(&w.id, LockKind::Refund)?;
        let signature = r.evm.sign(&BridgeMessage::Refund {
          id: w.id,
          request_hash: hash,
          epoch: r.chain.epoch,
        })?;
        store.put_refund_sig(&w.id, r.chain.epoch, &signature)?;
        log.info("refund signed", json!({ "id": big_num(&w.id), "reason": w.reason }));
        Ok(())
      })();
      if let Err(e) = signed {
        log.error(
          "refund not signed",
          json!({ "id": big_num(&w.id), "err": e.to_log_value() }),
        );
      }
    }
    Ok(())
  }
}
