// SPDX-License-Identifier: GPL-3.0-or-later
//! Limit orders (KP-01). Port of `keeper/src/tasks/orders.ts`.
#![allow(clippy::arithmetic_side_effects)] // `Big` cannot overflow; every division goes through `div`

use super::{bs, topic0, topic_uint};
use crate::abi::Token;
use crate::address::Address;
use crate::big::{big, div};
use crate::chain::{Call, Chain};
use crate::context::{Ctx, Task};
use crate::errors_gen::LIMIT_ORDERS;
use crate::logscan::{latest_block, LogCursor};
use crate::profit::{is_profitable, ProfitInput};
use crate::sender::Outcome;
use crate::sigs;
use crate::types::{Big, Res};
use indexmap::{IndexMap, IndexSet};
use serde_json::{json, Value};

const OPEN: u64 = 1; // OrderStatus.Open

/// Contract errors that mean "another keeper or the maker got there first". They are not failures.
pub fn is_lost_race(error_name: Option<&str>) -> bool {
  matches!(error_name, Some("OrderNotOpen") | Some("OrderExpired"))
}

const ORDERS_SIG: &str = sigs::LO_ORDERS;
const IS_EXECUTABLE_SIG: &str = sigs::LO_IS_EXECUTABLE;
const EXECUTE_SIG: &str = sigs::LO_EXECUTE_AGAINST_POOL;
const ORDER_PLACED: &str = sigs::EV_ORDER_PLACED;
const GET_AMOUNTS_OUT: &str = sigs::ROUTER_GET_AMOUNTS_OUT;

pub struct Order {
  pub expiry: Big,
  pub keeper_fee_bps: u64,
  pub status: u64,
  pub token_in: Address,
  pub token_out: Address,
  pub amount_in_remaining: Big,
}

pub fn read_order(chain: &Chain, limit_orders: &Address, id: &Big) -> Res<Order> {
  let data = chain.read(&Call::new(
    limit_orders,
    "orders",
    ORDERS_SIG,
    vec![Token::Uint(id.clone())],
  ))?;
  decode_order(&data)
}

/// The return data of `orders(id)`: the struct (maker, expiry, keeperFeeBps, status, tokenIn, tokenOut, amountIn,
/// minAmountOut, amountInRemaining) as nine words.
pub fn decode_order(data: &[u8]) -> Res<Order> {
  let w = crate::chain::words(data);
  Ok(Order {
    expiry: w.uint(1)?,
    keeper_fee_bps: w.uint_u64(2)?,
    status: w.uint_u64(3)?,
    token_in: w.address(4)?,
    token_out: w.address(5)?,
    amount_in_remaining: w.uint(8)?,
  })
}

fn amounts_out(chain: &Chain, router: &Address, amount: &Big, path: Vec<Address>) -> Res<Vec<Big>> {
  let data = chain.read(&Call::new(
    router,
    "getAmountsOut",
    GET_AMOUNTS_OUT,
    vec![Token::Uint(amount.clone()), Token::AddrArray(path)],
  ))?;
  crate::chain::words(&data).uint_array(0)
}

/// Converts an amount of `token` into wei through the router (direct, or through OXMR). `None` if unpriced.
pub fn to_wei(
  chain: &Chain,
  router: &Address,
  weth: &Address,
  oxmr: &Address,
  token: &Address,
  amount: &Big,
) -> Option<Big> {
  use num_traits::Zero;
  if amount.is_zero() {
    return Some(big(0));
  }
  if token == weth {
    return Some(amount.clone());
  }
  let mut paths: Vec<Vec<Address>> = vec![vec![token.clone(), weth.clone()]];
  if token != oxmr {
    paths.push(vec![token.clone(), oxmr.clone(), weth.clone()]);
  }
  for path in paths {
    // an error means: no pool on this path
    if let Ok(out) = amounts_out(chain, router, amount, path) {
      if let Some(last) = out.last() {
        return Some(last.clone());
      }
    }
  }
  None
}

pub struct OrdersTask {
  cursor: LogCursor,
  open: IndexSet<Big>,
  last_note: IndexMap<Big, String>,
}

impl OrdersTask {
  pub fn new(start_block: Big, chunk: Big) -> OrdersTask {
    OrdersTask {
      cursor: LogCursor::new(start_block, chunk),
      open: IndexSet::new(),
      last_note: IndexMap::new(),
    }
  }

  fn note(&mut self, ctx: &Ctx, id: &Big, text: &str) {
    if self.last_note.get(id).is_some_and(|t| t == text) {
      return;
    }
    self.last_note.insert(id.clone(), text.to_string());
    ctx
      .log
      .info("order not executed", json!({ "id": bs(id), "reason": text }));
  }

