// SPDX-License-Identifier: GPL-3.0-or-later
//! Optional: liquidates unsafe OUSD positions (KP-04). Only ever instantiated when LIQUIDATE=1.
//! Port of `keeper/src/tasks/liquidate.ts`.
#![allow(clippy::arithmetic_side_effects)] // `Big` cannot overflow; every division goes through `div`

use super::{bs, topic0};
use crate::abi::Token;
use crate::address::Address;
use crate::big::{big, div};
use crate::chain::{words, Call};
use crate::context::{inc, Ctx, Task};
use crate::errors_gen::CDP_ENGINE;
use crate::logscan::{latest_block, LogCursor};
use crate::profit::liquidation_profit;
use crate::sender::Outcome;
use crate::sigs;
use crate::types::{Big, Res};
use indexmap::{IndexMap, IndexSet};
use serde_json::{json, Value};

const BORROWED: &str = sigs::EV_BORROWED;

fn engine(to: &Address, name: &'static str, signature: &'static str, args: Vec<Token>) -> Call {
  Call::new(to, name, signature, args).with_errors(CDP_ENGINE)
}

pub struct LiquidationTask {
  cursor: LogCursor,
  owners: IndexSet<Address>,
  last_note: IndexMap<Address, String>,
}

impl LiquidationTask {
  pub fn new(start_block: Big, chunk: Big) -> LiquidationTask {
    LiquidationTask {
      cursor: LogCursor::new(start_block, chunk),
      owners: IndexSet::new(),
      last_note: IndexMap::new(),
    }
  }

  fn note(&mut self, ctx: &Ctx, owner: &Address, text: &str) {
    if self.last_note.get(owner).is_some_and(|t| t == text) {
      return;
    }
    self.last_note.insert(owner.clone(), text.to_string());
    ctx.log.info(
      "position not liquidated",
      json!({ "owner": owner.text(), "reason": text }),
    );
  }
}

impl Task for LiquidationTask {
  fn name(&self) -> &'static str {
    "liquidations"
  }

  fn run(&mut self, ctx: &Ctx) -> Res<Value> {
    let chain = &ctx.chain;
    let eng = ctx.dep.cdp_engine()?;
    let (head_number, _) = latest_block(chain)?;
    let owners = &mut self.owners;
    self.cursor.scan(&head_number, &mut |from, to| {
      for l in chain.logs(eng, vec![topic0(BORROWED)], from, to)? {
        if let Some(t) = l.topics.get(1) {
          owners.insert(super::topic_address(t)?);
        }
      }
      Ok(())
    })?;

    // Never act (or spam) while the oracle is invalid: the engine refuses liquidations then.
    let oracle_address = words(&chain.read(&engine(eng, "oracle", sigs::CDP_ORACLE, vec![]))?).address(0)?;
    let price_call = Call::new(&oracle_address, "price", sigs::TWAP_PRICE, vec![]);
    let priced = chain.read(&price_call)?;
    let (price_e18, valid) = (words(&priced).uint(0)?, words(&priced).boolean(1)?);
    if !valid {
      return Ok(json!({ "tracked": self.owners.len(), "note": "oracle invalid; liquidations paused" }));
    }

    let bonus = words(&chain.read(&engine(
      eng,
      "liquidationBonusBps",
      sigs::CDP_LIQUIDATION_BONUS_BPS,
      vec![],
    ))?)
    .uint(0)?;
    let min_profit = if ctx.cfg.liq_min_profit_ousd > big(0) {
      ctx.cfg.liq_min_profit_ousd.clone()
    } else {
      big(1)
    }; // profit must be positive

    let owners_now: Vec<Address> = self.owners.iter().cloned().collect();
    for owner in owners_now {
      let pos = chain.read(&engine(
        eng,
        "position",
        sigs::CDP_POSITION,
        vec![Token::Addr(owner.clone())],
      ))?;
      let (collateral, debt) = (words(&pos).uint(0)?, words(&pos).uint(1)?);
      if debt == big(0) {
        self.owners.shift_remove(&owner);
        self.last_note.shift_remove(&owner);
        continue;
      }
      let unsafe_ = words(&chain.read(&engine(
        eng,
        "isLiquidatable",
        sigs::CDP_IS_LIQUIDATABLE,
        vec![Token::Addr(owner.clone())],
      ))?)
      .boolean(0)?;
      if !unsafe_ {
        continue;
      }

      let repay = words(&chain.read(&engine(
        eng,
        "maxRepay",
        sigs::CDP_MAX_REPAY,
        vec![Token::Addr(owner.clone())],
      ))?)
      .uint(0)?;
      let balance_call = Call::new(
        ctx.dep.ousd()?,
        "balanceOf",
        sigs::ERC20_BALANCE_OF,
        vec![Token::Addr(ctx.sender.address().clone())],
      );
      let balance = words(&chain.read(&balance_call)?).uint(0)?;
      // The debt grows with interest every second, so the engine will ask for a little more than `repay` when
      // the transaction is mined: keep 0.01% in hand (hours of interest at the highest rate the engine allows).
      let needed = &repay + div(&repay, &big(10_000))? + big(1);
      if balance < needed {
        ctx.stat(|s| inc(&mut s.skipped));
        self.note(ctx, &owner, &format!("keeper holds {balance} OUSD, needs {needed}"));
        continue;
      }
      let profit = liquidation_profit(&repay, &collateral, &bonus, &price_e18)?;
      if profit < min_profit {
        ctx.stat(|s| inc(&mut s.skipped));
        self.note(
          ctx,
          &owner,
          &format!("profit {profit} OUSD below required {min_profit}"),
        );
        continue;
      }
      // "The limit of the block the transaction lands in" (the engine's meaning of the maximum value). The
      // amount read above is stale by then: for a position that may be closed completely it would leave a
      // few base units of interest behind, which the engine refuses (DustRemainder).
      let max_uint256 = (Big::from(1u8) << 256) - Big::from(1u8);
      let outcome = ctx.sender.submit(
        &engine(
          eng,
          "liquidate",
          sigs::CDP_LIQUIDATE,
          vec![Token::Addr(owner.clone()), Token::Uint(max_uint256)],
        ),
        None,
      )?;
      match outcome {
        Outcome::Success { hash, .. } => {
          ctx.stat(|s| inc(&mut s.liquidations));
          self.last_note.shift_remove(&owner);
          ctx.log.info(
            "position liquidated",
            json!({ "owner": owner.text(), "repaid": bs(&repay), "profit": bs(&profit), "hash": hash }),
          );
        }
        Outcome::SimulationFailed { error } => {
          ctx.stat(|s| inc(&mut s.skipped));
          let why = error.name.clone().unwrap_or(error.message.clone());
          self.note(ctx, &owner, &format!("simulation failed: {why}"));
        }
        Outcome::Skipped { reason } => {
          ctx.stat(|s| inc(&mut s.skipped));
          self.note(ctx, &owner, &reason);
        }
        Outcome::Reverted { hash } => {
          ctx.stat(|s| inc(&mut s.tx_reverted));
          ctx.log.warn(
            "liquidation transaction reverted",
            json!({ "owner": owner.text(), "hash": hash }),
          );
        }
      }
    }
    Ok(json!({ "tracked": self.owners.len() }))
  }
}
