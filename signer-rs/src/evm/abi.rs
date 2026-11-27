// SPDX-License-Identifier: GPL-3.0-or-later
//! The small ABI coder of the bridge client: what the TypeScript signer got from `viem` and the ABI
//! file `signer/src/abi/XmrBridge.ts` (`encodeFunctionData`, `decodeFunctionResult`, `parseEventLogs`,
//! `decodeErrorResult`). Only the types the bridge uses are known: `uintN`, `address`, `bool`, `bytesN`,
//! `bytes`, `string`, dynamic arrays `T[]` and tuples.
//!
//! Decoding follows `decodeAbiParameters` of viem step by step (same bounds checks, same refusals), so
//! that data one signer accepts is accepted by the other. Malformed or short data is an error.
//!
//! The tables below (functions, events, errors) are written from the ABI file. A contract change needs
//! the same change here; the unit tests compare every entry with values viem made from that file.

use crate::error::{Error, Result};
use crate::eth;
use crate::evm::AbiValue;
use crate::u256::U256;

/// The largest integer a JavaScript number holds exactly: offsets, lengths and small `uintN` values
/// above it are refused, as viem refuses them.
const MAX_SAFE: u64 = 9_007_199_254_740_991;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AbiType {
  /// `uintN`, N bits.
  Uint(u16),
  Address,
  Bool,
  /// `bytesN`, N bytes.
  FixedBytes(u8),
  Bytes,
  String,
  /// `T[]`.
  Array(Box<AbiType>),
  Tuple(Vec<AbiType>),
}

impl AbiType {
  /// True when the value lives in the tail (it has a dynamic part).
  fn dynamic(&self) -> bool {
    match self {
      AbiType::Bytes | AbiType::String | AbiType::Array(_) => true,
      AbiType::Tuple(members) => members.iter().any(AbiType::dynamic),
      _ => false,
    }
  }
}

fn bad_type(text: &str) -> Error {
  Error::other(format!("unknown ABI type \"{text}\""))
}

/// Splits `a,(b,c),d[]` at the commas outside brackets.
fn split_top(list: &str) -> Result<Vec<&str>> {
  let mut out = Vec::new();
  if list.is_empty() {
    return Ok(out);
  }
  let mut depth = 0usize;
  let mut start = 0usize;
  for (i, c) in list.char_indices() {
    match c {
      '(' => depth = depth.saturating_add(1),
      ')' => depth = depth.checked_sub(1).ok_or_else(|| bad_type(list))?,
      ',' if depth == 0 => {
        out.push(list.get(start..i).ok_or_else(|| bad_type(list))?);
        start = i.saturating_add(1);
      }
      _ => {}
    }
  }
  if depth != 0 {
    return Err(bad_type(list));
  }
  out.push(list.get(start..).ok_or_else(|| bad_type(list))?);
  Ok(out)
}

/// One type in canonical form: `uint256`, `bytes[]`, `(uint8,address[])`.
pub fn parse_type(text: &str) -> Result<AbiType> {
  if let Some(inner) = text.strip_suffix("[]") {
    return Ok(AbiType::Array(Box::new(parse_type(inner)?)));
  }
  if let Some(inner) = text.strip_prefix('(').and_then(|t| t.strip_suffix(')')) {
    return Ok(AbiType::Tuple(parse_types(inner)?));
  }
  let number = |digits: &str| -> Option<u16> {
    if digits.is_empty() || digits.len() > 3 || !digits.bytes().all(|b| b.is_ascii_digit()) || digits.starts_with('0') {
      return None;
    }
    digits.parse::<u16>().ok()
  };
  match text {
    "address" => return Ok(AbiType::Address),
    "bool" => return Ok(AbiType::Bool),
    "bytes" => return Ok(AbiType::Bytes),
    "string" => return Ok(AbiType::String),
    _ => {}
  }
  if let Some(bits) = text.strip_prefix("uint").and_then(number) {
    if bits <= 256 && bits % 8 == 0 {
      return Ok(AbiType::Uint(bits));
    }
  }
  if let Some(size) = text.strip_prefix("bytes").and_then(number) {
    if let Ok(size) = u8::try_from(size) {
      if size <= 32 {
        return Ok(AbiType::FixedBytes(size));
      }
    }
  }
  Err(bad_type(text))
}

/// A list of types separated by commas (the part between the brackets of a signature).
pub fn parse_types(list: &str) -> Result<Vec<AbiType>> {
  split_top(list)?.into_iter().map(parse_type).collect()
}

/// First four bytes of keccak256 of a signature such as `mint(bytes32,bytes32,uint32,uint256,bytes[])`.
pub fn selector(signature: &str) -> [u8; 4] {
  let hash = eth::keccak256(signature.as_bytes());
  let mut out = [0u8; 4];
  for (slot, byte) in out.iter_mut().zip(hash.iter()) {
    *slot = *byte;
  }
  out
}

/// The selector as `0x` + 8 hex (viem `toFunctionSelector`).
pub fn function_selector(signature: &str) -> String {
  eth::hex0x(&selector(signature))
}

/// keccak256 of an event signature as `0x` + 64 hex (viem `toEventSelector`).
pub fn event_topic(signature: &str) -> String {
  eth::hex0x(&eth::keccak256(signature.as_bytes()))
}

// ---------------------------------------------------------------------------------------------------
// Encoding (viem `encodeAbiParameters`)
// ---------------------------------------------------------------------------------------------------

fn word_of_len(len: usize) -> [u8; 32] {
  U256::from_u64(u64::try_from(len).unwrap_or(u64::MAX)).to_be_bytes()
}

/// Bytes padded with zeros on the right to a multiple of 32.
fn pad_right(data: &[u8]) -> Vec<u8> {
  let mut out = data.to_vec();
  let rest = data.len() % 32;
  if rest != 0 {
    out.resize(data.len().saturating_add(32usize.saturating_sub(rest)), 0);
  }
  out
}

