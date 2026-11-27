// SPDX-License-Identifier: GPL-3.0-or-later
//! Wall clock and the time format of JavaScript's `Date.prototype.toISOString`.
// The calendar maths works on values that cannot overflow an i64 (milliseconds since 1970 of a u64 clock).
#![allow(clippy::arithmetic_side_effects)]

use std::time::{SystemTime, UNIX_EPOCH};

/// Milliseconds since 1970-01-01 UTC.
pub fn now_ms() -> u64 {
  match SystemTime::now().duration_since(UNIX_EPOCH) {
    Ok(d) => u64::try_from(d.as_millis()).unwrap_or(0),
    Err(_) => 0,
  }
}

/// `2026-11-27T12:34:56.789Z`, like `new Date(ms).toISOString()` (years 0000 to 9999).
pub fn iso(ms: u64) -> String {
  let ms = i64::try_from(ms).unwrap_or(i64::MAX / 1000);
  let days = ms.div_euclid(86_400_000);
  let rem = ms.rem_euclid(86_400_000);
  let (y, m, d) = civil_from_days(days);
  let (h, mi, s, milli) = (rem / 3_600_000, rem / 60_000 % 60, rem / 1000 % 60, rem % 1000);
  format!("{y:04}-{m:02}-{d:02}T{h:02}:{mi:02}:{s:02}.{milli:03}Z")
}

/// Parses the output of `iso` back to milliseconds (the keeper only ever reads its own timestamps).
pub fn parse_iso(s: &str) -> Option<u64> {
  let b = s.as_bytes();
  if b.len() != 24 || b.get(4) != Some(&b'-') || b.get(23) != Some(&b'Z') {
    return None;
  }
  let num = |a: usize, z: usize| s.get(a..z)?.parse::<i64>().ok();
  let (y, m, d) = (num(0, 4)?, num(5, 7)?, num(8, 10)?);
  let (h, mi, sec, milli) = (num(11, 13)?, num(14, 16)?, num(17, 19)?, num(20, 23)?);
  let days = days_from_civil(y, m, d);
  u64::try_from(days * 86_400_000 + h * 3_600_000 + mi * 60_000 + sec * 1000 + milli).ok()
}

fn civil_from_days(z: i64) -> (i64, i64, i64) {
  let z = z + 719_468;
  let era = z.div_euclid(146_097);
  let doe = z.rem_euclid(146_097);
  let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
  let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
  let mp = (5 * doy + 2) / 153;
  let d = doy - (153 * mp + 2) / 5 + 1;
  let m = if mp < 10 { mp + 3 } else { mp - 9 };
  let y = yoe + era * 400 + i64::from(m <= 2);
  (y, m, d)
}

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
  let y = if m <= 2 { y - 1 } else { y };
  let era = y.div_euclid(400);
  let yoe = y.rem_euclid(400);
  let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
  let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
  era * 146_097 + doe - 719_468
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn formats_like_to_iso_string() {
    assert_eq!(iso(0), "1970-01-01T00:00:00.000Z");
    assert_eq!(iso(951_782_400_000), "2000-02-29T00:00:00.000Z");
    assert_eq!(iso(1_780_000_123_456), "2026-05-28T20:28:43.456Z");
  }

  #[test]
  fn parse_is_the_inverse() {
    for ms in [0u64, 1, 951_782_400_999, 1_780_000_123_456, 4_102_444_799_999] {
      assert_eq!(parse_iso(&iso(ms)), Some(ms));
    }
  }
}
