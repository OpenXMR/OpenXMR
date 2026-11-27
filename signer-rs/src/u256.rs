// SPDX-License-Identifier: GPL-3.0-or-later
//! A small unsigned 256-bit integer for the values the bridge holds as `uint256` (amounts, ids, limits).
//! Only what the signer needs: decimal text, big-endian bytes, comparison, checked addition and
//! subtraction. Monero amounts are `u64`; this type is for the EVM side.

use std::cmp::Ordering;

/// Four 64-bit limbs, least significant first.
#[derive(Clone, Copy, PartialEq, Eq, Hash, Default)]
pub struct U256([u64; 4]);

impl U256 {
  pub const ZERO: U256 = U256([0; 4]);
  pub const ONE: U256 = U256([1, 0, 0, 0]);
  pub const MAX: U256 = U256([u64::MAX; 4]);

  pub const fn from_u64(v: u64) -> U256 {
    U256([v, 0, 0, 0])
  }

  pub const fn from_u128(v: u128) -> U256 {
    // The two halves of a u128; the casts keep the low 64 bits on purpose.
    U256([v as u64, (v >> 64) as u64, 0, 0])
  }

  pub fn to_u64(&self) -> Option<u64> {
    let [a, b, c, d] = self.0;
    (b == 0 && c == 0 && d == 0).then_some(a)
  }

  pub fn to_u128(&self) -> Option<u128> {
    let [a, b, c, d] = self.0;
    (c == 0 && d == 0).then_some((u128::from(b) << 64) | u128::from(a))
  }

  pub fn is_zero(&self) -> bool {
    self.0 == [0; 4]
  }

  pub fn from_be_bytes(bytes: [u8; 32]) -> U256 {
    let mut limbs = [0u64; 4];
    for (i, word) in bytes.as_chunks::<8>().0.iter().enumerate() {
      if let Some(limb) = limbs.get_mut(3usize.saturating_sub(i)) {
        *limb = u64::from_be_bytes(*word);
      }
    }
    U256(limbs)
  }

  pub fn to_be_bytes(&self) -> [u8; 32] {
    let mut out = [0u8; 32];
    for (i, chunk) in out.as_chunks_mut::<8>().0.iter_mut().enumerate() {
      let limb = self.0.get(3usize.saturating_sub(i)).copied().unwrap_or(0);
      *chunk = limb.to_be_bytes();
    }
    out
  }

  /// Big-endian bytes of any length up to 32 (shorter input is left-padded with zeros).
  pub fn from_be_slice(bytes: &[u8]) -> Option<U256> {
    if bytes.len() > 32 {
      return None;
    }
    let mut full = [0u8; 32];
    let start = 32usize.checked_sub(bytes.len())?;
    full.get_mut(start..)?.copy_from_slice(bytes);
    Some(U256::from_be_bytes(full))
  }

  pub fn checked_add(&self, other: &U256) -> Option<U256> {
    let mut out = [0u64; 4];
    let mut carry = false;
    for (i, slot) in out.iter_mut().enumerate() {
      let a = self.0.get(i).copied().unwrap_or(0);
      let b = other.0.get(i).copied().unwrap_or(0);
      let (s1, c1) = a.overflowing_add(b);
      let (s2, c2) = s1.overflowing_add(u64::from(carry));
      *slot = s2;
      carry = c1 || c2;
    }
    (!carry).then_some(U256(out))
  }

  pub fn checked_sub(&self, other: &U256) -> Option<U256> {
    let mut out = [0u64; 4];
    let mut borrow = false;
    for (i, slot) in out.iter_mut().enumerate() {
      let a = self.0.get(i).copied().unwrap_or(0);
      let b = other.0.get(i).copied().unwrap_or(0);
      let (d1, b1) = a.overflowing_sub(b);
      let (d2, b2) = d1.overflowing_sub(u64::from(borrow));
      *slot = d2;
      borrow = b1 || b2;
    }
    (!borrow).then_some(U256(out))
  }

  /// Multiplication by a small factor; `None` on overflow.
  pub fn checked_mul_u64(&self, factor: u64) -> Option<U256> {
    let mut out = [0u64; 4];
    let mut carry: u128 = 0;
    for (i, slot) in out.iter_mut().enumerate() {
      let a = u128::from(self.0.get(i).copied().unwrap_or(0));
      let wide = a.checked_mul(u128::from(factor))?.checked_add(carry)?;
      *slot = wide as u64; // low 64 bits on purpose
      carry = wide >> 64;
    }
    (carry == 0).then_some(U256(out))
  }

  /// Divides by a small divisor in place and returns the remainder. `divisor` must not be zero.
  fn div_rem_u64(&mut self, divisor: u64) -> u64 {
    let mut rem: u128 = 0;
    for limb in self.0.iter_mut().rev() {
      let cur = (rem << 64) | u128::from(*limb);
      let q = cur.checked_div(u128::from(divisor)).unwrap_or(0);
      rem = cur.checked_rem(u128::from(divisor)).unwrap_or(0);
      *limb = q as u64; // the quotient of one step fits 64 bits
    }
    rem as u64 // below the divisor
  }

  /// Decimal digits only (no sign, no prefix); `None` when malformed or above 2^256 - 1.
  pub fn from_dec_str(text: &str) -> Option<U256> {
    if text.is_empty() || !text.bytes().all(|b| b.is_ascii_digit()) {
      return None;
    }
    let mut out = U256::ZERO;
    for b in text.bytes() {
      let digit = u64::from(b.checked_sub(b'0')?);
      out = out.checked_mul_u64(10)?.checked_add(&U256::from_u64(digit))?;
    }
    Some(out)
  }

