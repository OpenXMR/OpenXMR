// SPDX-License-Identifier: GPL-3.0-or-later
//! The small part of the Solidity ABI the keeper needs: call data for the handful of functions it calls, decoding
//! of their (static) return values, and the revert data of failed calls. Written by hand instead of pulling in an
//! ABI crate; `tests/golden.rs` compares every encoding with what viem produces for the same call.
// Sizes here are lengths of buffers this module builds or checks itself; the decoding side uses checked
// operations on offsets that come from the network.
#![allow(clippy::arithmetic_side_effects)]

use crate::address::{keccak256, Address};
use crate::types::{fail, Big, Res};
use num_traits::{Signed, ToPrimitive};

/// A value to put into call data.
#[derive(Debug, Clone)]
pub enum Token {
  Uint(Big),
  Addr(Address),
  B32([u8; 32]),
  Bool(bool),
  Bytes(Vec<u8>),
  AddrArray(Vec<Address>),
  /// A struct. Static when all members are static.
  Tuple(Vec<Token>),
}

impl Token {
  pub fn uint(n: u64) -> Token {
    Token::Uint(Big::from(n))
  }
}

fn is_dynamic(t: &Token) -> bool {
  match t {
    Token::Bytes(_) | Token::AddrArray(_) => true,
    Token::Tuple(ts) => ts.iter().any(is_dynamic),
    _ => false,
  }
}

/// Size in the head: 32 for a dynamic value (its offset), the full size for a static one.
fn head_len(t: &Token) -> usize {
  match t {
    Token::Tuple(ts) if !is_dynamic(t) => ts.iter().map(head_len).sum(),
    _ => 32,
  }
}

fn word_usize(n: usize) -> [u8; 32] {
  let mut w = [0u8; 32];
  let b = (n as u64).to_be_bytes();
  for (d, s) in w.iter_mut().rev().zip(b.iter().rev()) {
    *d = *s;
  }
  w
}

fn word_uint(n: &Big) -> Res<[u8; 32]> {
  if n.is_negative() {
    return fail("a uint256 cannot be negative");
  }
  let bytes = n.to_bytes_be().1; // zero gives one zero byte
  if bytes.len() > 32 {
    return fail("value does not fit in uint256");
  }
  let mut w = [0u8; 32];
  if let Some(dst) = w.get_mut(32usize.saturating_sub(bytes.len())..) {
    dst.copy_from_slice(&bytes);
  }
  Ok(w)
}

fn encode_static(t: &Token, out: &mut Vec<u8>) -> Res<()> {
  match t {
    Token::Uint(n) => out.extend_from_slice(&word_uint(n)?),
    Token::Addr(a) => {
      out.extend_from_slice(&[0u8; 12]);
      out.extend_from_slice(a.bytes());
    }
    Token::B32(b) => out.extend_from_slice(b),
    Token::Bool(b) => out.extend_from_slice(&word_usize(usize::from(*b))),
    Token::Tuple(ts) => {
      for m in ts {
        encode_static(m, out)?;
      }
    }
    Token::Bytes(_) | Token::AddrArray(_) => return fail("internal: dynamic value in a static place"),
  }
  Ok(())
}

fn encode_dynamic(t: &Token, out: &mut Vec<u8>) -> Res<()> {
  match t {
    Token::Bytes(b) => {
      out.extend_from_slice(&word_usize(b.len()));
      out.extend_from_slice(b);
      let pad = (32 - b.len() % 32) % 32;
      out.extend(std::iter::repeat_n(0u8, pad));
    }
    Token::AddrArray(a) => {
      out.extend_from_slice(&word_usize(a.len()));
      for x in a {
        encode_static(&Token::Addr(x.clone()), out)?;
      }
    }
    Token::Tuple(ts) => encode_sequence(ts, out)?,
    _ => return fail("internal: static value in a dynamic place"),
  }
  Ok(())
}

