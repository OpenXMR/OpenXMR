// SPDX-License-Identifier: GPL-3.0-or-later
//! Profit rules of limit orders and of liquidations (port of `keeper/src/profit.ts`). Integer maths in wei.
#![allow(clippy::arithmetic_side_effects)] // `Big` cannot overflow; every division goes through `div`

use crate::big::{big, div, min, pow10};
use crate::types::{Big, Res};
use num_traits::Signed;

pub struct ProfitInput {
  /// Keeper fee converted to wei (native token).
  pub fee_value_wei: Big,
  /// Estimated gas units for the transaction.
  pub gas_units: Big,
  /// Gas price that will be paid at most, in wei.
  pub gas_price_wei: Big,
  /// The fee must be at least gasCost * marginBps / 10000.
  pub margin_bps: Big,
  /// And fee - gasCost must be at least this much (wei).
  pub min_profit_wei: Big,
}

/// Profitability rule for limit orders (see README). All amounts are integers in wei.
pub fn is_profitable(i: &ProfitInput) -> bool {
  if !i.fee_value_wei.is_positive() {
    return false;
  }
  let gas_cost = &i.gas_units * &i.gas_price_wei;
  if &i.fee_value_wei * big(10_000) < &gas_cost * &i.margin_bps {
    return false;
  }
  &i.fee_value_wei - &gas_cost >= i.min_profit_wei
}

/// Collateral (12 decimals) a liquidator receives for repaying `repay` OUSD, before capping at the position.
pub fn seized_collateral(repay: &Big, bonus_bps: &Big, price_e18: &Big) -> Res<Big> {
  // repay is USD e18, price is USD e18 per 1e12 units of collateral.
  div(
    &(repay * (big(10_000) + bonus_bps) * pow10(12)),
    &(big(10_000) * price_e18),
  )
}

/// Liquidation profit in OUSD (e18): value of collateral received minus OUSD repaid. May be negative.
pub fn liquidation_profit(repay: &Big, collateral: &Big, bonus_bps: &Big, price_e18: &Big) -> Res<Big> {
  let seized = seized_collateral(repay, bonus_bps, price_e18)?;
  if &seized < collateral {
    return Ok(div(&(&seized * price_e18), &pow10(12))? - repay);
  }
  // Not enough collateral for the bonus price: the contract takes all of it and charges what it is worth.
  let value = div(&(collateral * price_e18), &pow10(12))?;
  let divisor = big(10_000) + bonus_bps;
  let worth = div(&(&value * big(10_000) + &divisor - big(1)), &divisor)?;
  Ok(&value - min(worth, repay.clone()))
}

#[cfg(test)]
mod tests {
  use super::*;

  fn input(fee: Big, gas_units: u64, min_profit: Big) -> ProfitInput {
    ProfitInput {
      fee_value_wei: fee,
      gas_units: big(gas_units),
      gas_price_wei: pow10(9),
      margin_bps: big(12_000),
      min_profit_wei: min_profit,
    }
  }
  // 200_000 gas at 1 gwei
  fn gas_cost() -> Big {
    big(200_000) * pow10(9)
  }

  #[test]
  fn needs_the_fee_to_cover_gas_times_the_margin() {
    let need = gas_cost() * big(12_000) / big(10_000);
    assert!(is_profitable(&input(need.clone(), 200_000, big(0))));
    assert!(!is_profitable(&input(need - big(1), 200_000, big(0))));
  }

  #[test]
  fn needs_the_minimum_profit() {
    assert!(is_profitable(&input(gas_cost() * big(2), 200_000, gas_cost())));
    assert!(!is_profitable(&input(
      gas_cost() * big(2),
      200_000,
      gas_cost() + big(1)
    )));
  }

  #[test]
  fn never_executes_for_a_zero_fee() {
    assert!(!is_profitable(&input(big(0), 0, big(0))));
  }

  #[test]
  fn matches_the_engines_worked_example_price_100_bonus_10_percent() {
    let repay = big(300) * pow10(18);
    let price = big(100) * pow10(18);
    assert_eq!(
      seized_collateral(&repay, &big(1000), &price).ok(),
      Some(big(3_300_000_000_000))
    );
    assert_eq!(
      liquidation_profit(&repay, &(big(10) * pow10(12)), &big(1000), &price).ok(),
      Some(big(30) * pow10(18))
    );
  }

  #[test]
  fn uses_what_the_position_holds_when_collateral_runs_out() {
    // 10 XMR at 38 USD, repay 351.75 offered: contract takes all 10 XMR and charges ceil(380 / 1.1)
    let p = liquidation_profit(
      &(big(351_750) * pow10(15)),
      &(big(10) * pow10(12)),
      &big(1000),
      &(big(38) * pow10(18)),
    );
    let charged: Big = "345454545454545454546".parse().unwrap_or_default();
    assert_eq!(p.ok(), Some(big(380) * pow10(18) - charged));
  }

  #[test]
  fn a_zero_price_is_an_error_not_a_panic() {
    assert!(liquidation_profit(&big(1), &big(1), &big(1000), &big(0)).is_err());
  }
}
