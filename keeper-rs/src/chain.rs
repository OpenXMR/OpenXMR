// SPDX-License-Identifier: GPL-3.0-or-later
//! Reading the chain: the typed requests the keeper needs on top of JSON-RPC (the `pub` client of the TypeScript
//! keeper), and the description of a failed call (`describeError`).

use crate::abi::{decode_revert, encode_call, Token, Words};
use crate::address::Address;
use crate::rpc::{Rpc, RpcFail};
use crate::types::{fail, Big, Error, Res};
use num_traits::Num;
use serde_json::{json, Value};

/// A contract call: what the keeper simulates, sends or reads.
#[derive(Debug, Clone)]
pub struct Call {
  pub to: Address,
  /// Function name, for reports (`calls` of the tests, `fn` of the "tx sent" log line).
  pub name: &'static str,
  /// Canonical signature, e.g. `executeAgainstPool(uint256)`.
  pub signature: &'static str,
  pub args: Vec<Token>,
  /// Custom errors of the contract's ABI, as viem would use to decode a revert.
  pub errors: &'static [([u8; 4], &'static str)],
}

impl Call {
  pub fn new(to: &Address, name: &'static str, signature: &'static str, args: Vec<Token>) -> Call {
    Call {
      to: to.clone(),
      name,
      signature,
      args,
      errors: &[],
    }
  }

  pub fn with_errors(mut self, errors: &'static [([u8; 4], &'static str)]) -> Call {
    self.errors = errors;
    self
  }

  pub fn data(&self) -> Res<Vec<u8>> {
    encode_call(self.signature, &self.args)
  }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ErrorInfo {
  /// Custom error name, `Error` for a revert string or `Panic`, when the failure was a contract revert.
  pub name: Option<String>,
  pub message: String,
}

/// A failed `eth_call` or `eth_estimateGas`.
#[derive(Debug, Clone)]
pub enum CallError {
  Revert { data: Vec<u8>, message: String },
  Other(String),
}

impl CallError {
  /// Like viem's `describeError`: the revert reason of a contract call, or the plain message.
  pub fn describe(&self, call: &Call) -> ErrorInfo {
    match self {
      CallError::Other(m) => ErrorInfo {
        name: None,
        message: m.clone(),
      },
      CallError::Revert { data, message } => {
        if data.is_empty() {
          // no revert data: the node's own text
          let m = if message.is_empty() {
            format!("The contract function \"{}\" reverted.", call.name)
          } else {
            message.clone()
          };
          return ErrorInfo { name: None, message: m };
        }
        let r = decode_revert(data, call.errors);
        let message = match (&r.reason, &r.name, &r.signature) {
          (Some(reason), _, _) => reason.clone(),
          (None, Some(name), _) => name.clone(),
          (None, None, Some(sig)) => {
            format!(
              "The contract function \"{}\" reverted with the following signature:\n{sig}",
              call.name
            )
          }
          (None, None, None) => format!("The contract function \"{}\" reverted.", call.name),
        };
        ErrorInfo { name: r.name, message }
      }
    }
  }

  pub fn text(&self) -> String {
    match self {
      CallError::Revert { message, .. } => message.clone(),
      CallError::Other(m) => m.clone(),
    }
  }
}

#[derive(Debug, Clone)]
pub struct Block {
  pub number: Big,
  pub timestamp: Big,
  pub base_fee_per_gas: Option<Big>,
}

#[derive(Debug, Clone)]
pub struct Receipt {
  pub success: bool,
  pub gas_used: Big,
  pub effective_gas_price: Big,
}

#[derive(Debug, Clone)]
pub struct Log {
  pub topics: Vec<[u8; 32]>,
  pub data: Vec<u8>,
}

fn rpc_error(e: RpcFail) -> Error {
  Error(e.message())
}

/// `0x...` quantity to a number.
pub fn parse_quantity(v: &Value) -> Res<Big> {
  let s = v
    .as_str()
    .ok_or_else(|| Error("the node returned a quantity that is not a string".into()))?;
  let digits = s
    .strip_prefix("0x")
    .ok_or_else(|| Error("the node returned a quantity without 0x".into()))?;
  if digits.is_empty() {
    return fail("the node returned an empty quantity");
  }
  Big::from_str_radix(digits, 16).or_else(|_| fail("the node returned a malformed quantity"))
}

