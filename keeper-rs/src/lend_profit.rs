// SPDX-License-Identifier: GPL-3.0-or-later
//! Amounts of a lending-market liquidation (Morpho Blue, contracts/lend); port of `keeper/src/lendProfit.ts`.
//! Pure integer maths, mirrors `Morpho.liquidate`: with `seizedAssets` given the market charges
//!   repaid = ceil( ceil(seized * price / 1e36) * 1e18 / incentive )      (then rounded up once more in shares)
//! and with `repaidShares` given it hands out
//!   seized = floor( floor(repaid * incentive / 1e18) * 1e36 / price ).
#![allow(clippy::arithmetic_side_effects)] // `Big` cannot overflow; every division goes through `div`

use crate::big::{big, div, pow10};
use crate::types::{Big, Res};
use num_traits::Zero;

pub fn wad() -> Big {
  pow10(18)
}
pub fn oracle_price_scale() -> Big {
  pow10(36)
}

fn ceil_div(a: &Big, b: &Big) -> Res<Big> {
  div(&(a + b - big(1)), b)
}

/// Loan tokens the market charges for seizing `seized` collateral units (before the share rounding).
pub fn repay_for_seized(seized: &Big, oracle_price: &Big, incentive_factor: &Big) -> Res<Big> {
  let value = ceil_div(&(seized * oracle_price), &oracle_price_scale())?;
  ceil_div(&(value * wad()), incentive_factor)
}

/// Collateral units the market hands out for repaying `repaid` loan tokens.
pub fn seized_for_repay(repaid: &Big, oracle_price: &Big, incentive_factor: &Big) -> Res<Big> {
  let inner = div(&(repaid * incentive_factor), &wad())?;
  div(&(inner * oracle_price_scale()), oracle_price)
}

pub struct LendLiquidationInput {
  /// Collateral of the position (collateral token units).
  pub collateral: Big,
  /// Debt of the position in loan tokens, interest included (rounded up).
  pub borrow_assets: Big,
  pub borrow_shares: Big,
  /// Morpho's price: loan units per collateral unit, times 1e36.
  pub oracle_price: Big,
  /// 1.11e18 = the liquidator receives 11% more collateral than it repays, at the oracle price.
  pub incentive_factor: Big,
  /// Loan tokens the keeper holds.
  pub balance: Big,
  /// Part of the balance kept in hand for interest that accrues until the transaction is mined (1 = 0.01%).
  pub margin_bps: Big,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LendLiquidationPlan {
  /// Repay the whole debt (by shares, so that interest accrued until mining is included).
  Shares {
    repaid_shares: Big,
    expected_repay: Big,
    expected_seized: Big,
    profit: Big,
  },
  /// Seize a fixed amount of collateral: all of it (a position under water) or what the keeper can afford.
  Seize {
    seized_assets: Big,
    expected_repay: Big,
    expected_seized: Big,
    profit: Big,
    closes_position: bool,
  },
  None {
    reason: String,
  },
}

impl LendLiquidationPlan {
  pub fn mode(&self) -> &'static str {
    match self {
      LendLiquidationPlan::Shares { .. } => "shares",
      LendLiquidationPlan::Seize { .. } => "seize",
      LendLiquidationPlan::None { .. } => "none",
    }
  }
}

fn none(reason: &str) -> Res<LendLiquidationPlan> {
  Ok(LendLiquidationPlan::None {
    reason: reason.to_string(),
  })
}