fn encode_sequence(tokens: &[Token], out: &mut Vec<u8>) -> Res<()> {
  let head_size: usize = tokens.iter().map(head_len).sum();
  let mut head = Vec::new();
  let mut tail = Vec::new();
  for t in tokens {
    if is_dynamic(t) {
      head.extend_from_slice(&word_usize(head_size + tail.len()));
      encode_dynamic(t, &mut tail)?;
    } else {
      encode_static(t, &mut head)?;
    }
  }
  out.extend_from_slice(&head);
  out.extend_from_slice(&tail);
  Ok(())
}

/// The first four bytes of the keccak-256 of a canonical signature such as `transfer(address,uint256)`.
pub fn selector(signature: &str) -> [u8; 4] {
  let h = keccak256(signature.as_bytes());
  [h[0], h[1], h[2], h[3]]
}

/// The topic 0 of an event: the keccak-256 of its canonical signature.
pub fn keccak_topic(signature: &str) -> [u8; 32] {
  keccak256(signature.as_bytes())
}

/// Call data of `signature` with `args`.
pub fn encode_call(signature: &str, args: &[Token]) -> Res<Vec<u8>> {
  let mut out = selector(signature).to_vec();
  encode_sequence(args, &mut out)?;
  Ok(out)
}

/// Bounds-checked reader of the 32-byte words of return data.
pub struct Words<'a> {
  data: &'a [u8],
}

impl<'a> Words<'a> {
  pub fn new(data: &'a [u8]) -> Words<'a> {
    Words { data }
  }

  fn at(&self, byte_offset: usize) -> Res<&'a [u8]> {
    let end = byte_offset.checked_add(32);
    match end.and_then(|e| self.data.get(byte_offset..e)) {
      Some(w) => Ok(w),
      None => fail("the contract returned too little data"),
    }
  }

  pub fn word(&self, i: usize) -> Res<&'a [u8]> {
    match i.checked_mul(32) {
      Some(o) => self.at(o),
      None => fail("the contract returned too little data"),
    }
  }

  pub fn uint(&self, i: usize) -> Res<Big> {
    Ok(Big::from_bytes_be(num_bigint::Sign::Plus, self.word(i)?))
  }

  pub fn uint_u64(&self, i: usize) -> Res<u64> {
    match self.uint(i)?.to_u64() {
      Some(n) => Ok(n),
      None => fail("a returned number does not fit in 64 bits"),
    }
  }

  pub fn boolean(&self, i: usize) -> Res<bool> {
    Ok(self.word(i)?.iter().any(|b| *b != 0))
  }

  pub fn address(&self, i: usize) -> Res<Address> {
    let w = self.word(i)?;
    Address::from_slice(w.get(12..).unwrap_or(&[]))
  }

  /// A `uint256[]` whose offset is in word `i`.
  pub fn uint_array(&self, i: usize) -> Res<Vec<Big>> {
    let offset = self.uint_u64(i)?;
    let offset = usize::try_from(offset).or_else(|_| fail("bad array offset"))?;
    let len = Words::new(self.data).at(offset)?;
    let len = Big::from_bytes_be(num_bigint::Sign::Plus, len)
      .to_usize()
      .unwrap_or(usize::MAX);
    let start = offset.saturating_add(32);
    if len
      .checked_mul(32)
      .and_then(|n| start.checked_add(n))
      .is_none_or(|end| end > self.data.len())
    {
      return fail("the contract returned too little data");
    }
    let mut out = Vec::with_capacity(len);
    for k in 0..len {
      let w = self.at(start + k * 32)?;
      out.push(Big::from_bytes_be(num_bigint::Sign::Plus, w));
    }
    Ok(out)
  }
}

/// Standard revert data: `Error(string)` and `Panic(uint256)`.
pub const ERROR_SELECTOR: [u8; 4] = [0x08, 0xc3, 0x79, 0xa0];
pub const PANIC_SELECTOR: [u8; 4] = [0x4e, 0x48, 0x7b, 0x71];

