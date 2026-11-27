// SPDX-License-Identifier: GPL-3.0-or-later
//! Leader per time slot (port of `signer/src/withdrawals/leader.ts`). Signers are sorted by address; the
//! leader of slot `s` is `sorted[s % n]` with `s = floor(now / SLOT_SECONDS)`. Only the leader proposes
//! payouts and sync rounds; everybody else refuses proposals from anyone but the leader (with a small
//! tolerance for clock skew).

use crate::error::{Error, Result};

pub fn slot_of(now_ms: i64, slot_seconds: i64) -> i64 {
  now_ms.div_euclid(1000).checked_div_euclid(slot_seconds).unwrap_or(0)
}

pub fn leader_of(sorted: &[String], slot: i64) -> Result<String> {
  let n = i64::try_from(sorted.len()).unwrap_or(0);
  // As `sorted[slot % n]` in JavaScript: a negative slot names no signer.
  let index = slot.checked_rem(n).and_then(|i| usize::try_from(i).ok());
  index
    .and_then(|i| sorted.get(i))
    .cloned()
    .ok_or_else(|| Error::other("empty signer set"))
}

pub fn is_leader_now(sorted: &[String], me: &str, now_ms: i64, slot_seconds: i64) -> Result<bool> {
  Ok(leader_of(sorted, slot_of(now_ms, slot_seconds))?.eq_ignore_ascii_case(me))
}

/// Seconds left in the slot that contains `now_ms` (a fraction, as in the TypeScript signer).
pub fn seconds_left_in_slot(now_ms: i64, slot_seconds: i64) -> f64 {
  #[allow(clippy::cast_precision_loss)]
  let (now, slot) = (now_ms as f64 / 1000.0, slot_seconds as f64);
  slot - (now % slot)
}

/// True when `sender` may act as leader of `slot` from this signer's point of view: it is the leader of
/// that slot, and the slot is the current one on a clock that may differ from ours by `skew_seconds`.
pub fn accepts_leader(
  sorted: &[String],
  sender: &str,
  slot: i64,
  now_ms: i64,
  slot_seconds: i64,
  skew_seconds: i64,
) -> bool {
  if !(0..=crate::util::MAX_SAFE_INTEGER).contains(&slot) {
    return false;
  }
  let skew_ms = skew_seconds.saturating_mul(1000);
  let earliest = slot_of(now_ms.saturating_sub(skew_ms), slot_seconds);
  let latest = slot_of(now_ms.saturating_add(skew_ms), slot_seconds);
  slot >= earliest && slot <= latest && leader_of(sorted, slot).is_ok_and(|leader| leader.eq_ignore_ascii_case(sender))
}

#[cfg(test)]
#[allow(
  clippy::panic,
  clippy::unwrap_used,
  clippy::expect_used,
  clippy::indexing_slicing,
  clippy::arithmetic_side_effects
)]
mod tests {
  use super::*;

  fn set() -> Vec<String> {
    vec!["0xaa".to_string(), "0xBB".to_string(), "0xcc".to_string()]
  }

  #[test]
  fn slots_and_leaders() {
    assert_eq!(slot_of(119_999, 60), 1);
    assert_eq!(slot_of(120_000, 60), 2);
    assert_eq!(leader_of(&set(), 4).unwrap(), "0xBB");
    assert!(leader_of(&[], 4).is_err());
    assert!(is_leader_now(&set(), "0xbb", 60_000, 60).unwrap());
    assert!((seconds_left_in_slot(90_500, 60) - 29.5).abs() < 1e-9);
  }

  #[test]
  fn leader_is_accepted_only_in_its_slot_with_skew() {
    let s = set();
    // Slot 1 is led by 0xBB. At 119.5 s with 2 s skew, slot 2 (0xcc) is acceptable too.
    assert!(accepts_leader(&s, "0xbb", 1, 90_000, 60, 2));
    assert!(!accepts_leader(&s, "0xaa", 1, 90_000, 60, 2));
    assert!(!accepts_leader(&s, "0xcc", 2, 90_000, 60, 2));
    assert!(accepts_leader(&s, "0xcc", 2, 119_500, 60, 2));
    assert!(!accepts_leader(&s, "0xcc", -1, 119_500, 60, 2));
  }
}