/// True for an address viem accepts as an argument: 40 hex digits, all lower case or with a correct
/// EIP-55 checksum (`isAddress` in strict mode).
pub fn is_strict_address(address: &str) -> bool {
  if !eth::is_address(address) {
    return false;
  }
  if address.to_lowercase() == address {
    return true;
  }
  eth::get_address(address)
    .map(|checksum| checksum == address)
    .unwrap_or(false)
}

fn encode_static(ty: &AbiType, value: &AbiValue, out: &mut Vec<u8>) -> Result<()> {
  match (ty, value) {
    (AbiType::Uint(bits), AbiValue::Uint(v)) => {
      let bytes = v.to_be_bytes();
      let used = usize::from(*bits) / 8;
      let free = 32usize.saturating_sub(used);
      if bytes.iter().take(free).any(|b| *b != 0) {
        return Err(Error::other(format!(
          "Number \"{v}\" is not in safe {bits}-bit unsigned integer range"
        )));
      }
      out.extend_from_slice(&bytes);
    }
    (AbiType::Address, AbiValue::Address(address)) => {
      if !is_strict_address(address) {
        return Err(Error::other(format!("Address \"{address}\" is invalid.")));
      }
      out.extend_from_slice(&[0u8; 12]);
      out.extend_from_slice(&eth::address_bytes(address)?);
    }
    (AbiType::Bool, AbiValue::Bool(b)) => {
      let mut word = [0u8; 32];
      if let Some(last) = word.last_mut() {
        *last = u8::from(*b);
      }
      out.extend_from_slice(&word);
    }
    (AbiType::FixedBytes(32), AbiValue::Bytes32(hex)) => {
      let bytes = eth::unhex(hex)?;
      if bytes.len() != 32 {
        return Err(Error::other(format!(
          "Size of bytes \"{hex}\" (bytes{}) does not match expected size (bytes32).",
          bytes.len()
        )));
      }
      out.extend_from_slice(&bytes);
    }
    (AbiType::FixedBytes(size), AbiValue::Bytes(bytes)) => {
      if bytes.len() != usize::from(*size) {
        return Err(Error::other(format!(
          "Size of bytes (bytes{}) does not match expected size (bytes{size}).",
          bytes.len()
        )));
      }
      out.extend_from_slice(&pad_right(bytes));
    }
    (AbiType::Tuple(members), AbiValue::Tuple(values)) if !ty.dynamic() => {
      if members.len() != values.len() {
        return Err(Error::other("ABI encoding: tuple length mismatch"));
      }
      for (member, value) in members.iter().zip(values) {
        encode_static(member, value, out)?;
      }
    }
    _ => {
      return Err(Error::other(format!(
        "ABI encoding: the value does not fit the type {ty:?}"
      )))
    }
  }
  Ok(())
}

/// The tail of a dynamic value.
fn encode_dynamic(ty: &AbiType, value: &AbiValue) -> Result<Vec<u8>> {
  match (ty, value) {
    (AbiType::Bytes, AbiValue::Bytes(bytes)) => {
      let mut out = word_of_len(bytes.len()).to_vec();
      out.extend_from_slice(&pad_right(bytes));
      Ok(out)
    }
    (AbiType::String, AbiValue::String(text)) => {
      let mut out = word_of_len(text.len()).to_vec();
      out.extend_from_slice(&pad_right(text.as_bytes()));
      Ok(out)
    }
    (AbiType::Array(child), AbiValue::Array(values)) => {
      let types: Vec<AbiType> = values.iter().map(|_| (**child).clone()).collect();
      let mut out = word_of_len(values.len()).to_vec();
      out.extend_from_slice(&encode(&types, values)?);
      Ok(out)
    }
    (AbiType::Tuple(members), AbiValue::Tuple(values)) => encode(members, values),
    _ => Err(Error::other(format!(
      "ABI encoding: the value does not fit the type {ty:?}"
    ))),
  }
}

/// ABI encoding of a list of values (the arguments of a call, without the selector).
pub fn encode(types: &[AbiType], values: &[AbiValue]) -> Result<Vec<u8>> {
  if types.len() != values.len() {
    return Err(Error::other(format!(
      "ABI encoding params/values length mismatch.\nExpected length (params): {}\nGiven length (values): {}",
      types.len(),
      values.len()
    )));
  }
  // First the heads of the static values, to know where the tails start.
  let mut heads: Vec<Option<Vec<u8>>> = Vec::with_capacity(types.len());
  let mut tails: Vec<Vec<u8>> = Vec::new();
  let mut head_size = 0usize;
  for (ty, value) in types.iter().zip(values) {
    if ty.dynamic() {
      tails.push(encode_dynamic(ty, value)?);
      heads.push(None);
      head_size = head_size.saturating_add(32);
    } else {
      let mut head = Vec::new();
      encode_static(ty, value, &mut head)?;
      head_size = head_size.saturating_add(head.len());
      heads.push(Some(head));
    }
  }
  let mut out = Vec::new();
  let mut offset = head_size;
  let mut tail_sizes = tails.iter().map(Vec::len);
  for head in &heads {
    match head {
      Some(bytes) => out.extend_from_slice(bytes),
      None => {
        out.extend_from_slice(&word_of_len(offset));
        offset = offset.saturating_add(tail_sizes.next().unwrap_or(0));
      }
    }
  }
  for tail in &tails {
    out.extend_from_slice(tail);
  }
  Ok(out)
}

// ---------------------------------------------------------------------------------------------------
// Decoding (viem `decodeAbiParameters`)
// ---------------------------------------------------------------------------------------------------

fn short(what: &str) -> Error {
  Error::other(format!("ABI decoding: {what}"))
}

/// The read position in the data, as the cursor of viem.
struct Cursor<'a> {
  bytes: &'a [u8],
  position: u64,
  /// Sum of the lengths of the decoded `bytes` and `string` values, and its limit.
  used: u64,
  limit: u64,
}

impl<'a> Cursor<'a> {
  fn assert_position(&self, position: u64) -> Result<()> {
    let length = u64::try_from(self.bytes.len()).unwrap_or(u64::MAX);
    if position >= length {
      return Err(short(&format!(
        "position `{position}` is out of bounds (`0 < position < {length}`)"
      )));
    }
    Ok(())
  }

