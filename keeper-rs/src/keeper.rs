// SPDX-License-Identifier: GPL-3.0-or-later
//! The loop: one run at a time, tasks in a fixed order, exponential backoff after a failed run, and the status
//! the `/status` and `/health` endpoints report. Port of `keeper/src/keeper.ts`.
#![allow(clippy::arithmetic_side_effects)] // times are u64 milliseconds that cannot overflow in practice; sums are saturating where it matters

use crate::backoff::backoff_delay;
use crate::chain::Chain;
use crate::config::Config;
use crate::context::{Ctx, LastError, LastRun, Shared, Task};
use crate::deployments::Deployments;
use crate::log::Logger;
use crate::rpc::{Hook, Rpc};
use crate::sender::{Sender, SenderOptions};
use crate::tasks::{
  intents::IntentsTask, lend_liquidate::LendLiquidationTask, liquidate::LiquidationTask, oracle::OracleTask,
  orders::OrdersTask,
};
use crate::time::{iso, now_ms, parse_iso};
use crate::tx::Account;
use crate::types::{fail, Res};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

/// Work order inside one run: oracle first (freshness is the most time-critical duty and liquidations depend on it),
/// then liquidations (stablecoin, then lending market), then limit orders, then deposit-swap intents. The two
/// liquidation tasks exist only when their flag is set.
pub fn build_tasks(cfg: &Config) -> Vec<Box<dyn Task>> {
  let mut tasks: Vec<Box<dyn Task>> = Vec::new();
  if cfg.oracle {
    tasks.push(Box::new(OracleTask::new()));
  }
  if cfg.liquidate {
    tasks.push(Box::new(LiquidationTask::new(
      cfg.start_block.clone(),
      cfg.log_chunk.clone(),
    )));
  }
  if cfg.lend_liquidate {
    tasks.push(Box::new(LendLiquidationTask::new(
      cfg.start_block.clone(),
      cfg.log_chunk.clone(),
    )));
  }
  if cfg.orders {
    tasks.push(Box::new(OrdersTask::new(
      cfg.start_block.clone(),
      cfg.log_chunk.clone(),
    )));
  }
  if cfg.intents {
    tasks.push(Box::new(IntentsTask::new(
      cfg.start_block.clone(),
      cfg.log_chunk.clone(),
      cfg.retry_base_ms,
      cfg.retry_max_ms,
    )));
  }
  tasks
}

/// The feature flags as `/status` and the start-up log line print them.
pub fn features_json(cfg: &Config) -> Value {
  json!({
    "orders": cfg.orders,
    "intents": cfg.intents,
    "oracle": cfg.oracle,
    "liquidate": cfg.liquidate,
    "lendLiquidate": cfg.lend_liquidate,
  })
}

/// What `/status` and `/health` read. Cheap to clone; safe to use from the status server's thread.
#[derive(Clone)]
pub struct StatusSource {
  shared: Arc<Shared>,
  features: Value,
}

pub struct Status {
  pub json: Value,
  pub healthy: bool,
}

impl StatusSource {
  pub fn new(shared: Arc<Shared>, features: Value) -> StatusSource {
    StatusSource { shared, features }
  }

  pub fn status(&self) -> Status {
    let now = now_ms();
    self.shared.with(|i| {
      let last_end = i
        .last_run
        .as_ref()
        .and_then(|r| parse_iso(&r.ended_at))
        .unwrap_or(i.started_at_ms);
      let healthy = now.saturating_sub(last_end) < i.next_delay_ms.saturating_mul(3).saturating_add(60_000)
        && i.last_run.as_ref().is_none_or(|r| r.ok);
      let mut m = serde_json::Map::new();
      m.insert("startedAt".into(), json!(iso(i.started_at_ms)));
      m.insert("address".into(), json!(i.address));
      m.insert("healthy".into(), json!(healthy));
      m.insert("running".into(), json!(i.running));
      m.insert("runs".into(), json!(i.runs));
      if let Some(r) = &i.last_run {
        m.insert(
          "lastRun".into(),
          json!({ "startedAt": r.started_at, "endedAt": r.ended_at, "durationMs": r.duration_ms, "ok": r.ok }),
        );
      }
      m.insert("consecutiveErrors".into(), json!(i.consecutive_errors));
      m.insert("nextDelayMs".into(), json!(i.next_delay_ms));
      if let Some(e) = &i.last_error {
        m.insert(
          "lastError".into(),
          json!({ "time": e.time, "task": e.task, "message": e.message }),
        );
      }
      m.insert("features".into(), self.features.clone());
      m.insert("counts".into(), i.stats.to_json());
      m.insert(
        "tasks".into(),
        Value::Object(i.reports.iter().map(|(k, v)| (k.clone(), v.clone())).collect()),
      );
      Status {
        json: Value::Object(m),
        healthy,
      }
    })
  }
}

