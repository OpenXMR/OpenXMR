// SPDX-License-Identifier: GPL-3.0-or-later
//! The EVM side over JSON-RPC: reads of XmrBridge / OXMR, signing of bridge messages, and the few
//! transactions a signer sends. A port of `ViemEvm` in `signer/src/evm/bridge.ts`, without the viem
//! library: the calls viem made for it are written out here (viem 2.58.8 was read for every step).
//!
//! Every write is simulated first, sent once, and its receipt awaited. Writes are serialised so that
//! two tasks never race for the account nonce. A revert surfaces as `Error::EvmRevert` with the custom
//! error name of the contract.
//!
//! How a transaction is prepared (as viem's `prepareTransactionRequest` for a local account):
//! 1. `eth_fillTransaction`, where the node has it: nonce, gas and fees come from the node, and the fee
//!    cap is multiplied by 1.2. A revert reported here ends the write.
//! 2. Otherwise, or for whatever the node left out: `eth_getTransactionCount(pending)`, the fees from
//!    the latest block (`baseFeePerGas * 1.2 + eth_maxPriorityFeePerGas`, or `eth_gasPrice * 1.2` on a
//!    chain without a base fee), and `eth_estimateGas`.
//!
//! Known differences from viem are listed at `wait_for_receipt` and in the report of the port.

use crate::error::{Error, Result};
use crate::eth;
use crate::evm::abi::{self, is_strict_address, DecodedError};
use crate::evm::eip712;
use crate::evm::{
  AbiValue, AdminAction, BridgeDomain, BridgeMessage, BridgeStatic, ChainState, ChainWithdrawal, DepositChainState,
  Evm, Limits, MintQueuedEvent, Proposed, RouteRegistered, WithdrawalRequestedEvent, WithdrawalStatus, ADMIN_KINDS,
};
use crate::http::{Http, HttpRequest};
use crate::rt::{self, Clock, FifoLock};
use crate::u256::U256;
use crate::util::{js_num, to_json, JsNum, MAX_SAFE_INTEGER};
use serde_json::{json, Map, Value};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Instant;

const LOG_CHUNK: u64 = 2_000;
/// The public client's `pollingInterval`.
const POLLING_INTERVAL_MS: u64 = 1_000;

pub struct EvmClientOptions {
  pub rpc_url: String,
  pub chain_id: u64,
  pub bridge: String,
  /// Secret.
  pub signer_key: String,
  pub timeout_ms: u64,
  pub clock: Clock,
  pub http: Arc<dyn Http>,
}

pub struct EvmClient {
  address: String,
  bridge: String,
  chain_id: u64,
  domain: BridgeDomain,
  signer_key: String,
  timeout_ms: u64,
  clock: Clock,
  http: Arc<dyn Http>,
  /// The RPC URL without credentials, and the `Authorization` header made from them.
  url: String,
  authorization: Option<String>,
  send_mutex: FifoLock,
  oxmr: Mutex<String>,
  next_id: AtomicU64,
  /// Set once the node said that it has no `eth_fillTransaction`.
  fill_unsupported: AtomicBool,
  /// Whether the chain has a base fee, once a block told.
  eip1559_network: Mutex<Option<bool>>,
}

/// A JSON-RPC `error` object.
#[derive(Debug, Clone)]
struct RpcFailure {
  method: String,
  code: Option<i64>,
  message: Option<String>,
  /// `None` when the error has no `data` field.
  data: Option<Value>,
}

/// Why a JSON-RPC call gave no result.
#[derive(Debug, Clone)]
enum Failure {
  /// The node answered with an error object.
  Rpc(Box<RpcFailure>),
  /// No usable answer (connection, timeout, HTTP status, malformed JSON).
  Transport(Box<Error>),
}

impl Failure {
  /// The error for a failure that is not a revert: `<method>: <message of the node>`.
  fn plain(self) -> Error {
    match self {
      Failure::Rpc(e) => {
        let message = e.message.unwrap_or_else(|| "RPC Request failed.".to_string());
        Error::other(format!("{}: {message}", e.method))
      }
      Failure::Transport(e) => *e,
    }
  }
}

type Rpc<T> = std::result::Result<T, Failure>;

/// JavaScript truthiness of a JSON value.
fn truthy(v: &Value) -> bool {
  match v {
    Value::Null => false,
    Value::Bool(b) => *b,
    Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
    Value::String(s) => !s.is_empty(),
    Value::Array(_) | Value::Object(_) => true,
  }
}

/// `/^0x[0-9a-fA-F]{8,}$/`: error data that send() of bridge.ts decodes as a revert.
fn is_raw_revert_data(text: &str) -> bool {
  text
    .strip_prefix("0x")
    .is_some_and(|bare| bare.len() >= 8 && bare.bytes().all(|b| b.is_ascii_hexdigit()))
}

fn revert(function_name: &str, error_name: &str) -> Error {
  Error::EvmRevert {
    function_name: function_name.to_string(),
    error_name: error_name.to_string(),
  }
}

/// The error of a failed call inside a write (the simulation, or a call made while sending): what
/// `send()` of bridge.ts makes of the error viem throws there.
///
/// viem (`getContractError`) reads the node's error as a revert of the contract function when its code
/// is 3 or -32603, or -32000 with the message `execution reverted` and data. The custom error is then
/// decoded from the data (`error.data`, or `error.data.data` as some nodes nest it); without data the
/// message of the node is the reason. Whatever is left with hex data is decoded by bridge.ts itself.
fn contract_error(function_name: &str, failure: Failure) -> Error {
  let e = match failure {
    Failure::Rpc(e) => e,
    other => return other.plain(),
  };
  let message = e.message.as_deref().filter(|m| !m.is_empty());
  let is_revert = matches!(e.code, Some(3) | Some(-32603))
    || (e.code == Some(-32000) && message == Some("execution reverted") && e.data.as_ref().is_some_and(truthy));
  if is_revert {
    let inner: Option<&Value> = match &e.data {
      None => None,
      // JavaScript: `typeof null === 'object'`, and reading `.data` of null throws.
      Some(Value::Null) => return Error::other("Cannot read properties of null (reading 'data')"),
      Some(Value::Object(o)) => o.get("data"),
      Some(Value::Array(_)) => None,
      Some(other) => Some(other),
    };
    match inner {
      Some(v) if truthy(v) && v.as_str() != Some("0x") => match v.as_str().map(abi::decode_error) {
        Some(DecodedError::Known(name)) => return revert(function_name, name),
        // An error that is not in the ABI: bridge.ts reads the raw data below.
        Some(DecodedError::UnknownSelector) => {}
        // A known error with arguments that do not decode: viem's error leaves bridge.ts as it is.
        _ => return Failure::Rpc(e).plain(),
      },
      _ => {
        if let Some(reason) = message {
          return revert(function_name, reason);
        }
      }
    }
  }
  // A revert reported by the node while sending: decode the raw error data with the bridge ABI.
  if let Some(Value::String(data)) = &e.data {
    if is_raw_revert_data(data) {
      return match abi::decode_error_name(data) {
        Some(name) => revert(function_name, name),
        None => revert(
          function_name,
          &format!("unknown error {}", data.get(..10).unwrap_or(data)),
        ),
      };
    }
  }
  Failure::Rpc(e).plain()
}

/// A hex quantity as a JavaScript number (viem `hexToNumber`).
fn hex_number(v: &Value, what: &str) -> Result<u64> {
  hex_big(v, what)?
    .to_u64()
    .filter(|n| *n <= MAX_SAFE_INTEGER.unsigned_abs())
    .ok_or_else(|| Error::other(format!("{what}: number out of the safe integer range")))
}

/// A hex quantity of any size (JavaScript `BigInt("0x...")`).
fn hex_big(v: &Value, what: &str) -> Result<U256> {
  let text = v
    .as_str()
    .ok_or_else(|| Error::other(format!("{what}: expected a hex quantity")))?;
  let bare = text
    .strip_prefix("0x")
    .ok_or_else(|| Error::other(format!("{what}: expected a hex quantity")))?;
  U256::from_hex_str(bare).ok_or_else(|| Error::other(format!("{what}: expected a hex quantity")))
}

fn quantity(v: u64) -> String {
  U256::from_u64(v).to_hex_quantity()
}

/// `value * 1.2`, rounded down, as viem multiplies a fee (`value * 12n / 10n`).
fn times_1_2(value: &U256) -> Result<U256> {
  // value = 10 q + r, so value * 12 / 10 = 12 q + (12 r) / 10 without a wider type.
  let mut quotient = [0u8; 32];
  let mut rem: u32 = 0;
  for (slot, byte) in quotient.iter_mut().zip(value.to_be_bytes().iter()) {
    let cur = rem.saturating_mul(256).saturating_add(u32::from(*byte));
    *slot = u8::try_from(cur / 10).unwrap_or(u8::MAX);
    rem = cur % 10;
  }
  let small = u64::from(rem.saturating_mul(12) / 10);
  U256::from_be_bytes(quotient)
    .checked_mul_u64(12)
    .and_then(|v| v.checked_add(&U256::from_u64(small)))
    .ok_or_else(|| {
      Error::other("The fee cap (`maxFeePerGas`) cannot be higher than the maximum allowed value (2^256-1).")
    })
}

// ---------------------------------------------------------------------------------------------------
// RLP and transaction signing
// ---------------------------------------------------------------------------------------------------

fn rlp_length(len: usize, short: u8, long: u8) -> Vec<u8> {
  if len <= 55 {
    return vec![short.saturating_add(u8::try_from(len).unwrap_or(0))];
  }
  let bytes = u64::try_from(len).unwrap_or(u64::MAX).to_be_bytes();
  let trimmed: Vec<u8> = bytes.iter().copied().skip_while(|b| *b == 0).collect();
  let mut out = vec![long.saturating_add(u8::try_from(trimmed.len()).unwrap_or(0))];
  out.extend_from_slice(&trimmed);
  out
}

fn rlp_bytes(data: &[u8]) -> Vec<u8> {
  if let [single] = data {
    if *single < 0x80 {
      return vec![*single];
    }
  }
  let mut out = rlp_length(data.len(), 0x80, 0xb7);
  out.extend_from_slice(data);
  out
}

/// An integer: big-endian bytes without leading zeros (zero is the empty string).
fn rlp_uint(value: &U256) -> Vec<u8> {
  let bytes = value.to_be_bytes();
  let trimmed: Vec<u8> = bytes.iter().copied().skip_while(|b| *b == 0).collect();
  rlp_bytes(&trimmed)
}

fn rlp_list(items: &[Vec<u8>]) -> Vec<u8> {
  let body: Vec<u8> = items.iter().flatten().copied().collect();
  let mut out = rlp_length(body.len(), 0xc0, 0xf7);
  out.extend_from_slice(&body);
  out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TxType {
  Legacy,
  Eip1559,
}

/// The fields of the one kind of transaction this client sends: a call of the bridge without value.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Transaction {
  chain_id: u64,
  nonce: u64,
  /// `maxPriorityFeePerGas` and `maxFeePerGas` (type 2), or `None` and `gasPrice` (legacy).
  max_priority_fee_per_gas: Option<U256>,
  /// `maxFeePerGas` of a type 2 transaction, `gasPrice` of a legacy one.
  fee: U256,
  gas: U256,
  to: [u8; 20],
  data: Vec<u8>,
}

