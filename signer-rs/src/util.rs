// SPDX-License-Identifier: GPL-3.0-or-later
//! Shared helpers: JSON that keeps 64-bit amounts exact and strict readers for untrusted JSON.
//!
//! Monero amounts are unsigned 64-bit piconero. `serde_json` is built with `arbitrary_precision`, so a
//! number keeps its source text; the readers below apply the rules of the TypeScript signer
//! (`util.ts`): heights and counts are non-negative integers a double holds exactly, amounts are
//! unsigned 64-bit integers, never a string or a fraction.

use crate::error::{Error, Result};
use crate::u256::U256;
use serde_json::{Map, Number, Value};
use sha2::{Digest, Sha256};

pub type Json = Value;
pub type Obj = Map<String, Value>;

pub const U64_MAX: u64 = u64::MAX;
/// The largest integer a double holds exactly (JavaScript `Number.MAX_SAFE_INTEGER`).
pub const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

static NULL: Value = Value::Null;

/// A JSON number as JavaScript code of the TypeScript signer saw it after `parseJson`.
#[derive(Debug, Clone, PartialEq)]
pub enum JsNum {
  /// An integer value a double holds exactly (also written as `1.0` or `1e3`).
  Safe(i64),
  /// An integer literal outside the safe range: digits with an optional minus sign.
  Big(String),
  /// Anything else (a fraction, or an exponent form outside the safe range).
  Float(f64),
}

pub fn js_num(n: &Number) -> JsNum {
  let text = n.as_str();
  let f: f64 = text.parse().unwrap_or(f64::NAN);
  #[allow(clippy::cast_precision_loss)]
  let limit = MAX_SAFE_INTEGER as f64;
  if f.is_finite() && f.fract() == 0.0 && f.abs() <= limit {
    #[allow(clippy::cast_possible_truncation)]
    return JsNum::Safe(f as i64);
  }
  let digits = text.strip_prefix('-').unwrap_or(text);
  if !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) {
    return JsNum::Big(text.to_string());
  }
  JsNum::Float(f)
}

/// Parses JSON text. Integers of any size stay exact.
pub fn parse_json(text: &str) -> Result<Value> {
  serde_json::from_str(text).map_err(|e| Error::other(format!("invalid JSON: {e}")))
}

/// Compact JSON text, object keys in insertion order (as `JSON.stringify`).
pub fn to_json(value: &Value) -> String {
  serde_json::to_string(value).unwrap_or_else(|_| "null".to_string())
}

/// JSON text indented by two spaces (as `JSON.stringify(value, null, 2)`).
pub fn to_json_pretty(value: &Value) -> String {
  serde_json::to_string_pretty(value).unwrap_or_else(|_| "null".to_string())
}

/// A 256-bit integer as a bare JSON number (the TypeScript signer writes a `bigint` that way).
pub fn big_num(v: &U256) -> Value {
  Value::Number(Number::from_string_unchecked(v.to_string()))
}

/// A 128-bit integer as a bare JSON number.
pub fn u128_num(v: u128) -> Value {
  Value::Number(Number::from_string_unchecked(v.to_string()))
}

/// The field `key` of an object, `null` when it is absent (JavaScript `undefined`).
pub fn field<'a>(o: &'a Obj, key: &str) -> &'a Value {
  o.get(key).unwrap_or(&NULL)
}

pub fn as_object<'a>(v: &'a Value, what: &str) -> Result<&'a Obj> {
  v.as_object()
    .ok_or_else(|| Error::fail_closed(format!("{what}: expected an object")))
}

pub fn as_string<'a>(v: &'a Value, what: &str) -> Result<&'a str> {
  v.as_str()
    .ok_or_else(|| Error::fail_closed(format!("{what}: expected a string")))
}

pub fn as_bool(v: &Value, what: &str) -> Result<bool> {
  v.as_bool()
    .ok_or_else(|| Error::fail_closed(format!("{what}: expected a boolean")))
}

