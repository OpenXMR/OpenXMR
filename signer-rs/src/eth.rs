// SPDX-License-Identifier: GPL-3.0-or-later
//! Ethereum primitives on the signer key: keccak256, addresses (EIP-55), ECDSA signatures in the form the
//! bridge accepts (65 bytes `r || s || v`, v 27/28, low s, deterministic per RFC 6979), public key
//! recovery, and EIP-191 message hashing.
//!
//! Keys, addresses, hashes and signatures travel as hex strings with `0x`, as in the TypeScript signer.

use crate::error::{Error, Result};
use k256::ecdsa::{RecoveryId, Signature, SigningKey, VerifyingKey};
use sha3::{Digest, Keccak256};

pub const ZERO_ADDRESS: &str = "0x0000000000000000000000000000000000000000";

pub fn keccak256(data: &[u8]) -> [u8; 32] {
  Keccak256::digest(data).into()
}

/// `0x` + lower-case hex.
pub fn hex0x(bytes: &[u8]) -> String {
  format!("0x{}", hex::encode(bytes))
}

/// Bytes of a hex string with or without `0x`.
pub fn unhex(text: &str) -> Result<Vec<u8>> {
  hex::decode(text.strip_prefix("0x").unwrap_or(text)).map_err(|_| Error::other("malformed hex"))
}

/// Exactly 32 bytes from hex with or without `0x`.
pub fn unhex32(text: &str) -> Result<[u8; 32]> {
  <[u8; 32]>::try_from(unhex(text)?.as_slice()).map_err(|_| Error::other("expected 32 bytes of hex"))
}

/// `0x` and 40 hex digits in any case (viem `isAddress(value, { strict: false })`).
pub fn is_address(text: &str) -> bool {
  match text.strip_prefix("0x") {
    Some(bare) => bare.len() == 40 && bare.bytes().all(|b| b.is_ascii_hexdigit()),
    None => false,
  }
}

/// The 20 bytes of an address (any case).
pub fn address_bytes(address: &str) -> Result<[u8; 20]> {
  if !is_address(address) {
    return Err(Error::other(format!("Address \"{address}\" is invalid.")));
  }
  <[u8; 20]>::try_from(unhex(address)?.as_slice()).map_err(|_| Error::other("malformed address"))
}

/// The EIP-55 checksum form of 20 address bytes.
pub fn checksum_address(bytes: &[u8; 20]) -> String {
  let lower = hex::encode(bytes);
  let hash = keccak256(lower.as_bytes());
  let mut out = String::with_capacity(42);
  out.push_str("0x");
  for (i, c) in lower.chars().enumerate() {
    let byte = hash.get(i / 2).copied().unwrap_or(0);
    let nibble = if i % 2 == 0 { byte >> 4 } else { byte & 0x0f };
    out.push(if nibble >= 8 { c.to_ascii_uppercase() } else { c });
  }
  out
}

/// The checksum form of an address given in any case (viem `getAddress`).
pub fn get_address(address: &str) -> Result<String> {
  Ok(checksum_address(&address_bytes(address)?))
}

/// True when both are addresses and name the same account (comparison without case).
pub fn same_address(a: &str, b: &str) -> bool {
  a.eq_ignore_ascii_case(b)
}

/// The numeric order of addresses (`BigInt(a) < BigInt(b)`): order of the lower-case hex.
pub fn address_cmp(a: &str, b: &str) -> std::cmp::Ordering {
  a.to_ascii_lowercase().cmp(&b.to_ascii_lowercase())
}

fn signing_key(key: &str) -> Result<SigningKey> {
  SigningKey::from_slice(&unhex32(key)?).map_err(|_| Error::other("invalid private key"))
}

/// Uncompressed public key (`0x04` + 64 bytes) of a private key.
pub fn public_key_of(key: &str) -> Result<String> {
  Ok(hex0x(
    signing_key(key)?.verifying_key().to_encoded_point(false).as_bytes(),
  ))
}

/// Address of an uncompressed public key (`0x04` + 64 bytes).
pub fn address_of_public_key(public_key: &str) -> Result<String> {
  let bytes = unhex(public_key)?;
  let body = match bytes.split_first() {
    Some((4, body)) if body.len() == 64 => body,
    _ => return Err(Error::other("expected an uncompressed public key")),
  };
  let hash = keccak256(body);
  let tail = hash.get(12..).ok_or_else(|| Error::other("hash too short"))?;
  let twenty = <[u8; 20]>::try_from(tail).map_err(|_| Error::other("hash too short"))?;
  Ok(checksum_address(&twenty))
}

/// Address of a private key (viem `privateKeyToAccount(key).address`).
pub fn address_of_key(key: &str) -> Result<String> {
  address_of_public_key(&public_key_of(key)?)
}

