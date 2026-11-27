// SPDX-License-Identifier: GPL-3.0-or-later
//! The duties of the keeper, one module each. Order of work in one run: oracle, liquidations, lending liquidations,
//! limit orders, deposit-swap intents (`keeper::build_tasks`).

pub mod intents;
pub mod lend_liquidate;
pub mod liquidate;
pub mod oracle;
pub mod orders;

use crate::abi::keccak_topic;
use crate::address::Address;
use crate::types::{Big, Res};
use serde_json::Value;

/// A big number as the TypeScript keeper logs it (`bigint` becomes a string).
pub fn bs(n: &Big) -> Value {
  Value::String(n.to_string())
}

/// The topic of an indexed address.
pub fn address_topic(a: &Address) -> Value {
  Value::String(format!("0x{}{}", "00".repeat(12), hex::encode(a.bytes())))
}

pub fn topic0(signature: &str) -> Value {
  Value::String(format!("0x{}", hex::encode(keccak_topic(signature))))
}

/// An indexed address read from a log topic (checksum form).
pub fn topic_address(t: &[u8; 32]) -> Res<Address> {
  Address::from_slice(t.get(12..).unwrap_or(&[]))
}

pub fn topic_uint(t: &[u8; 32]) -> Big {
  Big::from_bytes_be(num_bigint::Sign::Plus, t)
}
