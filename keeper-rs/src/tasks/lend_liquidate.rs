// SPDX-License-Identifier: GPL-3.0-or-later
//! Optional: liquidates unhealthy positions of the lending market (contracts/lend, Morpho Blue). Only ever
//! instantiated when LEND_LIQUIDATE=1. Liquidation there is open to anybody; this task is a convenience for the
//! operator and nothing in the system depends on it. Port of `keeper/src/tasks/lendLiquidate.ts`.
#![allow(clippy::arithmetic_side_effects)] // `Big` cannot overflow; every division goes through `div`

use super::{bs, topic0};
use crate::abi::Token;
use crate::address::Address;
use crate::big::{big, div};
use crate::chain::{words, Call, Chain};
use crate::context::{inc, Ctx, Task};
use crate::lend_profit::{lend_profit_enough, plan_lend_liquidation, LendLiquidationInput, LendLiquidationPlan};
use crate::logscan::{latest_block, LogCursor};
use crate::sender::Outcome;
use crate::sigs;
use crate::types::{Big, Res};
use indexmap::IndexMap;
use serde_json::{json, Value};
use std::collections::hash_map::Entry;
use std::collections::HashMap;

/// Interest that accrues between reading the position and the transaction being mined: 0.01% in hand.
const MARGIN_BPS: u64 = 1;

const BORROW: &str = sigs::EV_BORROW;
const MORPHO_LIQUIDATE: &str = sigs::MORPHO_LIQUIDATE;

pub struct MarketParams {
  pub loan_token: Address,
  pub collateral_token: Address,
  pub oracle: Address,
  pub irm: Address,
  pub lltv: Big,
}

pub struct MarketData {
  pub params: MarketParams,
  pub oracle_price: Big,
  pub oracle_valid: bool,
  pub liquidation_incentive_factor: Big,
}

struct Position {
  id: [u8; 32],
  symbol: String,
  borrower: Address,
}

pub struct LendLiquidationTask {
  cursor: LogCursor,
  /// `${marketId}:${borrower}`
  positions: IndexMap<String, Position>,
  last_note: HashMap<String, String>,
}

fn read_market(chain: &Chain, lens: &Address, id: &[u8; 32]) -> Res<MarketData> {
  let data = chain.read(&Call::new(
    lens,
    "getMarket",
    sigs::LENS_GET_MARKET,
    vec![Token::B32(*id)],
  ))?;
  decode_market(&data)
}

/// The return data of `LendLens.getPosition(id, borrower, user)`, a struct of 15 words: (collateral, borrowShares,
/// borrowAssets, liquidatable).
pub fn decode_position(data: &[u8]) -> Res<(Big, Big, Big, bool)> {
  let w = words(data);
  Ok((w.uint(2)?, w.uint(3)?, w.uint(4)?, w.boolean(13)?))
}

/// The return data of `LendLens.getMarket(id)`: a struct of the market params (five words) and 18 more fields.
pub fn decode_market(data: &[u8]) -> Res<MarketData> {
  let w = words(data);
  Ok(MarketData {
    params: MarketParams {
      loan_token: w.address(0)?,
      collateral_token: w.address(1)?,
      oracle: w.address(2)?,
      irm: w.address(3)?,
      lltv: w.uint(4)?,
    },
    oracle_price: w.uint(17)?,
    oracle_valid: w.boolean(18)?,
    liquidation_incentive_factor: w.uint(22)?,
  })
}

impl LendLiquidationTask {
  pub fn new(start_block: Big, chunk: Big) -> LendLiquidationTask {
    LendLiquidationTask {
      cursor: LogCursor::new(start_block, chunk),
      positions: IndexMap::new(),
      last_note: HashMap::new(),
    }
  }

  fn note(&mut self, ctx: &Ctx, key: &str, market: &str, borrower: &Address, text: &str) {
    if self.last_note.get(key).is_some_and(|t| t == text) {
      return;
    }
    self.last_note.insert(key.to_string(), text.to_string());
    ctx.log.info(
      "lending position not liquidated",
      json!({ "market": market, "borrower": borrower.text(), "reason": text }),
    );
  }