  /// Hex with or without `0x`, at most 64 digits.
  pub fn from_hex_str(text: &str) -> Option<U256> {
    let bare = text.strip_prefix("0x").unwrap_or(text);
    if bare.is_empty() || bare.len() > 64 || !bare.bytes().all(|b| b.is_ascii_hexdigit()) {
      return None;
    }
    let padded = format!("{bare:0>64}");
    let bytes = hex::decode(padded).ok()?;
    U256::from_be_slice(&bytes)
  }

  /// Lower-case hex without leading zeros, with `0x` (`0x0` for zero): the JSON-RPC quantity form.
  pub fn to_hex_quantity(&self) -> String {
    let full = hex::encode(self.to_be_bytes());
    let trimmed = full.trim_start_matches('0');
    if trimmed.is_empty() {
      "0x0".to_string()
    } else {
      format!("0x{trimmed}")
    }
  }
}

impl From<u64> for U256 {
  fn from(v: u64) -> U256 {
    U256::from_u64(v)
  }
}
impl From<u128> for U256 {
  fn from(v: u128) -> U256 {
    U256::from_u128(v)
  }
}
impl From<u32> for U256 {
  fn from(v: u32) -> U256 {
    U256::from_u64(u64::from(v))
  }
}

impl Ord for U256 {
  fn cmp(&self, other: &U256) -> Ordering {
    for i in (0..4).rev() {
      let a = self.0.get(i).copied().unwrap_or(0);
      let b = other.0.get(i).copied().unwrap_or(0);
      match a.cmp(&b) {
        Ordering::Equal => {}
        unequal => return unequal,
      }
    }
    Ordering::Equal
  }
}
impl PartialOrd for U256 {
  fn partial_cmp(&self, other: &U256) -> Option<Ordering> {
    Some(self.cmp(other))
  }
}

impl std::fmt::Display for U256 {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    if self.is_zero() {
      return write!(f, "0");
    }
    // 10^19 is the largest power of ten below 2^64.
    const CHUNK: u64 = 10_000_000_000_000_000_000;
    let mut rest = *self;
    let mut parts: Vec<u64> = Vec::new();
    while !rest.is_zero() {
      parts.push(rest.div_rem_u64(CHUNK));
    }
    let mut text = String::new();
    for (i, part) in parts.iter().rev().enumerate() {
      if i == 0 {
        text.push_str(&part.to_string());
      } else {
        text.push_str(&format!("{part:019}"));
      }
    }
    write!(f, "{text}")
  }
}
impl std::fmt::Debug for U256 {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    write!(f, "{self}")
  }
}

#[cfg(test)]
#[allow(clippy::panic, clippy::unwrap_used)]
mod tests {
  use super::*;

  #[test]
  fn decimal_text_round_trips() {
    for text in [
      "0",
      "1",
      "18446744073709551615",
      "18446744073709551616",
      "340282366920938463463374607431768211456",
      "115792089237316195423570985008687907853269984665640564039457584007913129639935",
    ] {
      assert_eq!(U256::from_dec_str(text).unwrap().to_string(), text);
    }
    assert_eq!(
      U256::MAX.to_string(),
      "115792089237316195423570985008687907853269984665640564039457584007913129639935"
    );
    assert!(
      U256::from_dec_str("115792089237316195423570985008687907853269984665640564039457584007913129639936").is_none()
    );
    assert!(U256::from_dec_str("").is_none());
    assert!(U256::from_dec_str("-1").is_none());
    assert!(U256::from_dec_str("1.0").is_none());
    assert_eq!(
      U256::from_dec_str("10000000000000000000000000000000000000")
        .unwrap()
        .to_string(),
      "10000000000000000000000000000000000000"
    );
  }

  #[test]
  fn bytes_and_hex() {
    let v = U256::from_dec_str("1000000000000").unwrap();
    assert_eq!(hex::encode(v.to_be_bytes()), format!("{:064x}", 1_000_000_000_000u64));
    assert_eq!(U256::from_be_bytes(v.to_be_bytes()), v);
    assert_eq!(U256::from_hex_str("0xe8d4a51000").unwrap(), v);
    assert_eq!(v.to_hex_quantity(), "0xe8d4a51000");
    assert_eq!(U256::ZERO.to_hex_quantity(), "0x0");
    assert_eq!(U256::from_be_slice(&[1, 0]).unwrap(), U256::from_u64(256));
  }

  #[test]
  fn arithmetic_is_checked() {
    let a = U256::from_u128(u128::MAX);
    let b = a.checked_add(&U256::ONE).unwrap();
    assert_eq!(b.to_string(), "340282366920938463463374607431768211456");
    assert_eq!(b.checked_sub(&U256::ONE).unwrap(), a);
    assert!(U256::ZERO.checked_sub(&U256::ONE).is_none());
    assert!(U256::MAX.checked_add(&U256::ONE).is_none());
    assert!(U256::MAX.checked_mul_u64(2).is_none());
    assert!(U256::from_u64(5) > U256::from_u64(4));
    assert!(b > a);
    assert_eq!(a.to_u128(), Some(u128::MAX));
    assert_eq!(b.to_u128(), None);
    assert_eq!(U256::from_u64(7).to_u64(), Some(7));
  }
}