  fn set_position(&mut self, position: Option<u64>) -> Result<()> {
    let position = position.ok_or_else(|| short("position out of range"))?;
    self.assert_position(position)?;
    self.position = position;
    Ok(())
  }

  /// Reads `length` bytes at the position and moves the position on by `advance`.
  fn read_bytes(&mut self, length: u64, advance: u64) -> Result<&'a [u8]> {
    let last = self
      .position
      .checked_add(length)
      .and_then(|end| end.checked_sub(1))
      .ok_or_else(|| short("position out of range"))?;
    self.assert_position(last)?;
    let start = usize::try_from(self.position).map_err(|_| short("position out of range"))?;
    let end = start
      .checked_add(usize::try_from(length).map_err(|_| short("position out of range"))?)
      .ok_or_else(|| short("position out of range"))?;
    let bytes: &'a [u8] = self.bytes;
    let out = bytes.get(start..end).ok_or_else(|| short("position out of range"))?;
    self.position = self.position.saturating_add(advance);
    Ok(out)
  }

  fn read_word(&mut self) -> Result<U256> {
    U256::from_be_slice(self.read_bytes(32, 32)?).ok_or_else(|| short("word out of range"))
  }

  /// An offset or a length: a word that is a safe JavaScript integer.
  fn read_number(&mut self) -> Result<u64> {
    let word = self.read_word()?;
    match word.to_u64() {
      Some(n) if n <= MAX_SAFE => Ok(n),
      _ => Err(short(&format!("number \"{word}\" is not in safe integer range"))),
    }
  }

  fn spend(&mut self, length: u64) -> Result<()> {
    self.used = self.used.saturating_add(length);
    if self.used > self.limit {
      return Err(short(&format!(
        "decoded `bytes` and `string` values exceed the size limit of {} bytes",
        self.limit
      )));
    }
    Ok(())
  }
}

fn add(a: u64, b: u64) -> Option<u64> {
  a.checked_add(b)
}

/// Decodes one value at the cursor. Returns it with the number of bytes it takes in the static part.
fn decode_parameter(cursor: &mut Cursor<'_>, ty: &AbiType, static_position: u64) -> Result<(AbiValue, u64)> {
  match ty {
    AbiType::Address => {
      let word = cursor.read_bytes(32, 32)?;
      let tail = word.get(12..).ok_or_else(|| short("word too short"))?;
      let twenty = <[u8; 20]>::try_from(tail).map_err(|_| short("word too short"))?;
      Ok((AbiValue::Address(eth::checksum_address(&twenty)), 32))
    }
    AbiType::Bool => {
      let word = cursor.read_word()?;
      match word.to_u64() {
        Some(0) => Ok((AbiValue::Bool(false), 32)),
        Some(1) => Ok((AbiValue::Bool(true), 32)),
        _ => Err(short(&format!("bytes value \"{word}\" is not a valid boolean"))),
      }
    }
    AbiType::FixedBytes(size) => {
      let bytes = cursor.read_bytes(u64::from(*size), 32)?;
      let value = if *size == 32 {
        AbiValue::Bytes32(eth::hex0x(bytes))
      } else {
        AbiValue::Bytes(bytes.to_vec())
      };
      Ok((value, 32))
    }
    AbiType::Uint(bits) => {
      let word = cursor.read_word()?;
      // viem reads a small integer type as a JavaScript number and refuses a word that is not one.
      if *bits <= 48 && word.to_u64().is_none_or(|n| n > MAX_SAFE) {
        return Err(short(&format!("number \"{word}\" is not in safe integer range")));
      }
      Ok((AbiValue::Uint(word), 32))
    }
    AbiType::String | AbiType::Bytes => {
      let offset = cursor.read_number()?;
      cursor.set_position(add(static_position, offset))?;
      let length = cursor.read_number()?;
      let is_string = matches!(ty, AbiType::String);
      if length == 0 {
        cursor.set_position(add(static_position, 32))?;
        return Ok((
          if is_string {
            AbiValue::String(String::new())
          } else {
            AbiValue::Bytes(Vec::new())
          },
          32,
        ));
      }
      let data = cursor.read_bytes(length, if is_string { 32 } else { length })?;
      cursor.spend(length)?;
      // As `TextDecoder`: bytes that are not UTF-8 become replacement characters.
      let value = if is_string {
        AbiValue::String(String::from_utf8_lossy(data).into_owned())
      } else {
        AbiValue::Bytes(data.to_vec())
      };
      cursor.set_position(add(static_position, 32))?;
      Ok((value, 32))
    }
    AbiType::Array(child) => {
      let offset = cursor.read_number()?;
      let start = add(static_position, offset);
      let start_of_data = start.and_then(|s| add(s, 32));
      cursor.set_position(start)?;
      let length = cursor.read_number()?;
      let child_dynamic = child.dynamic();
      let mut consumed = 0u64;
      let mut values = Vec::new();
      let mut i = 0u64;
      while i < length {
        let step = if child_dynamic {
          i.checked_mul(32)
        } else {
          Some(consumed)
        };
        cursor.set_position(start_of_data.and_then(|s| step.and_then(|step| add(s, step))))?;
        let (value, size) = decode_parameter(
          cursor,
          child,
          start_of_data.ok_or_else(|| short("position out of range"))?,
        )?;
        if size == 0 {
          // An element without bytes could repeat without end; the bridge has no such type.
          return Err(short("empty array element"));
        }
        values.push(value);
        consumed = consumed.saturating_add(size);
        i = i.saturating_add(1);
      }
      cursor.set_position(add(static_position, 32))?;
      Ok((AbiValue::Array(values), 32))
    }
    AbiType::Tuple(members) => {
      let mut values = Vec::with_capacity(members.len());
      let mut consumed = 0u64;
      if ty.dynamic() {
        let offset = cursor.read_number()?;
        let start = add(static_position, offset).ok_or_else(|| short("position out of range"))?;
        for member in members {
          cursor.set_position(add(start, consumed))?;
          let (value, size) = decode_parameter(cursor, member, start)?;
          consumed = consumed.saturating_add(size);
          values.push(value);
        }
        cursor.set_position(add(static_position, 32))?;
        return Ok((AbiValue::Tuple(values), 32));
      }
      for member in members {
        let (value, size) = decode_parameter(cursor, member, static_position)?;
        values.push(value);
        consumed = consumed.saturating_add(size);
      }
      Ok((AbiValue::Tuple(values), consumed))
    }
  }
}

