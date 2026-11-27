// SPDX-License-Identifier: GPL-3.0-or-later
//! Monero addresses and keys. A port of the package `packages/xmr-utils/src` (`address.ts`, `base58.ts`,
//! `bytes.ts`, `keys.ts`, `subaddress.ts`, `index.ts`): Monero base58, address encoding, decoding and
//! validation, the view public key of a private view key, and subaddress derivation.
//!
//! Same checks in the same order and the same error texts as the TypeScript package. Every error is
//! `Error::Other` (the package throws a plain `Error`).

use crate::error::{Error, Result};
use crate::eth::keccak256;
use curve25519_dalek::edwards::{CompressedEdwardsY, EdwardsPoint};
use curve25519_dalek::scalar::Scalar;
use curve25519_dalek::traits::IsIdentity;

// --- bytes.ts ----------------------------------------------------------------------------------

/// Bytes accepted by the public functions: raw bytes, or a hex string with or without a `0x` prefix.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BytesLike<'a> {
  Bytes(&'a [u8]),
  Hex(&'a str),
}

impl<'a> From<&'a str> for BytesLike<'a> {
  fn from(v: &'a str) -> Self {
    BytesLike::Hex(v)
  }
}
impl<'a> From<&'a String> for BytesLike<'a> {
  fn from(v: &'a String) -> Self {
    BytesLike::Hex(v.as_str())
  }
}
impl<'a> From<&'a [u8]> for BytesLike<'a> {
  fn from(v: &'a [u8]) -> Self {
    BytesLike::Bytes(v)
  }
}
impl<'a> From<&'a Vec<u8>> for BytesLike<'a> {
  fn from(v: &'a Vec<u8>) -> Self {
    BytesLike::Bytes(v.as_slice())
  }
}
impl<'a, const N: usize> From<&'a [u8; N]> for BytesLike<'a> {
  fn from(v: &'a [u8; N]) -> Self {
    BytesLike::Bytes(v.as_slice())
  }
}

/// Parses hex (optional `0x` or `0X`, either case, even length) into bytes. Fails on anything else.
pub fn from_hex(hex: &str) -> Result<Vec<u8>> {
  let h = hex.strip_prefix("0x").or_else(|| hex.strip_prefix("0X")).unwrap_or(hex);
  if !h.len().is_multiple_of(2) || !h.bytes().all(|b| b.is_ascii_hexdigit()) {
    return Err(Error::other("invalid hex string"));
  }
  hex::decode(h).map_err(|_| Error::other("invalid hex string"))
}

/// Lower-case hex without prefix.
pub fn to_hex(bytes: &[u8]) -> String {
  hex::encode(bytes)
}

/// Exactly `N` bytes of a `BytesLike`. `what` names the field in errors.
fn to_bytes<const N: usize>(input: BytesLike<'_>, what: &str) -> Result<[u8; N]> {
  let b = match input {
    BytesLike::Hex(text) => from_hex(text).map_err(|_| Error::other(format!("{what}: invalid hex string")))?,
    BytesLike::Bytes(bytes) => bytes.to_vec(),
  };
  <[u8; N]>::try_from(b.as_slice()).map_err(|_| Error::other(format!("{what}: expected {N} bytes, got {}", b.len())))
}

// --- base58.ts ---------------------------------------------------------------------------------

// Monero base58: the input is split into 8-byte blocks, each encoded independently to 11 characters
// (big-endian, left-padded with '1'). A final partial block of k bytes encodes to ENCODED_BLOCK_SIZES[k]
// characters. Matches src/common/base58.cpp in the Monero source.
const ALPHABET: &[u8; 58] = b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const FULL_BLOCK: usize = 8;
const FULL_ENCODED: usize = 11;
const ENCODED_BLOCK_SIZES: [usize; 9] = [0, 2, 3, 5, 6, 7, 9, 10, 11];

fn encode_block(block: &[u8], out: &mut String) {
  let mut n: u64 = 0;
  for b in block {
    n = (n << 8) | u64::from(*b);
  }
  let size = ENCODED_BLOCK_SIZES.get(block.len()).copied().unwrap_or(0);
  let mut chars = vec![b'1'; size];
  for slot in chars.iter_mut().rev() {
    if n == 0 {
      break;
    }
    let digit = usize::try_from(n % 58).unwrap_or(0);
    *slot = ALPHABET.get(digit).copied().unwrap_or(b'1');
    n /= 58;
  }
  out.extend(chars.into_iter().map(char::from));
}

pub fn base58_encode(data: &[u8]) -> String {
  let mut out = String::new();
  for block in data.chunks(FULL_BLOCK) {
    encode_block(block, &mut out);
  }
  out
}

/// One block of UTF-16 code units (JavaScript string positions) to its bytes.
fn decode_block(chars: &[u16], out: &mut Vec<u8>) -> Result<()> {
  let size = match ENCODED_BLOCK_SIZES.iter().position(|s| *s == chars.len()) {
    Some(size) if size >= 1 => size,
    _ => return Err(Error::other("base58: invalid block length")),
  };
  let mut n: u128 = 0;
  for c in chars {
    let d = ALPHABET
      .iter()
      .position(|a| u16::from(*a) == *c)
      .ok_or_else(|| Error::other("base58: invalid character"))?;
    // At most 11 digits below 58: the value stays far below 2^128.
    n = n.saturating_mul(58).saturating_add(u128::try_from(d).unwrap_or(0));
  }
  let bits = u32::try_from(size.saturating_mul(8)).unwrap_or(64);
  if n >= 1u128.checked_shl(bits).unwrap_or(u128::MAX) {
    return Err(Error::other("base58: block value overflows"));
  }
  let bytes = n.to_be_bytes();
  let tail = bytes.get(bytes.len().saturating_sub(size)..).unwrap_or(&[]);
  out.extend_from_slice(tail);
  Ok(())
}