/// r, s and the parity bit of a signature over `hash`.
fn sign_parts(key: &str, hash: &[u8; 32]) -> Result<(U256, U256, u8)> {
  let signature = eth::unhex(&eth::sign_hash(key, hash)?)?;
  let bad = || Error::other("signing failed");
  let r = signature.get(..32).and_then(U256::from_be_slice).ok_or_else(bad)?;
  let s = signature.get(32..64).and_then(U256::from_be_slice).ok_or_else(bad)?;
  let parity = signature
    .get(64)
    .and_then(|v| v.checked_sub(27))
    .filter(|p| *p <= 1)
    .ok_or_else(bad)?;
  Ok((r, s, parity))
}

/// The signed transaction as raw bytes (viem `account.signTransaction`): EIP-1559 (`0x02 || rlp`) or
/// legacy with the chain id in v (EIP-155).
fn sign_transaction(key: &str, tx: &Transaction) -> Result<Vec<u8>> {
  let chain_id = U256::from_u64(tx.chain_id);
  let empty = rlp_bytes(&[]);
  match &tx.max_priority_fee_per_gas {
    Some(priority) => {
      let mut fields = vec![
        rlp_uint(&chain_id),
        rlp_uint(&U256::from_u64(tx.nonce)),
        rlp_uint(priority),
        rlp_uint(&tx.fee),
        rlp_uint(&tx.gas),
        rlp_bytes(&tx.to),
        empty.clone(),
        rlp_bytes(&tx.data),
        rlp_list(&[]),
      ];
      let mut unsigned = vec![0x02];
      unsigned.extend_from_slice(&rlp_list(&fields));
      let (r, s, parity) = sign_parts(key, &eth::keccak256(&unsigned))?;
      fields.push(rlp_uint(&U256::from_u64(u64::from(parity))));
      fields.push(rlp_uint(&r));
      fields.push(rlp_uint(&s));
      let mut out = vec![0x02];
      out.extend_from_slice(&rlp_list(&fields));
      Ok(out)
    }
    None => {
      let mut fields = vec![
        rlp_uint(&U256::from_u64(tx.nonce)),
        rlp_uint(&tx.fee),
        rlp_uint(&tx.gas),
        rlp_bytes(&tx.to),
        empty.clone(),
        rlp_bytes(&tx.data),
      ];
      let mut unsigned = fields.clone();
      unsigned.extend([rlp_uint(&chain_id), empty.clone(), empty]);
      let (r, s, parity) = sign_parts(key, &eth::keccak256(&rlp_list(&unsigned)))?;
      let v = u128::from(tx.chain_id)
        .saturating_mul(2)
        .saturating_add(35)
        .saturating_add(u128::from(parity));
      fields.push(rlp_uint(&U256::from_u128(v)));
      fields.push(rlp_uint(&r));
      fields.push(rlp_uint(&s));
      Ok(rlp_list(&fields))
    }
  }
}

// ---------------------------------------------------------------------------------------------------
// The RPC URL
// ---------------------------------------------------------------------------------------------------

/// `decodeURIComponent`: `None` for a malformed escape or bytes that are not UTF-8.
fn percent_decode(text: &str) -> Option<String> {
  let bytes = text.as_bytes();
  let mut out = Vec::with_capacity(bytes.len());
  let mut i = 0usize;
  while let Some(byte) = bytes.get(i) {
    if *byte == b'%' {
      let digits = text.get(i.checked_add(1)?..i.checked_add(3)?)?;
      out.push(u8::from_str_radix(digits, 16).ok()?);
      i = i.checked_add(3)?;
    } else {
      out.push(*byte);
      i = i.checked_add(1)?;
    }
  }
  String::from_utf8(out).ok()
}

fn base64(data: &[u8]) -> String {
  const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let digit = |index: u32| {
    char::from(
      ALPHABET
        .get(usize::try_from(index & 63).unwrap_or(0))
        .copied()
        .unwrap_or(b'A'),
    )
  };
  let mut out = String::new();
  for chunk in data.chunks(3) {
    let byte = |i: usize| u32::from(chunk.get(i).copied().unwrap_or(0));
    let n = (byte(0) << 16) | (byte(1) << 8) | byte(2);
    out.push(digit(n >> 18));
    out.push(digit(n >> 12));
    out.push(if chunk.len() > 1 { digit(n >> 6) } else { '=' });
    out.push(if chunk.len() > 2 { digit(n) } else { '=' });
  }
  out
}

/// The URL to post to and the `Authorization` header for credentials given in it (viem `parseUrl`:
/// `https://user:pass@host` becomes the URL without them and HTTP basic authentication).
fn parse_url(rpc_url: &str) -> (String, Option<String>) {
  let Ok(mut url) = url::Url::parse(rpc_url) else {
    return (rpc_url.to_string(), None);
  };
  if url.username().is_empty() {
    return (url.to_string(), None);
  }
  let header = (|| {
    let user = percent_decode(url.username())?;
    let password = percent_decode(url.password().unwrap_or(""))?;
    // `btoa` takes characters up to U+00FF, one byte each.
    let latin1 = format!("{user}:{password}")
      .chars()
      .map(|c| u8::try_from(u32::from(c)).ok())
      .collect::<Option<Vec<u8>>>()?;
    Some(format!("Basic {}", base64(&latin1)))
  })();
  let Some(header) = header else {
    return (rpc_url.to_string(), None);
  };
  if url.set_username("").is_err() || url.set_password(None).is_err() {
    return (rpc_url.to_string(), None);
  }
  (url.to_string(), Some(header))
}

// ---------------------------------------------------------------------------------------------------
// Values read from the chain
// ---------------------------------------------------------------------------------------------------

fn unexpected(what: &str) -> Error {
  Error::other(format!("{what}: unexpected value from the contract"))
}

fn as_uint(v: Option<&AbiValue>, what: &str) -> Result<U256> {
  match v {
    Some(AbiValue::Uint(n)) => Ok(*n),
    _ => Err(unexpected(what)),
  }
}

/// A `uint64` the TypeScript signer held as a bigint.
fn as_u64(v: Option<&AbiValue>, what: &str) -> Result<u64> {
  as_uint(v, what)?
    .to_u64()
    .ok_or_else(|| Error::fail_closed(format!("{what}: value out of the unsigned 64-bit range")))
}

/// JavaScript `Number(x)` of a value read from the chain. A value a double cannot hold exactly is refused.
fn as_number(v: Option<&AbiValue>, what: &str) -> Result<i64> {
  as_uint(v, what)?
    .to_u64()
    .and_then(|n| i64::try_from(n).ok())
    .filter(|n| *n <= MAX_SAFE_INTEGER)
    .ok_or_else(|| Error::fail_closed(format!("{what}: number out of the safe integer range")))
}

fn as_address(v: Option<&AbiValue>, what: &str) -> Result<String> {
  match v {
    Some(AbiValue::Address(a)) => Ok(a.clone()),
    _ => Err(unexpected(what)),
  }
}

fn as_bytes32(v: Option<&AbiValue>, what: &str) -> Result<String> {
  match v {
    Some(AbiValue::Bytes32(b)) => Ok(b.clone()),
    _ => Err(unexpected(what)),
  }
}

fn as_bool(v: Option<&AbiValue>, what: &str) -> Result<bool> {
  match v {
    Some(AbiValue::Bool(b)) => Ok(*b),
    _ => Err(unexpected(what)),
  }
}

fn as_text(v: Option<&AbiValue>, what: &str) -> Result<String> {
  match v {
    Some(AbiValue::String(s)) => Ok(s.clone()),
    _ => Err(unexpected(what)),
  }
}

fn as_addresses(v: Option<&AbiValue>, what: &str) -> Result<Vec<String>> {
  match v {
    Some(AbiValue::Array(items)) => items.iter().map(|item| as_address(Some(item), what)).collect(),
    _ => Err(unexpected(what)),
  }
}

fn bytes32_arg(hex: &str) -> AbiValue {
  AbiValue::Bytes32(hex.to_string())
}

fn u64_arg(v: u64) -> AbiValue {
  AbiValue::Uint(U256::from_u64(v))
}

/// A JavaScript number given for a `uint32` argument.
fn index_arg(v: i64) -> Result<AbiValue> {
  let n = u64::try_from(v)
    .map_err(|_| Error::other(format!("Number \"{v}\" is not in safe 32-bit unsigned integer range")))?;
  Ok(u64_arg(n))
}

/// Signatures as the `bytes[]` argument.
fn sigs_arg(sigs: &[String]) -> Result<AbiValue> {
  let list = sigs
    .iter()
    .map(|sig| {
      let bare = sig
        .strip_prefix("0x")
        .ok_or_else(|| Error::other("a signature must be 0x hex"))?;
      hex::decode(bare)
        .map(AbiValue::Bytes)
        .map_err(|_| Error::other("a signature must be 0x hex"))
    })
    .collect::<Result<Vec<AbiValue>>>()?;
  Ok(AbiValue::Array(list))
}

/// What the node filled in for a transaction (`eth_fillTransaction`), or nothing.
#[derive(Debug, Default, Clone)]
struct Filled {
  tx_type: Option<TxType>,
  chain_id: Option<u64>,
  nonce: Option<u64>,
  gas: Option<U256>,
  gas_price: Option<U256>,
  max_fee_per_gas: Option<U256>,
  max_priority_fee_per_gas: Option<U256>,
}

/// JavaScript `BigInt(x)` of a truthy field of a filled transaction; `None` inside for a falsy field.
fn filled_big(tx: &Map<String, Value>, key: &str) -> Result<Option<U256>> {
  match tx.get(key) {
    Some(v) if truthy(v) => Ok(Some(hex_big(v, key)?)),
    _ => Ok(None),
  }
}

/// Reads the answer of `eth_fillTransaction` as viem does (`formatTransaction`, then `fillTransaction`
/// and `prepareTransactionRequest`). Only the type, chain id, nonce, gas and fees are taken from the
/// node; the call itself (`to`, `data`) stays as this client made it. An error means: act as if the
/// node had no such method.
fn read_filled(result: &Value) -> Result<Filled> {
  let tx = result
    .get("tx")
    .and_then(Value::as_object)
    .ok_or_else(|| Error::other("eth_fillTransaction: no transaction in the answer"))?;
  let type_name = match tx.get("type").and_then(Value::as_str) {
    Some("0x0") => Some("legacy"),
    Some("0x1") => Some("eip2930"),
    Some("0x2") => Some("eip1559"),
    Some("0x3") => Some("eip4844"),
    Some("0x4") => Some("eip7702"),
    _ => None,
  };
  let tx_type = match type_name {
    None => None,
    Some("legacy") => Some(TxType::Legacy),
    Some("eip1559") => Some(TxType::Eip1559),
    // viem would go on with an access-list, blob or delegation transaction; this client never sends one.
    Some(other) => {
      return Err(Error::other(format!(
        "eth_fillTransaction: transaction type {other} is not supported"
      )))
    }
  };
  let mut filled = Filled {
    tx_type,
    gas: filled_big(tx, "gas")?,
    gas_price: filled_big(tx, "gasPrice")?,
    ..Filled::default()
  };
  if tx_type != Some(TxType::Legacy) {
    filled.max_fee_per_gas = filled_big(tx, "maxFeePerGas")?;
    filled.max_priority_fee_per_gas = filled_big(tx, "maxPriorityFeePerGas")?;
  }
  if filled.max_fee_per_gas.is_some() {
    filled.gas_price = None;
  }
  if let Some(v) = tx.get("nonce").filter(|v| truthy(v)) {
    filled.nonce = Some(hex_number(v, "nonce")?);
  }
  if let Some(v) = tx.get("chainId").filter(|v| truthy(v)) {
    filled.chain_id = Some(hex_number(v, "chainId")?);
  }
  // The fee multiplier of viem (`baseFeeMultiplier`, 1.2) on the node's fee cap or gas price.
  if let Some(fee) = filled.max_fee_per_gas.filter(|fee| !fee.is_zero()) {
    filled.max_fee_per_gas = Some(times_1_2(&fee)?);
  }
  if let Some(price) = filled.gas_price.filter(|price| !price.is_zero()) {
    filled.gas_price = Some(times_1_2(&price)?);
  }
  Ok(filled)
}