  /// Makes sure the market may pull `needed` loan tokens. USDT-style: a non-zero allowance is reset to 0 first.
  fn ensure_allowance(ctx: &Ctx, token: &Address, spender: &Address, needed: &Big) -> Res<bool> {
    let me = ctx.sender.address().clone();
    let allowance = Call::new(
      token,
      "allowance",
      sigs::ERC20_ALLOWANCE,
      vec![Token::Addr(me), Token::Addr(spender.clone())],
    );
    let current = words(&ctx.chain.read(&allowance)?).uint(0)?;
    if current >= *needed {
      return Ok(true);
    }
    // `approve` without a return value in the ABI: works for standard tokens and for USDT-style tokens alike.
    let approve = |amount: Big| {
      Call::new(
        token,
        "approve",
        sigs::ERC20_APPROVE,
        vec![Token::Addr(spender.clone()), Token::Uint(amount)],
      )
    };
    if current > big(0) {
      let reset = ctx.sender.submit(&approve(big(0)), None)?;
      if !matches!(reset, Outcome::Success { .. }) {
        return Ok(false);
      }
    }
    let max_uint256 = (Big::from(1u8) << 256) - Big::from(1u8);
    let set = ctx.sender.submit(&approve(max_uint256), None)?;
    Ok(matches!(set, Outcome::Success { .. }))
  }
}