/// Signs a 32-byte digest: `0x` + r (32) + s (32) + v (27 or 28), low s, RFC 6979.
pub fn sign_hash(key: &str, hash: &[u8; 32]) -> Result<String> {
  let (signature, recovery) = signing_key(key)?
    .sign_prehash_recoverable(hash)
    .map_err(|_| Error::other("signing failed"))?;
  let mut out = signature.to_bytes().to_vec();
  out.push(27u8.saturating_add(recovery.to_byte() & 1));
  Ok(hex0x(&out))
}

/// The uncompressed public key that made `signature` over `hash`. Accepts v 27/28 or 0/1, and a high
/// s (as viem does); fails on a malformed signature.
pub fn recover_public_key(hash: &[u8; 32], signature: &str) -> Result<String> {
  let bad = || Error::other("invalid signature");
  let bytes = unhex(signature)?;
  let (rs, v) = match bytes.split_last() {
    Some((v, rs)) if rs.len() == 64 => (rs, *v),
    _ => return Err(bad()),
  };
  let bit = match v {
    0 | 27 => 0u8,
    1 | 28 => 1u8,
    _ => return Err(bad()),
  };
  let mut sig = Signature::from_slice(rs).map_err(|_| bad())?;
  let mut recovery = RecoveryId::from_byte(bit).ok_or_else(bad)?;
  // k256 only verifies low-s signatures. (r, n - s) with the other parity is the same signature.
  if let Some(normalized) = sig.normalize_s() {
    sig = normalized;
    recovery = RecoveryId::from_byte(bit ^ 1).ok_or_else(bad)?;
  }
  let key = VerifyingKey::recover_from_prehash(hash, &sig, recovery).map_err(|_| bad())?;
  Ok(hex0x(key.to_encoded_point(false).as_bytes()))
}

/// The address that made `signature` over `hash`.
pub fn recover_address(hash: &[u8; 32], signature: &str) -> Result<String> {
  address_of_public_key(&recover_public_key(hash, signature)?)
}

/// EIP-191: keccak256("\x19Ethereum Signed Message:\n" + byte length + message).
pub fn hash_message(message: &str) -> [u8; 32] {
  let mut data = format!("\x19Ethereum Signed Message:\n{}", message.len()).into_bytes();
  data.extend_from_slice(message.as_bytes());
  keccak256(&data)
}

/// EIP-191 signature of a text (viem `account.signMessage({ message })`).
pub fn sign_message(key: &str, message: &str) -> Result<String> {
  sign_hash(key, &hash_message(message))
}

#[cfg(test)]
#[allow(clippy::panic, clippy::unwrap_used)]
mod tests {
  use super::*;

  // PUBLIC TEST KEY: the well-known Anvil development key 0. Never use it outside tests.
  const KEY0: &str = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
  const ADDR0: &str = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";

  #[test]
  fn key_to_address_with_checksum() {
    assert_eq!(address_of_key(KEY0).unwrap(), ADDR0);
    assert_eq!(get_address(&ADDR0.to_lowercase()).unwrap(), ADDR0);
    assert_eq!(
      get_address("0x70997970c51812dc3a010c7d01b50e0d17dc79c8").unwrap(),
      "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
    );
    assert!(is_address("0xF39FD6E51AAD88F6F4CE6AB8827279CFFFB92266"));
    assert!(!is_address("f39Fd6e51aad88F6F4ce6aB8827279cffFb92266"));
    assert!(!is_address("0xf39Fd6e51aad88F6F4ce6aB8827279cffFb9226"));
    assert!(address_of_key("0x00").is_err());
    assert!(address_of_key(&format!("0x{}", "0".repeat(64))).is_err());
  }

  #[test]
  fn sign_and_recover() {
    let hash = hash_message("hello");
    assert_eq!(
      hex0x(&hash),
      "0x50b2c43fd39106bafbba0da34fc430e1f91e3c96ea2acee2bc34119f92b37750"
    );
    let sig = sign_message(KEY0, "hello").unwrap();
    assert_eq!(sig.len(), 132);
    assert_eq!(recover_address(&hash, &sig).unwrap(), ADDR0);
    assert_eq!(
      address_of_public_key(&recover_public_key(&hash, &sig).unwrap()).unwrap(),
      ADDR0
    );
    // v given as 0/1 recovers the same key.
    let v = u8::from_str_radix(&sig[130..], 16).unwrap();
    let alt = format!("{}{:02x}", &sig[..130], v - 27);
    assert_eq!(recover_address(&hash, &alt).unwrap(), ADDR0);
    // Another message does not recover to the key.
    assert_ne!(recover_address(&hash_message("hallo"), &sig).unwrap(), ADDR0);
    assert!(recover_address(&hash, "0x1234").is_err());
  }
}