/// Decodes ABI data as the given list of types.
pub fn decode(types: &[AbiType], data: &[u8]) -> Result<Vec<AbiValue>> {
  if data.is_empty() && !types.is_empty() {
    return Err(short("cannot decode zero data (\"0x\")"));
  }
  if !data.is_empty() && data.len() < 32 {
    return Err(short(&format!(
      "data size of {} bytes is too small for the given parameters",
      data.len()
    )));
  }
  let length = u64::try_from(data.len()).unwrap_or(u64::MAX);
  let mut cursor = Cursor {
    bytes: data,
    position: 0,
    used: 0,
    limit: length.saturating_mul(32),
  };
  let mut consumed = 0u64;
  let mut values = Vec::with_capacity(types.len());
  for ty in types {
    cursor.position = consumed;
    let (value, size) = decode_parameter(&mut cursor, ty, 0)?;
    values.push(value);
    consumed = consumed.saturating_add(size);
  }
  Ok(values)
}

// ---------------------------------------------------------------------------------------------------
// The bridge: functions, events, errors
// ---------------------------------------------------------------------------------------------------

/// The seven fields of `IXmrBridge.Limits`.
const LIMITS: &str = "uint256,uint256,uint64,uint256,uint64,uint256,uint256";

pub struct Function {
  pub name: &'static str,
  /// Argument types, as between the brackets of the signature.
  pub inputs: &'static str,
  /// Types of the returned values.
  pub outputs: &'static str,
}

impl Function {
  pub fn signature(&self) -> String {
    format!("{}({})", self.name, self.inputs)
  }
}

const fn f(name: &'static str, inputs: &'static str, outputs: &'static str) -> Function {
  Function { name, inputs, outputs }
}

/// Every function the client calls: the reads and writes of XmrBridge, and `totalSupply` of OXMR.
pub const FUNCTIONS: &[Function] = &[
  // Reads.
  f("eip712Domain", "", "bytes1,string,string,uint256,address,bytes32,uint256[]"),
  f("oxmr", "", "address"),
  f("adminDelay", "", "uint64"),
  f("recoveryDelay", "", "uint64"),
  f("moneroNetwork", "", "uint8"),
  f("vaultSpendPub", "", "bytes32"),
  f("vaultViewPriv", "", "bytes32"),
  f("epoch", "", "uint64"),
  f("getSigners", "", "address[]"),
  f("threshold", "", "uint8"),
  f("paused", "", "bool"),
  f("nextRouteIndex", "", "uint32"),
  f("adminNonce", "", "uint256"),
  f("limits", "", LIMITS),
  f("pendingWithdrawalTotal", "", "uint256"),
  f("queuedTotal", "", "uint256"),
  f("pauseCount", "", "uint64"),
  f("lastUnpausedAt", "", "uint64"),
  f("nextAdminActionId", "", "uint256"),
  f("pendingRecoveryId", "", "uint256"),
  f("routes", "uint32", "address"),
  f("depositState", "bytes32", "uint8"),
  f("mintAttempt", "bytes32", "uint32"),
  f("queuedMints", "bytes32", "uint32,uint256,bytes32,uint64,uint64"),
  f("adminAction", "uint256", "(uint8,uint64,uint64,uint64,uint8,address[],bytes32,bytes32,(uint256,uint256,uint64,uint256,uint64,uint256,uint256))"),
  f("withdrawals", "uint256", "address,uint256,uint64,uint8,bytes32,string"),
  f("withdrawalRequestHash", "uint256", "bytes32"),
  f("totalSupply", "", "uint256"),
  // Writes.
  f("mint", "bytes32,bytes32,uint32,uint256,bytes[]", ""),
  f("executeQueuedMint", "bytes32", ""),
  f("markWithdrawalsPaid", "uint256[],bytes32,bytes[]", ""),
  f("refundWithdrawal", "uint256,bytes[]", ""),
  f("cancelQueuedMint", "bytes32", ""),
  f("pause", "", ""),
  f("proposeUnpause", "uint64,bytes[]", "uint256"),
  f("proposeSetVaultKeys", "bytes32,bytes32,uint64,bytes[]", "uint256"),
  f("proposeRotateSigners", "address[],uint8,uint64,bytes[]", "uint256"),
  f("proposeRecoveryRotation", "address[],uint8,uint64,bytes[]", "uint256"),
  f("executeAdmin", "uint256", ""),
  f("cancelAdmin", "uint256", ""),
  f("cancelRecovery", "uint256,uint64,bytes[]", ""),
  f("dropStaleQueuedMint", "bytes32", ""),
  f("registerRoute", "address", "uint32"),
];

pub fn function(name: &str) -> Result<&'static Function> {
  FUNCTIONS
    .iter()
    .find(|item| item.name == name)
    .ok_or_else(|| Error::other(format!("Function \"{name}\" not found on ABI.")))
}

/// Selector and arguments of a call (viem `encodeFunctionData`).
pub fn encode_call(name: &str, args: &[AbiValue]) -> Result<Vec<u8>> {
  let item = function(name)?;
  let mut out = selector(&item.signature()).to_vec();
  out.extend_from_slice(&encode(&parse_types(item.inputs)?, args)?);
  Ok(out)
}

/// The returned values of a call, one per output of the function (viem `decodeFunctionResult`, which
/// gives a bare value for one output and a list for several).
pub fn decode_result(name: &str, data: &[u8]) -> Result<Vec<AbiValue>> {
  decode(&parse_types(function(name)?.outputs)?, data)
}