impl Task for LendLiquidationTask {
  fn name(&self) -> &'static str {
    "lendLiquidations"
  }

  fn run(&mut self, ctx: &Ctx) -> Res<Value> {
    let chain = &ctx.chain;
    let morpho = ctx.dep.morpho()?;
    let lens = ctx.dep.lend_lens()?;
    let markets = &ctx.dep.lend_markets;
    if markets.is_empty() {
      return Ok(json!({ "tracked": 0, "note": "no lending markets configured" }));
    }
    let symbol_of: HashMap<String, &str> = markets.iter().map(|(s, m)| (m.id.to_lowercase(), s.as_str())).collect();

    let (head_number, _) = latest_block(chain)?;
    let positions = &mut self.positions;
    self.cursor.scan(&head_number, &mut |from, to| {
      // Only the configured markets: anybody can create other markets in the same contract.
      let ids: Vec<Value> = markets.iter().map(|(_, m)| Value::String(m.id.clone())).collect();
      for l in chain.logs(morpho, vec![topic0(BORROW), Value::Array(ids)], from, to)? {
        let (Some(id), Some(on_behalf)) = (l.topics.get(1), l.topics.get(2)) else {
          continue;
        };
        let Some(symbol) = symbol_of.get(&format!("0x{}", hex::encode(id))) else {
          continue;
        };
        let borrower = super::topic_address(on_behalf)?;
        let key = format!("0x{}:{}", hex::encode(id), borrower.lower());
        positions.insert(
          key,
          Position {
            id: *id,
            symbol: (*symbol).to_string(),
            borrower,
          },
        );
      }
      Ok(())
    })?;

    let mut paused = 0u64;
    let mut market_data: HashMap<[u8; 32], MarketData> = HashMap::new();
    let snapshot: Vec<(String, [u8; 32], String, Address)> = self
      .positions
      .iter()
      .map(|(k, p)| (k.clone(), p.id, p.symbol.clone(), p.borrower.clone()))
      .collect();
    for (key, id, symbol, borrower) in snapshot {
      let market = match market_data.entry(id) {
        Entry::Occupied(o) => o.into_mut(),
        Entry::Vacant(v) => v.insert(read_market(chain, lens, &id)?),
      };
      // Never act (or spam) while the price is invalid: the market refuses liquidations then.
      if !market.oracle_valid || market.oracle_price == big(0) {
        paused += 1;
        continue;
      }
      let pos_call = Call::new(
        lens,
        "getPosition",
        sigs::LENS_GET_POSITION,
        vec![
          Token::B32(id),
          Token::Addr(borrower.clone()),
          Token::Addr(Address::zero()),
        ],
      );
      let pos = chain.read(&pos_call)?;
      let (collateral, borrow_shares, borrow_assets, liquidatable) = decode_position(&pos)?;
      if borrow_shares == big(0) {
        self.positions.shift_remove(&key);
        self.last_note.remove(&key);
        continue;
      }
      if !liquidatable {
        continue;
      }

      let params = &market.params;
      let balance_call = Call::new(
        &params.loan_token,
        "balanceOf",
        sigs::ERC20_BALANCE_OF,
        vec![Token::Addr(ctx.sender.address().clone())],
      );
      let balance = words(&chain.read(&balance_call)?).uint(0)?;
      let plan = plan_lend_liquidation(&LendLiquidationInput {
        collateral,
        borrow_assets,
        borrow_shares,
        oracle_price: market.oracle_price.clone(),
        incentive_factor: market.liquidation_incentive_factor.clone(),
        balance,
        margin_bps: big(MARGIN_BPS),
      })?;
      let (seized_assets, repaid_shares, expected_repay, expected_seized, profit) = match &plan {
        LendLiquidationPlan::None { reason } => {
          ctx.stat(|s| inc(&mut s.skipped));
          self.note(ctx, &key, &symbol, &borrower, reason);
          continue;
        }
        LendLiquidationPlan::Shares {
          repaid_shares,
          expected_repay,
          expected_seized,
          profit,
        } => (
          big(0),
          repaid_shares.clone(),
          expected_repay.clone(),
          expected_seized.clone(),
          profit.clone(),
        ),
        LendLiquidationPlan::Seize {
          seized_assets,
          expected_repay,
          expected_seized,
          profit,
          ..
        } => (
          seized_assets.clone(),
          big(0),
          expected_repay.clone(),
          expected_seized.clone(),
          profit.clone(),
        ),
      };
      if !lend_profit_enough(&profit, &expected_repay, &ctx.cfg.lend_liq_min_profit_bps) {
        ctx.stat(|s| inc(&mut s.skipped));
        let min = &ctx.cfg.lend_liq_min_profit_bps;
        self.note(
          ctx,
          &key,
          &symbol,
          &borrower,
          &format!("profit {profit} on a repayment of {expected_repay} is below {min} bps"),
        );
        continue;
      }
      let allowance_needed = &expected_repay + div(&expected_repay, &big(100))? + big(1);
      if !LendLiquidationTask::ensure_allowance(ctx, &params.loan_token, morpho, &allowance_needed)? {
        self.note(
          ctx,
          &key,
          &symbol,
          &borrower,
          "the loan token could not be approved for the market",
        );
        continue;
      }
      let market_params = Token::Tuple(vec![
        Token::Addr(params.loan_token.clone()),
        Token::Addr(params.collateral_token.clone()),
        Token::Addr(params.oracle.clone()),
        Token::Addr(params.irm.clone()),
        Token::Uint(params.lltv.clone()),
      ]);
      let call = Call::new(
        morpho,
        "liquidate",
        MORPHO_LIQUIDATE,
        vec![
          market_params,
          Token::Addr(borrower.clone()),
          Token::Uint(seized_assets),
          Token::Uint(repaid_shares),
          Token::Bytes(vec![]),
        ],
      );
      let outcome = ctx.sender.submit(&call, None)?;
      match outcome {
        Outcome::Success { hash, .. } => {
          ctx.stat(|s| inc(&mut s.lend_liquidations));
          self.last_note.remove(&key);
          ctx.log.info(
            "lending position liquidated",
            json!({
              "market": symbol,
              "borrower": borrower.text(),
              "mode": plan.mode(),
              "repaid": bs(&expected_repay),
              "seized": bs(&expected_seized),
              "profit": bs(&profit),
              "hash": hash,
            }),
          );
        }
        Outcome::SimulationFailed { error } => {
          ctx.stat(|s| inc(&mut s.skipped));
          let why = error.name.clone().unwrap_or(error.message.clone());
          self.note(ctx, &key, &symbol, &borrower, &format!("simulation failed: {why}"));
        }
        Outcome::Skipped { reason } => {
          ctx.stat(|s| inc(&mut s.skipped));
          self.note(ctx, &key, &symbol, &borrower, &reason);
        }
        Outcome::Reverted { hash } => {
          ctx.stat(|s| inc(&mut s.tx_reverted));
          ctx.log.warn(
            "lending liquidation transaction reverted",
            json!({ "market": symbol, "borrower": borrower.text(), "hash": hash }),
          );
        }
      }
    }
    Ok(if paused > 0 {
      json!({ "tracked": self.positions.len(), "note": format!("oracle invalid for {paused} position(s); liquidations paused there") })
    } else {
      json!({ "tracked": self.positions.len() })
    })
  }
}
