// SPDX-License-Identifier: GPL-3.0-or-later
use std::collections::HashMap;

/// Exponential backoff: base * 2^(attempt-1), capped. attempt starts at 1; attempt 0 means no wait.
pub fn backoff_delay(attempt: u64, base_ms: u64, max_ms: u64) -> u64 {
  if attempt == 0 {
    return 0;
  }
  let exp = u32::try_from(attempt.saturating_sub(1).min(40)).unwrap_or(40);
  let delay = u128::from(base_ms).saturating_mul(1u128.checked_shl(exp).unwrap_or(u128::MAX));
  u64::try_from(delay.min(u128::from(max_ms))).unwrap_or(max_ms)
}

/// Per-key retry schedule (used for intents whose price limit is not met yet).
pub struct RetrySchedule {
  base_ms: u64,
  max_ms: u64,
  state: HashMap<String, (u64, u64)>, // key -> (attempts, not_before)
}

impl RetrySchedule {
  pub fn new(base_ms: u64, max_ms: u64) -> Self {
    RetrySchedule {
      base_ms,
      max_ms,
      state: HashMap::new(),
    }
  }

  pub fn ready(&self, key: &str, now: u64) -> bool {
    match self.state.get(key) {
      None => true,
      Some((_, not_before)) => now >= *not_before,
    }
  }

  /// Records a failure and returns the delay until the next try.
  pub fn failed(&mut self, key: &str, now: u64) -> u64 {
    let attempts = self.state.get(key).map_or(0, |s| s.0).saturating_add(1);
    let delay = backoff_delay(attempts, self.base_ms, self.max_ms);
    self
      .state
      .insert(key.to_string(), (attempts, now.saturating_add(delay)));
    delay
  }

  pub fn clear(&mut self, key: &str) {
    self.state.remove(key);
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn doubles_and_is_capped() {
    let got: Vec<u64> = [0u64, 1, 2, 3, 4, 10]
      .iter()
      .map(|n| backoff_delay(*n, 100, 1_000))
      .collect();
    assert_eq!(got, vec![0, 100, 200, 400, 800, 1_000]);
    assert_eq!(backoff_delay(1000, 100, 1_000), 1_000);
  }

  #[test]
  fn schedules_retries_per_key_and_clears_on_success() {
    let mut r = RetrySchedule::new(100, 1_000);
    assert!(r.ready("a", 0));
    assert_eq!(r.failed("a", 0), 100);
    assert!(!r.ready("a", 99));
    assert!(r.ready("a", 100));
    assert_eq!(r.failed("a", 100), 200);
    assert!(r.ready("b", 0));
    r.clear("a");
    assert_eq!(r.failed("a", 1_000), 100);
  }
}
