// SPDX-License-Identifier: GPL-3.0-or-later
//! Peer protocol over HTTP: `POST /peer/v1/<method>` with a signed and sealed envelope (crypto.rs).
//! A port of `signer/src/peer/transport.ts`.
//!
//! Server-side checks, in this order: well-formed, addressed to this signer, sender in the fixed peer
//! list, timestamp inside the 60 s window, signature by the sender, method known, sender in the
//! on-chain signer set (once the bridge is known; before that only the key ceremony is served), nonce
//! not used before, body decrypts. Nothing is discovered and nothing is accepted from an unknown key.
//!
//! The two error classes of transport.ts are `Error::PeerRefusal` (the peer processed the request and
//! declined, with a reason; its answer is authenticated) and `Error::PeerUnreachable` (no authenticated
//! answer: network, timeout, rejected envelope; the peer may or may not have acted).

use crate::config::PeerConfig;
use crate::error::{Error, Result};
use crate::http::{Http, HttpRequest};
use crate::log::Logger;
use crate::peer::crypto::{
  address_of_public_key, make_envelope, open, pair_key, public_key_of, seal, verify_envelope, Direction, Envelope,
  PEER_WINDOW_MS,
};
use crate::peer::{NonceStore, Peers};
use crate::rt::Clock;
use crate::util::{parse_json, to_json};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};

pub const PEER_PREFIX: &str = "/peer/v1/";

static NULL: Value = Value::Null;

/// A handler of one peer method: the opened request body and the sender's address (as configured).
pub type PeerHandler = Arc<dyn Fn(&Value, &str) -> Result<Value> + Send + Sync>;

/// `v.key` as JavaScript reads it: an error on `null`, `undefined` (here `null`) on anything that has
/// no such field.
fn prop<'a>(v: &'a Value, key: &str) -> Result<&'a Value> {
  match v {
    Value::Null => Err(Error::other(format!(
      "Cannot read properties of null (reading '{key}')"
    ))),
    Value::Object(o) => Ok(o.get(key).unwrap_or(&NULL)),
    _ => Ok(&NULL),
  }
}

/// `JSON.parse` of an HTTP answer body (`res.json()`).
fn response_json(body: &str) -> Result<Value> {
  serde_json::from_str(body).map_err(|e| Error::other(format!("invalid JSON: {e}")))
}

pub struct PeerClientOptions {
  pub key: String,
  pub address: String,
  /// Every peer that can be called (the key ceremony calls all of them).
  pub peers: Vec<PeerConfig>,
  /// The peers of the run phase: `peers` without the offline signers. Default: all.
  pub run_peers: Option<Vec<PeerConfig>>,
  pub timeout_ms: u64,
  pub now: Clock,
  pub http: Arc<dyn Http>,
}

pub struct PeerClient {
  o: PeerClientOptions,
  public_keys: Mutex<HashMap<String, String>>,
}

impl PeerClient {
  pub fn new(o: PeerClientOptions) -> PeerClient {
    PeerClient {
      o,
      public_keys: Mutex::new(HashMap::new()),
    }
  }

  /// The peers of the run phase. Signers without a machine are not among them.
  pub fn peers(&self) -> Vec<PeerConfig> {
    self.o.run_peers.clone().unwrap_or_else(|| self.o.peers.clone())
  }

  fn public_key(&self, peer: &PeerConfig) -> Result<String> {
    let cached = self
      .public_keys
      .lock()
      .unwrap_or_else(PoisonError::into_inner)
      .get(&peer.address)
      .cloned();
    if let Some(key) = cached {
      return Ok(key);
    }
    let res = self
      .o
      .http
      .send(&HttpRequest::get(
        &format!("{}{PEER_PREFIX}pubkey", peer.url),
        self.o.timeout_ms,
      ))
      .map_err(Error::Other)?;
    let body = response_json(&res.body)?;
    // Self-certifying: the key is only used if it hashes to the configured address.
    let key = match prop(&body, "publicKey")? {
      Value::String(key)
        if is_public_key(key) && address_of_public_key(key).ok().as_deref() == Some(peer.address.as_str()) =>
      {
        key.clone()
      }
      _ => {
        return Err(Error::other(
          "peer returned a public key that does not match its address",
        ))
      }
    };
    self
      .public_keys
      .lock()
      .unwrap_or_else(PoisonError::into_inner)
      .insert(peer.address.clone(), key.clone());
    Ok(key)
  }

