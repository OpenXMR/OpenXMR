// SPDX-License-Identifier: GPL-3.0-or-later
//! EIP-712 messages of XmrBridge v2: a port of `signer/src/evm/eip712.ts`. Digests and signatures are
//! checked against `contracts/bridge/test/vectors/eip712.json` in `src/tests/eip712.rs`.
//!
//! Signatures are 65 bytes `r || s || v` with v 27/28 and low s, the only encoding the bridge accepts.
//! The bridge puts its own current values into every digest (epoch, nonce, pauseCount, recipient of the
//! route, attempt number, request hash): a signature over anything else recovers to another address.
//!
//! The TypeScript functions throw on a malformed input (an address with a wrong checksum, a `bytes32`
//! that is not 32 bytes of hex). The functions here that return a `Result` fail in the same cases. The
//! hash functions that return a plain `String` (`request_hash`, `requests_hash`, `signers_hash`,
//! `digest_of`) return the EMPTY string for such an input: it equals no hash, and it is refused as a
//! `bytes32` by `sign_message`. Each has a `try_` twin that returns the error.

use crate::error::{Error, Result};
use crate::eth;
use crate::evm::abi::is_strict_address;
use crate::evm::{Admin, BridgeDomain, BridgeMessage, Limits};
use crate::u256::U256;

/// The fields of every message type, as `BRIDGE_TYPES` in eip712.ts: (name, type) in order.
pub const BRIDGE_TYPES: &[(&str, &[(&str, &str)])] = &[
  (
    "Mint",
    &[
      ("outPubKey", "bytes32"),
      ("txid", "bytes32"),
      ("routeIndex", "uint32"),
      ("recipient", "address"),
      ("amount", "uint256"),
      ("attempt", "uint32"),
      ("epoch", "uint64"),
    ],
  ),
  (
    "WithdrawalsPaid",
    &[("requestsHash", "bytes32"), ("xmrTxid", "bytes32"), ("epoch", "uint64")],
  ),
  (
    "Refund",
    &[("id", "uint256"), ("requestHash", "bytes32"), ("epoch", "uint64")],
  ),
  (
    "RotateSigners",
    &[
      ("signersHash", "bytes32"),
      ("threshold", "uint8"),
      ("nonce", "uint256"),
      ("deadline", "uint64"),
      ("epoch", "uint64"),
    ],
  ),
  (
    "SetVaultKeys",
    &[
      ("spendPub", "bytes32"),
      ("viewPriv", "bytes32"),
      ("nonce", "uint256"),
      ("deadline", "uint64"),
      ("epoch", "uint64"),
    ],
  ),
  (
    "SetLimits",
    &[
      ("limitsHash", "bytes32"),
      ("nonce", "uint256"),
      ("deadline", "uint64"),
      ("epoch", "uint64"),
    ],
  ),
  (
    "Unpause",
    &[
      ("pauseCount", "uint64"),
      ("nonce", "uint256"),
      ("deadline", "uint64"),
      ("epoch", "uint64"),
    ],
  ),
  (
    "RecoveryRotation",
    &[
      ("signersHash", "bytes32"),
      ("threshold", "uint8"),
      ("nonce", "uint256"),
      ("deadline", "uint64"),
      ("epoch", "uint64"),
    ],
  ),
  (
    "CancelRecovery",
    &[
      ("id", "uint256"),
      ("nonce", "uint256"),
      ("deadline", "uint64"),
      ("epoch", "uint64"),
    ],
  ),
];

const DOMAIN_TYPE: &str = "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)";
const DOMAIN_NAME: &str = "XmrBridge";
const DOMAIN_VERSION: &str = "1";

/// The EIP-712 type string of a message type, e.g. `Refund(uint256 id,bytes32 requestHash,uint64 epoch)`.
pub fn type_string(primary_type: &str) -> Option<String> {
  let (name, fields) = BRIDGE_TYPES.iter().find(|(name, _)| *name == primary_type)?;
  let list: Vec<String> = fields.iter().map(|(field, ty)| format!("{ty} {field}")).collect();
  Some(format!("{name}({})", list.join(",")))
}

type Word = [u8; 32];

fn uint(v: u64) -> Word {
  U256::from_u64(v).to_be_bytes()
}

/// 32 bytes from `0x` hex, as viem takes a `bytes32` value.
fn bytes32(hex: &str) -> Result<Word> {
  let bare = hex
    .strip_prefix("0x")
    .ok_or_else(|| Error::other("expected 32 bytes of hex"))?;
  eth::unhex32(bare)
}