pub fn base58_decode(text: &str) -> Result<Vec<u8>> {
  // JavaScript measures and cuts a string in UTF-16 code units; do the same so that every input gets
  // the same answer. A unit outside the alphabet is an invalid character.
  let units: Vec<u16> = text.encode_utf16().collect();
  let rest = units.len() % FULL_ENCODED;
  if !ENCODED_BLOCK_SIZES.contains(&rest) {
    return Err(Error::other("base58: invalid length"));
  }
  let mut out = Vec::with_capacity(units.len());
  for block in units.chunks(FULL_ENCODED) {
    decode_block(block, &mut out)?;
  }
  Ok(out)
}

// --- keys.ts -----------------------------------------------------------------------------------

/// Monero's Hs: Keccak-256 of the data, read as a little-endian integer, reduced mod l.
fn hash_to_scalar(data: &[u8]) -> Scalar {
  Scalar::from_bytes_mod_order(keccak256(data))
}

/// Parses and validates a private scalar: 32 bytes, 0 < s < l (little-endian).
fn parse_scalar(input: BytesLike<'_>, what: &str) -> Result<Scalar> {
  let bytes: [u8; 32] = to_bytes(input, what)?;
  match Option::<Scalar>::from(Scalar::from_canonical_bytes(bytes)) {
    Some(s) if s != Scalar::ZERO => Ok(s),
    _ => Err(Error::other(format!(
      "{what}: not a canonical non-zero scalar below the group order"
    ))),
  }
}

/// Parses a public key: 32 bytes, canonical encoding, on the curve, in the prime-order subgroup, not
/// the identity. (Every key a real Monero wallet produces satisfies this.)
fn parse_point(input: BytesLike<'_>, what: &str) -> Result<EdwardsPoint> {
  let bytes: [u8; 32] = to_bytes(input, what)?;
  // The decoder of curve25519-dalek also takes a y of p or more and "minus zero" as x. Encoding the
  // point again gives the one canonical form, so a difference shows a non-canonical input.
  let p = match CompressedEdwardsY(bytes).decompress() {
    Some(p) if p.compress().to_bytes() == bytes => p,
    _ => {
      return Err(Error::other(format!(
        "{what}: not a canonical point on the ed25519 curve"
      )))
    }
  };
  if p.is_identity() || !p.is_torsion_free() {
    return Err(Error::other(format!("{what}: not a point of the prime-order subgroup")));
  }
  Ok(p)
}

/// Public key (32 bytes) for a private key: `priv * G`.
pub fn view_pub_from_priv<'a>(view_priv: impl Into<BytesLike<'a>>) -> Result<[u8; 32]> {
  Ok(
    EdwardsPoint::mul_base(&parse_scalar(view_priv.into(), "viewPriv")?)
      .compress()
      .to_bytes(),
  )
}

// --- address.ts --------------------------------------------------------------------------------

/// The local regtest network uses the mainnet address format, so use `Mainnet` for it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Network {
  Mainnet,
  Testnet,
  Stagenet,
}

const NETWORKS: [Network; 3] = [Network::Mainnet, Network::Testnet, Network::Stagenet];

impl Network {
  pub fn as_str(self) -> &'static str {
    match self {
      Network::Mainnet => "mainnet",
      Network::Testnet => "testnet",
      Network::Stagenet => "stagenet",
    }
  }
  pub fn parse(text: &str) -> Option<Network> {
    NETWORKS.into_iter().find(|n| n.as_str() == text)
  }
}

impl std::fmt::Display for Network {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.write_str(self.as_str())
  }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AddressType {
  Standard,
  Subaddress,
  Integrated,
}

const TYPES: [AddressType; 3] = [AddressType::Standard, AddressType::Subaddress, AddressType::Integrated];

impl AddressType {
  pub fn as_str(self) -> &'static str {
    match self {
      AddressType::Standard => "standard",
      AddressType::Subaddress => "subaddress",
      AddressType::Integrated => "integrated",
    }
  }
}

impl std::fmt::Display for AddressType {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.write_str(self.as_str())
  }
}

/// Address prefix bytes, from the Monero source, src/cryptonote_config.h (v0.18.x):
///   mainnet : CRYPTONOTE_PUBLIC_ADDRESS_BASE58_PREFIX 18, INTEGRATED 19, SUBADDRESS 42
///   testnet : namespace config::testnet   53, 54, 63
///   stagenet: namespace config::stagenet  24, 25, 36
/// All are below 128, so the varint prefix is a single byte.
fn prefix_of(network: Network, kind: AddressType) -> u8 {
  match (network, kind) {
    (Network::Mainnet, AddressType::Standard) => 18,
    (Network::Mainnet, AddressType::Integrated) => 19,
    (Network::Mainnet, AddressType::Subaddress) => 42,
    (Network::Testnet, AddressType::Standard) => 53,
    (Network::Testnet, AddressType::Integrated) => 54,
    (Network::Testnet, AddressType::Subaddress) => 63,
    (Network::Stagenet, AddressType::Standard) => 24,
    (Network::Stagenet, AddressType::Integrated) => 25,
    (Network::Stagenet, AddressType::Subaddress) => 36,
  }
}

const CHECKSUM_LEN: usize = 4;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecodedAddress {
  pub network: Network,
  /// `type` in TypeScript.
  pub kind: AddressType,
  pub spend_pub: [u8; 32],
  pub view_pub: [u8; 32],
  /// 8 bytes, only for integrated addresses.
  pub payment_id: Option<[u8; 8]>,
}

impl DecodedAddress {
  /// The input of `encode_address` that gives this address again (`encodeAddress(d)` in TypeScript).
  pub fn parts(&self) -> AddressParts<'_> {
    AddressParts {
      network: self.network,
      kind: self.kind,
      spend_pub: BytesLike::Bytes(&self.spend_pub),
      view_pub: BytesLike::Bytes(&self.view_pub),
      payment_id: self.payment_id.as_ref().map(|p| BytesLike::Bytes(p.as_slice())),
    }
  }
}