pub fn parse_hex_bytes(v: &Value) -> Res<Vec<u8>> {
  let s = v
    .as_str()
    .ok_or_else(|| Error("the node returned data that is not a string".into()))?;
  let digits = s
    .strip_prefix("0x")
    .ok_or_else(|| Error("the node returned data without 0x".into()))?;
  let even = if digits.len() % 2 == 1 {
    format!("0{digits}")
  } else {
    digits.to_string()
  };
  hex::decode(even).or_else(|_| fail("the node returned malformed hex data"))
}

pub fn quantity(n: &Big) -> String {
  format!("0x{}", n.to_str_radix(16))
}

/// The read side of the RPC.
pub struct Chain {
  pub rpc: Rpc,
}

impl Chain {
  pub fn new(rpc: Rpc) -> Chain {
    Chain { rpc }
  }

  pub fn chain_id(&self) -> Res<u64> {
    let v = self.rpc.request("eth_chainId", json!([])).map_err(rpc_error)?;
    crate::big::to_u64(&parse_quantity(&v)?).ok_or_else(|| Error("the chain id does not fit in 64 bits".into()))
  }

  /// The latest block (`getBlock()` of viem).
  pub fn latest_block(&self) -> Res<Block> {
    let v = self
      .rpc
      .request("eth_getBlockByNumber", json!(["latest", false]))
      .map_err(rpc_error)?;
    if v.is_null() {
      return fail("the node returned no block");
    }
    let field = |k: &str| v.get(k).ok_or_else(|| Error(format!("the block has no {k}")));
    Ok(Block {
      number: parse_quantity(field("number")?)?,
      timestamp: parse_quantity(field("timestamp")?)?,
      base_fee_per_gas: match v.get("baseFeePerGas") {
        Some(b) if !b.is_null() => Some(parse_quantity(b)?),
        _ => None,
      },
    })
  }

  fn call_params(from: Option<&Address>, to: &Address, data: &[u8]) -> Value {
    let mut o = serde_json::Map::new();
    if let Some(f) = from {
      o.insert("from".into(), Value::String(f.lower()));
    }
    o.insert("to".into(), Value::String(to.lower()));
    o.insert("data".into(), Value::String(format!("0x{}", hex::encode(data))));
    Value::Object(o)
  }

  fn classify(e: RpcFail) -> CallError {
    match e {
      RpcFail::Node { code, message, data } => {
        let data_bytes = data
          .as_deref()
          .and_then(|d| d.strip_prefix("0x"))
          .and_then(|d| hex::decode(d).ok());
        let reverted = code == 3 || message.contains("revert") || data_bytes.as_ref().is_some_and(|d| d.len() >= 4);
        if reverted {
          CallError::Revert {
            data: data_bytes.unwrap_or_default(),
            message,
          }
        } else {
          CallError::Other(message)
        }
      }
      RpcFail::Transport(m) => CallError::Other(m),
    }
  }

  /// `eth_call` at the latest block.
  pub fn eth_call(&self, from: Option<&Address>, call: &Call) -> Result<Vec<u8>, CallError> {
    let data = call.data().map_err(|e| CallError::Other(e.0))?;
    let params = json!([Chain::call_params(from, &call.to, &data), "latest"]);
    let v = self.rpc.request("eth_call", params).map_err(Chain::classify)?;
    parse_hex_bytes(&v).map_err(|e| CallError::Other(e.0))
  }

  /// A read-only call whose failure is a plain error (the TypeScript `readContract`).
  pub fn read(&self, call: &Call) -> Res<Vec<u8>> {
    self.eth_call(None, call).map_err(|e| Error(e.text()))
  }

  pub fn estimate_gas(&self, from: &Address, call: &Call) -> Result<Big, CallError> {
    let data = call.data().map_err(|e| CallError::Other(e.0))?;
    let params = json!([Chain::call_params(Some(from), &call.to, &data)]);
    let v = self.rpc.request("eth_estimateGas", params).map_err(Chain::classify)?;
    parse_quantity(&v).map_err(|e| CallError::Other(e.0))
  }

