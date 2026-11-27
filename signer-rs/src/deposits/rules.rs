// SPDX-License-Identifier: GPL-3.0-or-later
//! The deposit rules of SPEC 5.2 as pure functions (port of `signer/src/deposits/rules.ts`). An output
//! that fails one is recorded with the reason and never signed.

use crate::vault::backend::VaultOutput;
use std::collections::HashMap;

/// `{ ok: true }`, `{ ok: false, reason }` or `{ ok: 'retry', reason }` of the TypeScript signer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Verdict {
  Ok,
  Rejected(String),
  Retry(String),
}

impl Verdict {
  pub fn is_ok(&self) -> bool {
    matches!(self, Verdict::Ok)
  }
  pub fn is_retry(&self) -> bool {
    matches!(self, Verdict::Retry(_))
  }
}

pub mod reasons {
  pub const ACCOUNT: &str = "not sent to account 0";
  pub const INDEX0: &str = "sent to the vault primary address (subaddress index 0), which is not a route";
  pub const COINBASE: &str = "not a plain incoming transfer";
  pub const LOCKED: &str = "output has a non-zero unlock time";
  pub const ZERO: &str = "zero amount";
  pub const DUPLICATE: &str = "duplicate output key";
  pub const UNSPENDABLE: &str = "the vault cannot spend this output (repeated one-time key)";
  pub const PREDATES_ROUTE: &str = "deposit predates route";
  pub const CHANGED: &str = "the wallet reports different data for this output than when it was first seen";
  pub const BELOW_MIN: &str = "amount is below the minimum deposit";
  pub const NO_ROUTE: &str = "route is not registered on the bridge";
}

/// Checks on facts that never change for an output; run when it is first seen.
pub fn first_sight_checks(o: &VaultOutput) -> Verdict {
  if o.major != 0 {
    return Verdict::Rejected(reasons::ACCOUNT.to_string());
  }
  if o.minor == 0 {
    return Verdict::Rejected(reasons::INDEX0.to_string());
  }
  // Time locks are only visible in the per-transaction view; without it nothing is decided.
  let (Some(unlock_time), Some(transfer_type), Some(double_spend_seen)) =
    (o.unlock_time, o.transfer_type.as_deref(), o.double_spend_seen)
  else {
    return Verdict::Retry("no transfer details for this output yet".to_string());
  };
  if transfer_type != "in" {
    return Verdict::Rejected(format!("{} (type {transfer_type})", reasons::COINBASE));
  }
  if unlock_time != 0 {
    return Verdict::Rejected(format!("{} ({unlock_time})", reasons::LOCKED));
  }
  if o.amount == 0 {
    return Verdict::Rejected(reasons::ZERO.to_string());
  }
  // Never credit what the vault itself reports as not spendable: the bridge must not owe more than the vault can pay.
  if o.frozen {
    return Verdict::Rejected(reasons::UNSPENDABLE.to_string());
  }
  if double_spend_seen {
    return Verdict::Retry("double spend seen".to_string());
  }
  Verdict::Ok
}

/// Checks that depend on the bridge; run when the output has enough confirmations. `route_first_seen`
/// is the Monero height at which this signer first saw the route registered, `None` without a route.
/// `min_deposit` is the bridge's limit (a `uint256`); an amount is below it when `amount < min_deposit`.
pub fn attest_checks(
  amount: u64,
  min_deposit: &crate::u256::U256,
  block_height: i64,
  route_first_seen: Option<i64>,
) -> Verdict {
  if crate::u256::U256::from_u64(amount) < *min_deposit {
    return Verdict::Rejected(reasons::BELOW_MIN.to_string());
  }
  let Some(first_seen_height) = route_first_seen else {
    return Verdict::Rejected(reasons::NO_ROUTE.to_string());
  };
  // The sender cannot have known the route's address from the bridge before the route existed.
  if block_height < first_seen_height {
    return Verdict::Rejected(reasons::PREDATES_ROUTE.to_string());
  }
  Verdict::Ok
}