  fn execute(
    &mut self,
    ctx: &Ctx,
    id: &Big,
    token_in: &Address,
    token_out: &Address,
    amount_in: &Big,
    fee_bps: u64,
  ) -> Res<()> {
    let dep = &ctx.dep;
    let chain = &ctx.chain;
    let router = dep.router()?;
    // expected keeper fee, in tokenOut, then in wei
    let quote = amounts_out(chain, router, amount_in, vec![token_in.clone(), token_out.clone()])?;
    let out = quote.last().cloned().unwrap_or_else(|| big(0));
    let fee = div(&(out * big(fee_bps)), &big(10_000))?;
    let Some(fee_wei) = to_wei(chain, router, dep.weth()?, dep.oxmr()?, token_out, &fee) else {
      ctx.stat(|s| crate::context::inc(&mut s.skipped));
      self.note(
        ctx,
        id,
        "keeper fee cannot be priced in the native token (no pool to WETH)",
      );
      return Ok(());
    };
    let call = Call::new(
      dep.limit_orders()?,
      "executeAgainstPool",
      EXECUTE_SIG,
      vec![Token::Uint(id.clone())],
    )
    .with_errors(LIMIT_ORDERS);
    let accept = |q: &crate::sender::GasQuote| {
      is_profitable(&ProfitInput {
        fee_value_wei: fee_wei.clone(),
        gas_units: q.gas.clone(),
        gas_price_wei: q.max_fee_per_gas.clone(),
        margin_bps: ctx.cfg.gas_margin_bps.clone(),
        min_profit_wei: ctx.cfg.min_profit_wei.clone(),
      })
    };
    let outcome = ctx.sender.submit(&call, Some(&accept))?;
    match outcome {
      Outcome::Success { hash, gas_used, .. } => {
        ctx.stat(|s| crate::context::inc(&mut s.orders_executed));
        self.open.shift_remove(id);
        ctx.log.info(
          "order executed",
          json!({ "id": bs(id), "hash": hash, "gasUsed": bs(&gas_used) }),
        );
      }
      Outcome::Skipped { reason } => {
        ctx.stat(|s| crate::context::inc(&mut s.skipped));
        self.note(ctx, id, &reason);
      }
      Outcome::SimulationFailed { error } => {
        if is_lost_race(error.name.as_deref()) {
          ctx.stat(|s| crate::context::inc(&mut s.orders_lost_race));
          self.open.shift_remove(id);
          ctx.log.info(
            "order already handled by someone else",
            json!({ "id": bs(id), "reason": error.name }),
          );
        } else {
          ctx.stat(|s| crate::context::inc(&mut s.skipped));
          let why = error.name.clone().unwrap_or(error.message.clone());
          self.note(ctx, id, &format!("simulation failed: {why}"));
        }
      }
      Outcome::Reverted { hash } => {
        ctx.stat(|s| crate::context::inc(&mut s.tx_reverted));
        let o = read_order(chain, dep.limit_orders()?, id)?;
        if o.status != OPEN {
          ctx.stat(|s| crate::context::inc(&mut s.orders_lost_race));
          self.open.shift_remove(id);
          ctx.log.info(
            "order was taken before our transaction",
            json!({ "id": bs(id), "hash": hash }),
          );
        } else {
          ctx
            .log
            .warn("order transaction reverted", json!({ "id": bs(id), "hash": hash }));
        }
      }
    }
    Ok(())
  }
}

impl Task for OrdersTask {
  fn name(&self) -> &'static str {
    "orders"
  }

  fn run(&mut self, ctx: &Ctx) -> Res<Value> {
    let dep = &ctx.dep;
    let (head_number, head_time) = latest_block(&ctx.chain)?;
    let limit_orders = dep.limit_orders()?;
    let open = &mut self.open;
    self.cursor.scan(&head_number, &mut |from, to| {
      let logs = ctx.chain.logs(limit_orders, vec![topic0(ORDER_PLACED)], from, to)?;
      for l in logs {
        if let Some(t) = l.topics.get(1) {
          open.insert(topic_uint(t));
        }
      }
      Ok(())
    })?;

    let ids: Vec<Big> = self.open.iter().cloned().collect();
    for id in ids {
      let order = read_order(&ctx.chain, limit_orders, &id)?;
      if order.status != OPEN || order.expiry < head_time {
        self.open.shift_remove(&id);
        self.last_note.shift_remove(&id);
        continue;
      }
      let data = ctx.chain.read(&Call::new(
        limit_orders,
        "isExecutable",
        IS_EXECUTABLE_SIG,
        vec![Token::Uint(id.clone())],
      ))?;
      if !crate::chain::words(&data).boolean(0)? {
        continue;
      }
      self.execute(
        ctx,
        &id,
        &order.token_in,
        &order.token_out,
        &order.amount_in_remaining,
        order.keeper_fee_bps,
      )?;
    }
    Ok(json!({ "tracked": self.open.len() }))
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn only_a_closed_or_expired_order_counts_as_a_lost_race() {
    assert!(is_lost_race(Some("OrderNotOpen")));
    assert!(is_lost_race(Some("OrderExpired")));
    // a missed price limit is not a lost race
    assert!(!is_lost_race(Some("LimitNotReached")));
    assert!(!is_lost_race(Some("Error")));
    assert!(!is_lost_race(None));
  }
}