/// Input to `encode_address`. `payment_id` is required for an integrated address and forbidden otherwise.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AddressParts<'a> {
  pub network: Network,
  pub kind: AddressType,
  pub spend_pub: BytesLike<'a>,
  pub view_pub: BytesLike<'a>,
  pub payment_id: Option<BytesLike<'a>>,
}

/// `{ ok: true, type }` or `{ ok: false, reason }` of TypeScript.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ValidationResult {
  Ok { kind: AddressType },
  Refused { reason: String },
}

impl ValidationResult {
  pub fn is_ok(&self) -> bool {
    matches!(self, ValidationResult::Ok { .. })
  }
  /// The address type of a valid address.
  pub fn kind(&self) -> Option<AddressType> {
    match self {
      ValidationResult::Ok { kind } => Some(*kind),
      ValidationResult::Refused { .. } => None,
    }
  }
  /// Why the address was refused.
  pub fn reason(&self) -> Option<&str> {
    match self {
      ValidationResult::Ok { .. } => None,
      ValidationResult::Refused { reason } => Some(reason.as_str()),
    }
  }
}

fn checksum(data: &[u8]) -> Vec<u8> {
  keccak256(data).iter().take(CHECKSUM_LEN).copied().collect()
}

/// Builds an address string. Keys must be canonical subgroup points; fails otherwise.
pub fn encode_address(parts: &AddressParts<'_>) -> Result<String> {
  let prefix = prefix_of(parts.network, parts.kind);
  let spend = parse_point(parts.spend_pub, "spendPub")?.compress().to_bytes();
  let view = parse_point(parts.view_pub, "viewPub")?.compress().to_bytes();
  let mut data = vec![prefix];
  data.extend_from_slice(&spend);
  data.extend_from_slice(&view);
  if parts.kind == AddressType::Integrated {
    let payment_id = parts
      .payment_id
      .ok_or_else(|| Error::other("paymentId is required for integrated addresses"))?;
    data.extend_from_slice(&to_bytes::<8>(payment_id, "paymentId")?);
  } else if parts.payment_id.is_some() {
    return Err(Error::other("paymentId is only allowed for integrated addresses"));
  }
  let sum = checksum(&data);
  data.extend_from_slice(&sum);
  Ok(base58_encode(&data))
}

/// Decodes and fully validates an address (base58, length, checksum, known prefix, canonical keys).
pub fn decode_address(address: &str) -> Result<DecodedAddress> {
  let raw = base58_decode(address)?;
  if raw.len() != 69 && raw.len() != 77 {
    return Err(Error::other(format!(
      "invalid address length ({} bytes decoded)",
      raw.len()
    )));
  }
  let (data, sum) = raw.split_at(raw.len().saturating_sub(CHECKSUM_LEN));
  if sum != checksum(data).as_slice() {
    return Err(Error::other("invalid checksum"));
  }
  let first = data.first().copied().unwrap_or(0);
  let mut found: Option<(Network, AddressType)> = None;
  for network in NETWORKS {
    for kind in TYPES {
      if prefix_of(network, kind) == first {
        found = Some((network, kind));
      }
    }
  }
  let (network, kind) = found.ok_or_else(|| Error::other(format!("unknown network prefix byte {first}")))?;
  let want_len = if kind == AddressType::Integrated { 77 } else { 69 };
  if raw.len() != want_len {
    return Err(Error::other(format!("invalid length for {kind} address")));
  }
  let spend_slice = data.get(1..33).unwrap_or(&[]);
  let view_slice = data.get(33..65).unwrap_or(&[]);
  parse_point(BytesLike::Bytes(spend_slice), "spendPub")?;
  parse_point(BytesLike::Bytes(view_slice), "viewPub")?;
  let spend_pub: [u8; 32] = to_bytes(BytesLike::Bytes(spend_slice), "spendPub")?;
  let view_pub: [u8; 32] = to_bytes(BytesLike::Bytes(view_slice), "viewPub")?;
  let payment_id = if kind == AddressType::Integrated {
    Some(to_bytes::<8>(
      BytesLike::Bytes(data.get(65..73).unwrap_or(&[])),
      "paymentId",
    )?)
  } else {
    None
  };
  Ok(DecodedAddress {
    network,
    kind,
    spend_pub,
    view_pub,
    payment_id,
  })
}

/// Validates an address for a network. Never fails: a refusal carries the reason.
pub fn validate_address(address: &str, network: Network) -> ValidationResult {
  let d = match decode_address(address) {
    Ok(d) => d,
    Err(e) => return ValidationResult::Refused { reason: e.to_string() },
  };
  if d.network != network {
    return ValidationResult::Refused {
      reason: format!("address is for {}, expected {network}", d.network),
    };
  }
  ValidationResult::Ok { kind: d.kind }
}

// --- subaddress.ts -----------------------------------------------------------------------------

/// Domain separator HASH_KEY_SUBADDRESS = "SubAddr", declared as a `const char[]` in
/// src/cryptonote_config.h; device_default.cpp hashes sizeof() of it, so the terminating NUL is part of
/// the data: 8 bytes in total.
const HASH_KEY_SUBADDRESS: [u8; 8] = [0x53, 0x75, 0x62, 0x41, 0x64, 0x64, 0x72, 0x00];

fn uint32(n: i64, what: &str) -> Result<u32> {
  u32::try_from(n).map_err(|_| Error::other(format!("{what}: must be an integer in 0..4294967295")))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DeriveSubaddressParams<'a> {
  pub spend_pub: BytesLike<'a>,
  pub view_priv: BytesLike<'a>,
  pub major: i64,
  pub minor: i64,
  pub network: Network,
}