pub struct Event {
  pub name: &'static str,
  /// The inputs in order: type and whether it is indexed.
  pub inputs: &'static [(&'static str, bool)],
}

impl Event {
  pub fn signature(&self) -> String {
    let types: Vec<&str> = self.inputs.iter().map(|(ty, _)| *ty).collect();
    format!("{}({})", self.name, types.join(","))
  }
  /// topics[0] of the event.
  pub fn topic(&self) -> String {
    event_topic(&self.signature())
  }
}

/// The events the client reads.
pub const EVENTS: &[Event] = &[
  Event {
    name: "WithdrawalRequested",
    inputs: &[
      ("uint256", true),
      ("address", true),
      ("uint256", false),
      ("string", false),
    ],
  },
  Event {
    name: "MintQueued",
    inputs: &[
      ("bytes32", true),
      ("uint32", true),
      ("uint256", false),
      ("bytes32", false),
      ("uint64", false),
    ],
  },
  Event {
    name: "UnpauseProposed",
    inputs: &[("uint256", true), ("uint64", false), ("uint64", false)],
  },
  Event {
    name: "SetVaultKeysProposed",
    inputs: &[
      ("uint256", true),
      ("bytes32", false),
      ("bytes32", false),
      ("uint64", false),
    ],
  },
  Event {
    name: "RotateSignersProposed",
    inputs: &[
      ("uint256", true),
      ("address[]", false),
      ("uint8", false),
      ("uint64", false),
    ],
  },
  Event {
    name: "RecoveryRotationProposed",
    inputs: &[
      ("uint256", true),
      ("address[]", false),
      ("uint8", false),
      ("uint64", false),
    ],
  },
  Event {
    name: "RouteRegistered",
    inputs: &[("uint32", true), ("address", true), ("address", true)],
  },
];

pub fn event(name: &str) -> Result<&'static Event> {
  EVENTS
    .iter()
    .find(|item| item.name == name)
    .ok_or_else(|| Error::other(format!("Event \"{name}\" not found on ABI.")))
}

/// True for `0x` and 64 hex digits.
fn is_topic(text: &str) -> bool {
  text
    .strip_prefix("0x")
    .is_some_and(|bare| bare.len() == 64 && bare.bytes().all(|b| b.is_ascii_hexdigit()))
}

/// The arguments of a log of this event, in the order of the inputs, or `None` when the log is not a
/// well-formed log of the event (another topic, a missing topic, data that does not decode). This is
/// what `parseEventLogs` of viem does in strict mode: such a log is left out, it is not an error.
pub fn decode_event(event: &Event, topics: &[String], data: &str) -> Option<Vec<AbiValue>> {
  if topics.first() != Some(&event.topic()) {
    return None;
  }
  let mut indexed = topics.iter().skip(1);
  let mut plain_types = Vec::new();
  // First the indexed arguments from the topics; the others get their place filled afterwards.
  let mut args: Vec<Option<AbiValue>> = Vec::with_capacity(event.inputs.len());
  for (type_text, is_indexed) in event.inputs {
    let ty = parse_type(type_text).ok()?;
    if !*is_indexed {
      plain_types.push(ty);
      args.push(None);
      continue;
    }
    let topic = indexed.next()?;
    if ty.dynamic() || matches!(ty, AbiType::Tuple(_)) {
      // An indexed value of such a type is in the log as its hash only; viem gives the topic as it is.
      args.push(Some(AbiValue::Bytes32(topic.clone())));
      continue;
    }
    if !is_topic(topic) {
      return None;
    }
    let word = eth::unhex(topic).ok()?;
    let value = decode(&[ty], &word).ok()?.into_iter().next()?;
    args.push(Some(value));
  }
  if !plain_types.is_empty() {
    if data.is_empty() || data == "0x" {
      return None;
    }
    let bytes = hex_to_bytes(data)?;
    let mut decoded = decode(&plain_types, &bytes).ok()?.into_iter();
    for slot in args.iter_mut().filter(|slot| slot.is_none()) {
      *slot = Some(decoded.next()?);
    }
  }
  args.into_iter().collect()
}

/// Hex with `0x` to bytes as viem's `hexToBytes`: an odd number of digits gets a leading zero.
fn hex_to_bytes(text: &str) -> Option<Vec<u8>> {
  let bare = text.strip_prefix("0x")?;
  if bare.len() % 2 == 1 {
    hex::decode(format!("0{bare}")).ok()
  } else {
    hex::decode(bare).ok()
  }
}