  /// The part of `call` whose every failure means "no authenticated answer".
  fn exchange(&self, peer: &PeerConfig, to: &str, path: &str, body: &Value, timeout_ms: u64) -> Result<Value> {
    let public_key = self.public_key(peer)?;
    let (envelope, key) = make_envelope(
      &self.o.key,
      &self.o.address,
      to,
      &public_key,
      path,
      &to_json(body),
      (self.o.now)(),
    )?;
    let res = self
      .o
      .http
      .send(&HttpRequest::post_json(
        &format!("{}{path}", peer.url),
        envelope.to_json(),
        timeout_ms,
      ))
      .map_err(Error::Other)?;
    let reply = response_json(&res.body)?;
    let sealed = if res.status == 200 {
      prop(&reply, "box")?.as_str()
    } else {
      None
    };
    let Some(sealed) = sealed else {
      let error = prop(&reply, "error")?.as_str().unwrap_or("no sealed answer");
      return Err(Error::other(format!("HTTP {}: {error}", res.status)));
    };
    parse_json(&open(&key, Direction::Res, path, &envelope.routing(), sealed)?)
  }

  /// Calls `method` on a peer. `Ok` with its result, or `Error::PeerRefusal` / `Error::PeerUnreachable`.
  pub fn call(&self, to: &str, method: &str, body: &Value, timeout_ms: Option<u64>) -> Result<Value> {
    let Some(peer) = self.o.peers.iter().find(|p| p.address == to) else {
      return Err(Error::PeerUnreachable(format!("{to} is not a configured peer")));
    };
    let path = format!("{PEER_PREFIX}{method}");
    let answer = self
      .exchange(peer, to, &path, body, timeout_ms.unwrap_or(self.o.timeout_ms))
      .map_err(|e| Error::PeerUnreachable(format!("{method} to {to}: {e}")))?;
    if prop(&answer, "ok")? == &Value::Bool(true) {
      return Ok(prop(&answer, "result")?.clone());
    }
    Err(Error::PeerRefusal {
      code: prop(&answer, "code")?.as_str().unwrap_or("refused").to_string(),
      message: prop(&answer, "message")?.as_str().unwrap_or("refused").to_string(),
      data: prop(&answer, "data")?.clone(),
    })
  }
}

impl Peers for PeerClient {
  fn peers(&self) -> Vec<PeerConfig> {
    PeerClient::peers(self)
  }
  fn call(&self, to: &str, method: &str, body: &Value, timeout_ms: Option<u64>) -> Result<Value> {
    PeerClient::call(self, to, method, body, timeout_ms)
  }
}

/// `/^0x04[0-9a-fA-F]{128}$/`
fn is_public_key(text: &str) -> bool {
  match text.strip_prefix("0x04") {
    Some(rest) => rest.len() == 128 && rest.bytes().all(|b| b.is_ascii_hexdigit()),
    None => false,
  }
}

pub struct PeerServerOptions {
  pub key: String,
  pub address: String,
  pub peers: Vec<PeerConfig>,
  pub store: Arc<dyn NonceStore>,
  pub now: Clock,
  pub log: Logger,
  /// Current on-chain signer set, or `None` while the bridge is not known.
  pub on_chain_signers: Box<dyn Fn() -> Option<Vec<String>> + Send + Sync>,
}

struct Entry {
  handler: PeerHandler,
  before_bridge: bool,
}

pub struct PeerServer {
  o: PeerServerOptions,
  handlers: Mutex<HashMap<String, Entry>>,
}

fn fail(status: u16, error: &str) -> (u16, String) {
  (status, to_json(&json!({ "error": error })))
}

impl PeerServer {
  pub fn new(o: PeerServerOptions) -> PeerServer {
    PeerServer {
      o,
      handlers: Mutex::new(HashMap::new()),
    }
  }

