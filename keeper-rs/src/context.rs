// SPDX-License-Identifier: GPL-3.0-or-later
//! What the tasks share: configuration, deployments, the chain, the sender, the log and the counters.

use crate::chain::Chain;
use crate::config::Config;
use crate::deployments::Deployments;
use crate::log::Logger;
use crate::sender::Sender;
use crate::types::Res;
use indexmap::IndexMap;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex, MutexGuard};

/// The counters of `/status`, in the order the TypeScript keeper prints them (`txSent` last).
#[derive(Debug, Clone, Default)]
pub struct Stats {
  pub orders_executed: u64,
  pub orders_lost_race: u64,
  pub intents_executed: u64,
  pub intents_retried: u64,
  pub intents_noticed: u64,
  pub intents_expired: u64,
  pub oracle_syncs: u64,
  pub oracle_updates: u64,
  pub liquidations: u64,
  pub lend_liquidations: u64,
  pub tx_reverted: u64,
  pub skipped: u64,
  pub tx_sent: u64,
}

impl Stats {
  pub fn to_json(&self) -> Value {
    json!({
      "ordersExecuted": self.orders_executed,
      "ordersLostRace": self.orders_lost_race,
      "intentsExecuted": self.intents_executed,
      "intentsRetried": self.intents_retried,
      "intentsNoticed": self.intents_noticed,
      "intentsExpired": self.intents_expired,
      "oracleSyncs": self.oracle_syncs,
      "oracleUpdates": self.oracle_updates,
      "liquidations": self.liquidations,
      "lendLiquidations": self.lend_liquidations,
      "txReverted": self.tx_reverted,
      "skipped": self.skipped,
      "txSent": self.tx_sent,
    })
  }
}

/// Adds one to a counter.
pub fn inc(n: &mut u64) {
  *n = n.saturating_add(1);
}

#[derive(Debug, Clone)]
pub struct LastRun {
  pub started_at: String,
  pub ended_at: String,
  pub duration_ms: u64,
  pub ok: bool,
}

#[derive(Debug, Clone)]
pub struct LastError {
  pub time: String,
  pub task: String,
  pub message: String,
}

/// The state that `/status` reports, written by the loop and read by the status server.
#[derive(Debug, Default)]
pub struct Inner {
  pub started_at_ms: u64,
  pub address: String,
  pub running: bool,
  pub runs: u64,
  pub consecutive_errors: u64,
  pub next_delay_ms: u64,
  pub last_run: Option<LastRun>,
  pub last_error: Option<LastError>,
  pub reports: IndexMap<String, Value>,
  pub stats: Stats,
}

#[derive(Default)]
pub struct Shared {
  inner: Mutex<Inner>,
}

impl Shared {
  fn lock(&self) -> MutexGuard<'_, Inner> {
    // a poisoned lock only means another thread panicked while holding it: the data is still usable
    self.inner.lock().unwrap_or_else(|e| e.into_inner())
  }

  pub fn with<T>(&self, f: impl FnOnce(&mut Inner) -> T) -> T {
    f(&mut self.lock())
  }

  /// Changes the counters.
  pub fn stat(&self, f: impl FnOnce(&mut Stats)) {
    f(&mut self.lock().stats);
  }
}

pub struct Ctx {
  pub cfg: Config,
  pub dep: Deployments,
  pub chain: Arc<Chain>,
  pub sender: Sender,
  pub log: Logger,
  pub shared: Arc<Shared>,
  /// Wall clock in ms.
  pub now: fn() -> u64,
}

impl Ctx {
  pub fn stat(&self, f: impl FnOnce(&mut Stats)) {
    self.shared.stat(f);
  }
}

pub trait Task {
  fn name(&self) -> &'static str;
  /// Does one run of the duty. The value is what the task reports in `/status` (`tracked`, `oracles`, `note`).
  fn run(&mut self, ctx: &Ctx) -> Res<Value>;
}
