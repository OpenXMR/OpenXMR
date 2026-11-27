// SPDX-License-Identifier: GPL-3.0-or-later
//! Deposit-swap intents (KP-02). Port of `keeper/src/tasks/intents.ts`.
//!
//! Who may call `execute` (DepositSwapper, review findings M-1 and L-1):
//! - after `validUntil` nobody but the beneficiary (with a fresh minimum): the keeper drops the route;
//! - before that the beneficiary and the keeper named in the intent at once; anybody else only once the mint was
//!   announced with `notice(route)` and the head start of the contract has passed since.
//!
//! A keeper that is not the named one therefore announces the mint, waits (chain time) and executes afterwards.

use super::{address_topic, bs, topic0};
use crate::abi::Token;
use crate::address::Address;
use crate::backoff::RetrySchedule;
use crate::chain::Call;
use crate::context::{inc, Ctx, Task};
use crate::errors_gen::DEPOSIT_SWAPPER;
use crate::logscan::{latest_block, LogCursor};
use crate::sender::Outcome;
use crate::sigs;
use crate::types::{Big, Res};
use indexmap::{IndexMap, IndexSet};
use serde_json::{json, Value};
use std::collections::HashSet;

const MINTED: &str = sigs::EV_MINTED;

fn swapper_call(to: &Address, name: &'static str, signature: &'static str, args: Vec<Token>) -> Call {
  Call::new(to, name, signature, args).with_errors(DEPOSIT_SWAPPER)
}

/// The return data of `intents(route)`, a struct of six words (beneficiary, unwrapEth, tokenOut, minOutPerXmr,
/// keeper, validUntil): the keeper named in the intent and the time until which it is valid.
pub fn decode_intent(data: &[u8]) -> Res<(Address, Big)> {
  let w = crate::chain::words(data);
  Ok((w.address(4)?, w.uint(5)?))
}

pub struct IntentsTask {
  cursor: LogCursor,
  routes: IndexSet<u32>,
  retry: RetrySchedule,
  /// Chain time (seconds) before which `execute` by this keeper cannot pass; cleared by a new mint.
  wait_until: IndexMap<u32, Big>,
  /// Routes whose expiry was already logged and counted.
  expired_logged: HashSet<u32>,
}

impl IntentsTask {
  pub fn new(start_block: Big, chunk: Big, retry_base_ms: u64, retry_max_ms: u64) -> IntentsTask {
    IntentsTask {
      cursor: LogCursor::new(start_block, chunk),
      routes: IndexSet::new(),
      retry: RetrySchedule::new(retry_base_ms, retry_max_ms),
      wait_until: IndexMap::new(),
      expired_logged: HashSet::new(),
    }
  }

  fn drop_route(&mut self, route: u32) {
    self.routes.shift_remove(&route);
    self.wait_until.shift_remove(&route);
    self.retry.clear(&route.to_string());
  }

  /// A `uint256` view function of the swapper with the route as its only argument.
  fn read_uint(ctx: &Ctx, name: &'static str, signature: &'static str, route: u32) -> Res<Big> {
    let call = swapper_call(
      ctx.dep.deposit_swapper()?,
      name,
      signature,
      vec![Token::uint(u64::from(route))],
    );
    crate::chain::words(&ctx.chain.read(&call)?).uint(0)
  }

  /// After `validUntil` only the beneficiary can swap (with a fresh minimum) or withdraw: nothing for a keeper.
  fn expire(&mut self, ctx: &Ctx, route: u32, pending: &Big, valid_until: &Big) {
    self.drop_route(route);
    if !self.expired_logged.insert(route) {
      return;
    }
    ctx.stat(|s| inc(&mut s.intents_expired));
    ctx.log.info(
      "intent expired, left to its beneficiary",
      json!({ "route": route, "pending": bs(pending), "validUntil": bs(valid_until) }),
    );
  }

  /// Remembers from which chain time anybody may execute; 0 means "not announced yet": look again next run.
  fn schedule_after_head_start(&mut self, ctx: &Ctx, route: u32) -> Res<()> {
    let public_from = IntentsTask::read_uint(ctx, "publicExecutionTime", sigs::DS_PUBLIC_EXECUTION_TIME, route)?;
    if public_from > Big::from(0) {
      self.wait_until.insert(route, public_from);
    } else {
      self.wait_until.shift_remove(&route);
    }
    Ok(())
  }
}

