// SPDX-License-Identifier: GPL-3.0-or-later
//! Peer protocol: the envelope (`crypto`), client and server (`transport`), and the two ports other
//! modules depend on.

pub mod crypto;
pub mod transport;

use crate::config::PeerConfig;
use crate::error::Result;
use serde_json::Value;

/// What the daemon's modules need from the peer client (`PeerClient` of transport.ts). Unit tests put a
/// scripted implementation in its place.
pub trait Peers: Send + Sync {
  /// The peers of the run phase. Signers without a machine are not among them.
  fn peers(&self) -> Vec<PeerConfig>;
  /// Calls `method` on a peer. `Ok` with its result, or `Error::PeerRefusal` / `Error::PeerUnreachable`.
  /// `timeout_ms`: `None` uses the configured peer timeout.
  fn call(&self, to: &str, method: &str, body: &Value, timeout_ms: Option<u64>) -> Result<Value>;
}

/// Replay protection of the peer server: the store implements it.
pub trait NonceStore: Send + Sync {
  /// Records a request nonce. Returns false when this sender has used it before.
  fn use_nonce(&self, sender: &str, nonce: &str, ts: i64) -> Result<bool>;
  fn prune_nonces(&self, older_than: i64) -> Result<()>;
}