/// The custom errors of XmrBridge and OXMR (name, argument types), and the two errors of Solidity.
pub const ERRORS: &[(&str, &str)] = &[
  ("AdminActionNotFound", "uint256"),
  ("AdminActionNotReady", "uint256,uint64"),
  ("AdminActionStale", "uint256"),
  ("AdminDelayOutOfRange", "uint64"),
  ("AlreadyPaused", ""),
  ("BridgePaused", ""),
  ("CallerNotSigner", "address"),
  ("DepositAlreadyProcessed", "bytes32,uint8"),
  ("DepositNotQueued", "bytes32,uint8"),
  ("DuplicateSigner", "address"),
  ("ERC20InsufficientAllowance", "address,uint256,uint256"),
  ("ERC20InsufficientBalance", "address,uint256,uint256"),
  ("ERC20InvalidApprover", "address"),
  ("ERC20InvalidReceiver", "address"),
  ("ERC20InvalidSender", "address"),
  ("ERC20InvalidSpender", "address"),
  ("EmptyBatch", ""),
  ("InstantMintMaxAboveWindowCap", "uint256,uint256"),
  ("InvalidMoneroNetwork", "uint8"),
  ("InvalidShortString", ""),
  ("InvalidSignature", "uint256"),
  ("InvalidSignerCount", "uint256"),
  ("InvalidThreshold", "uint256,uint256"),
  ("InvalidVaultKeys", ""),
  ("InvalidXmrAddress", ""),
  ("LargeMintDelayOutOfRange", "uint64"),
  ("MinWithdrawalOutOfRange", "uint256"),
  ("MintWindowCapAboveSupplyCap", "uint256,uint256"),
  ("MintWindowOutOfRange", "uint64"),
  ("NotEnoughSignatures", "uint256,uint256"),
  ("NotPaused", ""),
  ("QueuedMintNotReady", "bytes32,uint64"),
  ("QueuedMintNotStale", "bytes32"),
  ("QueuedMintStale", "bytes32,uint64"),
  ("RecoveryAlreadyPending", "uint256"),
  ("RecoveryDelayOutOfRange", "uint64"),
  ("RecoveryNeedsThreshold", "uint256"),
  ("ReentrancyGuardReentrantCall", ""),
  ("RouteNotFound", "uint32"),
  ("SafeCastOverflowedUintDowncast", "uint8,uint256"),
  ("SignatureExpired", "uint64"),
  ("SignatureNotFromSigner", "uint256,address"),
  ("SignaturesNotAscending", "uint256"),
  ("StringTooLong", "string"),
  ("SupplyCapBelowCommitted", "uint256,uint256"),
  ("SupplyCapExceeded", "uint256,uint256,uint256"),
  ("SupplyCapTooHigh", "uint256"),
  ("WithdrawalNotPending", "uint256,uint8"),
  ("WithdrawalTooSmall", "uint256,uint256"),
  ("XmrTxidAlreadyUsed", "bytes32"),
  ("ZeroAddress", ""),
  ("ZeroAmount", ""),
  // What `require(..., "text")` and a failed assertion or checked arithmetic revert with.
  ("Error", "string"),
  ("Panic", "uint256"),
];

/// What revert data stands for (viem `decodeErrorResult`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DecodedError {
  /// An error of the tables above, with arguments that decode.
  Known(&'static str),
  /// The first four bytes are the selector of no known error (viem: `AbiErrorSignatureNotFoundError`).
  UnknownSelector,
  /// A known selector with arguments that do not decode.
  Malformed,
}

/// Decodes revert data given as `0x` hex. The selector is compared as text, in lower case, as viem
/// compares it.
pub fn decode_error(data: &str) -> DecodedError {
  let Some(given) = data.strip_prefix("0x").and_then(|bare| bare.get(..8)) else {
    return DecodedError::UnknownSelector;
  };
  let Some((name, inputs)) = ERRORS
    .iter()
    .find(|(name, inputs)| hex::encode(selector(&format!("{name}({inputs})"))) == given)
  else {
    return DecodedError::UnknownSelector;
  };
  if !inputs.is_empty() {
    let arguments = data
      .get(10..)
      .filter(|rest| !rest.is_empty())
      .and_then(|rest| hex_to_bytes(&format!("0x{rest}")));
    let decoded = arguments.and_then(|bytes| decode(&parse_types(inputs).ok()?, &bytes).ok());
    if decoded.is_none() {
      return DecodedError::Malformed;
    }
  }
  DecodedError::Known(name)
}

/// The name of the error that revert data stands for (viem `decodeErrorResult(...).errorName`), or
/// `None` when viem would throw: an unknown selector, or arguments that do not decode.
pub fn decode_error_name(data: &str) -> Option<&'static str> {
  match decode_error(data) {
    DecodedError::Known(name) => Some(name),
    _ => None,
  }
}

#[cfg(test)]
#[allow(
  clippy::panic,
  clippy::unwrap_used,
  clippy::expect_used,
  clippy::indexing_slicing,
  clippy::arithmetic_side_effects
)]
pub(crate) mod tests {
  use super::*;
  use crate::util::parse_json;
  use serde_json::{json, Value};

  /// Selectors, topics, encodings and decodings made by viem 2.58.8 from `signer/src/abi/XmrBridge.ts`
  /// (a throwaway vitest file called `toFunctionSelector`, `toEventSelector`, `encodeFunctionData`,
  /// `encodeErrorResult`, `decodeAbiParameters`, `decodeErrorResult` and `account.signTransaction`).
  pub(crate) fn fixture() -> Value {
    parse_json(include_str!("../tests/vectors/viem_abi.json")).unwrap()
  }

  /// A JSON value as viem takes it for an argument of this type.
  pub(crate) fn to_abi(ty: &AbiType, v: &Value) -> AbiValue {
    match ty {
      AbiType::Uint(_) => AbiValue::Uint(match v {
        Value::String(text) => U256::from_dec_str(text).unwrap(),
        other => U256::from_u64(other.as_u64().unwrap()),
      }),
      AbiType::Address => AbiValue::Address(v.as_str().unwrap().to_string()),
      AbiType::Bool => AbiValue::Bool(v.as_bool().unwrap()),
      AbiType::FixedBytes(32) => AbiValue::Bytes32(v.as_str().unwrap().to_string()),
      AbiType::FixedBytes(_) | AbiType::Bytes => {
        AbiValue::Bytes(hex::decode(v.as_str().unwrap().strip_prefix("0x").unwrap()).unwrap())
      }
      AbiType::String => AbiValue::String(v.as_str().unwrap().to_string()),
      AbiType::Array(child) => AbiValue::Array(v.as_array().unwrap().iter().map(|item| to_abi(child, item)).collect()),
      AbiType::Tuple(members) => AbiValue::Tuple(
        members
          .iter()
          .zip(v.as_array().unwrap())
          .map(|(member, item)| to_abi(member, item))
          .collect(),
      ),
    }
  }