/// The latest block header, as far as this client reads it.
struct Header {
  number: Option<u64>,
  timestamp: Option<U256>,
  base_fee_per_gas: Option<U256>,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
  m.lock().unwrap_or_else(PoisonError::into_inner)
}

impl EvmClient {
  pub fn new(options: EvmClientOptions) -> Result<EvmClient> {
    let address = eth::address_of_key(&options.signer_key)?;
    let (url, authorization) = parse_url(&options.rpc_url);
    Ok(EvmClient {
      address,
      bridge: options.bridge.clone(),
      chain_id: options.chain_id,
      domain: BridgeDomain {
        chain_id: options.chain_id,
        verifying_contract: options.bridge,
      },
      signer_key: options.signer_key,
      timeout_ms: options.timeout_ms,
      clock: options.clock,
      http: options.http,
      url,
      authorization,
      send_mutex: FifoLock::new(),
      oxmr: Mutex::new(eth::ZERO_ADDRESS.to_string()),
      next_id: AtomicU64::new(1),
      fill_unsupported: AtomicBool::new(false),
      eip1559_network: Mutex::new(None),
    })
  }

  /// One JSON-RPC call. No retries (the TypeScript client is made with `retryCount: 0`).
  fn request(&self, method: &str, params: Option<Value>) -> Rpc<Value> {
    let transport = |why: String| Failure::Transport(Box::new(Error::other(format!("{method}: {why}"))));
    let mut body = Map::new();
    body.insert("jsonrpc".to_string(), json!("2.0"));
    body.insert("id".to_string(), json!(self.next_id.fetch_add(1, Ordering::Relaxed)));
    body.insert("method".to_string(), json!(method));
    if let Some(params) = params {
      body.insert("params".to_string(), params);
    }
    let mut request = HttpRequest::post_json(&self.url, to_json(&Value::Object(body)), self.timeout_ms);
    if let Some(authorization) = &self.authorization {
      request = request.header("Authorization", authorization);
    }
    let response = self
      .http
      .send(&request)
      .map_err(|why| transport(format!("HTTP request failed: {why}")))?;
    let ok = (200..=299).contains(&response.status);
    let parsed: Option<Value> = serde_json::from_str(if response.body.is_empty() { "{}" } else { &response.body }).ok();
    let Some(answer) = parsed else {
      return Err(transport(if ok {
        "the answer is not JSON".to_string()
      } else {
        format!("HTTP request failed. Status: {}", response.status)
      }));
    };
    let error = answer.get("error");
    let rpc_failure = |error: &Value| {
      Failure::Rpc(Box::new(RpcFailure {
        method: method.to_string(),
        code: match error.get("code") {
          Some(Value::Number(n)) => match js_num(n) {
            JsNum::Safe(code) => Some(code),
            _ => None,
          },
          _ => None,
        },
        message: error.get("message").and_then(Value::as_str).map(str::to_string),
        data: error.get("data").cloned(),
      }))
    };
    if !ok {
      // An error object with a status code that is not 2xx is still the answer of the node.
      return Err(match error {
        Some(e) if e.get("code").is_some_and(Value::is_number) && e.get("message").is_some_and(Value::is_string) => {
          rpc_failure(e)
        }
        _ => transport(format!("HTTP request failed. Status: {}", response.status)),
      });
    }
    let Some(object) = answer.as_object() else {
      return Err(transport(
        "Invalid JSON-RPC response: expected an object with a result or error.".to_string(),
      ));
    };
    if !object.contains_key("result") && !object.contains_key("error") {
      return Err(transport(
        "Invalid JSON-RPC response: expected an object with a result or error.".to_string(),
      ));
    }
    if let Some(e) = error.filter(|e| truthy(e)) {
      return Err(rpc_failure(e));
    }
    Ok(object.get("result").cloned().unwrap_or(Value::Null))
  }

  /// The address of a contract to call, refused when viem would refuse it (`isAddress`).
  fn target(address: &str) -> Result<String> {
    if !is_strict_address(address) {
      return Err(Error::other(format!("Address \"{address}\" is invalid.")));
    }
    Ok(address.to_string())
  }

  /// `eth_call` of a view function of `to`, at a block or at the latest one (viem `readContract`).
  fn read_contract(
    &self,
    to: &str,
    function_name: &str,
    args: &[AbiValue],
    block_number: Option<u64>,
  ) -> Result<Vec<AbiValue>> {
    let data = abi::encode_call(function_name, args)?;
    let call = json!({ "data": eth::hex0x(&data), "to": Self::target(to)? });
    let block = block_number.map_or_else(|| "latest".to_string(), quantity);
    let result = self
      .request("eth_call", Some(json!([call, block])))
      .map_err(|f| match f.plain() {
        Error::Other(text) => Error::other(format!("{function_name}: {text}")),
        other => other,
      })?;
    let bytes = Self::call_result(&result).map_err(|e| Error::other(format!("{function_name}: {e}")))?;
    abi::decode_result(function_name, &bytes).map_err(|e| Error::other(format!("{function_name}: {e}")))
  }

  /// The returned data of an `eth_call`.
  fn call_result(result: &Value) -> Result<Vec<u8>> {
    match result {
      Value::Null => Ok(Vec::new()),
      Value::String(text) => {
        let bare = text
          .strip_prefix("0x")
          .ok_or_else(|| Error::other("eth_call: the result is not hex"))?;
        hex::decode(bare).map_err(|_| Error::other("eth_call: the result is not hex"))
      }
      _ => Err(Error::other("eth_call: the result is not hex")),
    }
  }

  fn read(&self, function_name: &str, args: &[AbiValue], block_number: Option<u64>) -> Result<Vec<AbiValue>> {
    self.read_contract(&self.bridge, function_name, args, block_number)
  }

  /// The latest block (viem `getBlock({ blockTag: 'latest' })`).
  fn latest_block(&self) -> Result<Header> {
    let block = self
      .request("eth_getBlockByNumber", Some(json!(["latest", false])))
      .map_err(Failure::plain)?;
    if !truthy(&block) {
      return Err(Error::other("Block could not be found."));
    }
    let field = |key: &str| -> Result<Option<U256>> {
      match block.get(key) {
        Some(v) if truthy(v) => Ok(Some(hex_big(v, &format!("block {key}"))?)),
        _ => Ok(None),
      }
    };
    let number = match field("number")? {
      Some(n) => Some(
        n.to_u64()
          .ok_or_else(|| Error::fail_closed("block number out of the unsigned 64-bit range"))?,
      ),
      None => None,
    };
    Ok(Header {
      number,
      timestamp: field("timestamp")?,
      base_fee_per_gas: field("baseFeePerGas")?,
    })
  }

  /// The logs of one event of the bridge in a block range, in chunks of `LOG_CHUNK` blocks, with the
  /// arguments in the order of the event's inputs and the block number. As `getContractEvents` in
  /// strict mode: a log that is not a well-formed log of the event is left out.
  fn logs(&self, event_name: &str, from_block: u64, to_block: u64) -> Result<Vec<(Vec<AbiValue>, u64)>> {
    let event = abi::event(event_name)?;
    let address = Self::target(&self.bridge)?;
    let mut out = Vec::new();
    let mut from = from_block;
    while from <= to_block {
      let to = match from.checked_add(LOG_CHUNK.saturating_sub(1)) {
        Some(end) if end < to_block => end,
        _ => to_block,
      };
      let filter =
        json!({ "address": address, "topics": [event.topic()], "fromBlock": quantity(from), "toBlock": quantity(to) });
      let logs = self
        .request("eth_getLogs", Some(json!([filter])))
        .map_err(Failure::plain)?;
      let logs = logs
        .as_array()
        .ok_or_else(|| Error::other("eth_getLogs: expected a list of logs"))?;
      for log in logs {
        let Some(args) = Self::event_args(event, log)? else {
          continue;
        };
        let block_number = match log.get("blockNumber") {
          Some(v) if truthy(v) => Some(hex_big(v, "log blockNumber")?),
          _ => None,
        };
        let removed = log.get("removed").is_some_and(truthy);
        let Some(block_number) = block_number.filter(|_| !removed) else {
          return Err(Error::fail_closed(format!("{event_name}: log without a final block")));
        };
        let block_number = block_number
          .to_u64()
          .ok_or_else(|| Error::fail_closed(format!("{event_name}: block number out of the unsigned 64-bit range")))?;
        out.push((args, block_number));
      }
      from = match from.checked_add(LOG_CHUNK) {
        Some(next) => next,
        None => break,
      };
    }
    Ok(out)
  }

  /// The arguments of a log when it is a log of `event`, `None` otherwise.
  fn event_args(event: &abi::Event, log: &Value) -> Result<Option<Vec<AbiValue>>> {
    let topics = log
      .get("topics")
      .and_then(Value::as_array)
      .ok_or_else(|| Error::other("a log without topics"))?;
    let topics: Vec<String> = topics.iter().map(|t| t.as_str().unwrap_or("").to_string()).collect();
    let data = log.get("data").and_then(Value::as_str).unwrap_or("");
    Ok(abi::decode_event(event, &topics, data))
  }

  /// Simulates, sends and awaits one call of the bridge (`send()` of bridge.ts). Returns the
  /// transaction hash and the logs of the receipt.
  fn send(&self, function_name: &str, args: &[AbiValue]) -> Result<(String, Vec<Value>)> {
    self.send_mutex.run(|| {
      let data = abi::encode_call(function_name, args)?;
      let to = Self::target(&self.bridge)?;
      let call = json!({ "data": eth::hex0x(&data), "from": self.address, "to": to });
      // simulateContract: the call from the signer's address, so that a revert shows before anything is sent.
      let simulated = self
        .request("eth_call", Some(json!([call, "latest"])))
        .map_err(|f| contract_error(function_name, f))?;
      abi::decode_result(function_name, &Self::call_result(&simulated)?)
        .map_err(|e| Error::other(format!("{function_name}: {e}")))?;
      // writeContract: prepare, sign, send.
      let tx = self.prepare(function_name, &call, &data)?;
      let raw = sign_transaction(&self.signer_key, &tx)?;
      let sent = self
        .request("eth_sendRawTransaction", Some(json!([eth::hex0x(&raw)])))
        .map_err(|f| contract_error(function_name, f))?;
      let hash = sent
        .as_str()
        .ok_or_else(|| Error::other("eth_sendRawTransaction: expected a transaction hash"))?
        .to_string();
      let receipt = self.wait_for_receipt(&hash)?;
      if receipt.get("status").and_then(Value::as_str) != Some("0x1") {
        return Err(revert(function_name, "reverted on chain"));
      }
      let logs = receipt
        .get("logs")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
      Ok((hash, logs))
    })
  }

