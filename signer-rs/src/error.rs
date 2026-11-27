// SPDX-License-Identifier: GPL-3.0-or-later
//! One error type for the whole signer. Each variant stands for one error class of the TypeScript signer
//! (`FailClosed`, `PeerRefusal`, ...): code that used `instanceof` there matches on the variant here.
//! `Display` gives exactly the message text of the TypeScript error; `name()` its class name.

use serde_json::{json, Value};

pub type Result<T> = std::result::Result<T, Error>;

#[derive(Debug, Clone, PartialEq)]
pub enum Error {
  /// An answer in a money path is not exactly what was expected. Nothing is signed after it.
  FailClosed { message: String, detail: Value },
  /// Invalid configuration: the list of problems (variable names only, never values).
  Config(Vec<String>),
  /// The peer processed the request and declined, with a reason. Its answer is authenticated.
  PeerRefusal { code: String, message: String, data: Value },
  /// No authenticated answer from a peer (network, timeout, rejected envelope).
  PeerUnreachable(String),
  /// A withdrawal is already bound to another payout set.
  AlreadyBound { withdrawal_id: String, set_id: String },
  /// Signing this payout would take more out of the vault than this signer verified entering it.
  LedgerRefusal {
    amount: u128,
    verified_in: u128,
    signed_out: u128,
  },
  /// A bridge call reverted; `error_name` is the custom error of the contract.
  EvmRevert { function_name: String, error_name: String },
  /// The transaction is signed and kept by the backend, but the node did not take it.
  NotBroadcast { txid: String, reason: String },
  /// The vault daemon answered with `{"error": {...}}`.
  VaultDaemon {
    path: String,
    status: u16,
    code: String,
    daemon_message: String,
  },
  /// No usable answer from the vault daemon: the outcome of the call is unknown.
  VaultTransport { path: String, why: String },
  /// A Monero RPC answered with `{"error": {...}}`.
  MoneroRpc {
    who: String,
    method: String,
    code: i64,
    rpc_message: String,
  },
  /// No usable answer from a Monero RPC. The outcome is unknown.
  MoneroTransport { who: String, method: String, why: String },
  /// A number outside the range an RPC accepts (JavaScript `RangeError`).
  Range(String),
  /// Any other error (JavaScript `Error`).
  Other(String),
}

impl Error {
  pub fn fail_closed(message: impl Into<String>) -> Error {
    Error::FailClosed {
      message: message.into(),
      detail: Value::Null,
    }
  }
  pub fn other(message: impl Into<String>) -> Error {
    Error::Other(message.into())
  }
  pub fn refusal(code: &str, message: impl Into<String>) -> Error {
    Error::PeerRefusal {
      code: code.to_string(),
      message: message.into(),
      data: Value::Null,
    }
  }
  pub fn refusal_with(code: &str, message: impl Into<String>, data: Value) -> Error {
    Error::PeerRefusal {
      code: code.to_string(),
      message: message.into(),
      data,
    }
  }

  /// The class name of the TypeScript error.
  pub fn name(&self) -> &'static str {
    match self {
      Error::FailClosed { .. } => "FailClosed",
      Error::Config(_) => "ConfigError",
      Error::PeerRefusal { .. } => "PeerRefusal",
      Error::PeerUnreachable(_) => "PeerUnreachable",
      Error::AlreadyBound { .. } => "AlreadyBound",
      Error::LedgerRefusal { .. } => "LedgerRefusal",
      Error::EvmRevert { .. } => "EvmRevert",
      Error::NotBroadcast { .. } => "NotBroadcast",
      Error::VaultDaemon { .. } => "VaultDaemonError",
      Error::VaultTransport { .. } => "VaultTransportError",
      Error::MoneroRpc { .. } => "MoneroRpcError",
      Error::MoneroTransport { .. } => "MoneroTransportError",
      Error::Range(_) => "RangeError",
      Error::Other(_) => "Error",
    }
  }

  pub fn is_fail_closed(&self) -> bool {
    matches!(self, Error::FailClosed { .. })
  }
  pub fn is_peer_refusal(&self) -> bool {
    matches!(self, Error::PeerRefusal { .. })
  }
  pub fn is_evm_revert(&self) -> bool {
    matches!(self, Error::EvmRevert { .. })
  }

  /// What the logger writes for an error given as a field: `{name, message}` and `code` where the
  /// TypeScript class has one (log.ts, `plain`).
  pub fn to_log_value(&self) -> Value {
    let mut out = json!({ "name": self.name(), "message": self.to_string() });
    let code = match self {
      Error::PeerRefusal { code, .. } | Error::VaultDaemon { code, .. } => Some(Value::from(code.as_str())),
      Error::MoneroRpc { code, .. } => Some(Value::from(*code)),
      _ => None,
    };
    if let (Some(code), Some(map)) = (code, out.as_object_mut()) {
      map.insert("code".to_string(), code);
    }
    out
  }
}

impl std::fmt::Display for Error {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    match self {
      Error::FailClosed { message, .. } => write!(f, "{message}"),
      Error::Config(problems) => write!(f, "invalid configuration:\n- {}", problems.join("\n- ")),
      Error::PeerRefusal { message, .. } => write!(f, "{message}"),
      Error::PeerUnreachable(message) => write!(f, "{message}"),
      Error::AlreadyBound { withdrawal_id, set_id } => {
        write!(f, "withdrawal {withdrawal_id} is already bound to payout set {set_id}")
      }
      Error::LedgerRefusal {
        amount,
        verified_in,
        signed_out,
      } => write!(
        f,
        "conservation ledger: signed out {signed_out} + this payout {amount} would exceed verified in {verified_in}"
      ),
      Error::EvmRevert {
        function_name,
        error_name,
      } => write!(f, "{function_name} reverted: {error_name}"),
      Error::NotBroadcast { txid, reason } => {
        write!(
          f,
          "the signed transaction {txid} was not accepted by the node: {reason}"
        )
      }
      Error::VaultDaemon {
        path,
        code,
        daemon_message,
        ..
      } => write!(f, "vault daemon {path}: {code}: {daemon_message}"),
      Error::VaultTransport { path, why } => write!(f, "vault daemon {path}: {why}"),
      Error::MoneroRpc {
        who,
        method,
        code,
        rpc_message,
      } => write!(f, "{who} {method}: RPC error {code}: {rpc_message}"),
      Error::MoneroTransport { who, method, why } => write!(f, "{who} {method}: {why}"),
      Error::Range(message) => write!(f, "{message}"),
      Error::Other(message) => write!(f, "{message}"),
    }
  }
}

impl std::error::Error for Error {}
