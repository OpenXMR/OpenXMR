// SPDX-License-Identifier: GPL-3.0-or-later
//! Helpers around `Big` (an unbounded integer). It cannot overflow; the one way it can panic is a division by
//! zero, so every division goes through `div` and returns an error, as the TypeScript `bigint` throws a RangeError.
#![allow(clippy::arithmetic_side_effects)]

use crate::types::{fail, Big, Res};
use num_traits::{Signed, ToPrimitive, Zero};

pub fn big(n: u64) -> Big {
  Big::from(n)
}

/// 10^n.
pub fn pow10(n: u32) -> Big {
  Big::from(10u32).pow(n)
}

/// `a / b`, rounded toward zero like `bigint`; an error for `b == 0`.
pub fn div(a: &Big, b: &Big) -> Res<Big> {
  if b.is_zero() {
    return fail("Division by zero");
  }
  Ok(a / b)
}

pub fn min(a: Big, b: Big) -> Big {
  if b < a {
    b
  } else {
    a
  }
}

pub fn to_u64(a: &Big) -> Option<u64> {
  a.to_u64()
}

/// Big-endian bytes of a non-negative number without leading zeros; zero gives no bytes (RLP style).
pub fn to_min_be(a: &Big) -> Vec<u8> {
  if a.is_zero() || a.is_negative() {
    return Vec::new();
  }
  a.to_bytes_be().1
}

/// Digits only (like the regular expression `^\d+$`), any length.
pub fn parse_decimal(s: &str) -> Option<Big> {
  if s.is_empty() || !s.bytes().all(|c| c.is_ascii_digit()) {
    return None;
  }
  s.parse::<Big>().ok()
}