/// A non-negative integer that fits a double exactly (heights, indices, counts).
pub fn as_int(v: &Value, what: &str) -> Result<i64> {
  if let Value::Number(n) = v {
    if let JsNum::Safe(i) = js_num(n) {
      if i >= 0 {
        return Ok(i);
      }
    }
  }
  Err(Error::fail_closed(format!("{what}: expected a non-negative integer")))
}

/// An unsigned 64-bit amount; accepts an integer, never a string or a fraction.
pub fn as_amount(v: &Value, what: &str) -> Result<u64> {
  let out_of_range = || Error::fail_closed(format!("{what}: amount out of the unsigned 64-bit range"));
  if let Value::Number(n) = v {
    match js_num(n) {
      JsNum::Safe(i) => return u64::try_from(i).map_err(|_| out_of_range()),
      JsNum::Big(text) => return text.parse::<u64>().map_err(|_| out_of_range()),
      JsNum::Float(_) => {}
    }
  }
  Err(Error::fail_closed(format!("{what}: expected an integer amount")))
}

pub fn as_array<'a>(v: &'a Value, what: &str) -> Result<&'a Vec<Value>> {
  v.as_array()
    .ok_or_else(|| Error::fail_closed(format!("{what}: expected an array")))
}

/// Monero omits empty lists: an absent field reads as an empty array (`null` does not).
pub fn opt_array<'a>(v: Option<&'a Value>, what: &str) -> Result<&'a [Value]> {
  match v {
    None => Ok(&[]),
    Some(v) => Ok(as_array(v, what)?.as_slice()),
  }
}