  /// Nonce, fees and gas of the transaction for `call` (viem `prepareTransactionRequest`).
  fn prepare(&self, function_name: &str, call: &Value, data: &[u8]) -> Result<Transaction> {
    let in_write = |f: Failure| contract_error(function_name, f);
    let mut filled = Filled::default();
    if !self.fill_unsupported.load(Ordering::Relaxed) {
      match self.request("eth_fillTransaction", Some(json!([call]))) {
        // An answer viem could not read counts as no answer.
        Ok(result) => filled = read_filled(&result).unwrap_or_default(),
        Err(Failure::Rpc(e)) => {
          let message = e.message.clone().unwrap_or_default();
          let lower = message.to_lowercase();
          if e.code == Some(3)
            || lower.contains("execution reverted")
            || lower.contains("gas required exceeds allowance")
          {
            return Err(in_write(Failure::Rpc(e)));
          }
          if matches!(e.code, Some(-32601) | Some(-32004)) || message.contains("eth_fillTransaction is not available") {
            self.fill_unsupported.store(true, Ordering::Relaxed);
          }
        }
        Err(Failure::Transport(_)) => {}
      }
    }
    if let Some(node_chain) = filled.chain_id {
      if node_chain != self.chain_id {
        return Err(Error::other(format!(
          "The current chain of the wallet (id: {node_chain}) does not match the target chain for the transaction (id: {} – chain-{}).",
          self.chain_id, self.chain_id
        )));
      }
    }
    let nonce = match filled.nonce {
      Some(nonce) => nonce,
      None => hex_number(
        &self
          .request("eth_getTransactionCount", Some(json!([self.address, "pending"])))
          .map_err(in_write)?,
        "eth_getTransactionCount",
      )?,
    };

    let mut block: Option<Header> = None;
    let tx_type = match filled.tx_type {
      Some(t) => t,
      None if filled.max_fee_per_gas.is_some() || filled.max_priority_fee_per_gas.is_some() => TxType::Eip1559,
      None if filled.gas_price.is_some() => TxType::Legacy,
      None => {
        let known = *lock(&self.eip1559_network);
        let is_eip1559 = match known {
          Some(known) => known,
          None => {
            let header = self.latest_block_in_write(function_name)?;
            let has_base_fee = header.base_fee_per_gas.is_some();
            block = Some(header);
            *lock(&self.eip1559_network) = Some(has_base_fee);
            has_base_fee
          }
        };
        if is_eip1559 {
          TxType::Eip1559
        } else {
          TxType::Legacy
        }
      }
    };

    let (max_priority_fee_per_gas, fee) = match tx_type {
      TxType::Eip1559 => match (filled.max_fee_per_gas, filled.max_priority_fee_per_gas) {
        (Some(max_fee), Some(priority)) => (Some(priority), max_fee),
        (given_fee, given_priority) => {
          let header = match block.take() {
            Some(header) => header,
            None => self.latest_block_in_write(function_name)?,
          };
          let no_base_fee = || Error::other("Chain does not support EIP-1559 fees.");
          let priority = match given_priority {
            Some(priority) => priority,
            None => match self
              .request("eth_maxPriorityFeePerGas", None)
              .ok()
              .and_then(|v| hex_big(&v, "eth_maxPriorityFeePerGas").ok())
            {
              Some(priority) => priority,
              // A node without `eth_maxPriorityFeePerGas`: the gas price above the base fee, never below zero.
              None => {
                let gas_price = hex_big(&self.request("eth_gasPrice", None).map_err(in_write)?, "eth_gasPrice")?;
                let base = header.base_fee_per_gas.ok_or_else(no_base_fee)?;
                gas_price.checked_sub(&base).unwrap_or(U256::ZERO)
              }
            },
          };
          let base = header.base_fee_per_gas.ok_or_else(no_base_fee)?;
          let max_fee = match given_fee {
            Some(max_fee) => max_fee,
            None => times_1_2(&base)?.checked_add(&priority).ok_or_else(|| {
              Error::other("The fee cap (`maxFeePerGas`) cannot be higher than the maximum allowed value (2^256-1).")
            })?,
          };
          if given_priority.is_none() && given_fee.is_some_and(|fee| fee < priority) {
            return Err(Error::other(format!(
              "`maxFeePerGas` cannot be less than the `maxPriorityFeePerGas` ({priority} wei)."
            )));
          }
          (Some(priority), max_fee)
        }
      },
      TxType::Legacy => {
        if filled.max_fee_per_gas.is_some() || filled.max_priority_fee_per_gas.is_some() {
          return Err(Error::other("Chain does not support EIP-1559 fees."));
        }
        let gas_price = match filled.gas_price {
          Some(price) => price,
          None => times_1_2(&hex_big(
            &self.request("eth_gasPrice", None).map_err(in_write)?,
            "eth_gasPrice",
          )?)?,
        };
        (None, gas_price)
      }
    };

    let gas = match filled.gas {
      Some(gas) => gas,
      None => {
        let mut request = Map::new();
        let field = |key: &str| call.get(key).cloned().unwrap_or(Value::Null);
        request.insert("data".to_string(), field("data"));
        request.insert("from".to_string(), field("from"));
        match &max_priority_fee_per_gas {
          Some(priority) => {
            request.insert("maxFeePerGas".to_string(), json!(fee.to_hex_quantity()));
            request.insert("maxPriorityFeePerGas".to_string(), json!(priority.to_hex_quantity()));
          }
          None => {
            request.insert("gasPrice".to_string(), json!(fee.to_hex_quantity()));
          }
        }
        request.insert("nonce".to_string(), json!(quantity(nonce)));
        request.insert("to".to_string(), field("to"));
        hex_big(
          &self
            .request("eth_estimateGas", Some(json!([Value::Object(request)])))
            .map_err(in_write)?,
          "eth_estimateGas",
        )?
      }
    };
    if max_priority_fee_per_gas.is_some_and(|priority| priority > fee) {
      return Err(Error::other(
        "The provided tip (`maxPriorityFeePerGas`) cannot be higher than the fee cap (`maxFeePerGas`).",
      ));
    }
    Ok(Transaction {
      chain_id: self.chain_id,
      nonce,
      max_priority_fee_per_gas,
      fee,
      gas,
      to: eth::address_bytes(&self.bridge)?,
      data: data.to_vec(),
    })
  }

  /// The latest block, asked for while preparing a write.
  fn latest_block_in_write(&self, function_name: &str) -> Result<Header> {
    // Asked here as well so that error data of the node is read as a revert, as everywhere in a write.
    match self.request("eth_getBlockByNumber", Some(json!(["latest", false]))) {
      Err(f) => Err(contract_error(function_name, f)),
      Ok(block) => {
        if !truthy(&block) {
          return Err(Error::other("Block could not be found."));
        }
        let base_fee_per_gas = match block.get("baseFeePerGas") {
          Some(v) if truthy(v) => Some(hex_big(v, "block baseFeePerGas")?),
          _ => None,
        };
        Ok(Header {
          number: None,
          timestamp: None,
          base_fee_per_gas,
        })
      }
    }
  }

  /// Waits for the receipt of a sent transaction: asks at once, then every `POLLING_INTERVAL_MS`, until
  /// `timeout_ms` have passed (0: no limit).
  ///
  /// Simpler than viem's `waitForTransactionReceipt`, which asks for the receipt again only when the
  /// block number changed and looks for a replacement transaction (same sender and nonce, other hash)
  /// when the transaction is gone. Here a replaced transaction ends in the timeout. A failed poll is
  /// tried again at the next interval.
  fn wait_for_receipt(&self, hash: &str) -> Result<Value> {
    let started = Instant::now();
    loop {
      if let Ok(receipt) = self.request("eth_getTransactionReceipt", Some(json!([hash]))) {
        if truthy(&receipt) {
          return Ok(receipt);
        }
      }
      let elapsed = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
      if self.timeout_ms > 0 && elapsed >= self.timeout_ms {
        return Err(Error::other(format!(
          "Timed out while waiting for transaction with hash \"{hash}\" to be confirmed."
        )));
      }
      let left = if self.timeout_ms > 0 {
        self.timeout_ms.saturating_sub(elapsed)
      } else {
        POLLING_INTERVAL_MS
      };
      rt::sleep_ms(left.clamp(1, POLLING_INTERVAL_MS));
    }
  }

  /// The one log of `event_name` in the logs of a receipt (viem `parseEventLogs`), or the refusal.
  fn one_event(function_name: &str, event_name: &str, logs: &[Value]) -> Result<Vec<AbiValue>> {
    let event = abi::event(event_name)?;
    let mut found = Vec::new();
    for log in logs {
      if let Some(args) = Self::event_args(event, log)? {
        found.push(args);
      }
    }
    let mut found = found.into_iter();
    match (found.next(), found.next()) {
      (Some(args), None) => Ok(args),
      _ => Err(Error::fail_closed(format!(
        "{function_name}: expected exactly one {event_name} event"
      ))),
    }
  }

  fn hash_of_send(&self, function_name: &str, args: &[AbiValue]) -> Result<String> {
    Ok(self.send(function_name, args)?.0)
  }
}

impl Evm for EvmClient {
  fn address(&self) -> String {
    self.address.clone()
  }
  fn bridge(&self) -> String {
    self.bridge.clone()
  }
  fn chain_id(&self) -> u64 {
    self.chain_id
  }

  fn init(&self) -> Result<BridgeStatic> {
    let chain_id = hex_number(
      &self.request("eth_chainId", None).map_err(Failure::plain)?,
      "eth_chainId",
    )?;
    if chain_id != self.chain_id {
      return Err(Error::fail_closed(format!(
        "EVM node reports chain id {chain_id}, configured is {}",
        self.chain_id
      )));
    }
    let domain = self.read("eip712Domain", &[], None)?;
    let name = as_text(domain.get(1), "eip712Domain")?;
    let version = as_text(domain.get(2), "eip712Domain")?;
    let domain_chain = as_uint(domain.get(3), "eip712Domain")?;
    let verifying = as_address(domain.get(4), "eip712Domain")?;
    if name != "XmrBridge"
      || version != "1"
      || domain_chain != U256::from_u64(self.chain_id)
      || !verifying.eq_ignore_ascii_case(&self.bridge)
    {
      return Err(Error::fail_closed(
        "the contract at the bridge address does not report the XmrBridge EIP-712 domain",
      ));
    }
    let oxmr = as_address(self.read("oxmr", &[], None)?.first(), "oxmr")?;
    *lock(&self.oxmr) = oxmr.clone();
    Ok(BridgeStatic {
      admin_delay: as_number(self.read("adminDelay", &[], None)?.first(), "adminDelay")?,
      recovery_delay: as_number(self.read("recoveryDelay", &[], None)?.first(), "recoveryDelay")?,
      monero_network: as_number(self.read("moneroNetwork", &[], None)?.first(), "moneroNetwork")?,
      vault_spend_pub: as_bytes32(self.read("vaultSpendPub", &[], None)?.first(), "vaultSpendPub")?,
      vault_view_priv: as_bytes32(self.read("vaultViewPriv", &[], None)?.first(), "vaultViewPriv")?,
      oxmr,
    })
  }