/// Subaddress for account `major`, index `minor`, following device_default::get_subaddress in
/// src/device/device_default.cpp (and get_subaddress_secret_key there):
///   m = Hs("SubAddr\0" || viewPriv || major_le32 || minor_le32)
///   D = spendPub + m*G ;  C = viewPriv * D ; address = (spend = D, view = C)
/// Index (0, 0) is the main standard address (D = spendPub, C = viewPriv*G), not a subaddress.
/// Index layout (two uint32, major then minor): src/cryptonote_basic/subaddress_index.h.
pub fn derive_subaddress(p: &DeriveSubaddressParams<'_>) -> Result<String> {
  let major = uint32(p.major, "major")?;
  let minor = uint32(p.minor, "minor")?;
  let spend = parse_point(p.spend_pub, "spendPub")?;
  let a = parse_scalar(p.view_priv, "viewPriv")?;
  let view_priv: [u8; 32] = to_bytes(p.view_priv, "viewPriv")?;

  if major == 0 && minor == 0 {
    return encode_address(&AddressParts {
      network: p.network,
      kind: AddressType::Standard,
      spend_pub: BytesLike::Bytes(&spend.compress().to_bytes()),
      view_pub: BytesLike::Bytes(&view_pub_from_priv(&view_priv)?),
      payment_id: None,
    });
  }
  let mut data = HASH_KEY_SUBADDRESS.to_vec();
  data.extend_from_slice(&view_priv);
  data.extend_from_slice(&major.to_le_bytes());
  data.extend_from_slice(&minor.to_le_bytes());
  let m = hash_to_scalar(&data);
  if m == Scalar::ZERO {
    return Err(Error::other("degenerate subaddress secret (m = 0)"));
  }
  // Group operations of the curve: nothing can overflow.
  #[allow(clippy::arithmetic_side_effects)]
  let d = spend + EdwardsPoint::mul_base(&m);
  #[allow(clippy::arithmetic_side_effects)]
  let c = d * a;
  encode_address(&AddressParts {
    network: p.network,
    kind: AddressType::Subaddress,
    spend_pub: BytesLike::Bytes(&d.compress().to_bytes()),
    view_pub: BytesLike::Bytes(&c.compress().to_bytes()),
    payment_id: None,
  })
}

// Ports of packages/xmr-utils/test/{address,base58,property,vectors}.test.ts.
#[cfg(test)]
#[allow(
  clippy::panic,
  clippy::unwrap_used,
  clippy::expect_used,
  clippy::indexing_slicing,
  clippy::arithmetic_side_effects
)]
mod tests {
  use super::*;
  use crate::util::sha256_hex;
  use serde_json::Value;
  use std::collections::HashSet;

  /// Copied unchanged from packages/xmr-utils/test/vectors/monero-0.18.5.4.json.
  const VECTORS: &str = include_str!("tests/vectors/monero-0.18.5.4.json");

  struct Sub {
    major: i64,
    minor: i64,
    address: String,
  }
  struct Integrated {
    payment_id: String,
    address: String,
  }
  struct Net {
    network: Network,
    standard_address: String,
    spend_pub: String,
    view_priv: String,
    subaddresses: Vec<Sub>,
    integrated: Vec<Integrated>,
  }

  fn text(v: &Value, key: &str) -> String {
    v[key].as_str().unwrap().to_string()
  }

  fn vectors() -> Vec<Net> {
    let v: Value = serde_json::from_str(VECTORS).unwrap();
    let nets = v["networks"].as_array().unwrap();
    nets
      .iter()
      .map(|n| Net {
        network: Network::parse(n["network"].as_str().unwrap()).unwrap(),
        standard_address: text(n, "standardAddress"),
        spend_pub: text(n, "spendPub"),
        view_priv: text(n, "viewPriv"),
        subaddresses: n["subaddresses"]
          .as_array()
          .unwrap()
          .iter()
          .map(|s| Sub {
            major: s["major"].as_i64().unwrap(),
            minor: s["minor"].as_i64().unwrap(),
            address: text(s, "address"),
          })
          .collect(),
        integrated: n["integrated"]
          .as_array()
          .unwrap()
          .iter()
          .map(|i| Integrated {
            payment_id: text(i, "paymentId"),
            address: text(i, "address"),
          })
          .collect(),
      })
      .collect()
  }

  fn refused(reason: &str) -> ValidationResult {
    ValidationResult::Refused {
      reason: reason.to_string(),
    }
  }
  fn ok(kind: AddressType) -> ValidationResult {
    ValidationResult::Ok { kind }
  }
  fn msg<T: std::fmt::Debug>(r: Result<T>) -> String {
    r.unwrap_err().to_string()
  }

  // ---- address.test.ts: validateAddress ----

  // 'rejects the wrong network with a clear reason, for every type and network pair'
  #[test]
  fn rejects_the_wrong_network_with_a_clear_reason() {
    let v = vectors();
    for a in &v {
      for b in &v {
        if a.network == b.network {
          continue;
        }
        for addr in [
          &a.standard_address,
          &a.subaddresses[0].address,
          &a.integrated[0].address,
        ] {
          assert_eq!(
            validate_address(addr, b.network),
            refused(&format!("address is for {}, expected {}", a.network, b.network))
          );
        }
      }
    }
  }

  #[test]
  fn rejects_bad_checksum_wrong_length_junk_empty_unknown_network() {
    let v = vectors();
    let a = &v[0].standard_address;
    let mut bad = base58_decode(a).unwrap();
    let last = bad.len() - 1;
    bad[last] ^= 1;
    assert_eq!(
      validate_address(&base58_encode(&bad), Network::Mainnet),
      refused("invalid checksum")
    );
    assert!(!validate_address(&a[..a.len() - 1], Network::Mainnet).is_ok());
    assert!(!validate_address(&format!("{a}1"), Network::Mainnet).is_ok());
    assert!(!validate_address("", Network::Mainnet).is_ok());
    assert!(!validate_address("not an address", Network::Mainnet).is_ok());
    // TypeScript: validateAddress(a, 'regtest') is refused. Here an unknown network has no value.
    assert_eq!(Network::parse("regtest"), None);
    // The reasons, as the TypeScript package gives them.
    assert_eq!(
      validate_address(&a[..a.len() - 1], Network::Mainnet),
      refused("base58: block value overflows")
    );
    assert_eq!(
      validate_address(&format!("{a}1"), Network::Mainnet),
      refused("base58: invalid length")
    );
    assert_eq!(
      validate_address("", Network::Mainnet),
      refused("invalid address length (0 bytes decoded)")
    );
    assert_eq!(
      validate_address("not an address", Network::Mainnet),
      refused("base58: invalid character")
    );
  }