/// What viem says for a panic code.
pub fn panic_reason(code: u64) -> Option<&'static str> {
  Some(match code {
    1 => "An `assert` condition failed.",
    17 => "Arithmetic operation resulted in underflow or overflow.",
    18 => "Division or modulo by zero (e.g. `5 / 0` or `23 % 0`).",
    33 => "Attempted to convert to an invalid type.",
    34 => "Attempted to access a storage byte array that is incorrectly encoded.",
    49 => "Performed `.pop()` on an empty array",
    50 => "Array index is out of bounds.",
    65 => "Allocated too much memory or created an array which is too large.",
    81 => "Attempted to call a zero-initialized variable of internal function type.",
    _ => return None,
  })
}

/// The result of reading revert data against the custom errors of a contract.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct RevertInfo {
  /// `Error`, `Panic` or the name of a custom error of the contract.
  pub name: Option<String>,
  /// The revert string, or the reason text of a panic.
  pub reason: Option<String>,
  /// The four bytes (as `0x...`) when no error of the contract has them.
  pub signature: Option<String>,
}

fn decode_revert_string(args: &[u8]) -> Option<String> {
  let w = Words::new(args);
  let offset = usize::try_from(w.uint_u64(0).ok()?).ok()?;
  let len = Big::from_bytes_be(num_bigint::Sign::Plus, Words::new(args).at(offset).ok()?).to_usize()?;
  let start = offset.checked_add(32)?;
  let bytes = args.get(start..start.checked_add(len)?)?;
  Some(String::from_utf8_lossy(bytes).into_owned())
}

