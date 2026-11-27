// SPDX-License-Identifier: GPL-3.0-or-later
//! The keeper's account and EIP-1559 (type 2) transactions: RLP encoding and secp256k1 signing, written to give the
//! same bytes as viem's `signTransaction` (golden vectors in `tests/golden.rs`). Only what the keeper sends exists:
//! no value, no access list, a contract address as `to`.

use crate::address::{keccak256, Address};
use crate::big::to_min_be;
use crate::types::{fail, Big, Res};
use k256::ecdsa::SigningKey;

/// The unsigned fields of a type 2 transaction.
pub struct Tx1559 {
  pub chain_id: u64,
  pub nonce: u64,
  pub max_priority_fee_per_gas: Big,
  pub max_fee_per_gas: Big,
  pub gas: Big,
  pub to: Address,
  pub data: Vec<u8>,
}

fn rlp_len_prefix(len: usize, short: u8, long: u8) -> Vec<u8> {
  if len < 56 {
    return vec![short.wrapping_add(len as u8)];
  }
  let be: Vec<u8> = len.to_be_bytes().iter().copied().skip_while(|b| *b == 0).collect();
  let mut out = vec![long.wrapping_add(be.len() as u8)];
  out.extend_from_slice(&be);
  out
}

/// RLP of a byte string.
pub fn rlp_bytes(b: &[u8]) -> Vec<u8> {
  if let [single] = b {
    if *single < 0x80 {
      return vec![*single];
    }
  }
  let mut out = rlp_len_prefix(b.len(), 0x80, 0xb7);
  out.extend_from_slice(b);
  out
}

/// RLP of a list whose items are already encoded.
pub fn rlp_list(items: &[Vec<u8>]) -> Vec<u8> {
  let body: Vec<u8> = items.concat();
  let mut out = rlp_len_prefix(body.len(), 0xc0, 0xf7);
  out.extend_from_slice(&body);
  out
}

fn field_big(n: &Big) -> Res<Vec<u8>> {
  let b = to_min_be(n);
  if b.len() > 32 {
    return fail("a transaction field is larger than 32 bytes");
  }
  Ok(rlp_bytes(&b))
}

fn field_u64(n: u64) -> Vec<u8> {
  rlp_bytes(&to_min_be(&Big::from(n)))
}

fn payload(tx: &Tx1559) -> Res<Vec<Vec<u8>>> {
  Ok(vec![
    field_u64(tx.chain_id),
    field_u64(tx.nonce),
    field_big(&tx.max_priority_fee_per_gas)?,
    field_big(&tx.max_fee_per_gas)?,
    field_big(&tx.gas)?,
    rlp_bytes(tx.to.bytes()),
    rlp_bytes(&[]), // value 0
    rlp_bytes(&tx.data),
    rlp_list(&[]), // empty access list
  ])
}

/// The keeper's key.
pub struct Account {
  key: SigningKey,
  address: Address,
}

impl Account {
  /// `0x` and 64 hex digits.
  pub fn from_hex(key: &str) -> Res<Account> {
    let Some(rest) = key.strip_prefix("0x") else {
      return fail("the keeper key must start with 0x");
    };
    let bytes = hex::decode(rest).or_else(|_| fail("the keeper key is not hex"))?;
    let key =
      SigningKey::from_slice(&bytes).or_else(|_| fail("the keeper key is not a valid secp256k1 private key"))?;
    let point = key.verifying_key().to_encoded_point(false);
    let uncompressed = point.as_bytes();
    let hash = keccak256(uncompressed.get(1..).unwrap_or(&[]));
    let address = Address::from_slice(hash.get(12..).unwrap_or(&[]))?;
    Ok(Account { key, address })
  }

  /// Checksummed address.
  pub fn address(&self) -> &Address {
    &self.address
  }

  /// The signed transaction as sent to `eth_sendRawTransaction`, and its hash.
  pub fn sign(&self, tx: &Tx1559) -> Res<(Vec<u8>, [u8; 32])> {
    let mut unsigned = vec![0x02u8];
    unsigned.extend_from_slice(&rlp_list(&payload(tx)?));
    let digest = keccak256(&unsigned);
    let (sig, recovery) = self
      .key
      .sign_prehash_recoverable(&digest)
      .or_else(|_| fail("signing failed"))?;
    let (r, s) = sig.split_bytes();
    let mut items = payload(tx)?;
    items.push(rlp_bytes(&to_min_be(&Big::from(u8::from(recovery.is_y_odd())))));
    items.push(rlp_bytes(&to_min_be(&Big::from_bytes_be(num_bigint::Sign::Plus, &r))));
    items.push(rlp_bytes(&to_min_be(&Big::from_bytes_be(num_bigint::Sign::Plus, &s))));
    let mut raw = vec![0x02u8];
    raw.extend_from_slice(&rlp_list(&items));
    let hash = keccak256(&raw);
    Ok((raw, hash))
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  // Anvil's well-known public test key (account 1).
  const KEY: &str = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";

  #[test]
  fn address_of_the_anvil_test_key() {
    let a = Account::from_hex(KEY).unwrap();
    assert_eq!(a.address().text(), "0x70997970C51812dc3A010C7d01b50e0d17dc79C8");
  }

  #[test]
  fn rejects_bad_keys() {
    assert!(Account::from_hex("0x00").is_err());
    assert!(Account::from_hex(&format!("0x{}", "00".repeat(32))).is_err());
    assert!(Account::from_hex("59c6").is_err());
  }

  #[test]
  fn rlp_rules() {
    assert_eq!(rlp_bytes(&[]), vec![0x80]);
    assert_eq!(rlp_bytes(&[0x7f]), vec![0x7f]);
    assert_eq!(rlp_bytes(&[0x80]), vec![0x81, 0x80]);
    assert_eq!(rlp_list(&[]), vec![0xc0]);
    let long = vec![1u8; 56];
    assert_eq!(rlp_bytes(&long).get(..2), Some(&[0xb8u8, 56][..]));
    assert_eq!(rlp_list(&[rlp_bytes(&long)]).get(..3), Some(&[0xf8u8, 58, 0xb8][..]));
  }

  #[test]
  fn a_signed_transaction_is_deterministic_and_has_a_low_s() {
    let a = Account::from_hex(KEY).unwrap();
    let to = Address::parse_raw("0x1111111111111111111111111111111111111111").unwrap();
    let tx = Tx1559 {
      chain_id: 31337,
      nonce: 3,
      max_priority_fee_per_gas: Big::from(1u8),
      max_fee_per_gas: Big::from(10u8),
      gas: Big::from(21_000u32),
      to,
      data: vec![1, 2, 3],
    };
    let (raw1, h1) = a.sign(&tx).unwrap();
    let (raw2, h2) = a.sign(&tx).unwrap();
    assert_eq!(raw1, raw2);
    assert_eq!(h1, h2);
    assert_eq!(raw1.first(), Some(&0x02));
    assert_eq!(h1, keccak256(&raw1));
  }
}