  #[test]
  fn rejects_a_correctly_checksummed_payload_with_an_unknown_prefix_byte() {
    let v = vectors();
    let raw = base58_decode(&v[0].standard_address).unwrap();
    let resign = |prefix: u8, len: usize| {
      let mut body = raw[..len].to_vec();
      body[0] = prefix;
      let sum = keccak256(&body);
      body.extend_from_slice(&sum[..4]);
      base58_encode(&body)
    };
    assert_eq!(
      validate_address(&resign(18, 65), Network::Mainnet),
      ok(AddressType::Standard)
    ); // sanity: re-signing works
    assert_eq!(
      validate_address(&resign(99, 65), Network::Mainnet),
      refused("unknown network prefix byte 99")
    );
    assert_eq!(
      validate_address(&resign(19, 65), Network::Mainnet),
      refused("invalid length for integrated address")
    );
    assert!(!validate_address(&resign(18, 64), Network::Mainnet).is_ok()); // truncated payload, valid checksum
    assert_eq!(
      validate_address(&resign(18, 64), Network::Mainnet),
      refused("invalid address length (68 bytes decoded)")
    );
  }

  // ---- address.test.ts: encodeAddress input validation ----

  #[test]
  fn rejects_bad_network_stray_or_malformed_payment_id() {
    let v = vectors();
    let d = decode_address(&v[0].standard_address).unwrap();
    // TypeScript also passes network 'bogus': a value the Rust type does not have.
    assert_eq!(Network::parse("bogus"), None);
    let zeros8 = [0u8; 8];
    let zeros7 = [0u8; 7];
    let stray = AddressParts {
      payment_id: Some((&zeros8).into()),
      ..d.parts()
    };
    assert_eq!(
      msg(encode_address(&stray)),
      "paymentId is only allowed for integrated addresses"
    );
    let short = AddressParts {
      kind: AddressType::Integrated,
      payment_id: Some((&zeros7).into()),
      ..d.parts()
    };
    assert_eq!(msg(encode_address(&short)), "paymentId: expected 8 bytes, got 7");
    let missing = AddressParts {
      kind: AddressType::Integrated,
      ..d.parts()
    };
    assert_eq!(
      msg(encode_address(&missing)),
      "paymentId is required for integrated addresses"
    );
  }

  // ---- address.test.ts: deriveSubaddress input validation ----