  fn state(&self) -> Result<ChainState> {
    let oxmr = lock(&self.oxmr).clone();
    if oxmr == eth::ZERO_ADDRESS {
      return Err(Error::fail_closed("EVM client not initialised"));
    }
    let header = self.latest_block()?;
    let at = header
      .number
      .ok_or_else(|| Error::fail_closed("the latest block has no number"))?;
    let block_time = header
      .timestamp
      .ok_or_else(|| Error::fail_closed("the latest block has no timestamp"))?;
    // Every read at the block of the header, so that the snapshot is of one block.
    static READS: [&str; 14] = [
      "epoch",
      "getSigners",
      "threshold",
      "paused",
      "nextRouteIndex",
      "adminNonce",
      "limits",
      "pendingWithdrawalTotal",
      "queuedTotal",
      "totalSupply",
      "pauseCount",
      "lastUnpausedAt",
      "nextAdminActionId",
      "pendingRecoveryId",
    ];
    let jobs: Vec<Box<dyn FnOnce() -> Result<Vec<AbiValue>> + Send + '_>> = READS
      .iter()
      .map(|name| {
        let to: &str = if *name == "totalSupply" { &oxmr } else { &self.bridge };
        Box::new(move || self.read_contract(to, name, &[], Some(at)))
          as Box<dyn FnOnce() -> Result<Vec<AbiValue>> + Send + '_>
      })
      .collect();
    let mut results = rt::parallel(jobs).into_iter();
    let mut next = || {
      results
        .next()
        .unwrap_or_else(|| Err(Error::other("a read of the chain state is missing")))
    };
    let epoch = next()?;
    let signers = next()?;
    let threshold = next()?;
    let paused = next()?;
    let next_route_index = next()?;
    let admin_nonce = next()?;
    let limits = next()?;
    let pending_withdrawals = next()?;
    let queued = next()?;
    let total_supply = next()?;
    let pause_count = next()?;
    let last_unpaused_at = next()?;
    let next_admin_action_id = next()?;
    let pending_recovery_id = next()?;
    Ok(ChainState {
      block: at,
      block_time: as_number(Some(&AbiValue::Uint(block_time)), "block timestamp")?,
      epoch: as_u64(epoch.first(), "epoch")?,
      signers: as_addresses(signers.first(), "getSigners")?,
      threshold: as_number(threshold.first(), "threshold")?,
      paused: as_bool(paused.first(), "paused")?,
      next_route_index: as_number(next_route_index.first(), "nextRouteIndex")?,
      admin_nonce: as_uint(admin_nonce.first(), "adminNonce")?,
      limits: Limits {
        supply_cap: as_uint(limits.first(), "limits")?,
        mint_window_cap: as_uint(limits.get(1), "limits")?,
        mint_window: as_u64(limits.get(2), "limits")?,
        instant_mint_max: as_uint(limits.get(3), "limits")?,
        large_mint_delay: as_u64(limits.get(4), "limits")?,
        min_deposit: as_uint(limits.get(5), "limits")?,
        min_withdrawal: as_uint(limits.get(6), "limits")?,
      },
      total_supply: as_uint(total_supply.first(), "totalSupply")?,
      pending_withdrawals: as_uint(pending_withdrawals.first(), "pendingWithdrawalTotal")?,
      queued: as_uint(queued.first(), "queuedTotal")?,
      pause_count: as_u64(pause_count.first(), "pauseCount")?,
      last_unpaused_at: as_number(last_unpaused_at.first(), "lastUnpausedAt")?,
      next_admin_action_id: as_uint(next_admin_action_id.first(), "nextAdminActionId")?,
      pending_recovery_id: as_uint(pending_recovery_id.first(), "pendingRecoveryId")?,
      fetched_at: (self.clock)(),
    })
  }

  fn route_recipient(&self, index: i64, at_block: Option<u64>) -> Result<Option<String>> {
    let recipient = as_address(self.read("routes", &[index_arg(index)?], at_block)?.first(), "routes")?;
    Ok(if recipient == eth::ZERO_ADDRESS {
      None
    } else {
      Some(recipient)
    })
  }

  fn deposit_state(&self, out_pub_key: &str) -> Result<DepositChainState> {
    match as_uint(
      self.read("depositState", &[bytes32_arg(out_pub_key)], None)?.first(),
      "depositState",
    )?
    .to_u64()
    {
      Some(0) => Ok(DepositChainState::None),
      Some(1) => Ok(DepositChainState::Queued),
      Some(2) => Ok(DepositChainState::Minted),
      _ => Err(Error::fail_closed("unknown deposit state")),
    }
  }

  fn mint_attempt(&self, out_pub_key: &str) -> Result<i64> {
    as_number(
      self.read("mintAttempt", &[bytes32_arg(out_pub_key)], None)?.first(),
      "mintAttempt",
    )
  }

  fn queued_mint_epoch(&self, out_pub_key: &str) -> Result<u64> {
    as_u64(
      self.read("queuedMints", &[bytes32_arg(out_pub_key)], None)?.get(4),
      "queuedMints",
    )
  }

  fn admin_action(&self, id: &U256) -> Result<AdminAction> {
    let result = self.read("adminAction", &[AbiValue::Uint(*id)], None)?;
    let a = match result.first() {
      Some(AbiValue::Tuple(fields)) => fields,
      _ => return Err(unexpected("adminAction")),
    };
    let kind = as_uint(a.first(), "adminAction")?
      .to_u64()
      .and_then(|k| usize::try_from(k).ok())
      .and_then(|k| ADMIN_KINDS.get(k));
    let kind = kind.ok_or_else(|| Error::fail_closed("unknown admin action kind"))?;
    Ok(AdminAction {
      id: *id,
      kind: (*kind).to_string(),
      executable_at: as_number(a.get(1), "adminAction")?,
      epoch: as_u64(a.get(2), "adminAction")?,
      pause_count: as_u64(a.get(3), "adminAction")?,
      threshold: as_number(a.get(4), "adminAction")?,
      signers: as_addresses(a.get(5), "adminAction")?,
      spend_pub: as_bytes32(a.get(6), "adminAction")?,
      view_priv: as_bytes32(a.get(7), "adminAction")?,
    })
  }

  fn withdrawal(&self, id: &U256, at_block: Option<u64>) -> Result<ChainWithdrawal> {
    let w = self.read("withdrawals", &[AbiValue::Uint(*id)], at_block)?;
    let status = match as_uint(w.get(3), "withdrawals")?.to_u64() {
      Some(0) => WithdrawalStatus::None,
      Some(1) => WithdrawalStatus::Pending,
      Some(2) => WithdrawalStatus::Paid,
      Some(3) => WithdrawalStatus::Refunded,
      _ => return Err(Error::fail_closed("unknown withdrawal status")),
    };
    Ok(ChainWithdrawal {
      requester: as_address(w.first(), "withdrawals")?,
      amount: as_uint(w.get(1), "withdrawals")?,
      requested_at: as_u64(w.get(2), "withdrawals")?,
      request_hash: as_bytes32(
        self
          .read("withdrawalRequestHash", &[AbiValue::Uint(*id)], at_block)?
          .first(),
        "withdrawalRequestHash",
      )?,
      status,
      xmr_txid: as_bytes32(w.get(4), "withdrawals")?,
      xmr_address: as_text(w.get(5), "withdrawals")?,
    })
  }

  fn withdrawal_requests(&self, from_block: u64, to_block: u64) -> Result<Vec<WithdrawalRequestedEvent>> {
    self
      .logs("WithdrawalRequested", from_block, to_block)?
      .into_iter()
      .map(|(a, block_number)| {
        Ok(WithdrawalRequestedEvent {
          id: as_uint(a.first(), "WithdrawalRequested")?,
          requester: as_address(a.get(1), "WithdrawalRequested")?,
          amount: as_uint(a.get(2), "WithdrawalRequested")?,
          xmr_address: as_text(a.get(3), "WithdrawalRequested")?,
          block_number,
        })
      })
      .collect()
  }

  fn mint_queued_events(&self, from_block: u64, to_block: u64) -> Result<Vec<MintQueuedEvent>> {
    self
      .logs("MintQueued", from_block, to_block)?
      .into_iter()
      .map(|(a, block_number)| {
        Ok(MintQueuedEvent {
          out_pub_key: as_bytes32(a.first(), "MintQueued")?,
          route_index: as_number(a.get(1), "MintQueued")?,
          amount: as_uint(a.get(2), "MintQueued")?,
          txid: as_bytes32(a.get(3), "MintQueued")?,
          executable_at: as_u64(a.get(4), "MintQueued")?,
          block_number,
        })
      })
      .collect()
  }

  fn digest(&self, m: &BridgeMessage) -> String {
    eip712::digest_of(&self.domain, m)
  }
  fn sign(&self, m: &BridgeMessage) -> Result<String> {
    eip712::sign_message(&self.signer_key, &self.domain, m)
  }
  fn recover(&self, m: &BridgeMessage, signature: &str) -> Result<String> {
    eip712::recover_signer(&self.domain, m, signature)
  }