impl Task for IntentsTask {
  fn name(&self) -> &'static str {
    "intents"
  }

  fn run(&mut self, ctx: &Ctx) -> Res<Value> {
    let dep = &ctx.dep;
    let swapper = dep.deposit_swapper()?;
    let bridge = dep.bridge()?;
    let (head_number, head_time) = latest_block(&ctx.chain)?;
    // Every mint to a route owned by the DepositSwapper (instant mints and executed queued mints).
    let routes = &mut self.routes;
    let wait_until = &mut self.wait_until;
    self.cursor.scan(&head_number, &mut |from, to| {
      let topics = vec![topic0(MINTED), Value::Null, Value::Null, address_topic(swapper)];
      for l in ctx.chain.logs(bridge, topics, from, to)? {
        let Some(t) = l.topics.get(2) else { continue };
        let route = u32::try_from(super::topic_uint(t))
          .map_err(|_| crate::types::Error("a route index is not a uint32".into()))?;
        routes.insert(route);
        wait_until.shift_remove(&route); // a new mint needs a new notice: look again
      }
      Ok(())
    })?;

    let me = ctx.sender.address().clone();
    let ids: Vec<u32> = self.routes.iter().copied().collect();
    for route in ids {
      let key = route.to_string();
      let pending = IntentsTask::read_uint(ctx, "pending", sigs::DS_PENDING, route)?;
      if pending == Big::from(0) {
        self.drop_route(route);
        continue;
      }
      if let Some(until) = self.wait_until.get(&route) {
        if head_time < *until {
          continue; // head start still running: nothing to try
        }
      }

      let intent = ctx.chain.read(&swapper_call(
        swapper,
        "intents",
        sigs::DS_INTENTS,
        vec![Token::uint(u64::from(route))],
      ))?;
      let (intent_keeper, valid_until) = decode_intent(&intent)?;
      if head_time > valid_until {
        self.expire(ctx, route, &pending, &valid_until);
        continue;
      }
      let named = intent_keeper == me;
      let can_execute = if named {
        true
      } else {
        let call = swapper_call(
          swapper,
          "canExecute",
          sigs::DS_CAN_EXECUTE,
          vec![Token::uint(u64::from(route)), Token::Addr(me.clone())],
        );
        crate::chain::words(&ctx.chain.read(&call)?).boolean(0)?
      };
      if !named && !can_execute {
        let minted_call = Call::new(
          bridge,
          "mintedByRoute",
          sigs::BRIDGE_MINTED_BY_ROUTE,
          vec![Token::uint(u64::from(route))],
        );
        let minted = crate::chain::words(&ctx.chain.read(&minted_call)?).uint(0)?;
        let noticed = IntentsTask::read_uint(ctx, "noticedMinted", sigs::DS_NOTICED_MINTED, route)?;
        if noticed < minted {
          if !ctx.cfg.intents_notice {
            continue; // somebody else has to announce it (or the named keeper executes)
          }
          let outcome = ctx.sender.submit(
            &swapper_call(swapper, "notice", sigs::DS_NOTICE, vec![Token::uint(u64::from(route))]),
            None,
          )?;
          match outcome {
            Outcome::Success { hash, .. } => {
              ctx.stat(|s| inc(&mut s.intents_noticed));
              ctx.log.info(
                "mint announced, waiting for the head start to pass",
                json!({ "route": route, "pending": bs(&pending), "hash": hash }),
              );
            }
            Outcome::Reverted { hash } => {
              ctx.stat(|s| inc(&mut s.tx_reverted));
              ctx
                .log
                .warn("notice transaction reverted", json!({ "route": route, "hash": hash }));
            }
            _ => ctx.stat(|s| inc(&mut s.skipped)),
          }
        }
        self.schedule_after_head_start(ctx, route)?;
        continue;
      }
      if !self.retry.ready(&key, (ctx.now)()) {
        continue;
      }

      let outcome = ctx.sender.submit(
        &swapper_call(
          swapper,
          "execute",
          sigs::DS_EXECUTE,
          vec![Token::uint(u64::from(route))],
        ),
        None,
      )?;
      match outcome {
        Outcome::Success { hash, gas_used, .. } => {
          ctx.stat(|s| inc(&mut s.intents_executed));
          self.drop_route(route);
          ctx.log.info(
            "intent executed",
            json!({ "route": route, "pending": bs(&pending), "hash": hash, "gasUsed": bs(&gas_used) }),
          );
        }
        Outcome::SimulationFailed { error } => match error.name.as_deref() {
          Some("NothingPending") | Some("UnknownRoute") => self.drop_route(route), // somebody else executed it, or it is not an intent
          Some("IntentExpired") => self.expire(ctx, route, &pending, &valid_until),
          Some("HeadStartActive") => self.schedule_after_head_start(ctx, route)?, // not a missed limit: wait, no backoff
          _ => {
            // Usually the price limit is not met (or the pool is empty). The beneficiary can also withdraw.
            let delay_ms = self.retry.failed(&key, (ctx.now)());
            ctx.stat(|s| inc(&mut s.intents_retried));
            let reason = error.name.clone().unwrap_or(error.message.clone());
            ctx.log.info(
              "intent cannot be executed now, will retry",
              json!({ "route": route, "pending": bs(&pending), "reason": reason, "retryInMs": delay_ms }),
            );
          }
        },
        Outcome::Skipped { reason } => {
          ctx.stat(|s| inc(&mut s.skipped));
          let delay_ms = self.retry.failed(&key, (ctx.now)());
          ctx.log.info(
            "intent skipped",
            json!({ "route": route, "reason": reason, "retryInMs": delay_ms }),
          );
        }
        Outcome::Reverted { hash } => {
          ctx.stat(|s| inc(&mut s.tx_reverted));
          let delay_ms = self.retry.failed(&key, (ctx.now)());
          ctx.log.warn(
            "intent transaction reverted",
            json!({ "route": route, "hash": hash, "retryInMs": delay_ms }),
          );
        }
      }
    }
    Ok(json!({ "tracked": self.routes.len() }))
  }
}