/// What to send for a liquidatable position.
/// - The collateral is worth more than the debt costs to clear: repay the whole debt.
/// - The position is under water (all collateral costs less than the debt): seize all collateral; the market
///   books what is left of the debt as bad debt, shared by the suppliers.
/// - The keeper cannot afford either: seize as much as its balance (minus the margin) pays for.
///
/// `profit` is in loan tokens at the oracle price and ignores gas.
pub fn plan_lend_liquidation(i: &LendLiquidationInput) -> Res<LendLiquidationPlan> {
  if i.borrow_assets.is_zero() || i.borrow_shares.is_zero() {
    return none("no debt");
  }
  if i.oracle_price.is_zero() || i.incentive_factor < wad() {
    return none("no price");
  }
  if i.collateral.is_zero() {
    return none("no collateral to seize");
  }
  let value = |seized: &Big| div(&(seized * &i.oracle_price), &oracle_price_scale());
  let budget = div(&(&i.balance * big(10_000)), &(big(10_000) + &i.margin_bps))?;
  let repay_all = repay_for_seized(&i.collateral, &i.oracle_price, &i.incentive_factor)?;

  if repay_all <= i.borrow_assets {
    // Under water (or exactly at the edge): all collateral goes, the rest of the debt is written off.
    if repay_all <= budget {
      return Ok(LendLiquidationPlan::Seize {
        seized_assets: i.collateral.clone(),
        expected_repay: repay_all.clone(),
        expected_seized: i.collateral.clone(),
        profit: value(&i.collateral)? - &repay_all,
        closes_position: true,
      });
    }
  } else {
    let needed = &i.borrow_assets + div(&(&i.borrow_assets * &i.margin_bps), &big(10_000))? + big(1);
    if i.balance >= needed {
      let seized = seized_for_repay(&i.borrow_assets, &i.oracle_price, &i.incentive_factor)?;
      if seized.is_zero() {
        return none("the debt is too small to seize anything");
      }
      return Ok(LendLiquidationPlan::Shares {
        repaid_shares: i.borrow_shares.clone(),
        expected_repay: i.borrow_assets.clone(),
        profit: value(&seized)? - &i.borrow_assets,
        expected_seized: seized,
      });
    }
  }
  // The affordable part.
  let mut seized = seized_for_repay(&budget, &i.oracle_price, &i.incentive_factor)?;
  if seized > i.collateral {
    seized = i.collateral.clone();
  }
  // rounding up on the way back must not ask for more than the budget
  while seized > Big::zero() && repay_for_seized(&seized, &i.oracle_price, &i.incentive_factor)? > budget {
    seized -= big(1);
  }
  if seized.is_zero() {
    return none(&format!(
      "keeper holds {} loan tokens: not enough to seize one unit",
      i.balance
    ));
  }
  let repay = repay_for_seized(&seized, &i.oracle_price, &i.incentive_factor)?;
  if repay >= i.borrow_assets {
    return none("partial amount would exceed the debt");
  }
  Ok(LendLiquidationPlan::Seize {
    profit: value(&seized)? - &repay,
    closes_position: seized == i.collateral,
    seized_assets: seized.clone(),
    expected_repay: repay,
    expected_seized: seized,
  })
}

/// True when `profit` is positive and at least `min_bps` of what is repaid.
pub fn lend_profit_enough(profit: &Big, repay: &Big, min_bps: &Big) -> bool {
  *profit > Big::zero() && profit * big(10_000) >= repay * min_bps
}

#[cfg(test)]
mod tests {
  use super::*;

  const XMR: u64 = 1_000_000_000_000; // 1e12
  fn e18(n: u64) -> Big {
    big(n) * pow10(18)
  }
  fn xmr(n: u64) -> Big {
    big(n) * big(XMR)
  }
  // 150 DAI (18 decimals) per XMR (12 decimals): loan units per collateral unit, times 1e36
  fn price(usd: u64) -> Big {
    big(usd) * pow10(42)
  }
  fn lif() -> Big {
    "1110987668036885000".parse().unwrap_or_default()
  }
  fn base() -> LendLiquidationInput {
    LendLiquidationInput {
      collateral: xmr(10),
      borrow_assets: e18(990),
      borrow_shares: big(990) * pow10(24),
      oracle_price: Big::zero(),
      incentive_factor: lif(),
      balance: Big::zero(),
      margin_bps: big(1),
    }
  }
  fn plan(oracle_price: Big, balance: Big) -> LendLiquidationPlan {
    plan_lend_liquidation(&LendLiquidationInput {
      oracle_price,
      balance,
      ..base()
    })
    .unwrap_or(LendLiquidationPlan::None { reason: "error".into() })
  }

  #[test]
  fn the_two_directions_of_the_markets_formula() {
    // 1 XMR at 140: 140 DAI of collateral costs 140 / 1.1109... to seize
    let repay = repay_for_seized(&xmr(1), &price(140), &lif()).unwrap_or_default();
    assert_eq!(repay, (e18(140) * wad() + lif() - big(1)) / lif());
    let seized = seized_for_repay(&repay, &price(140), &lif()).unwrap_or_default();
    assert!(seized <= xmr(1));
    assert!(seized > xmr(1) - big(10));
    assert_eq!(oracle_price_scale(), pow10(36));
  }