/// One loop, one run at a time, exponential backoff when a task hits an RPC or other error.
pub struct Keeper {
  ctx: Ctx,
  tasks: Vec<Box<dyn Task>>,
  abort: Arc<AtomicBool>,
  source: StatusSource,
}

impl Keeper {
  pub fn new(ctx: Ctx, tasks: Vec<Box<dyn Task>>) -> Keeper {
    let features = features_json(&ctx.cfg);
    let address = ctx.sender.address().text().to_string();
    let poll = ctx.cfg.poll_interval_ms;
    ctx.shared.with(|i| {
      i.started_at_ms = now_ms();
      i.address = address;
      i.next_delay_ms = poll;
    });
    let source = StatusSource::new(ctx.shared.clone(), features);
    Keeper {
      ctx,
      tasks,
      abort: Arc::new(AtomicBool::new(false)),
      source,
    }
  }

  pub fn status_source(&self) -> StatusSource {
    self.source.clone()
  }

  /// Set it to stop the loop after the current run (including its pending receipt) has finished.
  pub fn abort_flag(&self) -> Arc<AtomicBool> {
    self.abort.clone()
  }

  pub fn ctx(&self) -> &Ctx {
    &self.ctx
  }

  /// Runs every task once; returns true if no task failed.
  pub fn run_once(&mut self) -> bool {
    let started = (self.ctx.now)();
    self.ctx.shared.with(|i| i.running = true);
    let mut ok = true;
    for task in &mut self.tasks {
      if self.abort.load(Ordering::SeqCst) {
        break;
      }
      match task.run(&self.ctx) {
        Ok(report) => self.ctx.shared.with(|i| {
          i.reports.insert(task.name().to_string(), report);
        }),
        Err(e) => {
          ok = false;
          let message = e.0;
          self.ctx.shared.with(|i| {
            i.last_error = Some(LastError {
              time: iso(now_ms()),
              task: task.name().to_string(),
              message: message.clone(),
            });
          });
          self
            .ctx
            .log
            .error("task failed", json!({ "task": task.name(), "message": message }));
        }
      }
    }
    let ended = (self.ctx.now)();
    let cfg = &self.ctx.cfg;
    self.ctx.shared.with(|i| {
      i.running = false;
      i.runs = i.runs.saturating_add(1);
      i.last_run = Some(LastRun {
        started_at: iso(started),
        ended_at: iso(ended),
        duration_ms: ended.saturating_sub(started),
        ok,
      });
      i.consecutive_errors = if ok { 0 } else { i.consecutive_errors.saturating_add(1) };
      i.next_delay_ms = cfg.poll_interval_ms.max(backoff_delay(
        i.consecutive_errors,
        cfg.rpc_backoff_base_ms,
        cfg.rpc_backoff_max_ms,
      ));
    });
    ok
  }

  /// Runs until the abort flag is set.
  pub fn run_loop(&mut self) {
    while !self.abort.load(Ordering::SeqCst) {
      self.run_once();
      let delay = self.ctx.shared.with(|i| i.next_delay_ms);
      self.sleep(delay);
    }
  }

  /// Sleeps `ms`, waking up early when the abort flag is set.
  fn sleep(&self, ms: u64) {
    let end = now_ms().saturating_add(ms);
    while !self.abort.load(Ordering::SeqCst) {
      let left = end.saturating_sub(now_ms());
      if left == 0 {
        break;
      }
      std::thread::sleep(Duration::from_millis(left.min(50)));
    }
  }
}

/// Everything `main` and the test driver need to start a keeper from a configuration: the RPC client, the key, the
/// chain id check (`RPC chain id ... differs from deployments chain id ...`), the sender and the tasks.
pub struct Assembly {
  pub keeper: Keeper,
  pub chain_id: u64,
}

fn js_number(n: f64) -> String {
  if n.fract() == 0.0 && n.abs() < 1e15 {
    format!("{}", n as i64)
  } else {
    format!("{n}")
  }
}