/// First word of the note of a deposit that was vetoed MAX_MINT_ATTEMPTS times in one epoch.
pub const PARKED: &str = "parked";

/// Reasons that only reflect when this signer looked, not what the deposit is. They never justify a veto.
pub const LOCAL_ONLY_REASONS: [&str; 2] = [reasons::PREDATES_ROUTE, reasons::NO_ROUTE];

/// Among outputs with the same one-time key only one can ever be spent, and exactly that one is credited:
/// the FIRST on the chain (lowest height, then lowest global output index). This is the rule of the
/// vault daemon (`mark_duplicates` in vault/src/vault.rs), which never spends a later one. The amount
/// plays no part. True when `a` (height, global index) is to be credited rather than `b`.
pub fn beats(a: (i64, i64), b: (i64, i64)) -> bool {
  if a.0 != b.0 {
    return a.0 < b.0;
  }
  a.1 < b.1
}

/// Confirmations as the wallet counts them: the block that contains the transaction counts as 1.
pub fn confirmations_of(daemon_height: i64, block_height: i64) -> i64 {
  daemon_height.saturating_sub(block_height).max(0)
}

/// Confirmation lanes (owner decision of 2026-11-27); see rules.ts and README "Deposit confirmations".
///
/// The amount that decides the lane is the SUM of everything the vault received on route addresses
/// (account 0, subaddress index >= 1) in a window of `window_blocks` consecutive blocks. A deposit in
/// block h takes the slow lane when ANY such window that contains h holds `large_amount` or more.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LaneSettings {
  pub fast_confirmations: i64,
  pub slow_confirmations: i64,
  pub large_amount: u64,
  pub window_blocks: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Lane {
  Fast,
  Slow,
}

impl Lane {
  pub fn as_str(self) -> &'static str {
    match self {
      Lane::Fast => "fast",
      Lane::Slow => "slow",
    }
  }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LaneVerdict {
  pub lane: Lane,
  pub required: i64,
  /// The largest sum of a window that contains the deposit's block. Sums above 2^64 - 1 piconero (more
  /// than exists) are held as `u128`.
  pub window_amount: u128,
}

pub fn lane_settings(cfg: &crate::config::Config) -> LaneSettings {
  LaneSettings {
    fast_confirmations: cfg.deposit_confirmations,
    slow_confirmations: cfg.deposit_confirmations_large,
    large_amount: cfg.deposit_large_amount,
    window_blocks: cfg.deposit_window_blocks,
  }
}

/// Piconero received on route addresses, per block height. Every output counts, whatever happens to it later.
pub fn route_amounts_by_block(outputs: &[VaultOutput]) -> HashMap<i64, u128> {
  let mut by_block: HashMap<i64, u128> = HashMap::new();
  for o in outputs {
    if o.major != 0 || o.minor == 0 {
      continue;
    }
    let slot = by_block.entry(o.block_height).or_insert(0);
    *slot = slot.saturating_add(u128::from(o.amount));
  }
  by_block
}

/// The lane of a deposit in block `block_height`, from the per-block amounts of the signer's own chain view.
pub fn lane_of(block_height: i64, by_block: &HashMap<i64, u128>, s: &LaneSettings) -> LaneVerdict {
  let mut window_amount: u128 = 0;
  let first = block_height.saturating_sub(s.window_blocks).saturating_add(1);
  let mut start = first;
  while start <= block_height {
    let mut total: u128 = 0;
    let mut h = start;
    while h < start.saturating_add(s.window_blocks) {
      total = total.saturating_add(by_block.get(&h).copied().unwrap_or(0));
      h = h.saturating_add(1);
    }
    if total > window_amount {
      window_amount = total;
    }
    start = start.saturating_add(1);
  }
  let slow = window_amount >= u128::from(s.large_amount);
  LaneVerdict {
    lane: if slow { Lane::Slow } else { Lane::Fast },
    required: if slow {
      s.slow_confirmations
    } else {
      s.fast_confirmations
    },
    window_amount,
  }
}