/// An address as a word. viem refuses an address in mixed case whose checksum is wrong.
fn address(text: &str) -> Result<Word> {
  if !is_strict_address(text) {
    return Err(Error::other(format!("Address \"{text}\" is invalid.")));
  }
  let mut word = [0u8; 32];
  let bytes = eth::address_bytes(text)?;
  if let Some(tail) = word.get_mut(12..) {
    tail.copy_from_slice(&bytes);
  }
  Ok(word)
}

fn hash_words(words: &[Word]) -> Word {
  let mut data = Vec::with_capacity(words.len().saturating_mul(32));
  for word in words {
    data.extend_from_slice(word);
  }
  eth::keccak256(&data)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WithdrawalRequest {
  pub requester: String,
  pub amount: U256,
  pub xmr_address: String,
  /// Timestamp of the block that holds the WithdrawalRequested event.
  pub requested_at: u64,
}

/// As `request_hash`, with the error for a malformed requester address.
pub fn try_request_hash(r: &WithdrawalRequest) -> Result<String> {
  let words = [
    address(&r.requester)?,
    r.amount.to_be_bytes(),
    eth::keccak256(r.xmr_address.as_bytes()),
    uint(r.requested_at),
  ];
  Ok(eth::hex0x(&hash_words(&words)))
}

/// keccak256(abi.encode(requester, amount, keccak256(bytes(xmrAddress)), requestedAt)): what a Refund or a
/// payout is about. Empty for a malformed requester address (see the module comment).
pub fn request_hash(r: &WithdrawalRequest) -> String {
  try_request_hash(r).unwrap_or_default()
}

/// As `requests_hash`, with the error for a request hash that is not 32 bytes of hex.
pub fn try_requests_hash(items: &[(U256, String)]) -> Result<String> {
  let mut words = Vec::with_capacity(items.len().saturating_mul(2));
  for (id, request_hash) in items {
    words.push(id.to_be_bytes());
    words.push(bytes32(request_hash)?);
  }
  Ok(eth::hex0x(&hash_words(&words)))
}

/// keccak256 over (id, requestHash) of every paid withdrawal, 64 bytes each, in the order of the ids.
/// Empty for a malformed request hash (see the module comment).
pub fn requests_hash(items: &[(U256, String)]) -> String {
  try_requests_hash(items).unwrap_or_default()
}

/// As `signers_hash`, with the error for a malformed address.
pub fn try_signers_hash(signers: &[String]) -> Result<String> {
  let words = signers.iter().map(|s| address(s)).collect::<Result<Vec<Word>>>()?;
  Ok(eth::hex0x(&hash_words(&words)))
}

/// keccak256(abi.encodePacked(signers)): each address left-padded to 32 bytes. Empty for a malformed
/// address (see the module comment).
pub fn signers_hash(signers: &[String]) -> String {
  try_signers_hash(signers).unwrap_or_default()
}

/// keccak256(abi.encode(limits)): the seven fields in declaration order.
pub fn limits_hash(l: &Limits) -> String {
  let words = [
    l.supply_cap.to_be_bytes(),
    l.mint_window_cap.to_be_bytes(),
    uint(l.mint_window),
    l.instant_mint_max.to_be_bytes(),
    uint(l.large_mint_delay),
    l.min_deposit.to_be_bytes(),
    l.min_withdrawal.to_be_bytes(),
  ];
  eth::hex0x(&hash_words(&words))
}

fn admin_words(a: &Admin) -> [Word; 3] {
  [a.nonce.to_be_bytes(), uint(a.deadline), uint(a.epoch)]
}

/// The encoded fields of a message, in the order of its type.
fn message_words(m: &BridgeMessage) -> Result<Vec<Word>> {
  let mut words = Vec::new();
  match m {
    BridgeMessage::Mint {
      out_pub_key,
      txid,
      route_index,
      recipient,
      amount,
      attempt,
      epoch,
    } => {
      words.push(bytes32(out_pub_key)?);
      words.push(bytes32(txid)?);
      words.push(uint(u64::from(*route_index)));
      words.push(address(recipient)?);
      words.push(amount.to_be_bytes());
      words.push(uint(u64::from(*attempt)));
      words.push(uint(*epoch));
    }
    BridgeMessage::WithdrawalsPaid {
      requests_hash,
      xmr_txid,
      epoch,
    } => {
      words.push(bytes32(requests_hash)?);
      words.push(bytes32(xmr_txid)?);
      words.push(uint(*epoch));
    }
    BridgeMessage::Refund {
      id,
      request_hash,
      epoch,
    } => {
      words.push(id.to_be_bytes());
      words.push(bytes32(request_hash)?);
      words.push(uint(*epoch));
    }
    BridgeMessage::RotateSigners {
      signers_hash,
      threshold,
      admin,
    }
    | BridgeMessage::RecoveryRotation {
      signers_hash,
      threshold,
      admin,
    } => {
      words.push(bytes32(signers_hash)?);
      words.push(uint(u64::from(*threshold)));
      words.extend_from_slice(&admin_words(admin));
    }
    BridgeMessage::SetVaultKeys {
      spend_pub,
      view_priv,
      admin,
    } => {
      words.push(bytes32(spend_pub)?);
      words.push(bytes32(view_priv)?);
      words.extend_from_slice(&admin_words(admin));
    }
    BridgeMessage::SetLimits { limits_hash, admin } => {
      words.push(bytes32(limits_hash)?);
      words.extend_from_slice(&admin_words(admin));
    }
    BridgeMessage::Unpause { pause_count, admin } => {
      words.push(uint(*pause_count));
      words.extend_from_slice(&admin_words(admin));
    }
    BridgeMessage::CancelRecovery { id, admin } => {
      words.push(id.to_be_bytes());
      words.extend_from_slice(&admin_words(admin));
    }
  }
  Ok(words)
}

/// keccak256 of the domain `{name: "XmrBridge", version: "1", chainId, verifyingContract}`.
pub fn domain_separator(d: &BridgeDomain) -> Result<[u8; 32]> {
  Ok(hash_words(&[
    eth::keccak256(DOMAIN_TYPE.as_bytes()),
    eth::keccak256(DOMAIN_NAME.as_bytes()),
    eth::keccak256(DOMAIN_VERSION.as_bytes()),
    uint(d.chain_id),
    address(&d.verifying_contract)?,
  ]))
}

/// The digest as bytes: keccak256(0x1901 || domainSeparator || structHash).
pub fn digest_bytes(d: &BridgeDomain, m: &BridgeMessage) -> Result<[u8; 32]> {
  let type_text = type_string(m.primary_type()).ok_or_else(|| Error::other("unknown message type"))?;
  let mut words = vec![eth::keccak256(type_text.as_bytes())];
  words.extend(message_words(m)?);
  let struct_hash = hash_words(&words);
  let mut data = vec![0x19, 0x01];
  data.extend_from_slice(&domain_separator(d)?);
  data.extend_from_slice(&struct_hash);
  Ok(eth::keccak256(&data))
}

/// As `digest_of`, with the error for a malformed field.
pub fn try_digest_of(d: &BridgeDomain, m: &BridgeMessage) -> Result<String> {
  Ok(eth::hex0x(&digest_bytes(d, m)?))
}

/// The EIP-712 digest of a bridge message, `0x` + 64 hex. Empty for a message or a domain with a
/// malformed field (see the module comment).
pub fn digest_of(d: &BridgeDomain, m: &BridgeMessage) -> String {
  try_digest_of(d, m).unwrap_or_default()
}

/// Signs a bridge message with `key`: 65 bytes `r || s || v` as `0x` hex.
pub fn sign_message(key: &str, d: &BridgeDomain, m: &BridgeMessage) -> Result<String> {
  eth::sign_hash(key, &digest_bytes(d, m)?)
}

/// The address (checksum form) whose key made `signature` over the message.
///
/// Reads the signature as viem's `recoverAddress` does: 64 bytes `r || s`, then everything after
/// them is the number v, which must be 0, 1, 27 or 28. So `...001b` (66 bytes) is accepted like
/// `...1b`; the bridge itself takes 65 bytes only.
pub fn recover_signer(d: &BridgeDomain, m: &BridgeMessage, signature: &str) -> Result<String> {
  let digest = digest_bytes(d, m)?;
  let bad = || Error::other("invalid signature");
  let bare = signature.strip_prefix("0x").ok_or_else(bad)?;
  if !bare.bytes().all(|b| b.is_ascii_hexdigit()) {
    return Err(bad());
  }
  let compact = bare.get(..128).ok_or_else(bad)?;
  let v_text = bare.get(128..).ok_or_else(bad)?.trim_start_matches('0');
  if bare.len() == 128 {
    return Err(bad());
  }
  let v = match v_text {
    "" => 0u8,
    "1" => 1,
    "1b" | "1B" => 27,
    "1c" | "1C" => 28,
    _ => return Err(Error::other("Invalid yParityOrV value")),
  };
  eth::recover_address(&digest, &format!("0x{compact}{v:02x}"))
}

/// Monero hex (output key, transaction id, key) -> bytes32, hex used as-is.
pub fn to_bytes32(hex: &str) -> Result<String> {
  let bare = hex.strip_prefix("0x").unwrap_or(hex).to_lowercase();
  if !crate::util::is_lower_hex_of(&bare, 32) {
    return Err(Error::other("expected 32 bytes of hex"));
  }
  Ok(format!("0x{bare}"))
}