  /// A decoded value as viem gives it, with a bigint as a decimal string.
  fn to_json(ty: &AbiType, v: &AbiValue) -> Value {
    match (ty, v) {
      (AbiType::Uint(bits), AbiValue::Uint(n)) if *bits <= 48 => json!(n.to_u64().unwrap()),
      (_, AbiValue::Uint(n)) => json!(n.to_string()),
      (_, AbiValue::Address(a)) => json!(a),
      (_, AbiValue::Bool(b)) => json!(b),
      (_, AbiValue::Bytes32(b)) => json!(b),
      (_, AbiValue::Bytes(b)) => json!(format!("0x{}", hex::encode(b))),
      (_, AbiValue::String(s)) => json!(s),
      (AbiType::Array(child), AbiValue::Array(items)) => {
        Value::Array(items.iter().map(|item| to_json(child, item)).collect())
      }
      (AbiType::Tuple(members), AbiValue::Tuple(items)) => Value::Array(
        members
          .iter()
          .zip(items)
          .map(|(member, item)| to_json(member, item))
          .collect(),
      ),
      other => panic!("value does not fit its type: {other:?}"),
    }
  }

  fn unhex(text: &str) -> Vec<u8> {
    hex::decode(text.strip_prefix("0x").unwrap()).unwrap()
  }