/// Decodes revert data like viem's `decodeErrorResult` with the contract's ABI: `table` lists the custom errors
/// of that contract as (selector, name).
pub fn decode_revert(data: &[u8], table: &[([u8; 4], &str)]) -> RevertInfo {
  let (Some(sel), Some(args)) = (data.get(..4), data.get(4..)) else {
    return RevertInfo::default();
  };
  if sel == ERROR_SELECTOR {
    return match decode_revert_string(args) {
      Some(reason) => RevertInfo {
        name: Some("Error".into()),
        reason: Some(reason),
        signature: None,
      },
      None => RevertInfo::default(),
    };
  }
  if sel == PANIC_SELECTOR {
    let code = Words::new(args).uint_u64(0).ok();
    return match code {
      Some(c) => RevertInfo {
        name: Some("Panic".into()),
        reason: panic_reason(c).map(str::to_string),
        signature: None,
      },
      None => RevertInfo::default(),
    };
  }
  match table.iter().find(|(s, _)| s == sel) {
    Some((_, name)) => RevertInfo {
      name: Some((*name).to_string()),
      reason: None,
      signature: None,
    },
    None => RevertInfo {
      name: None,
      reason: None,
      signature: Some(format!("0x{}", hex::encode(sel))),
    },
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  fn big(n: u64) -> Big {
    Big::from(n)
  }

  #[test]
  fn selectors_of_well_known_functions() {
    assert_eq!(hex::encode(selector("transfer(address,uint256)")), "a9059cbb");
    assert_eq!(hex::encode(selector("balanceOf(address)")), "70a08231");
    assert_eq!(hex::encode(selector("approve(address,uint256)")), "095ea7b3");
  }

  #[test]
  fn static_arguments() {
    let a = Address::parse_raw("0x1111111111111111111111111111111111111111").unwrap();
    let data = encode_call(
      "f(uint256,address,bool)",
      &[Token::uint(7), Token::Addr(a), Token::Bool(true)],
    )
    .unwrap();
    assert_eq!(data.len(), 4 + 96);
    assert_eq!(data[35], 7);
    assert_eq!(&data[48..68], &[0x11u8; 20]);
    assert_eq!(data[99], 1);
  }

  #[test]
  fn dynamic_arguments_use_offsets() {
    let a = Address::parse_raw("0x1111111111111111111111111111111111111111").unwrap();
    let data = encode_call(
      "f(uint256,address[])",
      &[Token::uint(5), Token::AddrArray(vec![a.clone(), a])],
    )
    .unwrap();
    // selector, amount, offset 0x40, length 2, two addresses
    assert_eq!(data.len(), 4 + 32 * 5);
    assert_eq!(data[4 + 63], 0x40);
    assert_eq!(data[4 + 95], 2);
    // empty bytes after a static tuple: head has the tuple's words and one offset
    let t = Token::Tuple(vec![Token::uint(1), Token::uint(2)]);
    let data = encode_call("g((uint256,uint256),bytes)", &[t, Token::Bytes(vec![])]).unwrap();
    assert_eq!(data.len(), 4 + 32 * 4);
    assert_eq!(data[4 + 95], 0x60);
  }

  #[test]
  fn refuses_numbers_that_do_not_fit() {
    assert!(encode_call("f(uint256)", &[Token::Uint(Big::from(-1))]).is_err());
    let too_big = Big::from(1u8) << 256;
    assert!(encode_call("f(uint256)", &[Token::Uint(too_big)]).is_err());
    let max = (Big::from(1u8) << 256) - Big::from(1u8);
    assert!(encode_call("f(uint256)", &[Token::Uint(max)]).is_ok());
    assert!(encode_call("f(uint256)", &[Token::Uint(Big::from(0))]).is_ok());
  }

  #[test]
  fn reads_words_with_bounds_checks() {
    let mut data = vec![0u8; 96];
    data[31] = 9;
    data[95] = 1;
    let w = Words::new(&data);
    assert_eq!(w.uint(0).unwrap(), big(9));
    assert!(w.boolean(2).unwrap());
    assert!(w.word(3).is_err());
    assert!(w.uint(usize::MAX).is_err());
    assert!(Words::new(&[]).uint(0).is_err());
  }

  #[test]
  fn reads_an_array_and_refuses_a_lying_length() {
    // offset 0x20, length 2, values 5 and 6
    let mut data = vec![0u8; 128];
    data[31] = 0x20;
    data[63] = 2;
    data[95] = 5;
    data[127] = 6;
    assert_eq!(Words::new(&data).uint_array(0).unwrap(), vec![big(5), big(6)]);
    data[63] = 3;
    assert!(Words::new(&data).uint_array(0).is_err());
    data[63] = 0xff;
    data[62] = 0xff;
    assert!(Words::new(&data).uint_array(0).is_err());
  }

  #[test]
  fn revert_data() {
    let table = [([1u8, 2, 3, 4], "MyError")];
    assert_eq!(decode_revert(&[1, 2, 3, 4, 9], &table).name.as_deref(), Some("MyError"));
    let unknown = decode_revert(&[9, 9, 9, 9], &table);
    assert_eq!(unknown.name, None);
    assert_eq!(unknown.signature.as_deref(), Some("0x09090909"));
    assert_eq!(decode_revert(&[], &table), RevertInfo::default());
    // Error("no")
    let mut e = ERROR_SELECTOR.to_vec();
    e.extend_from_slice(&word_usize(32));
    e.extend_from_slice(&word_usize(2));
    e.extend_from_slice(b"no");
    e.extend_from_slice(&[0u8; 30]);
    let d = decode_revert(&e, &table);
    assert_eq!((d.name.as_deref(), d.reason.as_deref()), (Some("Error"), Some("no")));
    // Panic(0x11)
    let mut p = PANIC_SELECTOR.to_vec();
    p.extend_from_slice(&word_usize(0x11));
    let d = decode_revert(&p, &table);
    assert_eq!(d.name.as_deref(), Some("Panic"));
    assert_eq!(
      d.reason.as_deref(),
      Some("Arithmetic operation resulted in underflow or overflow.")
    );
  }
}