pub fn is_hex(s: &str) -> bool {
  s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// True for lower-case hex of exactly `bytes` bytes (`/^[0-9a-f]{2n}$/`).
pub fn is_lower_hex_of(s: &str, bytes: usize) -> bool {
  bytes.checked_mul(2) == Some(s.len()) && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Lower-case hex without `0x`, optionally of an exact byte length.
pub fn as_hex(v: &Value, what: &str, bytes: Option<usize>) -> Result<String> {
  let s = as_string(v, what)?;
  let wrong_length = match bytes {
    Some(n) => n.checked_mul(2) != Some(s.len()),
    None => false,
  };
  if !is_hex(s) || s.len() % 2 != 0 || wrong_length {
    let size = bytes.map(|n| format!("{n}-byte ")).unwrap_or_default();
    return Err(Error::fail_closed(format!("{what}: expected {size}hex")));
  }
  Ok(s.to_lowercase())
}

/// True for 1 to 78 decimal digits (`/^\d{1,78}$/`).
pub fn is_dec(s: &str) -> bool {
  !s.is_empty() && s.len() <= 78 && s.bytes().all(|b| b.is_ascii_digit())
}

/// Decimal string -> integer for values that crossed a JSON or SQL boundary as text.
pub fn dec_to_big(v: &Value, what: &str) -> Result<U256> {
  let err = || Error::fail_closed(format!("{what}: expected a decimal string"));
  let s = v.as_str().ok_or_else(err)?;
  if !is_dec(s) {
    return Err(err());
  }
  U256::from_dec_str(s).ok_or_else(err)
}

/// `decToBig(v).toString()` for a number of any size up to 78 digits: the digits without leading zeros.
/// For lists from a peer, where a value above 2^256 must be handled like any other number that names
/// nothing (the TypeScript signer has no upper bound there).
pub fn dec_normalize(v: &Value, what: &str) -> Result<String> {
  let err = || Error::fail_closed(format!("{what}: expected a decimal string"));
  let s = v.as_str().ok_or_else(err)?;
  if !is_dec(s) {
    return Err(err());
  }
  let trimmed = s.trim_start_matches('0');
  Ok(if trimmed.is_empty() {
    "0".to_string()
  } else {
    trimmed.to_string()
  })
}

/// As `dec_to_big`, for a value that must fit 64 bits (a Monero amount, an epoch).
pub fn dec_to_u64(v: &Value, what: &str) -> Result<u64> {
  dec_to_big(v, what)?
    .to_u64()
    .ok_or_else(|| Error::fail_closed(format!("{what}: expected a decimal string")))
}

/// Sum of Monero amounts; an overflow of 64 bits is an error, never a wrap.
pub fn sum(list: &[u64]) -> Result<u64> {
  list
    .iter()
    .try_fold(0u64, |a, b| a.checked_add(*b))
    .ok_or_else(|| Error::fail_closed("amount sum out of the unsigned 64-bit range"))
}

pub fn sha256_hex(data: &[u8]) -> String {
  hex::encode(Sha256::digest(data))
}

/// A non-negative JSON integer -> `i64` index helper for values this program made itself.
pub fn to_i64(v: usize) -> i64 {
  i64::try_from(v).unwrap_or(i64::MAX)
}

#[cfg(test)]
#[allow(clippy::panic, clippy::unwrap_used)]
mod tests {
  use super::*;
  use serde_json::json;

  #[test]
  fn large_integers_stay_exact() {
    let v = parse_json(
      r#"{"a":18446744073709551615,"b":9007199254740993,"c":1.0,"d":1e3,"e":0.5,"f":18446744073709551616,"g":-1}"#,
    )
    .unwrap();
    let o = as_object(&v, "x").unwrap();
    assert_eq!(as_amount(field(o, "a"), "a").unwrap(), u64::MAX);
    assert_eq!(as_amount(field(o, "b"), "b").unwrap(), 9_007_199_254_740_993);
    assert_eq!(as_int(field(o, "c"), "c").unwrap(), 1);
    assert_eq!(as_int(field(o, "d"), "d").unwrap(), 1000);
    assert_eq!(
      as_int(field(o, "e"), "e").unwrap_err().to_string(),
      "e: expected a non-negative integer"
    );
    assert_eq!(
      as_int(field(o, "b"), "b").unwrap_err().to_string(),
      "b: expected a non-negative integer"
    );
    assert_eq!(
      as_amount(field(o, "e"), "e").unwrap_err().to_string(),
      "e: expected an integer amount"
    );
    assert_eq!(
      as_amount(field(o, "f"), "f").unwrap_err().to_string(),
      "f: amount out of the unsigned 64-bit range"
    );
    assert_eq!(
      as_amount(field(o, "g"), "g").unwrap_err().to_string(),
      "g: amount out of the unsigned 64-bit range"
    );
    assert_eq!(
      as_amount(&json!("5"), "s").unwrap_err().to_string(),
      "s: expected an integer amount"
    );
    assert_eq!(
      to_json(&v),
      r#"{"a":18446744073709551615,"b":9007199254740993,"c":1.0,"d":1e+3,"e":0.5,"f":18446744073709551616,"g":-1}"#
    );
  }

  #[test]
  fn readers_fail_closed() {
    assert!(as_object(&json!([]), "x").is_err());
    assert!(as_object(&Value::Null, "x").is_err());
    assert_eq!(as_hex(&json!("AbCd"), "h", None).unwrap(), "abcd");
    assert_eq!(
      as_hex(&json!("abc"), "h", None).unwrap_err().to_string(),
      "h: expected hex"
    );
    assert_eq!(
      as_hex(&json!("abcd"), "h", Some(32)).unwrap_err().to_string(),
      "h: expected 32-byte hex"
    );
    assert_eq!(dec_to_big(&json!("12"), "d").unwrap(), U256::from_u64(12));
    assert!(dec_to_big(&json!(12), "d").is_err());
    assert!(dec_to_big(&json!(""), "d").is_err());
    assert!(opt_array(None, "l").unwrap().is_empty());
    assert!(opt_array(Some(&Value::Null), "l").is_err());
    assert_eq!(
      to_json(&json!({"b": 1, "a": big_num(&U256::MAX)})),
      r#"{"b":1,"a":115792089237316195423570985008687907853269984665640564039457584007913129639935}"#
    );
    assert_eq!(
      sha256_hex(b"abc"),
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
  }
}