  fn base(s: &Net) -> DeriveSubaddressParams<'_> {
    DeriveSubaddressParams {
      spend_pub: (&s.spend_pub).into(),
      view_priv: (&s.view_priv).into(),
      major: 1,
      minor: 1,
      network: Network::Mainnet,
    }
  }

  #[test]
  fn rejects_bad_indices_and_accepts_the_uint32_maximum() {
    let v = vectors();
    let b = base(&v[0]);
    // TypeScript also tries 1.5, NaN and Infinity: an i64 cannot hold them.
    for bad in [-1i64, 1 << 32, i64::MIN, i64::MAX] {
      assert_eq!(
        msg(derive_subaddress(&DeriveSubaddressParams { major: bad, ..b })),
        "major: must be an integer in 0..4294967295"
      );
      assert_eq!(
        msg(derive_subaddress(&DeriveSubaddressParams { minor: bad, ..b })),
        "minor: must be an integer in 0..4294967295"
      );
    }
    let max = (1i64 << 32) - 1;
    assert!(derive_subaddress(&DeriveSubaddressParams {
      major: max,
      minor: max,
      ..b
    })
    .is_ok());
  }

  #[test]
  fn rejects_bad_key_lengths_hex_and_scalars() {
    let v = vectors();
    let s = &v[0];
    let b = base(s);
    let with_spend = |spend: &str| {
      msg(derive_subaddress(&DeriveSubaddressParams {
        spend_pub: spend.into(),
        ..b
      }))
    };
    let with_view = |view: BytesLike<'_>| msg(derive_subaddress(&DeriveSubaddressParams { view_priv: view, ..b }));
    assert_eq!(with_spend(&s.spend_pub[2..]), "spendPub: expected 32 bytes, got 31");
    assert_eq!(
      with_spend(&format!("zz{}", &s.spend_pub[2..])),
      "spendPub: invalid hex string"
    );
    assert_eq!(with_view((&[0u8; 31]).into()), "viewPriv: expected 32 bytes, got 31");
    let scalar = "viewPriv: not a canonical non-zero scalar below the group order";
    assert_eq!(with_view("ff".repeat(32).as_str().into()), scalar);
    assert_eq!(with_view("00".repeat(32).as_str().into()), scalar);
    // the group order l itself (little-endian) is not below the order
    assert_eq!(
      msg(view_pub_from_priv(
        "edd3f55c1a631258d69cf7a2def9de1400000000000000000000000000000010"
      )),
      scalar
    );
    // one below the order is accepted
    assert!(view_pub_from_priv("ecd3f55c1a631258d69cf7a2def9de1400000000000000000000000000000010").is_ok());
  }

  #[test]
  fn rejects_the_identity_small_order_and_non_canonical_points() {
    let v = vectors();
    let b = base(&v[0]);
    let identity = format!("01{}", "00".repeat(31));
    let order_two = format!("ec{}7f", "ff".repeat(30)); // (0, -1)
    let y_equals_p = format!("ed{}7f", "ff".repeat(30)); // y = p, non-canonical
    let y_above_p = format!("ee{}7f", "ff".repeat(30)); // y = p + 1, non-canonical
    let all_ff = "ff".repeat(32);
    let subgroup = "spendPub: not a point of the prime-order subgroup";
    let canonical = "spendPub: not a canonical point on the ed25519 curve";
    // The reason texts are the ones the TypeScript package gives for these five inputs.
    for (bad, want) in [
      (&identity, subgroup),
      (&order_two, subgroup),
      (&y_equals_p, canonical),
      (&y_above_p, canonical),
      (&all_ff, canonical),
    ] {
      assert_eq!(
        msg(derive_subaddress(&DeriveSubaddressParams {
          spend_pub: bad.into(),
          ..b
        })),
        want,
        "{bad}"
      );
    }
    // "minus zero": x = 0 with the sign bit set, on the identity and on (0, -1). Not canonical.
    for bad in [format!("01{}80", "00".repeat(30)), format!("ec{}", "ff".repeat(31))] {
      assert_eq!(
        msg(derive_subaddress(&DeriveSubaddressParams {
          spend_pub: (&bad).into(),
          ..b
        })),
        canonical,
        "{bad}"
      );
    }
  }

  // ---- base58.test.ts ----

  #[test]
  fn encodes_8_bytes_to_11_characters_and_partial_blocks_to_the_standard_sizes() {
    let sizes = [0, 2, 3, 5, 6, 7, 9, 10, 11];
    for len in 0..=20usize {
      let enc = base58_encode(&vec![0xff; len]);
      assert_eq!(enc.len(), len / 8 * 11 + sizes[len % 8]);
    }
  }

  #[test]
  fn known_values() {
    assert_eq!(base58_encode(&[0]), "11");
    assert_eq!(base58_encode(&[0; 8]), "11111111111");
    assert_eq!(base58_decode("jpXCZedGfVQ").unwrap(), vec![0xff; 8]);
  }

  #[test]
  fn round_trips() {
    for len in 0..40usize {
      let b: Vec<u8> = (0..len).map(|i| ((i * 37 + len) & 0xff) as u8).collect();
      assert_eq!(base58_decode(&base58_encode(&b)).unwrap(), b);
    }
  }

  #[test]
  fn rejects_invalid_characters() {
    for bad in [
      format!("0{}", "1".repeat(10)),
      format!("O{}", "1".repeat(10)),
      format!("{} ", "1".repeat(10)),
    ] {
      assert_eq!(msg(base58_decode(&bad)), "base58: invalid character");
    }
    // A character outside the Basic Multilingual Plane counts as two positions, as in JavaScript.
    assert_eq!(
      msg(base58_decode(&format!("{}\u{1F600}", "1".repeat(9)))),
      "base58: invalid character"
    );
    assert_eq!(
      msg(base58_decode(&format!("{}\u{1F600}", "1".repeat(10)))),
      "base58: invalid length"
    );
  }

  #[test]
  fn rejects_invalid_block_lengths() {
    for n in [1usize, 4, 8, 12, 15, 19] {
      assert_eq!(msg(base58_decode(&"1".repeat(n))), "base58: invalid length");
    }
  }

  #[test]
  fn rejects_overflowing_blocks() {
    assert_eq!(msg(base58_decode("zzzzzzzzzzz")), "base58: block value overflows");
    assert_eq!(msg(base58_decode("zz")), "base58: block value overflows");
    assert_eq!(msg(base58_decode("5R")), "base58: block value overflows"); // 256 does not fit in one byte
    assert_eq!(base58_decode("5Q").unwrap(), vec![0xff]);
  }

  // ---- bytes.ts (no TypeScript test file; the rules of fromHex / toHex) ----

  #[test]
  fn hex_helpers() {
    assert_eq!(from_hex("0x00ff").unwrap(), vec![0, 255]);
    assert_eq!(from_hex("0XAbCd").unwrap(), vec![0xab, 0xcd]);
    assert_eq!(from_hex("").unwrap(), Vec::<u8>::new());
    assert_eq!(from_hex("0x").unwrap(), Vec::<u8>::new());
    assert_eq!(msg(from_hex("abc")), "invalid hex string");
    assert_eq!(msg(from_hex("zz")), "invalid hex string");
    assert_eq!(msg(from_hex("0x0x")), "invalid hex string");
    assert_eq!(to_hex(&[0, 0xab, 0xff]), "00abff");
  }

  // ---- property.test.ts ----

  /// The deterministic generator of the TypeScript property tests (mulberry32): the same numbers.
  struct Rng(u32);
  impl Rng {
    fn next(&mut self) -> f64 {
      self.0 = self.0.wrapping_add(0x6d2b_79f5);
      let mut t = self.0;
      t = (t ^ (t >> 15)).wrapping_mul(t | 1);
      t ^= t.wrapping_add((t ^ (t >> 7)).wrapping_mul(t | 61));
      f64::from(t ^ (t >> 14)) / 4_294_967_296.0
    }
    fn int(&mut self, n: f64) -> u64 {
      (self.next() * n).floor() as u64
    }
    fn bytes(&mut self, n: usize) -> Vec<u8> {
      (0..n).map(|_| (self.next() * 256.0).floor() as u8).collect()
    }
    /// `BASE * (1 + the 31 bytes as a big-endian number)`.
    fn point(&mut self) -> [u8; 32] {
      let mut le = self.bytes(31);
      le.reverse();
      le.push(0);
      let s = Scalar::from_bytes_mod_order(<[u8; 32]>::try_from(le.as_slice()).unwrap()) + Scalar::ONE;
      EdwardsPoint::mul_base(&s).compress().to_bytes()
    }
  }

  struct Random {
    network: Network,
    kind: AddressType,
    spend_pub: [u8; 32],
    view_pub: [u8; 32],
    payment_id: [u8; 8],
    address: String,
  }

  fn random_address(r: &mut Rng) -> Random {
    let network = NETWORKS[r.int(3.0) as usize];
    let kind = TYPES[r.int(3.0) as usize];
    let spend_pub = r.point();
    let view_pub = r.point();
    let payment_id = <[u8; 8]>::try_from(r.bytes(8).as_slice()).unwrap();
    let address = encode_address(&AddressParts {
      network,
      kind,
      spend_pub: (&spend_pub).into(),
      view_pub: (&view_pub).into(),
      payment_id: if kind == AddressType::Integrated {
        Some((&payment_id).into())
      } else {
        None
      },
    })
    .unwrap();
    Random {
      network,
      kind,
      spend_pub,
      view_pub,
      payment_id,
      address,
    }
  }

  // 'encode/decode round trip (1000 random addresses, all nine combinations)'. 200 here: the curve
  // arithmetic is slow in a debug build.
  #[test]
  fn encode_decode_round_trip() {
    let mut r = Rng(12345);
    let mut seen = HashSet::new();
    let mut all = String::new();
    for _ in 0..200 {
      let a = random_address(&mut r);
      seen.insert((a.network, a.kind));
      let d = decode_address(&a.address).unwrap();
      assert_eq!(d.network, a.network);
      assert_eq!(d.kind, a.kind);
      assert_eq!(d.spend_pub, a.spend_pub);
      assert_eq!(d.view_pub, a.view_pub);
      if a.kind == AddressType::Integrated {
        assert_eq!(d.payment_id, Some(a.payment_id));
      } else {
        assert_eq!(d.payment_id, None);
      }
      assert_eq!(encode_address(&d.parts()).unwrap(), a.address);
      assert_eq!(validate_address(&a.address, a.network), ok(a.kind));
      all.push_str(&a.address);
      all.push('\n');
    }
    assert_eq!(seen.len(), 9);
    // Value produced by the TypeScript package: SHA-256 of the same 200 addresses (generator seed 12345),
    // each followed by a line feed.
    assert_eq!(sha256_hex(all.as_bytes()), TS_ROUND_TRIP_SHA256);
  }

  // 'any single-character change is rejected (3000+ mutations)'
  #[test]
  fn any_single_character_change_is_rejected() {
    let mut r = Rng(2);
    let mut n = 0;
    for _ in 0..40 {
      let a = random_address(&mut r);
      let chars = a.address.as_bytes();
      for pos in 0..chars.len() {
        let mut i = r.int(58.0) as usize;
        if ALPHABET[i] == chars[pos] {
          i = (i + 1) % 58;
        }
        let mut mutated = chars.to_vec();
        mutated[pos] = ALPHABET[i];
        let mutated = String::from_utf8(mutated).unwrap();
        assert!(!validate_address(&mutated, a.network).is_ok(), "{mutated}");
        n += 1;
      }
    }
    assert!(n >= 3000);
  }

  // 'wrong network fails with a clear reason (1000 random addresses)'. 200 here.
  #[test]
  fn wrong_network_fails_with_a_clear_reason() {
    let mut r = Rng(3);
    for _ in 0..200 {
      let a = random_address(&mut r);
      let others: Vec<Network> = NETWORKS.into_iter().filter(|x| *x != a.network).collect();
      let other = others[r.int(2.0) as usize];
      assert_eq!(
        validate_address(&a.address, other),
        refused(&format!("address is for {}, expected {other}", a.network))
      );
    }
  }

  /// The group order l times a point, by doubling and adding over the bits of l.
  fn times_group_order(p: &EdwardsPoint) -> EdwardsPoint {
    let l = from_hex("edd3f55c1a631258d69cf7a2def9de1400000000000000000000000000000010").unwrap();
    let mut acc = EdwardsPoint::default();
    for byte in l.iter().rev() {
      for bit in (0..8).rev() {
        acc = acc + acc;
        if (byte >> bit) & 1 == 1 {
          acc += p;
        }
      }
    }
    acc
  }

  // 'random 32-byte strings that are not valid points are rejected'. 600 strings here, 3000 in TypeScript.
  #[test]
  fn random_32_byte_strings_that_are_not_valid_points_are_rejected() {
    let mut r = Rng(4);
    let good = r.point();
    let view_priv = format!("{}00", to_hex(&r.bytes(31)));
    let mut rejected = 0;
    for _ in 0..600 {
      let b = <[u8; 32]>::try_from(r.bytes(32).as_slice()).unwrap();
      // Decided without `parse_point`: a point of the subgroup is on the curve, has one encoding, is not
      // the identity, and the group order times the point is the identity.
      let valid = match CompressedEdwardsY(b).decompress() {
        Some(p) => p.compress().to_bytes() == b && !p.is_identity() && times_group_order(&p).is_identity(),
        None => false,
      };
      if valid {
        continue;
      }
      rejected += 1;
      let parts = |spend: &[u8; 32], view: &[u8; 32]| {
        encode_address(&AddressParts {
          network: Network::Mainnet,
          kind: AddressType::Standard,
          spend_pub: spend.into(),
          view_pub: view.into(),
          payment_id: None,
        })
      };
      assert!(parts(&b, &good).is_err());
      assert!(parts(&good, &b).is_err());
      assert!(derive_subaddress(&DeriveSubaddressParams {
        spend_pub: (&b).into(),
        view_priv: (&view_priv).into(),
        major: 1,
        minor: 1,
        network: Network::Mainnet
      })
      .is_err());
    }
    assert!(rejected > 200);
    // Value produced by the TypeScript package (noble-curves decides `valid`) for generator seed 4.
    assert_eq!(rejected, TS_REJECTED_POINTS);
  }

  // 'subaddresses are deterministic, distinct per index, and (0,0) is the standard address'
  #[test]
  fn subaddresses_are_deterministic_distinct_per_index_and_0_0_is_standard() {
    let mut r = Rng(5);
    let mut view_priv = r.bytes(32);
    view_priv[31] = 0;
    let spend_pub = r.point();
    let (spend_hex, view_hex) = (to_hex(&spend_pub), to_hex(&view_priv));
    let mut seen = HashSet::new();
    let mut all = String::new();
    for _ in 0..200 {
      let major = r.int(4_294_967_296.0) as i64;
      let minor = r.int(4_294_967_296.0) as i64;
      let a = derive_subaddress(&DeriveSubaddressParams {
        spend_pub: (&spend_pub).into(),
        view_priv: (&view_priv).into(),
        major,
        minor,
        network: Network::Stagenet,
      })
      .unwrap();
      let again = derive_subaddress(&DeriveSubaddressParams {
        spend_pub: (&spend_hex).into(),
        view_priv: (&view_hex).into(),
        major,
        minor,
        network: Network::Stagenet,
      })
      .unwrap();
      assert_eq!(again, a);
      assert_eq!(decode_address(&a).unwrap().kind, AddressType::Subaddress);
      all.push_str(&format!("{major},{minor},{a}\n"));
      seen.insert(a);
    }
    assert_eq!(seen.len(), 200);
    let std = decode_address(
      &derive_subaddress(&DeriveSubaddressParams {
        spend_pub: (&spend_pub).into(),
        view_priv: (&view_priv).into(),
        major: 0,
        minor: 0,
        network: Network::Mainnet,
      })
      .unwrap(),
    )
    .unwrap();
    assert_eq!(std.kind, AddressType::Standard);
    assert_eq!(std.view_pub, view_pub_from_priv(&view_priv).unwrap());
    // Value produced by the TypeScript package: SHA-256 of the 200 lines "major,minor,address\n"
    // (generator seed 5).
    assert_eq!(sha256_hex(all.as_bytes()), TS_SUBADDRESSES_SHA256);
  }

  const TS_ROUND_TRIP_SHA256: &str = "df4d3b84b6a3fe656af71ea6097a824d73101b7d2cd26b6f1136e2990449110b";
  const TS_REJECTED_POINTS: i32 = 557;
  const TS_SUBADDRESSES_SHA256: &str = "752498a734623b8b6f8960ad5e1bd2f90807c828c94c27724c2dfda4b8f6b130";

  // ---- vectors.test.ts: 'vectors from monero-wallet-rpc 0.18.5.4' ----
  // The TypeScript file runs five tests per network; here each test walks the three networks.

  #[test]
  fn covers_all_three_networks_with_many_subaddresses() {
    let v = vectors();
    assert_eq!(v.iter().map(|n| n.network).collect::<Vec<_>>(), NETWORKS.to_vec());
    for n in &v {
      assert!(n.subaddresses.len() >= 15);
    }
  }

  #[test]
  fn standard_address_decodes_re_encodes_identically_and_matches_the_view_key() {
    for n in &vectors() {
      let d = decode_address(&n.standard_address).unwrap();
      assert_eq!(d.network, n.network);
      assert_eq!(d.kind, AddressType::Standard);
      assert_eq!(to_hex(&d.spend_pub), n.spend_pub);
      assert_eq!(to_hex(&d.view_pub), to_hex(&view_pub_from_priv(&n.view_priv).unwrap()));
      assert_eq!(encode_address(&d.parts()).unwrap(), n.standard_address);
      assert_eq!(
        validate_address(&n.standard_address, n.network),
        ok(AddressType::Standard)
      );
    }
  }

  // '(0,0) derivation is the standard address'
  #[test]
  fn zero_zero_derivation_is_the_standard_address() {
    for n in &vectors() {
      let a = derive_subaddress(&DeriveSubaddressParams {
        spend_pub: (&n.spend_pub).into(),
        view_priv: (&n.view_priv).into(),
        major: 0,
        minor: 0,
        network: n.network,
      })
      .unwrap();
      assert_eq!(a, n.standard_address);
    }
  }

  #[test]
  fn every_subaddress_decodes_re_encodes_and_is_reproduced_by_derive_subaddress() {
    for n in &vectors() {
      for s in &n.subaddresses {
        let d = decode_address(&s.address).unwrap();
        assert_eq!(d.kind, AddressType::Subaddress);
        assert_eq!(d.network, n.network);
        assert_eq!(encode_address(&d.parts()).unwrap(), s.address);
        let derived = derive_subaddress(&DeriveSubaddressParams {
          spend_pub: (&n.spend_pub).into(),
          view_priv: (&n.view_priv).into(),
          major: s.major,
          minor: s.minor,
          network: n.network,
        })
        .unwrap();
        assert_eq!(derived, s.address, "({},{})", s.major, s.minor);
      }
    }
  }

  #[test]
  fn accepts_byte_and_0x_hex_inputs_equally() {
    for n in &vectors() {
      let s = &n.subaddresses[0];
      let spend = from_hex(&n.spend_pub).unwrap();
      let view = format!("0x{}", n.view_priv);
      let a = derive_subaddress(&DeriveSubaddressParams {
        spend_pub: (&spend).into(),
        view_priv: (&view).into(),
        major: s.major,
        minor: s.minor,
        network: n.network,
      })
      .unwrap();
      assert_eq!(a, s.address);
    }
  }

  #[test]
  fn integrated_addresses_decode_carry_the_payment_id_and_re_encode_identically() {
    for n in &vectors() {
      for i in &n.integrated {
        let d = decode_address(&i.address).unwrap();
        assert_eq!(d.kind, AddressType::Integrated);
        assert_eq!(d.network, n.network);
        assert_eq!(to_hex(&d.payment_id.unwrap()), i.payment_id);
        assert_eq!(to_hex(&d.spend_pub), n.spend_pub);
        assert_eq!(encode_address(&d.parts()).unwrap(), i.address);
        assert_eq!(validate_address(&i.address, n.network), ok(AddressType::Integrated));
      }
    }
  }
}
