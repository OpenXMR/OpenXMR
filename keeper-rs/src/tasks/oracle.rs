// SPDX-License-Identifier: GPL-3.0-or-later
//! The TWAP oracle (KP-03): `pair.sync()` then `update()` once per period. Port of `keeper/src/tasks/oracle.ts`.
#![allow(clippy::arithmetic_side_effects)] // `Big` cannot overflow; the 32-bit clock maths uses wrapping_sub

use crate::address::Address;
use crate::chain::{words, Call, Chain};
use crate::context::{inc, Ctx, Task};
use crate::errors_gen::TWAP_ORACLE;
use crate::logscan::latest_block;
use crate::sender::Outcome;
use crate::sigs;
use crate::types::{Big, Res};
use serde_json::{json, Value};

fn twap(to: &Address, name: &'static str, signature: &'static str) -> Call {
  Call::new(to, name, signature, vec![]).with_errors(TWAP_ORACLE)
}

fn read_address(chain: &Chain, call: &Call) -> Res<Address> {
  words(&chain.read(call)?).address(0)
}

fn read_uint(chain: &Chain, call: &Call) -> Res<Big> {
  words(&chain.read(call)?).uint(0)
}

/// Finds the TwapOracle(s) behind the configured oracle address: the address itself, or, for an OracleRouter, its
/// primary and fallback oracles. Anything that is not a TwapOracle (for example a Chainlink oracle) needs no keeper.
pub fn resolve_twap_oracles(chain: &Chain, oracle: &Address) -> Vec<Address> {
  let is_twap = |a: &Address| -> bool {
    // both reads must work
    read_uint(chain, &twap(a, "period", sigs::TWAP_PERIOD)).is_ok()
      && read_address(chain, &twap(a, "pair", sigs::TWAP_PAIR)).is_ok()
  };
  if is_twap(oracle) {
    return vec![oracle.clone()];
  }
  let mut found = Vec::new();
  for (name, sig) in [
    ("primary", sigs::ORACLE_ROUTER_PRIMARY),
    ("fallbackOracle", sigs::ORACLE_ROUTER_FALLBACK),
  ] {
    // not a router: the read fails
    if let Ok(inner) = read_address(chain, &Call::new(oracle, name, sig, vec![])) {
      if is_twap(&inner) {
        found.push(inner);
      }
    }
  }
  found
}

#[derive(Default)]
pub struct OracleTask {
  twaps: Option<Vec<Address>>,
}

impl OracleTask {
  pub fn new() -> OracleTask {
    OracleTask::default()
  }

  fn status(ctx: &Ctx, twap_address: &Address) -> Res<Value> {
    let chain = &ctx.chain;
    let (_, head_time) = latest_block(chain)?;
    let period = read_uint(chain, &twap(twap_address, "period", sigs::TWAP_PERIOD))?;
    let max_age = read_uint(chain, &twap(twap_address, "maxAge", sigs::TWAP_MAX_AGE))?;
    let last_update = read_uint(chain, &twap(twap_address, "lastUpdate", sigs::TWAP_LAST_UPDATE))?;
    let priced = chain.read(&twap(twap_address, "price", sigs::TWAP_PRICE))?;
    let w = words(&priced);
    let (price, valid) = (w.uint(0)?, w.boolean(1)?);
    let until_stale = (&last_update + &max_age) - &head_time;
    Ok(json!({
      "address": twap_address.text(),
      "valid": valid,
      "priceE18": price.to_string(),
      "lastUpdate": number(&last_update),
      "period": number(&period),
      "maxAge": number(&max_age),
      "secondsUntilStale": number(&until_stale),
    }))
  }
}

/// A `Number(bigint)` in JSON.
fn number(n: &Big) -> Value {
  match i64::try_from(n) {
    Ok(v) => json!(v),
    Err(_) => Value::String(n.to_string()),
  }
}

impl Task for OracleTask {
  fn name(&self) -> &'static str {
    "oracle"
  }

  fn run(&mut self, ctx: &Ctx) -> Res<Value> {
    let chain = &ctx.chain;
    if self.twaps.is_none() {
      self.twaps = Some(resolve_twap_oracles(chain, ctx.dep.oracle()?));
    }
    let twaps = self.twaps.clone().unwrap_or_default();
    if twaps.is_empty() {
      return Ok(json!({ "note": "configured oracle contains no TwapOracle; nothing to do" }));
    }
    let mut statuses = Vec::new();
    for tw in &twaps {
      let (_, head_time) = latest_block(chain)?;
      let period = read_uint(chain, &twap(tw, "period", sigs::TWAP_PERIOD))?;
      let pair = read_address(chain, &twap(tw, "pair", sigs::TWAP_PAIR))?;
      // The contract's own condition: (pair timestamp at update time - pair timestamp of the previous update)
      // mod 2^32 >= period. The previous pair timestamp is private (storage slot 3, low 4 bytes). A sync made
      // now moves the pair timestamp to at least the current block time, so if the condition holds for the
      // current block time, update() will succeed after the sync; if not, nothing is sent.
      let slot = chain.storage_at(tw, "0x3")?;
      let mask = Big::from(0xffff_ffffu32);
      let prev_pair_ts = u32::try_from(&slot & &mask).unwrap_or(0);
      let now_ts = u32::try_from(&head_time & &mask).unwrap_or(0);
      let reserves = chain.read(&Call::new(&pair, "getReserves", sigs::PAIR_GET_RESERVES, vec![]))?;
      let pair_ts = words(&reserves).uint_u64(2)?;
      if Big::from(now_ts.wrapping_sub(prev_pair_ts)) >= period {
        if pair_ts < u64::from(now_ts) {
          let sync = ctx
            .sender
            .submit(&Call::new(&pair, "sync", sigs::PAIR_SYNC, vec![]), None)?;
          if matches!(sync, Outcome::Success { .. }) {
            ctx.stat(|s| inc(&mut s.oracle_syncs));
          } else {
            ctx.log.warn(
              "pair sync did not succeed",
              json!({ "pair": pair.text(), "outcome": sync.status() }),
            );
          }
        }
        let upd = ctx.sender.submit(&twap(tw, "update", sigs::TWAP_UPDATE), None)?;
        match &upd {
          Outcome::Success { hash, .. } => {
            ctx.stat(|s| inc(&mut s.oracle_updates));
            ctx
              .log
              .info("oracle updated", json!({ "oracle": tw.text(), "hash": hash }));
          }
          other => {
            let mut f = serde_json::Map::new();
            f.insert("oracle".into(), json!(tw.text()));
            f.insert("outcome".into(), json!(other.status()));
            if let Outcome::SimulationFailed { error } = other {
              f.insert(
                "reason".into(),
                json!(error.name.clone().unwrap_or(error.message.clone())),
              );
            }
            ctx.log.warn("oracle update did not succeed", Value::Object(f));
          }
        }
      }
      statuses.push(OracleTask::status(ctx, tw)?);
    }
    Ok(json!({ "oracles": statuses }))
  }
}
