// SPDX-License-Identifier: GPL-3.0-or-later
//! JSON-RPC over HTTP(S) (blocking). No retries and a 15 second timeout, like the TypeScript keeper's viem
//! transport (`retryCount: 0, timeout: 15_000`).

use serde_json::{json, Value};

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

/// Why a request failed.
#[derive(Debug, Clone, PartialEq)]
pub enum RpcFail {
  /// The node answered with a JSON-RPC error object.
  Node {
    code: i64,
    message: String,
    data: Option<String>,
  },
  /// No usable answer (connection, timeout, HTTP status, bad JSON).
  Transport(String),
}

impl RpcFail {
  pub fn message(&self) -> String {
    match self {
      RpcFail::Node { message, .. } => message.clone(),
      RpcFail::Transport(m) => m.clone(),
    }
  }
}

/// Test hook: called before a request (`before = true`; an `Err` makes the request fail without being sent) and
/// after it succeeded (`before = false`). Used by the Anvil integration tests only.
pub type Hook = Arc<dyn Fn(&str, &Value, bool) -> Result<(), String> + Send + Sync>;

pub struct Rpc {
  url: String,
  agent: ureq::Agent,
  next_id: AtomicU64,
  hook: Option<Hook>,
}

const MAX_RESPONSE_BYTES: u64 = 64 * 1024 * 1024;

impl Rpc {
  /// `url` must be http(s); a ws(s) URL is refused (see README: the Rust keeper has no WebSocket transport).
  pub fn new(url: &str, hook: Option<Hook>) -> Result<Rpc, String> {
    if !(url.starts_with("http://") || url.starts_with("https://")) {
      return Err("RPC_URL must be an http(s) URL: this keeper has no WebSocket transport".to_string());
    }
    let agent: ureq::Agent = ureq::Agent::config_builder()
      .timeout_global(Some(Duration::from_secs(15)))
      .build()
      .into();
    Ok(Rpc {
      url: url.to_string(),
      agent,
      next_id: AtomicU64::new(1),
      hook,
    })
  }

  pub fn request(&self, method: &str, params: Value) -> Result<Value, RpcFail> {
    if let Some(h) = &self.hook {
      h(method, &params, true).map_err(RpcFail::Transport)?;
    }
    let id = self.next_id.fetch_add(1, Ordering::Relaxed);
    let body = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }).to_string();
    let mut resp = self
      .agent
      .post(&self.url)
      .header("content-type", "application/json")
      .send(body.as_str())
      .map_err(|e| RpcFail::Transport(format!("HTTP request failed: {e}")))?;
    let text = resp
      .body_mut()
      .with_config()
      .limit(MAX_RESPONSE_BYTES)
      .read_to_string()
      .map_err(|e| RpcFail::Transport(format!("HTTP request failed: {e}")))?;
    let v: Value =
      serde_json::from_str(&text).map_err(|_| RpcFail::Transport("the node did not answer with JSON".to_string()))?;
    if let Some(e) = v.get("error").filter(|e| !e.is_null()) {
      return Err(RpcFail::Node {
        code: e.get("code").and_then(Value::as_i64).unwrap_or(0),
        message: e
          .get("message")
          .and_then(Value::as_str)
          .unwrap_or("RPC error")
          .to_string(),
        data: e.get("data").and_then(Value::as_str).map(str::to_string),
      });
    }
    let result = v.get("result").cloned().unwrap_or(Value::Null);
    if let Some(h) = &self.hook {
      h(method, &params, false).map_err(RpcFail::Transport)?;
    }
    Ok(result)
  }
}