  /// `before_bridge`: the method is served while the bridge address is not known (key ceremony only).
  pub fn register(&self, method: &str, handler: PeerHandler, before_bridge: bool) {
    self
      .handlers
      .lock()
      .unwrap_or_else(PoisonError::into_inner)
      .insert(method.to_string(), Entry { handler, before_bridge });
  }

  /// The answer of `GET /peer/v1/pubkey`: `{"address", "publicKey"}`.
  pub fn public_key_answer(&self) -> Result<Value> {
    Ok(json!({ "address": self.o.address, "publicKey": public_key_of(&self.o.key)? }))
  }

  /// Serves one request: the HTTP status and the answer body. Where the TypeScript `handle` threw (the
  /// nonce store failed), its caller logged `request failed` and answered 500; this does the same.
  pub fn handle(&self, path: &str, raw_body: &str) -> (u16, String) {
    match self.try_handle(path, raw_body) {
      Ok(out) => out,
      Err(e) => {
        self.o.log.error("request failed", json!({ "err": e.to_string() }));
        fail(500, "internal error")
      }
    }
  }

  /// `handle` of transport.ts. `Err` where that one threw.
  pub fn try_handle(&self, path: &str, raw_body: &str) -> Result<(u16, String)> {
    let Some(e) = Envelope::parse(raw_body) else {
      return Ok(fail(400, "malformed request"));
    };
    if e.to.to_lowercase() != self.o.address.to_lowercase() {
      return Ok(fail(403, "not addressed to this signer"));
    }
    let from = e.from.to_lowercase();
    let Some(peer) = self.o.peers.iter().find(|p| p.address.to_lowercase() == from) else {
      return Ok(fail(403, "unknown sender"));
    };
    let now = (self.o.now)();
    if i128::from(now).saturating_sub(i128::from(e.ts)).unsigned_abs() > u128::from(PEER_WINDOW_MS.unsigned_abs()) {
      return Ok(fail(401, "timestamp outside the accepted window"));
    }
    let Some(sender_key) = verify_envelope(path, &e) else {
      return Ok(fail(401, "bad signature"));
    };
    let method = path.strip_prefix(PEER_PREFIX).unwrap_or("");
    let entry = {
      let handlers = self.handlers.lock().unwrap_or_else(PoisonError::into_inner);
      handlers
        .get(method)
        .map(|entry| (Arc::clone(&entry.handler), entry.before_bridge))
    };
    let Some((handler, before_bridge)) = entry else {
      return Ok(fail(404, "unknown method"));
    };
    match (self.o.on_chain_signers)() {
      None => {
        if !before_bridge {
          return Ok(fail(403, "bridge not known yet"));
        }
      }
      Some(on_chain) => {
        let sender = peer.address.to_lowercase();
        if !on_chain.iter().any(|a| a.to_lowercase() == sender) {
          return Ok(fail(403, "sender is not in the on-chain signer set"));
        }
      }
    }
    self
      .o
      .store
      .prune_nonces(now.saturating_sub(PEER_WINDOW_MS.saturating_mul(2)))?;
    if !self.o.store.use_nonce(&peer.address, &e.nonce, e.ts)? {
      return Ok(fail(409, "nonce already used"));
    }

    let key = pair_key(&self.o.key, &sender_key)?;
    let routing = e.routing();
    let body = match open(&key, Direction::Req, path, &routing, &e.r#box).and_then(|text| parse_json(&text)) {
      Ok(body) => body,
      Err(_) => return Ok(fail(400, "body cannot be opened")),
    };
    let answer = match handler(&body, &peer.address) {
      Ok(result) => json!({ "ok": true, "result": result }),
      Err(Error::PeerRefusal { code, message, data }) => {
        json!({ "ok": false, "code": code, "message": message, "data": data })
      }
      Err(err) => {
        self.o.log.error(
          "peer handler failed",
          json!({ "method": method, "from": peer.address, "err": err.to_log_value() }),
        );
        json!({ "ok": false, "code": "internal", "message": "internal error" })
      }
    };
    Ok((
      200,
      to_json(&json!({ "box": seal(&key, Direction::Res, path, &routing, &to_json(&answer))? })),
    ))
  }
}