  #[test]
  fn collateral_worth_more_than_the_debt_repay_the_whole_debt_by_shares_profit_is_the_bonus() {
    let LendLiquidationPlan::Shares {
      repaid_shares,
      expected_repay,
      expected_seized,
      profit,
    } = plan(price(140), e18(2_000))
    else {
      unreachable_plan();
      return;
    };
    assert_eq!(repaid_shares, base().borrow_shares);
    assert_eq!(expected_repay, e18(990));
    // 990 * 1.1109... / 140 = 7.856 XMR
    assert_eq!(
      expected_seized,
      (e18(990) * lif() / wad()) * oracle_price_scale() / price(140)
    );
    assert!(expected_seized < base().collateral);
    // profit = 990 * 0.1109... DAI, to rounding
    let exact = e18(990) * (lif() - wad()) / wad();
    assert!(profit <= exact);
    assert!(profit > exact - pow10(9));
  }

  #[test]
  fn under_water_all_collateral_is_seized_and_the_repayment_is_its_value_divided_by_the_factor() {
    let LendLiquidationPlan::Seize {
      seized_assets,
      closes_position,
      expected_repay,
      profit,
      ..
    } = plan(price(90), e18(2_000))
    else {
      unreachable_plan();
      return;
    };
    assert_eq!(seized_assets, xmr(10));
    assert!(closes_position);
    assert_eq!(expected_repay, (e18(900) * wad() + lif() - big(1)) / lif());
    assert!(expected_repay < base().borrow_assets); // the rest becomes bad debt
    assert_eq!(profit, e18(900) - expected_repay);
  }

  #[test]
  fn a_small_balance_takes_the_affordable_part_never_more_than_the_balance_minus_the_margin_never_the_whole_debt() {
    for usd in [140u64, 90] {
      let balance = e18(100);
      let LendLiquidationPlan::Seize {
        closes_position,
        expected_repay,
        seized_assets,
        profit,
        ..
      } = plan(price(usd), balance.clone())
      else {
        unreachable_plan();
        return;
      };
      assert!(!closes_position);
      assert!(expected_repay <= balance * big(10_000) / big(10_001));
      assert!(expected_repay > e18(99));
      assert!(seized_assets < base().collateral);
      assert!(profit > Big::zero());
    }
    // just short of the whole debt plus the margin: still partial
    assert_eq!(plan(price(140), e18(990)).mode(), "seize");
  }

  #[test]
  fn nothing_to_do() {
    assert_eq!(plan(price(140), Big::zero()).mode(), "none");
    assert_eq!(plan(Big::zero(), e18(1)).mode(), "none");
    let no_debt = LendLiquidationInput {
      borrow_assets: Big::zero(),
      borrow_shares: Big::zero(),
      oracle_price: price(140),
      balance: e18(1),
      ..base()
    };
    assert_eq!(plan_lend_liquidation(&no_debt).map(|p| p.mode()), Ok("none"));
    let no_collateral = LendLiquidationInput {
      collateral: Big::zero(),
      oracle_price: price(140),
      balance: e18(1),
      ..base()
    };
    assert_eq!(plan_lend_liquidation(&no_collateral).map(|p| p.mode()), Ok("none"));
    // a balance too small to buy one collateral unit
    assert_eq!(plan(price(140), big(1)).mode(), "none");
  }

  #[test]
  fn the_minimum_profit_is_a_share_of_the_repayment_and_zero_profit_is_never_enough() {
    assert!(!lend_profit_enough(&big(0), &big(100), &big(0)));
    assert!(!lend_profit_enough(&Big::from(-1), &big(100), &big(0)));
    assert!(lend_profit_enough(&big(1), &big(100), &big(0)));
    assert!(lend_profit_enough(&big(10), &big(1_000), &big(100))); // exactly 1%
    assert!(!lend_profit_enough(&big(9), &big(1_000), &big(100)));
  }

  /// Fails a test that got a plan of the wrong kind (no `panic!` in this crate's non-test code).
  #[allow(clippy::panic)]
  fn unreachable_plan() {
    panic!("a plan of another kind than expected");
  }
}