  pub fn gas_price(&self) -> Res<Big> {
    parse_quantity(&self.rpc.request("eth_gasPrice", json!([])).map_err(rpc_error)?)
  }

  /// `estimateMaxPriorityFeePerGas` of viem: `eth_maxPriorityFeePerGas`, else `gasPrice - baseFee` (not below 0).
  #[allow(clippy::arithmetic_side_effects)] // `Big` cannot overflow
  pub fn max_priority_fee(&self) -> Res<Big> {
    if let Ok(v) = self.rpc.request("eth_maxPriorityFeePerGas", json!([])) {
      if let Ok(n) = parse_quantity(&v) {
        return Ok(n);
      }
    }
    let block = self.latest_block()?;
    let gas_price = self.gas_price()?;
    let Some(base) = block.base_fee_per_gas else {
      return fail("Chain does not support EIP-1559 fees.");
    };
    let fee = gas_price - base;
    Ok(if fee < Big::from(0) { Big::from(0) } else { fee })
  }

  /// Transaction count including pending ones (the next nonce).
  pub fn pending_nonce(&self, who: &Address) -> Res<u64> {
    let v = self
      .rpc
      .request("eth_getTransactionCount", json!([who.lower(), "pending"]))
      .map_err(rpc_error)?;
    crate::big::to_u64(&parse_quantity(&v)?).ok_or_else(|| Error("the nonce does not fit in 64 bits".into()))
  }

  pub fn send_raw(&self, raw: &[u8]) -> Res<String> {
    let v = self
      .rpc
      .request("eth_sendRawTransaction", json!([format!("0x{}", hex::encode(raw))]))
      .map_err(rpc_error)?;
    v.as_str()
      .map(str::to_string)
      .ok_or_else(|| Error("the node returned no transaction hash".into()))
  }

  pub fn receipt(&self, hash: &str) -> Res<Option<Receipt>> {
    let v = self
      .rpc
      .request("eth_getTransactionReceipt", json!([hash]))
      .map_err(rpc_error)?;
    if v.is_null() {
      return Ok(None);
    }
    let status = v.get("status").map(parse_quantity).transpose()?.unwrap_or_default();
    Ok(Some(Receipt {
      success: status == Big::from(1),
      gas_used: parse_quantity(v.get("gasUsed").unwrap_or(&Value::Null))?,
      effective_gas_price: parse_quantity(v.get("effectiveGasPrice").unwrap_or(&Value::Null)).unwrap_or_default(),
    }))
  }

  /// `eth_getLogs` of one address; `topics` entries are `null`, a topic, or an array of topics (any of).
  pub fn logs(&self, address: &Address, topics: Vec<Value>, from: &Big, to: &Big) -> Res<Vec<Log>> {
    let filter =
      json!({ "address": address.lower(), "topics": topics, "fromBlock": quantity(from), "toBlock": quantity(to) });
    let v = self.rpc.request("eth_getLogs", json!([filter])).map_err(rpc_error)?;
    let mut out = Vec::new();
    for l in v.as_array().map(Vec::as_slice).unwrap_or(&[]) {
      let mut topics = Vec::new();
      for t in l
        .get("topics")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
      {
        let b = parse_hex_bytes(t)?;
        topics.push(<[u8; 32]>::try_from(b.as_slice()).or_else(|_| fail("a log topic is not 32 bytes"))?);
      }
      out.push(Log {
        topics,
        data: parse_hex_bytes(l.get("data").unwrap_or(&Value::Null)).unwrap_or_default(),
      });
    }
    Ok(out)
  }

  /// `getStorageAt`, as a number (an empty slot reads as 0).
  pub fn storage_at(&self, address: &Address, slot: &str) -> Res<Big> {
    let v = self
      .rpc
      .request("eth_getStorageAt", json!([address.lower(), slot, "latest"]))
      .map_err(rpc_error)?;
    if v.is_null() {
      return Ok(Big::from(0));
    }
    parse_quantity(&v)
  }
}

/// Words of the return data of a read.
pub fn words(data: &[u8]) -> Words<'_> {
  Words::new(data)
}
