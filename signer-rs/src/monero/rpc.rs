// SPDX-License-Identifier: GPL-3.0-or-later
//! JSON-RPC transport for `monero-wallet-rpc` and `monerod` (port of `signer/src/monero/rpc.ts`).
//!
//! - Integers are sent as JSON numbers, never as strings. Every number of a request is range-checked
//!   before anything is sent.
//! - Responses are parsed without precision loss (`util::parse_json`).
//! - Any answer that is not a well-formed result is an error: callers never see a half-parsed value.
//!
//! The two error classes of rpc.ts are `Error::MoneroRpc` and `Error::MoneroTransport`; the
//! `RangeError` of `checkRanges` is `Error::Range`.

use crate::error::{Error, Result};
use crate::http::{Http, HttpRequest};
use crate::util::{js_num, parse_json, to_json, JsNum, Obj};
use serde_json::{json, Value};
use std::sync::Arc;

/// Checks every number inside `value`; `path` names the place in the error text.
///
/// TypeScript told a `bigint` (an amount: any unsigned 64-bit integer) from a `number` (a non-negative
/// safe integer) by its type. A JSON value has one kind of number, so here an integer literal outside
/// the safe range is read as the `bigint` and everything else as the `number`.
pub fn check_ranges(value: &Value, path: &str) -> Result<()> {
  match value {
    Value::Number(n) => match js_num(n) {
      JsNum::Safe(i) if i >= 0 => Ok(()),
      JsNum::Big(text) if text.parse::<u64>().is_ok() => Ok(()),
      JsNum::Big(_) => Err(Error::Range(format!(
        "{path}: integer outside the unsigned 64-bit range"
      ))),
      JsNum::Safe(_) | JsNum::Float(_) => Err(Error::Range(format!("{path}: not a non-negative safe integer"))),
    },
    Value::Array(list) => {
      for (i, v) in list.iter().enumerate() {
        check_ranges(v, &format!("{path}[{i}]"))?;
      }
      Ok(())
    }
    Value::Object(map) => {
      for (k, v) in map {
        check_ranges(v, &format!("{path}.{k}"))?;
      }
      Ok(())
    }
    Value::Null | Value::Bool(_) | Value::String(_) => Ok(()),
  }
}

pub struct JsonRpc {
  /// Who is called ("monerod", "wallet"): the first word of every error text.
  pub name: String,
  url: String,
  timeout_ms: u64,
  http: Arc<dyn Http>,
}

impl JsonRpc {
  pub fn new(name: &str, url: &str, timeout_ms: u64, http: Arc<dyn Http>) -> JsonRpc {
    JsonRpc {
      name: name.to_string(),
      url: url.to_string(),
      timeout_ms,
      http,
    }
  }

  fn transport(&self, method: &str, why: impl Into<String>) -> Error {
    Error::MoneroTransport {
      who: self.name.clone(),
      method: method.to_string(),
      why: why.into(),
    }
  }

  fn send(&self, path: &str, method: &str, body: &Value) -> Result<Obj> {
    check_ranges(body, method)?;
    let request = HttpRequest::post_json(&format!("{}{path}", self.url), to_json(body), self.timeout_ms);
    let response = self.http.send(&request).map_err(|why| self.transport(method, why))?;
    if response.status != 200 {
      return Err(self.transport(method, format!("HTTP {}", response.status)));
    }
    match parse_json(&response.body) {
      Ok(Value::Object(map)) => Ok(map),
      _ => Err(self.transport(method, "response is not a JSON object")),
    }
  }

  /// `POST /json_rpc`. Returns `result`; `Error::MoneroRpc` on an RPC error. For a call without
  /// parameters pass an empty object.
  pub fn call(&self, method: &str, params: &Value) -> Result<Obj> {
    let mut body = self.send(
      "/json_rpc",
      method,
      &json!({ "jsonrpc": "2.0", "id": "0", "method": method, "params": params }),
    )?;
    if let Some(err) = body.get("error") {
      // `code` counts only when it is a JSON number a double holds as an integer; `message` only as a string.
      let code = match err.get("code") {
        Some(Value::Number(n)) => match js_num(n) {
          JsNum::Safe(i) => i,
          JsNum::Big(_) | JsNum::Float(_) => 0,
        },
        _ => 0,
      };
      let rpc_message = err
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or("unknown error")
        .to_string();
      return Err(Error::MoneroRpc {
        who: self.name.clone(),
        method: method.to_string(),
        code,
        rpc_message,
      });
    }
    match body.remove("result") {
      Some(Value::Object(result)) => Ok(result),
      _ => Err(self.transport(method, "response has no result object")),
    }
  }

  /// Daemon endpoints outside JSON-RPC, such as `/get_transactions`. `status` must be "OK".
  pub fn post(&self, path: &str, body: &Value) -> Result<Obj> {
    let out = self.send(path, path, body)?;
    match out.get("status") {
      Some(Value::String(s)) if s == "OK" => Ok(out),
      Some(Value::String(s)) => Err(self.transport(path, format!("status {s}"))),
      _ => Err(self.transport(path, "status missing")),
    }
  }
}