pub fn assemble(
  cfg: Config,
  dep: Deployments,
  log: Logger,
  hook: Option<Hook>,
  observer: Option<crate::sender::Observer>,
) -> Res<Assembly> {
  let account = Account::from_hex(&cfg.keeper_key)?;
  let rpc = Rpc::new(&cfg.rpc_url, hook).or_else(fail)?;
  let chain = Arc::new(Chain::new(rpc));
  let chain_id = chain.chain_id()?;
  if (chain_id as f64 - dep.chain_id).abs() > f64::EPSILON {
    return fail(format!(
      "RPC chain id {chain_id} differs from deployments chain id {}",
      js_number(dep.chain_id)
    ));
  }
  let shared = Arc::new(Shared::default());
  let opts = SenderOptions {
    max_fee_per_gas: cfg.max_fee_per_gas.clone(),
    max_gas_limit: cfg.max_gas_limit.clone(),
    receipt_timeout_ms: cfg.receipt_timeout_ms,
    poll_interval_ms: cfg.poll_interval_ms.min(2_000),
  };
  let mut sender = Sender::new(chain.clone(), account, chain_id, opts, log.clone(), shared.clone());
  if let Some(o) = observer {
    sender.observe(o);
  }
  let tasks = build_tasks(&cfg);
  let ctx = Ctx {
    cfg,
    dep,
    chain,
    sender,
    log,
    shared,
    now: now_ms,
  };
  Ok(Assembly {
    keeper: Keeper::new(ctx, tasks),
    chain_id,
  })
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::config::parse_config;
  use std::collections::HashMap;

  const KEY: &str = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"; // public Anvil test key

  fn cfg(extra: &[(&str, &str)]) -> Config {
    let mut env: HashMap<String, String> = [
      ("RPC_URL", "http://127.0.0.1:8575"),
      ("KEEPER_KEY", KEY),
      ("DEPLOYMENTS_FILE", "d.json"),
    ]
    .iter()
    .map(|(k, v)| (k.to_string(), v.to_string()))
    .collect();
    for (k, v) in extra {
      env.insert(k.to_string(), v.to_string());
    }
    parse_config(&env, &|_| Ok(String::new())).unwrap()
  }

  fn names(c: &Config) -> Vec<&'static str> {
    build_tasks(c).iter().map(|t| t.name()).collect()
  }

  #[test]
  fn the_lending_task_exists_only_with_its_flag_and_the_work_order_is_fixed() {
    let off = cfg(&[]);
    assert!(!off.lend_liquidate);
    assert_eq!(off.lend_liq_min_profit_bps, crate::big::big(0));
    assert_eq!(names(&off), vec!["oracle", "orders", "intents"]);
    let on = cfg(&[
      ("LEND_LIQUIDATE", "1"),
      ("LEND_LIQ_MIN_PROFIT_BPS", "50"),
      ("LIQUIDATE", "1"),
    ]);
    assert!(on.lend_liquidate);
    assert_eq!(on.lend_liq_min_profit_bps, crate::big::big(50));
    assert_eq!(
      names(&on),
      vec!["oracle", "liquidations", "lendLiquidations", "orders", "intents"]
    );
  }

  #[test]
  fn the_features_in_the_status_and_the_start_line() {
    assert_eq!(
      features_json(&cfg(&[("ORACLE", "0")])).to_string(),
      r#"{"orders":true,"intents":true,"oracle":false,"liquidate":false,"lendLiquidate":false}"#
    );
  }

  #[test]
  fn health_and_the_status_layout_before_the_first_run() {
    let shared = Arc::new(Shared::default());
    shared.with(|i| {
      i.started_at_ms = now_ms();
      i.address = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8".into();
      i.next_delay_ms = 5_000;
    });
    let src = StatusSource::new(shared.clone(), features_json(&cfg(&[])));
    let s = src.status();
    assert!(s.healthy);
    let keys: Vec<&String> = s.json.as_object().unwrap().keys().collect();
    assert_eq!(
      keys,
      [
        "startedAt",
        "address",
        "healthy",
        "running",
        "runs",
        "consecutiveErrors",
        "nextDelayMs",
        "features",
        "counts",
        "tasks"
      ]
    );
    let run = |at: u64, ok: bool| LastRun {
      started_at: iso(at),
      ended_at: iso(at),
      duration_ms: 1,
      ok,
    };
    // a failed last run makes it unhealthy; a long silence too
    shared.with(|i| i.last_run = Some(run(now_ms(), false)));
    assert!(!src.status().healthy);
    shared.with(|i| i.last_run = Some(run(0, true)));
    assert!(!src.status().healthy);
    shared.with(|i| i.last_run = Some(run(now_ms(), true)));
    assert!(src.status().healthy);
  }

  #[test]
  fn the_http_answers() {
    let shared = Arc::new(Shared::default());
    shared.with(|i| i.started_at_ms = now_ms());
    let src = StatusSource::new(shared, features_json(&cfg(&[])));
    assert_eq!(crate::status::answer(true, "/health?x=1", &src).0, 200);
    assert_eq!(crate::status::answer(true, "/status", &src).0, 200);
    assert_eq!(
      crate::status::answer(true, "/nope", &src),
      (404, json!({ "error": "not found" }))
    );
    assert_eq!(
      crate::status::answer(false, "/status", &src),
      (405, json!({ "error": "method not allowed" }))
    );
  }
}