  fn mint(&self, out_pub_key: &str, txid: &str, route_index: i64, amount: &U256, sigs: &[String]) -> Result<String> {
    self.hash_of_send(
      "mint",
      &[
        bytes32_arg(out_pub_key),
        bytes32_arg(txid),
        index_arg(route_index)?,
        AbiValue::Uint(*amount),
        sigs_arg(sigs)?,
      ],
    )
  }
  fn execute_queued_mint(&self, out_pub_key: &str) -> Result<String> {
    self.hash_of_send("executeQueuedMint", &[bytes32_arg(out_pub_key)])
  }
  fn mark_withdrawals_paid(&self, ids: &[U256], xmr_txid: &str, sigs: &[String]) -> Result<String> {
    let ids = AbiValue::Array(ids.iter().map(|id| AbiValue::Uint(*id)).collect());
    self.hash_of_send("markWithdrawalsPaid", &[ids, bytes32_arg(xmr_txid), sigs_arg(sigs)?])
  }
  fn refund_withdrawal(&self, id: &U256, sigs: &[String]) -> Result<String> {
    self.hash_of_send("refundWithdrawal", &[AbiValue::Uint(*id), sigs_arg(sigs)?])
  }
  fn cancel_queued_mint(&self, out_pub_key: &str) -> Result<String> {
    self.hash_of_send("cancelQueuedMint", &[bytes32_arg(out_pub_key)])
  }
  fn pause(&self) -> Result<String> {
    self.hash_of_send("pause", &[])
  }
  fn propose_unpause(&self, deadline: u64, sigs: &[String]) -> Result<Proposed> {
    let (tx_hash, logs) = self.send("proposeUnpause", &[u64_arg(deadline), sigs_arg(sigs)?])?;
    let args = Self::one_event("proposeUnpause", "UnpauseProposed", &logs)?;
    Ok(Proposed {
      tx_hash,
      id: as_uint(args.first(), "UnpauseProposed")?,
    })
  }
  fn propose_admin(&self, function: &str, args: &[AbiValue]) -> Result<Proposed> {
    let event_name = match function {
      "proposeSetVaultKeys" => "SetVaultKeysProposed",
      "proposeRotateSigners" => "RotateSignersProposed",
      "proposeRecoveryRotation" => "RecoveryRotationProposed",
      "proposeUnpause" => "UnpauseProposed",
      _ => {
        return Err(Error::fail_closed(format!(
          "{function} is not an admin proposal of the bridge"
        )))
      }
    };
    let (tx_hash, logs) = self.send(function, args)?;
    let event_args = Self::one_event(function, event_name, &logs)?;
    Ok(Proposed {
      tx_hash,
      id: as_uint(event_args.first(), event_name)?,
    })
  }
  fn execute_admin(&self, id: &U256) -> Result<String> {
    self.hash_of_send("executeAdmin", &[AbiValue::Uint(*id)])
  }
  fn cancel_admin(&self, id: &U256) -> Result<String> {
    self.hash_of_send("cancelAdmin", &[AbiValue::Uint(*id)])
  }
  fn cancel_recovery(&self, id: &U256, deadline: u64, sigs: &[String]) -> Result<String> {
    self.hash_of_send(
      "cancelRecovery",
      &[AbiValue::Uint(*id), u64_arg(deadline), sigs_arg(sigs)?],
    )
  }
  fn drop_stale_queued_mint(&self, out_pub_key: &str) -> Result<String> {
    self.hash_of_send("dropStaleQueuedMint", &[bytes32_arg(out_pub_key)])
  }
  fn register_route(&self, recipient: &str) -> Result<RouteRegistered> {
    let (tx_hash, logs) = self.send("registerRoute", &[AbiValue::Address(recipient.to_string())])?;
    let args = Self::one_event("registerRoute", "RouteRegistered", &logs)?;
    Ok(RouteRegistered {
      tx_hash,
      index: as_number(args.first(), "RouteRegistered")?,
    })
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
mod tests {
  use super::*;
  use crate::evm::abi::tests::{fixture as abi_fixture, to_abi};
  use crate::http::HttpResponse;
  use crate::util::parse_json;

  // PUBLIC TEST KEY: the well-known Anvil development key 0. Never use it outside tests.
  const KEY0: &str = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
  const BRIDGE: &str = "0x13c03FfD55853d8B68EF5dB130FA457F35950a4b";

  /// Sessions of the TypeScript `ViemEvm` (viem 2.58.8) against a scripted node, recorded by a throwaway
  /// vitest file that put a fake `fetch` under it: for every step the call, its outcome, and every
  /// JSON-RPC request viem sent with the reply it got.
  fn recorded() -> Value {
    parse_json(include_str!("../tests/vectors/viem_client.json")).unwrap()
  }

  /// A fake node that answers each request with the reply the TypeScript client got for the same
  /// request (same method, same parameters). A request the TypeScript client did not send is a failure.
  struct Replay {
    exchanges: Mutex<Vec<(Value, bool)>>,
    problems: Mutex<Vec<String>>,
  }

  impl Replay {
    fn new() -> Arc<Replay> {
      Arc::new(Replay {
        exchanges: Mutex::new(Vec::new()),
        problems: Mutex::new(Vec::new()),
      })
    }
    fn load(&self, exchanges: &Value) {
      *self.exchanges.lock().unwrap() = exchanges
        .as_array()
        .unwrap()
        .iter()
        .map(|e| (e.clone(), false))
        .collect();
    }
    /// The requests of the TypeScript client that were not asked for.
    fn unused(&self) -> Vec<Value> {
      self
        .exchanges
        .lock()
        .unwrap()
        .iter()
        .filter(|(_, used)| !used)
        .map(|(e, _)| e.clone())
        .collect()
    }
    fn problems(&self) -> Vec<String> {
      self.problems.lock().unwrap().clone()
    }
  }

  impl Http for Replay {
    fn send(&self, request: &HttpRequest) -> std::result::Result<HttpResponse, String> {
      let problem = |text: String| self.problems.lock().unwrap().push(text);
      if request.method != "POST" || request.url != "http://node.invalid:8545/" || request.timeout_ms == 0 {
        problem(format!("request to {} {}", request.method, request.url));
      }
      if !request
        .headers
        .iter()
        .any(|(name, value)| name.eq_ignore_ascii_case("content-type") && value == "application/json")
      {
        problem("no content type".to_string());
      }
      let body = parse_json(request.body.as_deref().unwrap()).unwrap();
      if body["jsonrpc"] != "2.0" || !body["id"].is_u64() {
        problem(format!("not a JSON-RPC 2.0 request: {body}"));
      }
      let keys: Vec<&String> = body.as_object().unwrap().keys().collect();
      if keys != ["jsonrpc", "id", "method"] && keys != ["jsonrpc", "id", "method", "params"] {
        problem(format!("unexpected fields: {keys:?}"));
      }
      let method = body["method"].as_str().unwrap();
      let params = body.get("params").cloned().unwrap_or(Value::Null);
      let mut exchanges = self.exchanges.lock().unwrap();
      let same = |e: &Value| e["method"] == method && e["params"] == params;
      let reply = match exchanges.iter_mut().find(|(e, used)| !used && same(e)) {
        Some((e, used)) => {
          *used = true;
          e["reply"].clone()
        }
        // The receipt is polled by time here and by block number in viem: the same answer again.
        None => match exchanges
          .iter()
          .rev()
          .find(|(e, _)| method == "eth_getTransactionReceipt" && same(e))
        {
          Some((e, _)) => e["reply"].clone(),
          None => {
            problem(format!(
              "a request the TypeScript client did not send: {method} {params}"
            ));
            return Err("no such request in the recording".to_string());
          }
        },
      };
      if let Some(http) = reply.get("http") {
        return Ok(HttpResponse {
          status: u16::try_from(http["status"].as_u64().unwrap()).unwrap(),
          body: http["body"].as_str().unwrap().to_string(),
        });
      }
      let mut answer = json!({ "jsonrpc": "2.0", "id": body["id"] });
      for (key, value) in reply.as_object().unwrap() {
        answer[key] = value.clone();
      }
      Ok(HttpResponse {
        status: 200,
        body: to_json(&answer),
      })
    }
  }

  fn client(http: Arc<dyn Http>, timeout_ms: u64) -> EvmClient {
    EvmClient::new(EvmClientOptions {
      rpc_url: "http://node.invalid:8545".to_string(),
      chain_id: 31337,
      bridge: BRIDGE.to_string(),
      signer_key: KEY0.to_string(),
      timeout_ms,
      clock: Arc::new(|| 1_700_000_123_456),
      http,
    })
    .unwrap()
  }

  fn text(v: &Value) -> String {
    v.as_str().unwrap().to_string()
  }
  fn big(v: &Value) -> U256 {
    U256::from_dec_str(v.as_str().unwrap()).unwrap()
  }
  fn num64(v: &Value) -> u64 {
    v.as_str().unwrap().parse().unwrap()
  }
  fn sigs(v: &Value) -> Vec<String> {
    v.as_array().unwrap().iter().map(text).collect()
  }
  fn dec(v: &U256) -> Value {
    json!(v.to_string())
  }

  /// Runs one step of a recording on the Rust client; the result in the JSON form of the recording
  /// (the TypeScript return value with every bigint as a decimal string).
  fn run_step(evm: &EvmClient, call: &str, a: &Value) -> Result<Value> {
    let at_block = |v: &Value| if v.is_null() { None } else { Some(num64(v)) };
    Ok(match call {
      "init" => {
        let s = evm.init()?;
        json!({ "adminDelay": s.admin_delay, "recoveryDelay": s.recovery_delay, "moneroNetwork": s.monero_network, "vaultSpendPub": s.vault_spend_pub, "vaultViewPriv": s.vault_view_priv, "oxmr": s.oxmr })
      }
      "state" => {
        let s = evm.state()?;
        json!({
          "block": s.block.to_string(), "blockTime": s.block_time, "epoch": s.epoch.to_string(), "signers": s.signers, "threshold": s.threshold, "paused": s.paused,
          "nextRouteIndex": s.next_route_index, "adminNonce": dec(&s.admin_nonce),
          "limits": {
            "supplyCap": dec(&s.limits.supply_cap), "mintWindowCap": dec(&s.limits.mint_window_cap), "mintWindow": s.limits.mint_window.to_string(),
            "instantMintMax": dec(&s.limits.instant_mint_max), "largeMintDelay": s.limits.large_mint_delay.to_string(), "minDeposit": dec(&s.limits.min_deposit),
            "minWithdrawal": dec(&s.limits.min_withdrawal),
          },
          "totalSupply": dec(&s.total_supply), "pendingWithdrawals": dec(&s.pending_withdrawals), "queued": dec(&s.queued), "pauseCount": s.pause_count.to_string(),
          "lastUnpausedAt": s.last_unpaused_at, "nextAdminActionId": dec(&s.next_admin_action_id), "pendingRecoveryId": dec(&s.pending_recovery_id), "fetchedAt": s.fetched_at,
        })
      }
      "routeRecipient" => json!(evm.route_recipient(a[0].as_i64().unwrap(), at_block(&a[1]))?),
      "depositState" => json!(evm.deposit_state(a[0].as_str().unwrap())?.as_str()),
      "mintAttempt" => json!(evm.mint_attempt(a[0].as_str().unwrap())?),
      "queuedMintEpoch" => json!(evm.queued_mint_epoch(a[0].as_str().unwrap())?.to_string()),
      "adminAction" => {
        let x = evm.admin_action(&big(&a[0]))?;
        json!({
          "id": dec(&x.id), "kind": x.kind, "executableAt": x.executable_at, "epoch": x.epoch.to_string(), "pauseCount": x.pause_count.to_string(), "threshold": x.threshold,
          "signers": x.signers, "spendPub": x.spend_pub, "viewPriv": x.view_priv,
        })
      }
      "withdrawal" => {
        let w = evm.withdrawal(&big(&a[0]), at_block(&a[1]))?;
        json!({
          "requester": w.requester, "amount": dec(&w.amount), "requestedAt": w.requested_at.to_string(), "requestHash": w.request_hash, "status": w.status.as_str(),
          "xmrTxid": w.xmr_txid, "xmrAddress": w.xmr_address,
        })
      }
      "withdrawalRequests" => Value::Array(
        evm
          .withdrawal_requests(num64(&a[0]), num64(&a[1]))?
          .iter()
          .map(|e| json!({ "id": dec(&e.id), "requester": e.requester, "amount": dec(&e.amount), "xmrAddress": e.xmr_address, "blockNumber": e.block_number.to_string() }))
          .collect(),
      ),
      "mintQueuedEvents" => Value::Array(
        evm
          .mint_queued_events(num64(&a[0]), num64(&a[1]))?
          .iter()
          .map(|e| {
            json!({
              "outPubKey": e.out_pub_key, "routeIndex": e.route_index, "amount": dec(&e.amount), "txid": e.txid, "executableAt": e.executable_at.to_string(),
              "blockNumber": e.block_number.to_string(),
            })
          })
          .collect(),
      ),
      "mint" => json!(evm.mint(a[0].as_str().unwrap(), a[1].as_str().unwrap(), a[2].as_i64().unwrap(), &big(&a[3]), &sigs(&a[4]))?),
      "executeQueuedMint" => json!(evm.execute_queued_mint(a[0].as_str().unwrap())?),
      "markWithdrawalsPaid" => {
        let ids: Vec<U256> = a[0].as_array().unwrap().iter().map(big).collect();
        json!(evm.mark_withdrawals_paid(&ids, a[1].as_str().unwrap(), &sigs(&a[2]))?)
      }
      "refundWithdrawal" => json!(evm.refund_withdrawal(&big(&a[0]), &sigs(&a[1]))?),
      "cancelQueuedMint" => json!(evm.cancel_queued_mint(a[0].as_str().unwrap())?),
      "pause" => json!(evm.pause()?),
      "proposeUnpause" => {
        let p = evm.propose_unpause(num64(&a[0]), &sigs(&a[1]))?;
        json!({ "txHash": p.tx_hash, "id": dec(&p.id) })
      }
      "proposeAdmin" => {
        let function = a[0].as_str().unwrap();
        let types = abi::function(function).map(|f| abi::parse_types(f.inputs).unwrap()).unwrap_or_default();
        let args: Vec<AbiValue> = types.iter().zip(a[1].as_array().unwrap()).map(|(ty, v)| to_abi(ty, v)).collect();
        let p = evm.propose_admin(function, &args)?;
        json!({ "txHash": p.tx_hash, "id": dec(&p.id) })
      }
      "executeAdmin" => json!(evm.execute_admin(&big(&a[0]))?),
      "cancelAdmin" => json!(evm.cancel_admin(&big(&a[0]))?),
      "cancelRecovery" => json!(evm.cancel_recovery(&big(&a[0]), num64(&a[1]), &sigs(&a[2]))?),
      "dropStaleQueuedMint" => json!(evm.drop_stale_queued_mint(a[0].as_str().unwrap())?),
      "registerRoute" => {
        let r = evm.register_route(a[0].as_str().unwrap())?;
        json!({ "txHash": r.tx_hash, "index": r.index })
      }
      other => panic!("unknown step {other}"),
    })
  }

  /// What viem asks the node and this client does not (see `wait_for_receipt` and `prepare`).
  fn only_viem_asks(exchange: &Value) -> bool {
    match exchange["method"].as_str().unwrap() {
      // viem polls the block number and looks the transaction up while it waits for the receipt.
      "eth_blockNumber" | "eth_getTransactionByHash" | "eth_getTransactionReceipt" => true,
      // viem asks for the latest block and the priority fee at the same time as for the nonce, so also
      // when the nonce fails or the chain turns out to have no base fee; and it reads the block in
      // which it looks for a replacement transaction.
      "eth_getBlockByNumber" | "eth_maxPriorityFeePerGas" => true,
      _ => false,
    }
  }

  /// Replays the recorded scenarios whose name passes `wanted`. Returns how many steps ran.
  fn replay(wanted: impl Fn(&str) -> bool) -> usize {
    let recorded = recorded();
    assert_eq!(recorded["key"], KEY0);
    assert_eq!(recorded["bridge"], BRIDGE);
    let mut steps = 0;
    for scenario in recorded["scenarios"].as_array().unwrap() {
      let name = scenario["name"].as_str().unwrap();
      if !wanted(name) {
        continue;
      }
      let node = Replay::new();
      let evm = client(node.clone(), scenario["timeoutMs"].as_u64().unwrap());
      for step in scenario["steps"].as_array().unwrap() {
        let call = step["call"].as_str().unwrap();
        let what = format!("{name} / {call} {}", step["args"]);
        node.load(&step["exchanges"]);
        let outcome = run_step(&evm, call, &step["args"]);
        assert_eq!(node.problems(), Vec::<String>::new(), "{what}");
        let left: Vec<Value> = node.unused().into_iter().filter(|e| !only_viem_asks(e)).collect();
        assert_eq!(
          left,
          Vec::<Value>::new(),
          "{what}: requests of the TypeScript client that were not made"
        );
        let expected = &step["outcome"];
        match (&outcome, expected.get("ok"), expected["err"]["name"].as_str()) {
          (Ok(value), Some(ok), _) => assert_eq!(value, ok, "{what}"),
          (Err(e @ Error::FailClosed { .. }), None, Some("FailClosed"))
          | (Err(e @ Error::EvmRevert { .. }), None, Some("EvmRevert")) => {
            assert_eq!(e.to_string(), expected["err"]["message"].as_str().unwrap(), "{what}")
          }
          (Err(Error::Other(message)), None, Some("WaitForTransactionReceiptTimeoutError")) => {
            assert_eq!(message, expected["err"]["message"].as_str().unwrap(), "{what}")
          }
          // An error of viem itself: here a plain error, with a text of its own.
          (Err(Error::Other(_)), None, Some(other)) if other != "FailClosed" && other != "EvmRevert" => {}
          other => panic!("{what}: got {:?}, the TypeScript client gave {expected}", other.0),
        }
        steps += 1;
      }
    }
    steps
  }

  #[test]
  fn reads_give_what_the_typescript_client_gives() {
    assert_eq!(replay(|name| name == "reads"), 16);
  }

  #[test]
  fn init_and_state_refuse_as_the_typescript_client() {
    // State before init, a wrong chain id, a contract that does not report the XmrBridge domain, no contract.
    let names = [
      "state before init",
      "wrong chain id",
      "not the XmrBridge domain",
      "domain of another contract",
      "no contract at the address",
    ];
    assert_eq!(replay(|name| names.contains(&name)), 5);
  }

  #[test]
  fn a_log_without_a_final_block_is_refused() {
    assert_eq!(
      replay(|name| name == "log without a block number" || name == "removed log"),
      2
    );
  }

  #[test]
  fn writes_send_the_transactions_the_typescript_client_sends() {
    // Nonce, fees, gas and the signed bytes are the same: the recording answers only the raw
    // transaction viem made.
    let slow = ["write: receipt after one poll", "write: no receipt in time"];
    assert_eq!(
      replay(|name| (name.starts_with("write: ") && !slow.contains(&name)) || name == "other writes"),
      24
    );
  }

  #[test]
  fn the_receipt_is_polled_until_the_timeout() {
    // One poll without a receipt (waits one polling interval), and no receipt within 1.5 s.
    assert_eq!(
      replay(|name| name == "write: receipt after one poll" || name == "write: no receipt in time"),
      2
    );
  }

  #[test]
  fn reverts_are_named_as_by_the_typescript_client() {
    let prefixes = ["simulation: ", "estimate gas: ", "nonce: ", "send: "];
    assert_eq!(replay(|name| prefixes.iter().any(|p| name.starts_with(p))), 29);
  }

  #[test]
  fn proposals_and_routes_read_their_event() {
    assert_eq!(replay(|name| name.starts_with("propos")), 12);
  }

  #[test]
  fn every_recorded_scenario_is_replayed() {
    let recorded = recorded();
    let steps: usize = recorded["scenarios"]
      .as_array()
      .unwrap()
      .iter()
      .map(|s| s["steps"].as_array().unwrap().len())
      .sum();
    assert_eq!(steps, 16 + 5 + 2 + 24 + 2 + 29 + 12);
  }

  #[test]
  fn transactions_are_signed_as_by_viem() {
    let fixture = abi_fixture();
    let transactions = fixture["transactions"].as_array().unwrap();
    assert_eq!(transactions.len(), 6);
    for case in transactions {
      let t = &case["tx"];
      let legacy = t["type"] == "legacy";
      let tx = Transaction {
        chain_id: t["chainId"].as_u64().unwrap(),
        nonce: t["nonce"].as_u64().unwrap(),
        max_priority_fee_per_gas: if legacy {
          None
        } else {
          Some(big(&t["maxPriorityFeePerGas"]))
        },
        fee: big(if legacy { &t["gasPrice"] } else { &t["maxFeePerGas"] }),
        gas: big(&t["gas"]),
        to: eth::address_bytes(t["to"].as_str().unwrap()).unwrap(),
        data: hex::decode(t["data"].as_str().unwrap().strip_prefix("0x").unwrap()).unwrap(),
      };
      assert_eq!(
        eth::hex0x(&sign_transaction(KEY0, &tx).unwrap()),
        case["raw"].as_str().unwrap(),
        "{t}"
      );
    }
  }

  #[test]
  fn fees_are_multiplied_as_by_viem() {
    for (value, expected) in [
      (0u64, 0u64),
      (1, 1),
      (7, 8),
      (9, 10),
      (10, 12),
      (1_000_000_000, 1_200_000_000),
      (999_999_999, 1_199_999_998),
    ] {
      assert_eq!(
        times_1_2(&U256::from_u64(value)).unwrap(),
        U256::from_u64(expected),
        "{value}"
      );
    }
    // The result must fit 256 bits.
    assert!(times_1_2(&U256::MAX).is_err());
    let big = U256::from_dec_str("100000000000000000000000000000000000000000000000000000000000000000000007").unwrap();
    assert_eq!(
      times_1_2(&big).unwrap().to_string(),
      "120000000000000000000000000000000000000000000000000000000000000000000008"
    );
  }

  #[test]
  fn credentials_in_the_url_become_a_header() {
    assert_eq!(
      parse_url("http://node.invalid:8545"),
      ("http://node.invalid:8545/".to_string(), None)
    );
    assert_eq!(
      parse_url("https://rpc.invalid/v2/key?x=1"),
      ("https://rpc.invalid/v2/key?x=1".to_string(), None)
    );
    // btoa("user:pa ss") and btoa("Aladdin:open sesame").
    assert_eq!(
      parse_url("https://user:pa%20ss@rpc.invalid/path"),
      (
        "https://rpc.invalid/path".to_string(),
        Some("Basic dXNlcjpwYSBzcw==".to_string())
      )
    );
    assert_eq!(
      parse_url("https://Aladdin:open%20sesame@rpc.invalid"),
      (
        "https://rpc.invalid/".to_string(),
        Some("Basic QWxhZGRpbjpvcGVuIHNlc2FtZQ==".to_string())
      )
    );
    assert_eq!(
      parse_url("https://user@rpc.invalid/"),
      ("https://rpc.invalid/".to_string(), Some("Basic dXNlcjo=".to_string()))
    );
    assert_eq!(parse_url("not a url"), ("not a url".to_string(), None));
    assert_eq!(base64(b""), "");
    assert_eq!(base64(b"f"), "Zg==");
    assert_eq!(base64(b"fo"), "Zm8=");
    assert_eq!(base64(b"foobar"), "Zm9vYmFy");
  }

  /// A node scripted by a function of (method, params).
  struct Scripted<F: Fn(&str, &Value) -> Value + Send + Sync>(F, Mutex<Vec<String>>);
  impl<F: Fn(&str, &Value) -> Value + Send + Sync> Http for Scripted<F> {
    fn send(&self, request: &HttpRequest) -> std::result::Result<HttpResponse, String> {
      let body = parse_json(request.body.as_deref().unwrap()).unwrap();
      let method = body["method"].as_str().unwrap();
      self.1.lock().unwrap().push(format!(
        "{method} {}",
        request
          .headers
          .iter()
          .map(|(k, v)| format!("{k}={v}"))
          .collect::<Vec<_>>()
          .join(",")
      ));
      let mut answer = json!({ "jsonrpc": "2.0", "id": body["id"] });
      for (key, value) in (self.0)(method, body.get("params").unwrap_or(&Value::Null))
        .as_object()
        .unwrap()
      {
        answer[key] = value.clone();
      }
      Ok(HttpResponse {
        status: 200,
        body: to_json(&answer),
      })
    }
  }

  #[test]
  fn transport_failures_are_plain_errors_and_answers_are_read_strictly() {
    struct Down;
    impl Http for Down {
      fn send(&self, _: &HttpRequest) -> std::result::Result<HttpResponse, String> {
        Err("connection refused".to_string())
      }
    }
    let evm = client(Arc::new(Down), 1_000);
    assert_eq!(
      evm.init().unwrap_err(),
      Error::other("eth_chainId: HTTP request failed: connection refused")
    );
    assert_eq!(
      evm.pause().unwrap_err(),
      Error::other("eth_call: HTTP request failed: connection refused")
    );
    assert_eq!(evm.address(), "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266");
    assert_eq!(evm.bridge(), BRIDGE);
    assert_eq!(evm.chain_id(), 31337);

    struct Fixed(u16, &'static str);
    impl Http for Fixed {
      fn send(&self, _: &HttpRequest) -> std::result::Result<HttpResponse, String> {
        Ok(HttpResponse {
          status: self.0,
          body: self.1.to_string(),
        })
      }
    }
    let answer = |status: u16, body: &'static str| {
      client(Arc::new(Fixed(status, body)), 1_000)
        .init()
        .unwrap_err()
        .to_string()
    };
    assert_eq!(answer(200, "<html>"), "eth_chainId: the answer is not JSON");
    assert_eq!(answer(502, "<html>"), "eth_chainId: HTTP request failed. Status: 502");
    assert_eq!(
      answer(200, "[]"),
      "eth_chainId: Invalid JSON-RPC response: expected an object with a result or error."
    );
    assert_eq!(
      answer(200, r#"{"jsonrpc":"2.0","id":1}"#),
      "eth_chainId: Invalid JSON-RPC response: expected an object with a result or error."
    );
    assert_eq!(
      answer(200, r#"{"result":null}"#),
      "eth_chainId: expected a hex quantity"
    );
    assert_eq!(
      answer(200, r#"{"result":31337}"#),
      "eth_chainId: expected a hex quantity"
    );
    assert_eq!(
      answer(200, r#"{"result":"0xzz"}"#),
      "eth_chainId: expected a hex quantity"
    );
    assert_eq!(
      answer(200, r#"{"result":"0x20000000000000"}"#),
      "eth_chainId: number out of the safe integer range"
    );
    assert_eq!(
      answer(200, r#"{"error":{"code":-32005,"message":"rate limited"}}"#),
      "eth_chainId: rate limited"
    );
    assert_eq!(
      answer(429, r#"{"error":{"code":-32005,"message":"rate limited"}}"#),
      "eth_chainId: rate limited"
    );
    assert_eq!(answer(200, r#"{"error":"broken"}"#), "eth_chainId: RPC Request failed.");
    assert_eq!(
      answer(200, r#"{"result":"0x1"}"#),
      "EVM node reports chain id 1, configured is 31337"
    );
  }

  #[test]
  fn a_bridge_address_with_a_wrong_checksum_and_bad_arguments_are_refused_before_any_request() {
    let node = Arc::new(Scripted(
      |_: &str, _: &Value| json!({ "result": "0x7a69" }),
      Mutex::new(Vec::new()),
    ));
    let evm = EvmClient::new(EvmClientOptions {
      rpc_url: "http://user:secret@node.invalid:8545".to_string(),
      chain_id: 31337,
      bridge: "0x13C03FfD55853d8B68EF5dB130FA457F35950a4b".to_string(),
      signer_key: KEY0.to_string(),
      timeout_ms: 1_000,
      clock: Arc::new(|| 0),
      http: node.clone(),
    })
    .unwrap();
    assert_eq!(
      evm.pause().unwrap_err().to_string(),
      "Address \"0x13C03FfD55853d8B68EF5dB130FA457F35950a4b\" is invalid."
    );
    assert_eq!(
      evm.route_recipient(1, None).unwrap_err().to_string(),
      "Address \"0x13C03FfD55853d8B68EF5dB130FA457F35950a4b\" is invalid."
    );
    assert!(node.1.lock().unwrap().is_empty());
    // The credentials of the URL travel as a header.
    assert!(evm.init().is_err());
    assert_eq!(
      *node.1.lock().unwrap(),
      vec!["eth_chainId content-type=application/json,Authorization=Basic dXNlcjpzZWNyZXQ="]
    );

    let evm = client(node.clone(), 1_000);
    let b32 = format!("0x{}", "01".repeat(32));
    node.1.lock().unwrap().clear();
    assert!(evm.route_recipient(-1, None).is_err());
    assert!(evm.route_recipient(1 << 32, None).is_err());
    assert!(evm.mint(&b32, "0x1234", 1, &U256::ONE, &[]).is_err());
    assert!(evm.mint(&b32, &b32, 1, &U256::ONE, &["55".to_string()]).is_err());
    assert!(evm.register_route("0x1234").is_err());
    assert!(evm.propose_admin("proposeUnpause", &[]).is_err());
    assert!(node.1.lock().unwrap().is_empty());
    assert!(EvmClient::new(EvmClientOptions {
      rpc_url: String::new(),
      chain_id: 1,
      bridge: BRIDGE.to_string(),
      signer_key: "0x00".to_string(),
      timeout_ms: 1,
      clock: Arc::new(|| 0),
      http: node,
    })
    .is_err());
  }

  #[test]
  fn values_a_javascript_number_cannot_hold_are_refused() {
    // adminDelay as 2^53: the TypeScript client would go on with an inexact number.
    let word = |n: u128| format!("0x{n:064x}");
    let domain = hex::encode(
      abi::encode(
        &abi::parse_types("bytes1,string,string,uint256,address,bytes32,uint256[]").unwrap(),
        &[
          AbiValue::Bytes(vec![0x0f]),
          AbiValue::String("XmrBridge".to_string()),
          AbiValue::String("1".to_string()),
          AbiValue::Uint(U256::from_u64(31337)),
          AbiValue::Address(BRIDGE.to_string()),
          AbiValue::Bytes32(format!("0x{}", "00".repeat(32))),
          AbiValue::Array(vec![]),
        ],
      )
      .unwrap(),
    );
    let node = Arc::new(Scripted(
      move |method: &str, params: &Value| match method {
        "eth_chainId" => json!({ "result": "0x7a69" }),
        _ => match params[0]["data"].as_str().unwrap() {
          "0x84b0196e" => json!({ "result": format!("0x{domain}") }),
          _ => json!({ "result": word(1 << 53) }),
        },
      },
      Mutex::new(Vec::new()),
    ));
    let e = client(node, 1_000).init().unwrap_err();
    assert!(e.is_fail_closed());
    assert_eq!(e.to_string(), "adminDelay: number out of the safe integer range");
  }

  /// The check against a real node: `init`, `state`, `register_route`, `pause`, a reverting call. Run
  /// with `OXMR_EVM_E2E_RPC` (URL of an Anvil with a fresh bridge), `OXMR_EVM_E2E_BRIDGE` (its address)
  /// and optionally `OXMR_EVM_E2E_EXPECT` (path of a JSON file with what the TypeScript `ViemEvm` read
  /// from the same chain: `{"init": ..., "state": ...}` in the form of `run_step`). Prints what it saw.
  #[test]
  #[ignore = "needs a running Anvil with a deployed bridge"]
  fn end_to_end_against_anvil() {
    let rpc_url = std::env::var("OXMR_EVM_E2E_RPC").expect("OXMR_EVM_E2E_RPC");
    let bridge = std::env::var("OXMR_EVM_E2E_BRIDGE").expect("OXMR_EVM_E2E_BRIDGE");
    let expect = std::env::var("OXMR_EVM_E2E_EXPECT")
      .ok()
      .map(|path| parse_json(&std::fs::read_to_string(path).unwrap()).unwrap());
    let evm = EvmClient::new(EvmClientOptions {
      rpc_url,
      chain_id: 31337,
      bridge,
      signer_key: KEY0.to_string(),
      timeout_ms: 20_000,
      clock: crate::rt::system_clock(),
      http: crate::http::default_http(),
    })
    .unwrap();
    let strip = |mut v: Value| {
      v.as_object_mut().unwrap().remove("fetchedAt");
      v
    };
    let init = run_step(&evm, "init", &Value::Null).unwrap();
    println!("init {init}");
    let before = strip(run_step(&evm, "state", &Value::Null).unwrap());
    println!("state {before}");
    if let Some(expect) = &expect {
      assert_eq!(init, expect["init"]);
      assert_eq!(before, strip(expect["state"].clone()));
    }
    assert_eq!(before["paused"], false);
    // A reverting call: only a queued deposit can be executed.
    let unknown = format!("0x{}", "ee".repeat(32));
    let e = evm.execute_queued_mint(&unknown).unwrap_err();
    println!("executeQueuedMint -> {e}");
    assert_eq!(
      e,
      Error::EvmRevert {
        function_name: "executeQueuedMint".to_string(),
        error_name: "DepositNotQueued".to_string()
      }
    );
    // A route.
    let recipient = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";
    let next = before["nextRouteIndex"].as_i64().unwrap();
    let route = evm.register_route(recipient).unwrap();
    println!("registerRoute -> {route:?}");
    assert_eq!(route.index, next);
    assert_eq!(evm.route_recipient(next, None).unwrap().as_deref(), Some(recipient));
    assert_eq!(evm.route_recipient(next + 1, None).unwrap(), None);
    // Pause, and pause again.
    let hash = evm.pause().unwrap();
    println!("pause -> {hash}");
    let after = evm.state().unwrap();
    assert!(after.paused);
    assert_eq!(
      after.pause_count,
      before["pauseCount"].as_str().unwrap().parse::<u64>().unwrap() + 1
    );
    assert_eq!(after.next_route_index, next + 1);
    let e = evm.pause().unwrap_err();
    println!("pause again -> {e}");
    assert_eq!(
      e,
      Error::EvmRevert {
        function_name: "pause".to_string(),
        error_name: "AlreadyPaused".to_string()
      }
    );
    println!("state after {}", strip(run_step(&evm, "state", &Value::Null).unwrap()));
    assert_eq!(evm.deposit_state(&unknown).unwrap(), DepositChainState::None);
    assert_eq!(evm.mint_attempt(&unknown).unwrap(), 0);
    assert_eq!(evm.withdrawal_requests(0, after.block).unwrap(), vec![]);
    assert_eq!(evm.mint_queued_events(0, after.block).unwrap(), vec![]);
    assert_eq!(evm.admin_action(&U256::ONE).unwrap().kind, "none");
    assert_eq!(evm.withdrawal(&U256::ONE, None).unwrap().status, WithdrawalStatus::None);
  }
}