  fn by_name<'a>(list: &'a Value, name: &str) -> Vec<&'a Value> {
    list
      .as_array()
      .unwrap()
      .iter()
      .filter(|item| item["name"] == name)
      .collect()
  }

  #[test]
  fn types_parse() {
    assert_eq!(parse_types("").unwrap(), vec![]);
    assert_eq!(
      parse_types("uint256,bytes[]").unwrap(),
      vec![AbiType::Uint(256), AbiType::Array(Box::new(AbiType::Bytes))]
    );
    assert_eq!(
      parse_types("(uint8,address[],(bool,bytes32)),string").unwrap(),
      vec![
        AbiType::Tuple(vec![
          AbiType::Uint(8),
          AbiType::Array(Box::new(AbiType::Address)),
          AbiType::Tuple(vec![AbiType::Bool, AbiType::FixedBytes(32)])
        ]),
        AbiType::String
      ]
    );
    for bad in [
      "uint",
      "uint7",
      "uint264",
      "uint08",
      "bytes33",
      "bytes0",
      "int256",
      "tuple",
      "(uint8",
      "uint8)",
      "uint8,",
      "address payable",
      "uint256[2]",
    ] {
      assert!(parse_types(bad).is_err(), "{bad}");
    }
  }

  #[test]
  fn every_function_has_the_selector_and_types_of_the_abi_file() {
    let fixture = fixture();
    for item in FUNCTIONS {
      let found = by_name(&fixture["functions"], item.name);
      assert_eq!(found.len(), 1, "{}", item.name);
      assert_eq!(found[0]["inputs"], item.inputs, "{}", item.name);
      assert_eq!(found[0]["outputs"], item.outputs, "{}", item.name);
      assert_eq!(
        found[0]["selector"],
        function_selector(&item.signature()),
        "{}",
        item.name
      );
      parse_types(item.inputs).unwrap();
      parse_types(item.outputs).unwrap();
    }
    assert_eq!(function_selector("pause()"), "0x8456cb59");
    assert!(function("setLimits").is_err());
  }

  #[test]
  fn every_event_has_the_topic_and_inputs_of_the_abi_file() {
    let fixture = fixture();
    for item in EVENTS {
      let found = by_name(&fixture["events"], item.name);
      assert_eq!(found.len(), 1, "{}", item.name);
      let inputs: Vec<Value> = item.inputs.iter().map(|(ty, indexed)| json!([ty, indexed])).collect();
      assert_eq!(found[0]["inputs"], Value::Array(inputs), "{}", item.name);
      assert_eq!(found[0]["topic"], item.topic(), "{}", item.name);
    }
    assert!(event("Minted").is_err());
  }

  #[test]
  fn the_error_table_is_the_error_list_of_the_abi_file() {
    let fixture = fixture();
    let listed = fixture["errors"].as_array().unwrap();
    // Every error of the ABI file (and Error, Panic) is in the table with the same types and selector.
    for item in listed {
      let name = item["name"].as_str().unwrap();
      let (_, inputs) = ERRORS
        .iter()
        .find(|(known, _)| *known == name)
        .unwrap_or_else(|| panic!("{name} is missing"));
      assert_eq!(item["inputs"], *inputs, "{name}");
      assert_eq!(
        item["selector"],
        function_selector(&format!("{name}({inputs})")),
        "{name}"
      );
      // A sample of the error, encoded by viem, decodes to its name.
      assert_eq!(
        decode_error(item["sample"].as_str().unwrap()),
        DecodedError::Known(ERRORS.iter().find(|(known, _)| *known == name).unwrap().0),
        "{name}"
      );
    }
    // And the table holds nothing else, and no name twice.
    for (name, _) in ERRORS {
      assert!(!by_name(&fixture["errors"], name).is_empty(), "{name}");
      assert_eq!(ERRORS.iter().filter(|(other, _)| other == name).count(), 1, "{name}");
    }
  }

  #[test]
  fn revert_data_decodes_as_in_viem() {
    let fixture = fixture();
    let cases = fixture["errorDecodings"].as_array().unwrap();
    assert_eq!(cases.len(), 17);
    for case in cases {
      let data = case["data"].as_str().unwrap();
      let expected = match (case["name"].as_str(), case["error"].as_str()) {
        (Some(name), _) => format!("known {name}"),
        (None, Some("AbiErrorSignatureNotFoundError")) => "unknown selector".to_string(),
        // viem throws `AbiDecodingZeroDataError` for "0x"; the client never asks for that (see contract_error).
        (None, Some("AbiDecodingZeroDataError")) => "unknown selector".to_string(),
        (None, Some(_)) => "malformed".to_string(),
        other => panic!("{other:?}"),
      };
      let got = match decode_error(data) {
        DecodedError::Known(name) => format!("known {name}"),
        DecodedError::UnknownSelector => "unknown selector".to_string(),
        DecodedError::Malformed => "malformed".to_string(),
      };
      assert_eq!(got, expected, "{data}");
      assert_eq!(decode_error_name(data), case["name"].as_str(), "{data}");
    }
  }

  #[test]
  fn calls_encode_as_in_viem() {
    let fixture = fixture();
    let calls = fixture["calls"].as_array().unwrap();
    assert_eq!(calls.len(), 21);
    for call in calls {
      let name = call["functionName"].as_str().unwrap();
      let types = parse_types(function(name).unwrap().inputs).unwrap();
      let args: Vec<AbiValue> = types
        .iter()
        .zip(call["args"].as_array().unwrap())
        .map(|(ty, v)| to_abi(ty, v))
        .collect();
      let data = encode_call(name, &args).unwrap();
      assert_eq!(
        format!("0x{}", hex::encode(&data)),
        call["data"].as_str().unwrap(),
        "{name}"
      );
      // And back.
      assert_eq!(decode(&types, &data[4..]).unwrap(), args, "{name}");
    }
  }

  #[test]
  fn arguments_viem_refuses_are_refused() {
    let b32 = AbiValue::Bytes32(format!("0x{}", "01".repeat(32)));
    let ok = [
      b32.clone(),
      b32.clone(),
      AbiValue::Uint(U256::from_u64(7)),
      AbiValue::Uint(U256::ONE),
      AbiValue::Array(vec![]),
    ];
    assert!(encode_call("mint", &ok).is_ok());
    // A value above the range of its integer type.
    let mut args = ok.clone();
    args[2] = AbiValue::Uint(U256::from_u64(1 << 32));
    assert_eq!(
      encode_call("mint", &args).unwrap_err().to_string(),
      "Number \"4294967296\" is not in safe 32-bit unsigned integer range"
    );
    // bytes32 of another size, a value of another kind, a missing argument.
    args = ok.clone();
    args[0] = AbiValue::Bytes32("0x1234".to_string());
    assert!(encode_call("mint", &args).is_err());
    args = ok.clone();
    args[4] = AbiValue::Array(vec![AbiValue::Uint(U256::ONE)]);
    assert!(encode_call("mint", &args).is_err());
    assert!(encode_call("mint", &ok[..4]).is_err());
    // An address in mixed case with a wrong checksum; lower case and the right checksum are taken.
    assert!(encode_call(
      "registerRoute",
      &[AbiValue::Address(
        "0x70997970C51812dc3A010C7d01b50e0d17dc79C8".to_string()
      )]
    )
    .is_ok());
    assert!(encode_call(
      "registerRoute",
      &[AbiValue::Address(
        "0x70997970c51812dc3a010c7d01b50e0d17dc79c8".to_string()
      )]
    )
    .is_ok());
    assert!(encode_call(
      "registerRoute",
      &[AbiValue::Address(
        "0x70997970C51812dc3A010C7d01b50e0d17dc79c8".to_string()
      )]
    )
    .is_err());
    assert!(encode_call(
      "registerRoute",
      &[AbiValue::Address(
        "0x70997970C51812DC3A010C7D01B50E0D17DC79C8".to_string()
      )]
    )
    .is_err());
    assert!(encode_call("nothing", &[]).is_err());
  }

  #[test]
  fn data_decodes_or_is_refused_as_in_viem() {
    let fixture = fixture();
    let cases = fixture["decodings"].as_array().unwrap();
    assert_eq!(cases.len(), 63);
    let mut refused = 0;
    for case in cases {
      let types = parse_types(case["types"].as_str().unwrap()).unwrap();
      let data = unhex(case["data"].as_str().unwrap());
      let what = format!("{} {}", case["types"], case["data"]);
      match (decode(&types, &data), case.get("ok")) {
        (Ok(values), Some(expected)) => {
          let got: Vec<Value> = types.iter().zip(&values).map(|(ty, v)| to_json(ty, v)).collect();
          assert_eq!(Value::Array(got), *expected, "{what}");
        }
        (Err(_), None) => refused += 1,
        (got, expected) => panic!("{what}: got {got:?}, viem gave {expected:?} / {}", case["error"]),
      }
    }
    assert_eq!(refused, 24);
  }

  #[test]
  fn logs_decode_strictly() {
    let event = event("WithdrawalRequested").unwrap();
    let topic = |n: u64| format!("0x{:064x}", n);
    let requester = format!("0x{}{}", "00".repeat(12), "70997970c51812dc3a010c7d01b50e0d17dc79c8");
    let data = format!(
      "0x{:064x}{:064x}{:064x}{}{}",
      1_000_000_000_000u64,
      64,
      3,
      "616263",
      "00".repeat(29)
    );
    let topics = vec![event.topic(), topic(3), requester.clone()];
    let args = decode_event(event, &topics, &data).unwrap();
    assert_eq!(
      args,
      vec![
        AbiValue::Uint(U256::from_u64(3)),
        AbiValue::Address("0x70997970C51812dc3A010C7d01b50e0d17dc79C8".to_string()),
        AbiValue::Uint(U256::from_u64(1_000_000_000_000)),
        AbiValue::String("abc".to_string()),
      ]
    );
    // An extra topic is ignored; a missing topic, another event, missing or short data are not a log of the event.
    let mut more = topics.clone();
    more.push(topic(9));
    assert_eq!(decode_event(event, &more, &data).unwrap(), args);
    assert!(decode_event(event, &topics[..2], &data).is_none());
    assert!(decode_event(event, &[topic(1), topic(3), requester.clone()], &data).is_none());
    assert!(decode_event(event, &topics, "0x").is_none());
    assert!(decode_event(event, &topics, "").is_none());
    assert!(decode_event(event, &topics, &data[..data.len() - 64]).is_none());
    assert!(decode_event(event, &[event.topic(), "0x03".to_string(), requester], &data).is_none());
    assert!(decode_event(event, &[], &data).is_none());
    // An event without data, and a small integer in a topic that is no JavaScript number.
    let route = super::event("RouteRegistered").unwrap();
    let a = format!("0x{}{}", "00".repeat(12), "11".repeat(20));
    assert_eq!(
      decode_event(route, &[route.topic(), topic(7), a.clone(), a.clone()], "0x").unwrap()[0],
      AbiValue::Uint(U256::from_u64(7))
    );
    assert!(decode_event(
      route,
      &[route.topic(), format!("0x{}", "ff".repeat(32)), a.clone(), a],
      "0x"
    )
    .is_none());
  }
}
