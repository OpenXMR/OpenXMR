// SPDX-License-Identifier: GPL-3.0-or-later
//! An EVM address. It keeps the text it was made from: the TypeScript keeper logs an address of the deployments
//! file exactly as written there, and an address decoded from the chain in EIP-55 checksum form (as viem returns it).

use crate::types::{fail, Res};
use sha3::{Digest, Keccak256};
use std::fmt;
use std::hash::{Hash, Hasher};

pub fn keccak256(data: &[u8]) -> [u8; 32] {
  let mut h = Keccak256::new();
  h.update(data);
  h.finalize().into()
}

#[derive(Clone, Debug)]
pub struct Address {
  bytes: [u8; 20],
  text: String,
}

impl PartialEq for Address {
  fn eq(&self, other: &Self) -> bool {
    self.bytes == other.bytes
  }
}
impl Eq for Address {}
impl Hash for Address {
  fn hash<H: Hasher>(&self, state: &mut H) {
    self.bytes.hash(state);
  }
}

/// The EIP-55 mixed-case form of 20 bytes.
pub fn checksum(bytes: &[u8; 20]) -> String {
  let lower = hex::encode(bytes);
  let digest = keccak256(lower.as_bytes());
  let mut out = String::with_capacity(42);
  out.push_str("0x");
  for (i, c) in lower.chars().enumerate() {
    let byte = digest.get(i / 2).copied().unwrap_or(0);
    let nibble = if i % 2 == 0 { byte >> 4 } else { byte & 0x0f };
    if c.is_ascii_alphabetic() && nibble >= 8 {
      out.push(c.to_ascii_uppercase());
    } else {
      out.push(c);
    }
  }
  out
}

impl Address {
  /// `0x` and 40 hex digits of any case (no checksum check, like viem's `isAddress(x, { strict: false })`).
  /// The text is kept as written.
  pub fn parse_raw(s: &str) -> Option<Address> {
    let rest = s.strip_prefix("0x")?;
    if rest.len() != 40 || !rest.bytes().all(|c| c.is_ascii_hexdigit()) {
      return None;
    }
    let mut bytes = [0u8; 20];
    hex::decode_to_slice(rest, &mut bytes).ok()?;
    Some(Address {
      bytes,
      text: s.to_string(),
    })
  }

  /// An address that came from the chain: checksum form.
  pub fn from_bytes(bytes: [u8; 20]) -> Address {
    let text = checksum(&bytes);
    Address { bytes, text }
  }

  pub fn from_slice(b: &[u8]) -> Res<Address> {
    match <[u8; 20]>::try_from(b) {
      Ok(bytes) => Ok(Address::from_bytes(bytes)),
      Err(_) => fail("address must be 20 bytes"),
    }
  }

  pub fn zero() -> Address {
    Address::from_bytes([0u8; 20])
  }

  pub fn bytes(&self) -> &[u8; 20] {
    &self.bytes
  }

  /// `0x` and lower-case hex.
  pub fn lower(&self) -> String {
    format!("0x{}", hex::encode(self.bytes))
  }

  pub fn text(&self) -> &str {
    &self.text
  }
}

impl fmt::Display for Address {
  fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
    f.write_str(&self.text)
  }
}
