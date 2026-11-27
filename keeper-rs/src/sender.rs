// SPDX-License-Identifier: GPL-3.0-or-later
//! The only place that sends transactions (port of `Sender` in `keeper/src/chain.ts`). One key, one transaction at
//! a time: every call waits for its receipt before the next starts, so nonces never collide.
#![allow(clippy::arithmetic_side_effects)] // `Big` cannot overflow; only the u64 nonce is counted by the node

use crate::address::Address;
use crate::big::{big, div, min};
use crate::chain::{Call, Chain, ErrorInfo};
use crate::context::Shared;
use crate::log::Logger;
use crate::time::now_ms;
use crate::tx::{Account, Tx1559};
use crate::types::{fail, Big, Res};
use serde_json::json;
use std::sync::Arc;
use std::time::Duration;

#[derive(Debug, Clone)]
pub struct GasQuote {
  pub gas: Big,
  pub max_fee_per_gas: Big,
}

#[derive(Debug, Clone)]
pub enum Outcome {
  Success {
    hash: String,
    gas_used: Big,
    effective_gas_price: Big,
  },
  Reverted {
    hash: String,
  },
  SimulationFailed {
    error: ErrorInfo,
  },
  Skipped {
    reason: String,
  },
}

impl Outcome {
  /// The `status` string of the TypeScript keeper.
  pub fn status(&self) -> &'static str {
    match self {
      Outcome::Success { .. } => "success",
      Outcome::Reverted { .. } => "reverted",
      Outcome::SimulationFailed { .. } => "simulation-failed",
      Outcome::Skipped { .. } => "skipped",
    }
  }
}

pub struct SenderOptions {
  pub max_fee_per_gas: Big,
  pub max_gas_limit: Big,
  pub receipt_timeout_ms: u64,
  pub poll_interval_ms: u64,
}

/// Called with the function name of every call the keeper tries to send (tests only).
pub type Observer = Box<dyn Fn(&str) + Send + Sync>;

pub struct Sender {
  chain: Arc<Chain>,
  account: Account,
  opts: SenderOptions,
  log: Logger,
  shared: Arc<Shared>,
  chain_id: u64,
  /// Called with the function name of every call the keeper tries to send (tests only).
  observer: Option<Observer>,
}

impl Sender {
  pub fn new(
    chain: Arc<Chain>,
    account: Account,
    chain_id: u64,
    opts: SenderOptions,
    log: Logger,
    shared: Arc<Shared>,
  ) -> Sender {
    Sender {
      chain,
      account,
      opts,
      log,
      shared,
      chain_id,
      observer: None,
    }
  }

  pub fn observe(&mut self, f: impl Fn(&str) + Send + Sync + 'static) {
    self.observer = Some(Box::new(f));
  }

  pub fn address(&self) -> &Address {
    self.account.address()
  }

  /// Simulates, checks gas and fees, optionally asks `accept`, sends and waits for the receipt. An `Err` is an
  /// exception of the TypeScript keeper (RPC failure, send failure, receipt timeout): the task fails.
  pub fn submit(&self, call: &Call, accept: Option<&dyn Fn(&GasQuote) -> bool>) -> Res<Outcome> {
    if let Some(o) = &self.observer {
      o(call.name);
    }
    let from = self.account.address();
    // 1. simulate first
    if let Err(e) = self.chain.eth_call(Some(from), call) {
      return Ok(Outcome::SimulationFailed {
        error: e.describe(call),
      });
    }
    // 2. gas and fee limits
    let gas = match self.chain.estimate_gas(from, call) {
      Ok(g) => g,
      Err(e) => {
        return Ok(Outcome::SimulationFailed {
          error: e.describe(call),
        })
      }
    };
    let gas = div(&(gas * big(12)), &big(10))?;
    if gas > self.opts.max_gas_limit {
      return Ok(Outcome::Skipped {
        reason: format!("gas estimate {gas} above MAX_GAS_LIMIT"),
      });
    }
    let block = self.chain.latest_block()?;
    let priority = self.chain.max_priority_fee().unwrap_or_default();
    let base = match block.base_fee_per_gas {
      Some(b) => b,
      None => self.chain.gas_price()?,
    };
    let total = &base + &priority;
    if total > self.opts.max_fee_per_gas {
      return Ok(Outcome::Skipped {
        reason: format!("fee {total} above MAX_FEE_PER_GAS"),
      });
    }
    // two blocks of base-fee growth as headroom, never above the configured cap
    let headroom = big(2) * &base + &priority;
    let max_fee_per_gas = if headroom < self.opts.max_fee_per_gas {
      headroom
    } else {
      self.opts.max_fee_per_gas.clone()
    };
    let quote = GasQuote {
      gas: gas.clone(),
      max_fee_per_gas: max_fee_per_gas.clone(),
    };
    if let Some(accept) = accept {
      if !accept(&quote) {
        return Ok(Outcome::Skipped {
          reason: "not profitable".to_string(),
        });
      }
    }
    // 3. send and wait for the receipt
    let tx = Tx1559 {
      chain_id: self.chain_id,
      nonce: self.chain.pending_nonce(from)?,
      max_priority_fee_per_gas: min(priority, max_fee_per_gas.clone()),
      max_fee_per_gas,
      gas,
      to: call.to.clone(),
      data: call.data()?,
    };
    let (raw, _) = self.account.sign(&tx)?;
    let hash = self.chain.send_raw(&raw)?;
    self
      .shared
      .with(|i| i.stats.tx_sent = i.stats.tx_sent.saturating_add(1));
    self.log.info(
      "tx sent",
      json!({ "hash": hash, "to": call.to.text(), "fn": call.name }),
    );
    let receipt = self.wait_for_receipt(&hash)?;
    if !receipt.success {
      return Ok(Outcome::Reverted { hash });
    }
    Ok(Outcome::Success {
      hash,
      gas_used: receipt.gas_used,
      effective_gas_price: receipt.effective_gas_price,
    })
  }

  fn wait_for_receipt(&self, hash: &str) -> Res<crate::chain::Receipt> {
    let started = now_ms();
    let interval = Duration::from_millis(self.opts.poll_interval_ms.clamp(10, 2_000));
    loop {
      // a lookup that fails is tried again until the timeout, like viem's `getTransactionReceipt(...).catch`
      if let Ok(Some(r)) = self.chain.receipt(hash) {
        return Ok(r);
      }
      if now_ms().saturating_sub(started) >= self.opts.receipt_timeout_ms {
        return fail(format!(
          "Timed out while waiting for transaction with hash \"{hash}\" to be confirmed."
        ));
      }
      std::thread::sleep(interval);
    }
  }
}
