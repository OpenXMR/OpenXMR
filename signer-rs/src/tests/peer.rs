// SPDX-License-Identifier: GPL-3.0-or-later
//! A port of `signer/test/unit/peer.test.ts`.
//! SG-10: peer protocol - signed and sealed requests, replay protection, fixed peer list, on-chain signer set.
//!
//! After the ported tests: golden vectors made by the TypeScript signer (both implementations must
//! produce and accept the same bytes), and tests of details the TypeScript tests do not reach.

use crate::config::PeerConfig;
use crate::error::{Error, Result};
use crate::eth;
use crate::http::{Http, HttpRequest, HttpResponse};
use crate::log::{Level, Logger, Sink};
use crate::peer::crypto::{
  make_envelope, open, pair_key, public_key_of, seal, seal_with_nonce, signing_text, verify_envelope, Direction,
  Envelope, Routing, PEER_WINDOW_MS,
};
use crate::peer::transport::{PeerClient, PeerClientOptions, PeerHandler, PeerServer, PeerServerOptions, PEER_PREFIX};
use crate::peer::{NonceStore, Peers};
use crate::util::{parse_json, to_json, u128_num};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};

// PUBLIC TEST KEYS: the well-known Anvil / Hardhat development keys 0, 1, 2 and 3. Never use them outside tests.
const KEY_A: &str = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const KEY_B: &str = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const KEY_C: &str = "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a";
const KEY_OUTSIDER: &str = "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6";
const A: &str = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const B: &str = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const URL_B: &str = "http://b.test";
const SECRET_MARK: &str = "multisig-blob-4d6f6e65726f";
const T0: i64 = 1_700_000_000_000;

fn c() -> String {
  eth::address_of_key(KEY_C).unwrap()
}
fn outsider() -> String {
  eth::address_of_key(KEY_OUTSIDER).unwrap()
}
fn peer(address: &str, url: &str) -> PeerConfig {
  PeerConfig {
    address: address.to_string(),
    url: url.to_string(),
  }
}

/// The nonce table of the store, in memory (the real one is SQLite: `INSERT OR IGNORE` on
/// (lower-case sender, nonce), and `DELETE ... WHERE ts < ?`).
#[derive(Default)]
struct MemoryNonces {
  rows: Mutex<HashMap<(String, String), i64>>,
  broken: bool,
}

impl NonceStore for MemoryNonces {
  fn use_nonce(&self, sender: &str, nonce: &str, ts: i64) -> Result<bool> {
    if self.broken {
      return Err(Error::other("database is locked"));
    }
    let mut rows = self.rows.lock().unwrap();
    let key = (sender.to_lowercase(), nonce.to_string());
    if rows.contains_key(&key) {
      return Ok(false);
    }
    rows.insert(key, ts);
    Ok(true)
  }
  fn prune_nonces(&self, older_than: i64) -> Result<()> {
    self.rows.lock().unwrap().retain(|_, ts| *ts >= older_than);
    Ok(())
  }
}

/// The `fetchImpl` of the TypeScript tests: an HTTP client that is a function.
struct FnHttp<F>(F);
impl<F: Fn(&HttpRequest) -> std::result::Result<HttpResponse, String> + Send + Sync> Http for FnHttp<F> {
  fn send(&self, request: &HttpRequest) -> std::result::Result<HttpResponse, String> {
    (self.0)(request)
  }
}

fn ok(body: String) -> std::result::Result<HttpResponse, String> {
  Ok(HttpResponse { status: 200, body })
}

/// `new URL(url).pathname` for the URLs of these tests.
fn pathname(url: &str) -> String {
  url.strip_prefix(URL_B).unwrap().to_string()
}

#[derive(Clone)]
struct Wire {
  path: String,
  body: String,
  reply: String,
}

struct Net {
  server: Arc<PeerServer>,
  client: PeerClient,
  clock: Arc<AtomicI64>,
  on_chain: Arc<Mutex<Option<Vec<String>>>>,
  wire: Arc<Mutex<Vec<Wire>>>,
  received: Arc<Mutex<Vec<Value>>>,
  logs: Arc<Mutex<Vec<String>>>,
}

fn handler(f: impl Fn(&Value, &str) -> Result<Value> + Send + Sync + 'static) -> PeerHandler {
  Arc::new(f)
}

fn client_for(key: &str, address: &str, clock: &Arc<AtomicI64>, http: Arc<dyn Http>) -> PeerClient {
  let clock = Arc::clone(clock);
  PeerClient::new(PeerClientOptions {
    key: key.to_string(),
    address: address.to_string(),
    peers: vec![peer(B, URL_B)],
    run_peers: None,
    timeout_ms: 1000,
    now: Arc::new(move || clock.load(Ordering::SeqCst)),
    http,
  })
}

/// Signer B as server; a client for `from` whose requests reach B in memory.
fn net_from(from_key: &str, from: &str, store: Arc<dyn NonceStore>) -> Net {
  let clock = Arc::new(AtomicI64::new(T0));
  let on_chain = Arc::new(Mutex::new(Some(vec![A.to_string(), B.to_string(), c()])));
  let received: Arc<Mutex<Vec<Value>>> = Arc::default();
  let wire: Arc<Mutex<Vec<Wire>>> = Arc::default();
  let logs: Arc<Mutex<Vec<String>>> = Arc::default();
  let (server_clock, server_on_chain, sink_logs) = (Arc::clone(&clock), Arc::clone(&on_chain), Arc::clone(&logs));
  let sink: Sink = Arc::new(move |line: &str| sink_logs.lock().unwrap().push(line.to_string()));
  let server = Arc::new(PeerServer::new(PeerServerOptions {
    key: KEY_B.to_string(),
    address: B.to_string(),
    peers: vec![peer(A, "http://a.test"), peer(&c(), "http://c.test")],
    store,
    now: Arc::new(move || server_clock.load(Ordering::SeqCst)),
    log: Logger::new(Level::Error, Some(sink)),
    on_chain_signers: Box::new(move || server_on_chain.lock().unwrap().clone()),
  }));
  let echo_received = Arc::clone(&received);
  server.register(
    "echo",
    handler(move |body, sender| {
      echo_received.lock().unwrap().push(body.clone());
      Ok(json!({ "got": body, "sender": sender }))
    }),
    false,
  );
  server.register(
    "refuse",
    handler(|_, _| {
      Err(Error::refusal_with(
        "not-leader",
        "the sender is not the leader",
        json!({ "slot": 5 }),
      ))
    }),
    false,
  );
  server.register(
    "crash",
    handler(|_, _| Err(Error::other(format!("internal detail {KEY_B}")))),
    false,
  );
  server.register("setup/info", handler(|_, _| Ok(json!({ "info": "ceremony" }))), true);
  let (http_server, http_wire) = (Arc::clone(&server), Arc::clone(&wire));
  let http = Arc::new(FnHttp(move |request: &HttpRequest| {
    let path = pathname(&request.url);
    if path == format!("{PEER_PREFIX}pubkey") {
      return ok(to_json(&http_server.public_key_answer().unwrap()));
    }
    let body = request.body.clone().unwrap();
    let (status, reply) = http_server.handle(&path, &body);
    http_wire.lock().unwrap().push(Wire {
      path,
      body,
      reply: reply.clone(),
    });
    Ok(HttpResponse { status, body: reply })
  }));
  let client = client_for(from_key, from, &clock, http);
  Net {
    server,
    client,
    clock,
    on_chain,
    wire,
    received,
    logs,
  }
}

fn net() -> Net {
  net_from(KEY_A, A, Arc::new(MemoryNonces::default()))
}

fn now(n: &Net) -> i64 {
  n.clock.load(Ordering::SeqCst)
}

/// A request of signer A for B, edited before it is delivered.
fn direct(n: &Net, edit: impl Fn(Envelope) -> Envelope, method: &str, ts: i64) -> (u16, String) {
  let path = format!("{PEER_PREFIX}{method}");
  let (envelope, _) = make_envelope(
    KEY_A,
    A,
    B,
    &public_key_of(KEY_B).unwrap(),
    &path,
    &to_json(&json!({ "x": 1 })),
    ts,
  )
  .unwrap();
  n.server.handle(&path, &edit(envelope).to_json())
}

fn is_unreachable(r: &Result<Value>) -> bool {
  matches!(r, Err(Error::PeerUnreachable(_)))
}

// --- peer protocol (peer.test.ts) ------------------------------------------------------------------

#[test]
fn delivers_a_request_and_its_answer_bigints_and_nested_data_survive() {
  let n = net();
  let body = json!({ "blob": SECRET_MARK, "amount": u128_num(u128::from(u64::MAX)) });
  let res = n.client.call(B, "echo", &body, None).unwrap();
  assert_eq!(
    res,
    json!({ "got": { "blob": SECRET_MARK, "amount": u128_num(u128::from(u64::MAX)) }, "sender": A })
  );
  assert_eq!(
    to_json(&res),
    format!(r#"{{"got":{{"blob":"{SECRET_MARK}","amount":18446744073709551615}},"sender":"{A}"}}"#)
  );
}

// is encrypted end to end: neither request nor answer shows the payload on the wire
#[test]
fn is_encrypted_end_to_end() {
  let n = net();
  n.client.call(B, "echo", &json!({ "blob": SECRET_MARK }), None).unwrap();
  let seen = n.wire.lock().unwrap()[0].clone();
  assert!(!seen.body.contains(SECRET_MARK));
  assert!(!seen.reply.contains(SECRET_MARK));
  let sent = parse_json(&seen.body).unwrap();
  assert_eq!(sent["v"], 1);
  assert_eq!(sent["from"], A);
  assert_eq!(sent["to"], B);
}

#[test]
fn rejects_a_bad_signature() {
  let n = net();
  let flip = |sig: &str| {
    format!(
      "{}{}{}",
      &sig[..20],
      if &sig[20..21] == "a" { "b" } else { "a" },
      &sig[21..]
    )
  };
  assert_eq!(
    direct(&n, |e| Envelope { sig: flip(&e.sig), ..e }, "echo", now(&n)).0,
    401
  );
  // A valid signature by another key over the same envelope is not the sender's signature either.
  let path = format!("{PEER_PREFIX}echo");
  let (other, _) = make_envelope(KEY_OUTSIDER, A, B, &public_key_of(KEY_B).unwrap(), &path, "{}", now(&n)).unwrap();
  assert_eq!(
    n.server.handle(&path, &other.to_json()),
    (401, r#"{"error":"bad signature"}"#.to_string())
  );
  assert_eq!(n.received.lock().unwrap().len(), 0);
}

#[test]
fn rejects_a_key_that_is_not_in_the_fixed_peer_list() {
  let n = net_from(KEY_OUTSIDER, &outsider(), Arc::new(MemoryNonces::default()));
  let res = n.client.call(B, "echo", &json!({}), None);
  assert_eq!(
    res,
    Err(Error::PeerUnreachable(format!("echo to {B}: HTTP 403: unknown sender")))
  );
  assert_eq!(
    parse_json(&n.wire.lock().unwrap()[0].reply).unwrap(),
    json!({ "error": "unknown sender" })
  );
  assert_eq!(n.received.lock().unwrap().len(), 0);
}

#[test]
fn rejects_a_request_older_or_newer_than_60_seconds() {
  let n = net();
  assert_eq!(direct(&n, |e| e, "echo", now(&n) - PEER_WINDOW_MS - 1).0, 401);
  assert_eq!(direct(&n, |e| e, "echo", now(&n) + PEER_WINDOW_MS + 1).0, 401);
  assert_eq!(direct(&n, |e| e, "echo", now(&n) - PEER_WINDOW_MS + 1000).0, 200);
}

// rejects a reused nonce (replay of a captured request)
#[test]
fn rejects_a_reused_nonce() {
  let n = net();
  n.client.call(B, "echo", &json!({ "n": 1 }), None).unwrap();
  let captured = n.wire.lock().unwrap()[0].clone();
  assert_eq!(n.server.handle(&captured.path, &captured.body).0, 409);
  assert_eq!(n.received.lock().unwrap().len(), 1);
}

// serves nothing to a key outside the on-chain signer set, and only the ceremony before the bridge is known
#[test]
fn serves_nothing_outside_the_on_chain_signer_set_and_only_the_ceremony_before_the_bridge() {
  let n = net();
  *n.on_chain.lock().unwrap() = Some(vec![B.to_string(), c()]);
  assert!(is_unreachable(&n.client.call(B, "echo", &json!({}), None)));
  assert!(is_unreachable(&n.client.call(B, "setup/info", &json!({}), None)));
  assert_eq!(
    parse_json(&n.wire.lock().unwrap()[0].reply).unwrap(),
    json!({ "error": "sender is not in the on-chain signer set" })
  );
  *n.on_chain.lock().unwrap() = None;
  assert!(is_unreachable(&n.client.call(B, "echo", &json!({}), None)));
  assert_eq!(
    n.client.call(B, "setup/info", &json!({}), None).unwrap(),
    json!({ "info": "ceremony" })
  );
  assert_eq!(n.received.lock().unwrap().len(), 0);
}

// rejects a tampered body, a request for another signer, and a moved method
#[test]
fn rejects_a_tampered_body_a_request_for_another_signer_and_a_moved_method() {
  let n = net();
  let swap = |sealed: &str| {
    format!(
      "{}{}{}",
      &sealed[..60],
      if &sealed[60..61] == "0" { "1" } else { "0" },
      &sealed[61..]
    )
  };
  assert_eq!(
    direct(
      &n,
      |e| Envelope {
        r#box: swap(&e.r#box),
        ..e
      },
      "echo",
      now(&n)
    )
    .0,
    401
  );
  assert_eq!(direct(&n, |e| Envelope { to: c(), ..e }, "echo", now(&n)).0, 403);
  // Signed for "echo", delivered to "refuse": the path is part of the signature.
  let (envelope, _) = make_envelope(
    KEY_A,
    A,
    B,
    &public_key_of(KEY_B).unwrap(),
    &format!("{PEER_PREFIX}echo"),
    "{}",
    now(&n),
  )
  .unwrap();
  assert_eq!(
    n.server.handle(&format!("{PEER_PREFIX}refuse"), &envelope.to_json()).0,
    401
  );
  assert_eq!(n.server.handle(&format!("{PEER_PREFIX}echo"), "not json").0, 400);
  assert_eq!(n.received.lock().unwrap().len(), 0);
}

// a refusal reaches the caller as PeerRefusal with code and data; a crash leaks nothing
#[test]
fn a_refusal_reaches_the_caller_as_peer_refusal_a_crash_leaks_nothing() {
  let n = net();
  let refusal = n.client.call(B, "refuse", &json!({}), None).unwrap_err();
  assert_eq!(refusal.name(), "PeerRefusal");
  assert_eq!(
    refusal,
    Error::PeerRefusal {
      code: "not-leader".to_string(),
      message: "the sender is not the leader".to_string(),
      data: json!({ "slot": 5 })
    }
  );
  let crash = n.client.call(B, "crash", &json!({}), None).unwrap_err();
  assert_eq!(crash.name(), "PeerRefusal");
  assert_eq!(
    crash,
    Error::PeerRefusal {
      code: "internal".to_string(),
      message: "internal error".to_string(),
      data: Value::Null
    }
  );
  let replies: Vec<String> = n.wire.lock().unwrap().iter().map(|w| w.reply.clone()).collect();
  assert!(!replies.join(",").contains(&KEY_B[2..]));
  // The crash is in the log of the server, with the method and the sender.
  let logs = n.logs.lock().unwrap().clone();
  assert_eq!(logs.len(), 1);
  let line = parse_json(&logs[0]).unwrap();
  assert_eq!(line["msg"], "peer handler failed");
  assert_eq!(line["method"], "crash");
  assert_eq!(line["from"], A);
  assert_eq!(
    line["err"],
    json!({ "name": "Error", "message": format!("internal detail {KEY_B}") })
  );
}

#[test]
fn an_answer_that_was_not_sealed_by_the_peer_for_this_request_is_not_accepted() {
  let n = net();
  n.client.call(B, "echo", &json!({ "n": 1 }), None).unwrap();
  // Replay the first answer for a second request.
  let replayed = n.wire.lock().unwrap()[0].reply.clone();
  let server = Arc::clone(&n.server);
  let http = Arc::new(FnHttp(move |request: &HttpRequest| {
    if pathname(&request.url) == format!("{PEER_PREFIX}pubkey") {
      ok(to_json(&server.public_key_answer().unwrap()))
    } else {
      ok(replayed.clone())
    }
  }));
  let client = client_for(KEY_A, A, &n.clock, http);
  assert_eq!(
    client.call(B, "echo", &json!({ "n": 2 }), None),
    Err(Error::PeerUnreachable(format!("echo to {B}: invalid tag")))
  );
}

#[test]
fn a_peer_whose_public_key_does_not_match_its_configured_address_is_not_talked_to() {
  let calls = Arc::new(Mutex::new(Vec::new()));
  let seen = Arc::clone(&calls);
  let http = Arc::new(FnHttp(move |request: &HttpRequest| {
    seen.lock().unwrap().push(request.url.clone());
    ok(to_json(
      &json!({ "address": B, "publicKey": public_key_of(KEY_OUTSIDER).unwrap() }),
    ))
  }));
  let client = client_for(KEY_A, A, &Arc::new(AtomicI64::new(0)), http);
  let err = client
    .call(B, "echo", &json!({ "secret": SECRET_MARK }), None)
    .unwrap_err();
  assert!(err.to_string().contains("does not match"));
  assert_eq!(
    err,
    Error::PeerUnreachable(format!(
      "echo to {B}: peer returned a public key that does not match its address"
    ))
  );
  // Only the public key was asked for: the request itself was never sent.
  assert_eq!(*calls.lock().unwrap(), vec![format!("{URL_B}{PEER_PREFIX}pubkey")]);
  assert_eq!(
    client.call(&c(), "echo", &json!({}), None),
    Err(Error::PeerUnreachable(format!("{} is not a configured peer", c())))
  );
}

// --- golden vectors: produced by the TypeScript signer ---------------------------------------------
// Made with `signer/src/peer/crypto.ts` (`pairKey`, `signingText`, `makeEnvelope`, `seal`) for the
// public Anvil keys 0 (A) and 1 (B). The two fixed-nonce boxes were made the way `seal` makes them
// (`xchacha20poly1305(key, nonce, aad).encrypt`), with the nonce bytes 01..18 in place of random ones.

const TS_PUBLIC_KEY_A: &str = "0x048318535b54105d4a7aae60c08fc45f9687181b4fdfc625bd1a753fa7397fed753547f11ca8696646f2f3acb08e31016afac23e630c5d11f59f61fef57b0d2aa5";
const TS_PUBLIC_KEY_B: &str = "0x04ba5734d8f7091719471e7f7ed6b9df170dc70cc661ca05e688601ad984f068b0d67351e5f06073092499336ab0839ef8a521afd334e53807205fa2f08eec74f4";
const TS_PAIR_KEY: &str = "36d365af61d72431653ded6a8b898afaa8a41ae19ab1b0f8cbfe35230bb1954d";
const TS_PATH: &str = "/peer/v1/echo";
const TS_FIXED_TS: i64 = 1_700_000_000_000;
const TS_FIXED_NONCE: &str = "00112233445566778899aabbccddeeff";
const TS_PLAINTEXT: &str = "{\"x\":1,\"blob\":\"h\u{e9}llo\",\"amount\":18446744073709551615}";
const TS_BOX_REQ: &str = "0102030405060708090a0b0c0d0e0f101112131415161718e088932c56f478246074001bddcf547c7b1a5b301603637a1c50f2a6952fcee4cc0de8c724a7ac2d8a2c73493b4c36ed945880c781cd42a8c68da574c3760cb520a17a8e59";
const TS_BOX_RES: &str = "0102030405060708090a0b0c0d0e0f101112131415161718e088932c56f478246074001bddcf547c7b1a5b301603637a1c50f2a6952fcee4cc0de8c724a7ac2d8a2c73493b4c36ed945880c781830dc3451bf94529318910435cf3bd6f";
const TS_SIGNING_TEXT: &str = "xmrdex-peer v1\nPOST /peer/v1/echo\nfrom:0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266\nto:0x70997970c51812dc3a010c7d01b50e0d17dc79c8\nts:1700000000000\nnonce:00112233445566778899aabbccddeeff\nbody:1b0e3efd951b2e50e19691886e414c221d5b8808b17048d7ce267af492a2471a";
/// `JSON.stringify` of an envelope made by `makeEnvelope(KEY_A, A, B, publicKeyOf(KEY_B), TS_PATH, TS_PLAINTEXT, 1700000123456)`.
const TS_ENVELOPE: &str = r#"{"v":1,"from":"0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266","to":"0x70997970C51812dc3A010C7d01b50e0d17dc79C8","ts":1700000123456,"nonce":"0f9042e327e21e0539e061a7381f7f85","box":"454a289e646bfd2657b573dc836103ad6482c643f83cac1d64329024e1cbe9d64cf95c8bfaf6385d1a20551d34de0010b29de54c8bfffbbd6b8622dcb80eb30ec8ec86ca9d94d729592e0b1bd45fc3a10e7720054edc52df5212fd2bbe","sig":"0x2d2422048f3629a66dd05b7519ee206f3317da8bd01d5e4e6590f0db4c4010c06775efba40e6594e979575e91d17a739dce1dacae9034090187a8e361bc8e7f01c"}"#;
const TS_ENVELOPE_TS: i64 = 1_700_000_123_456;
/// `seal(key, 'res', TS_PATH, envelope, TS_ANSWER_PLAIN)` for the envelope above.
const TS_ANSWER_PLAIN: &str =
  r#"{"ok":true,"result":{"got":{"x":1},"sender":"0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"}}"#;
const TS_ANSWER_BOX: &str = "022500461e48db5802bb83d66ce9e02694e94eb10de979a1b51b6592163e9e8eb11099ab9e682962a0056bec9b1cc4e1c1bca436feed4c07d5da11e9f42b6d879bf91e339eec489e3ce7ef1a0bb108794b2f1dca53dd26e0183c95caa53fc940bda42e6eba886ed2080ee0d3499df062395f9d74b52fc3ac1c7b9859a6b911aa1c9f";

fn ts_key() -> [u8; 32] {
  <[u8; 32]>::try_from(hex::decode(TS_PAIR_KEY).unwrap().as_slice()).unwrap()
}
fn ts_routing() -> Routing {
  Routing {
    from: A.to_string(),
    to: B.to_string(),
    ts: TS_FIXED_TS,
    nonce: TS_FIXED_NONCE.to_string(),
  }
}

#[test]
fn golden_pair_key_and_public_keys() {
  assert_eq!(public_key_of(KEY_A).unwrap(), TS_PUBLIC_KEY_A);
  assert_eq!(public_key_of(KEY_B).unwrap(), TS_PUBLIC_KEY_B);
  assert_eq!(crate::peer::crypto::address_of_public_key(TS_PUBLIC_KEY_A).unwrap(), A);
  assert_eq!(hex::encode(pair_key(KEY_A, TS_PUBLIC_KEY_B).unwrap()), TS_PAIR_KEY);
  assert_eq!(hex::encode(pair_key(KEY_B, TS_PUBLIC_KEY_A).unwrap()), TS_PAIR_KEY);
}

#[test]
fn golden_seal_with_a_fixed_nonce_gives_the_same_bytes() {
  let nonce: [u8; 24] = std::array::from_fn(|i| u8::try_from(i + 1).unwrap());
  assert_eq!(
    seal_with_nonce(&ts_key(), Direction::Req, TS_PATH, &ts_routing(), TS_PLAINTEXT, &nonce).unwrap(),
    TS_BOX_REQ
  );
  assert_eq!(
    seal_with_nonce(&ts_key(), Direction::Res, TS_PATH, &ts_routing(), TS_PLAINTEXT, &nonce).unwrap(),
    TS_BOX_RES
  );
}

#[test]
fn golden_open_opens_the_typescript_boxes() {
  assert_eq!(
    open(&ts_key(), Direction::Req, TS_PATH, &ts_routing(), TS_BOX_REQ).unwrap(),
    TS_PLAINTEXT
  );
  assert_eq!(
    open(&ts_key(), Direction::Res, TS_PATH, &ts_routing(), TS_BOX_RES).unwrap(),
    TS_PLAINTEXT
  );
  // A box is bound to its direction, its path and every routing field.
  let invalid = Err(Error::other("invalid tag"));
  assert_eq!(
    open(&ts_key(), Direction::Res, TS_PATH, &ts_routing(), TS_BOX_REQ),
    invalid
  );
  assert_eq!(
    open(&ts_key(), Direction::Req, "/peer/v1/other", &ts_routing(), TS_BOX_REQ),
    invalid
  );
  assert_eq!(
    open(
      &ts_key(),
      Direction::Req,
      TS_PATH,
      &Routing {
        ts: TS_FIXED_TS + 1,
        ..ts_routing()
      },
      TS_BOX_REQ
    ),
    invalid
  );
  assert_eq!(
    open(
      &ts_key(),
      Direction::Req,
      TS_PATH,
      &Routing {
        nonce: "0".repeat(32),
        ..ts_routing()
      },
      TS_BOX_REQ
    ),
    invalid
  );
  assert_eq!(
    open(
      &ts_key(),
      Direction::Req,
      TS_PATH,
      &Routing {
        from: B.to_string(),
        ..ts_routing()
      },
      TS_BOX_REQ
    ),
    invalid
  );
  assert_eq!(
    open(&[7u8; 32], Direction::Req, TS_PATH, &ts_routing(), TS_BOX_REQ),
    invalid
  );
  // The addresses enter in lower case: their spelling does not matter.
  assert_eq!(
    open(
      &ts_key(),
      Direction::Req,
      TS_PATH,
      &Routing {
        from: A.to_lowercase(),
        to: B.to_lowercase(),
        ..ts_routing()
      },
      TS_BOX_REQ
    )
    .unwrap(),
    TS_PLAINTEXT
  );
}

#[test]
fn golden_signing_text() {
  assert_eq!(signing_text(TS_PATH, &ts_routing(), TS_BOX_REQ), TS_SIGNING_TEXT);
}

#[test]
fn golden_envelope_is_parsed_verified_opened_and_written_back_byte_for_byte() {
  let e = Envelope::parse(TS_ENVELOPE).unwrap();
  assert_eq!(e.ts, TS_ENVELOPE_TS);
  assert_eq!(e.to_json(), TS_ENVELOPE);
  assert_eq!(verify_envelope(TS_PATH, &e), Some(TS_PUBLIC_KEY_A.to_string()));
  assert_eq!(verify_envelope("/peer/v1/other", &e), None);
  assert_eq!(
    open(&ts_key(), Direction::Req, TS_PATH, &e.routing(), &e.r#box).unwrap(),
    TS_PLAINTEXT
  );
  // The signature is deterministic (RFC 6979): Rust signs the same text to the same bytes.
  assert_eq!(
    eth::sign_message(KEY_A, &signing_text(TS_PATH, &e.routing(), &e.r#box)).unwrap(),
    e.sig
  );
  assert_eq!(
    open(&ts_key(), Direction::Res, TS_PATH, &e.routing(), TS_ANSWER_BOX).unwrap(),
    TS_ANSWER_PLAIN
  );
}

#[test]
fn golden_a_rust_server_serves_the_typescript_envelope() {
  let n = net();
  n.clock.store(TS_ENVELOPE_TS, Ordering::SeqCst);
  let (status, reply) = n.server.handle(TS_PATH, TS_ENVELOPE);
  assert_eq!(status, 200);
  let reply = parse_json(&reply).unwrap();
  assert_eq!(reply.as_object().unwrap().keys().collect::<Vec<_>>(), vec!["box"]);
  let e = Envelope::parse(TS_ENVELOPE).unwrap();
  let answer = open(
    &ts_key(),
    Direction::Res,
    TS_PATH,
    &e.routing(),
    reply["box"].as_str().unwrap(),
  )
  .unwrap();
  assert_eq!(
    answer,
    format!(
      r#"{{"ok":true,"result":{{"got":{{"x":1,"blob":"h{}llo","amount":18446744073709551615}},"sender":"{A}"}}}}"#,
      '\u{e9}'
    )
  );
  assert_eq!(*n.received.lock().unwrap(), vec![parse_json(TS_PLAINTEXT).unwrap()]);
  // The same envelope a second time is a replay.
  assert_eq!(
    n.server.handle(TS_PATH, TS_ENVELOPE),
    (409, r#"{"error":"nonce already used"}"#.to_string())
  );
}

/// Prints an envelope and a sealed answer made by this code (`cargo test rust_made -- --nocapture`), to
/// be checked by hand against the TypeScript `verifyEnvelope`, `open` and `PeerServer.handle`.
#[test]
fn rust_made_envelope_for_the_typescript_signer() {
  let path = format!("{PEER_PREFIX}echo");
  let plaintext = "{\"x\":1,\"blob\":\"h\u{e9}llo\",\"amount\":18446744073709551615}";
  let (envelope, key) = make_envelope(KEY_A, A, B, TS_PUBLIC_KEY_B, &path, plaintext, 1_700_000_222_000).unwrap();
  let answer = seal(
    &key,
    Direction::Res,
    &path,
    &envelope.routing(),
    r#"{"ok":true,"result":{"from":"rust"}}"#,
  )
  .unwrap();
  println!("RUST_ENVELOPE {}", envelope.to_json());
  println!("RUST_ANSWER_BOX {answer}");
  assert_eq!(key, ts_key());
  assert_eq!(verify_envelope(&path, &envelope), Some(TS_PUBLIC_KEY_A.to_string()));
  assert_eq!(envelope.nonce.len(), 32);
  assert_eq!(envelope.r#box.len(), (24 + plaintext.len() + 16) * 2);
  assert_eq!(
    open(&key, Direction::Req, &path, &envelope.routing(), &envelope.r#box).unwrap(),
    plaintext
  );
}

// --- details the TypeScript tests do not reach -----------------------------------------------------

#[test]
fn envelope_check_is_the_one_of_is_envelope() {
  let base = parse_json(TS_ENVELOPE).unwrap();
  let with = |key: &str, value: Value| {
    let mut v = base.clone();
    v.as_object_mut().unwrap().insert(key.to_string(), value);
    Envelope::from_value(&v)
  };
  let without = |key: &str| {
    let mut v = base.clone();
    v.as_object_mut().unwrap().shift_remove(key);
    Envelope::from_value(&v)
  };
  assert!(Envelope::from_value(&base).is_some());
  assert!(with("extra", json!([1, 2])).is_some());
  // `e.v === 1` and a safe integer `ts`: the number, in any spelling; never a string.
  assert!(with("v", parse_json("1.0").unwrap()).is_some());
  assert!(with("v", json!(2)).is_none());
  assert!(with("v", json!("1")).is_none());
  assert!(with("v", json!(true)).is_none());
  assert_eq!(with("ts", parse_json("1e3").unwrap()).unwrap().ts, 1000);
  assert_eq!(with("ts", json!(-5)).unwrap().ts, -5);
  assert_eq!(
    with("ts", json!(9_007_199_254_740_991i64)).unwrap().ts,
    9_007_199_254_740_991
  );
  assert!(with("ts", json!(9_007_199_254_740_992i64)).is_none());
  assert!(with("ts", parse_json("1.5").unwrap()).is_none());
  assert!(with("ts", json!("1700000123456")).is_none());
  assert!(with("from", json!(A[2..])).is_none());
  assert!(with("from", json!(format!("{A}0"))).is_none());
  assert!(with("to", json!("0xzz997970C51812dc3A010C7d01b50e0d17dc79C8")).is_none());
  assert!(with("nonce", json!("0F9042E327E21E0539E061A7381F7F85")).is_none());
  assert!(with("nonce", json!("0f9042e327e21e0539e061a7381f7f8")).is_none());
  assert!(with("box", json!(5)).is_none());
  assert!(with("box", json!("anything, checked later")).is_some());
  assert!(with("sig", json!(format!("0x{}", "A".repeat(130)))).is_some());
  assert!(with("sig", json!(format!("0x{}", "a".repeat(128)))).is_none());
  assert!(with("sig", json!("a".repeat(132))).is_none());
  for key in ["v", "from", "to", "ts", "nonce", "box", "sig"] {
    assert!(without(key).is_none(), "{key}");
  }
  // As `JSON.parse`: the last of two equal keys counts, and a number may be written with an exponent.
  assert!(Envelope::parse(&TS_ENVELOPE.replace("\"v\":1,", "\"v\":2,\"v\":1,")).is_some());
  assert!(Envelope::parse(&TS_ENVELOPE.replace("\"v\":1,", "\"v\":1,\"v\":2,")).is_none());
  assert_eq!(
    Envelope::parse(&TS_ENVELOPE.replace("\"ts\":1700000123456", "\"ts\":1700000123456e0")).unwrap(),
    Envelope::parse(TS_ENVELOPE).unwrap()
  );
  for text in ["null", "[]", "1", "\"x\"", "", "{", "not json"] {
    assert!(Envelope::parse(text).is_none(), "{text}");
  }
}

#[test]
fn open_checks_the_box_and_the_text() {
  let key = ts_key();
  let r = ts_routing();
  let malformed = Err(Error::other("malformed box"));
  assert_eq!(open(&key, Direction::Req, TS_PATH, &r, ""), malformed);
  assert_eq!(open(&key, Direction::Req, TS_PATH, &r, &"ab".repeat(40)), malformed);
  assert_eq!(
    open(&key, Direction::Req, TS_PATH, &r, &format!("{}a", "ab".repeat(41))),
    malformed
  );
  assert_eq!(
    open(&key, Direction::Req, TS_PATH, &r, &TS_BOX_REQ.to_uppercase()),
    malformed
  );
  assert_eq!(
    open(&key, Direction::Req, TS_PATH, &r, &format!("0x{TS_BOX_REQ}")),
    malformed
  );
  assert_eq!(
    open(&key, Direction::Req, TS_PATH, &r, &"ab".repeat(41)),
    Err(Error::other("invalid tag"))
  );
  // An empty text gives 40 bytes: `seal` makes it, `open` does not take it (as in TypeScript).
  let empty = seal(&key, Direction::Req, TS_PATH, &r, "").unwrap();
  assert_eq!(empty.len(), 80);
  assert_eq!(open(&key, Direction::Req, TS_PATH, &r, &empty), malformed);
  // Two seals of the same text differ (random nonce) and both open.
  let (one, two) = (
    seal(&key, Direction::Req, TS_PATH, &r, "{}").unwrap(),
    seal(&key, Direction::Req, TS_PATH, &r, "{}").unwrap(),
  );
  assert_ne!(one, two);
  assert_eq!(open(&key, Direction::Req, TS_PATH, &r, &one).unwrap(), "{}");
  assert_eq!(open(&key, Direction::Req, TS_PATH, &r, &two).unwrap(), "{}");
  // `TextDecoder` drops one byte order mark at the start, and only one.
  let marked = seal(&key, Direction::Req, TS_PATH, &r, "\u{feff}\u{feff}{}").unwrap();
  assert_eq!(open(&key, Direction::Req, TS_PATH, &r, &marked).unwrap(), "\u{feff}{}");
  // Bytes that are not UTF-8 are an error (`fatal: true`).
  use chacha20poly1305::aead::{Aead, KeyInit, Payload};
  let aad = format!(
    "xmrdex-peer v1|req|{TS_PATH}|{}|{}|{TS_FIXED_TS}|{TS_FIXED_NONCE}",
    A.to_lowercase(),
    B.to_lowercase()
  );
  let nonce = [9u8; 24];
  let ct = chacha20poly1305::XChaCha20Poly1305::new(&key.into())
    .encrypt(
      &nonce.into(),
      Payload {
        msg: &[0xff, 0xfe],
        aad: aad.as_bytes(),
      },
    )
    .unwrap();
  let sealed = format!("{}{}", hex::encode(nonce), hex::encode(ct));
  assert_eq!(
    open(&key, Direction::Req, TS_PATH, &r, &sealed),
    Err(Error::other("The encoded data was not valid for encoding utf-8"))
  );
}

#[test]
fn server_answers_have_the_status_codes_and_texts_of_the_typescript_server() {
  let n = net();
  let err = |status: u16, text: &str| (status, format!(r#"{{"error":"{text}"}}"#));
  let t = now(&n);
  assert_eq!(n.server.handle("/peer/v1/echo", "{}"), err(400, "malformed request"));
  assert_eq!(
    direct(&n, |e| Envelope { to: c(), ..e }, "echo", t),
    err(403, "not addressed to this signer")
  );
  assert_eq!(
    direct(&n, |e| Envelope { from: outsider(), ..e }, "echo", t),
    err(403, "unknown sender")
  );
  // The window is checked before the signature, and its two ends are inside it.
  assert_eq!(
    direct(
      &n,
      |e| Envelope {
        ts: e.ts - PEER_WINDOW_MS - 1,
        ..e
      },
      "echo",
      t
    ),
    err(401, "timestamp outside the accepted window")
  );
  assert_eq!(
    direct(&n, |e| Envelope { ts: e.ts - 1, ..e }, "echo", t),
    err(401, "bad signature")
  );
  assert_eq!(direct(&n, |e| e, "echo", t - PEER_WINDOW_MS).0, 200);
  assert_eq!(direct(&n, |e| e, "echo", t + PEER_WINDOW_MS).0, 200);
  // The signature is checked before the method, the method before the signer set.
  assert_eq!(direct(&n, |e| e, "nothing", t), err(404, "unknown method"));
  *n.on_chain.lock().unwrap() = None;
  assert_eq!(direct(&n, |e| e, "nothing", t), err(404, "unknown method"));
  assert_eq!(direct(&n, |e| e, "echo", t), err(403, "bridge not known yet"));
  *n.on_chain.lock().unwrap() = Some(vec![B.to_string()]);
  assert_eq!(
    direct(&n, |e| e, "setup/info", t),
    err(403, "sender is not in the on-chain signer set")
  );
  // The signer set is compared without case.
  *n.on_chain.lock().unwrap() = Some(vec![A.to_lowercase()]);
  assert_eq!(direct(&n, |e| e, "setup/info", t).0, 200);
  // The addresses of the envelope may be in any case: the signature is over their lower-case form.
  assert_eq!(
    direct(
      &n,
      |e| Envelope {
        from: e.from.to_lowercase(),
        to: e.to.to_uppercase().replace("0X", "0x"),
        ..e
      },
      "echo",
      t
    )
    .0,
    200
  );
  // The path of the request is the signed one, also without the prefix: no method is found there.
  let (envelope, _) = make_envelope(KEY_A, A, B, TS_PUBLIC_KEY_B, "/echo", "{}", t).unwrap();
  assert_eq!(
    n.server.handle("/echo", &envelope.to_json()),
    err(404, "unknown method")
  );
  // A body that opens but is not JSON, and a box that is not hex: the nonce is spent, the handler is not run.
  let before = n.received.lock().unwrap().len();
  let (envelope, _) = make_envelope(KEY_A, A, B, TS_PUBLIC_KEY_B, TS_PATH, "not json", t).unwrap();
  assert_eq!(
    n.server.handle(TS_PATH, &envelope.to_json()),
    err(400, "body cannot be opened")
  );
  assert_eq!(
    n.server.handle(TS_PATH, &envelope.to_json()),
    err(409, "nonce already used")
  );
  let routing = Routing {
    from: A.to_string(),
    to: B.to_string(),
    ts: t,
    nonce: "ab".repeat(16),
  };
  let sig = eth::sign_message(KEY_A, &signing_text(TS_PATH, &routing, "XYZ")).unwrap();
  let envelope = Envelope {
    from: routing.from,
    to: routing.to,
    ts: t,
    nonce: routing.nonce,
    r#box: "XYZ".to_string(),
    sig,
  };
  assert_eq!(
    n.server.handle(TS_PATH, &envelope.to_json()),
    err(400, "body cannot be opened")
  );
  assert_eq!(n.received.lock().unwrap().len(), before);
  assert_eq!(
    n.server.public_key_answer().unwrap(),
    json!({ "address": B, "publicKey": TS_PUBLIC_KEY_B })
  );
  assert_eq!(
    to_json(&n.server.public_key_answer().unwrap()),
    format!(r#"{{"address":"{B}","publicKey":"{TS_PUBLIC_KEY_B}"}}"#)
  );
}

#[test]
fn nonces_are_per_sender_and_old_ones_are_pruned() {
  let store = Arc::new(MemoryNonces::default());
  let n = net_from(KEY_A, A, Arc::clone(&store) as Arc<dyn NonceStore>);
  assert_eq!(direct(&n, |e| e, "echo", now(&n)).0, 200);
  assert_eq!(store.rows.lock().unwrap().keys().next().unwrap().0, A.to_lowercase());
  // The same nonce by another sender is another nonce.
  let path = format!("{PEER_PREFIX}echo");
  let (first, _) = make_envelope(KEY_A, A, B, TS_PUBLIC_KEY_B, &path, "{}", now(&n)).unwrap();
  let routing = Routing {
    from: c(),
    ..first.routing()
  };
  let key = pair_key(KEY_C, TS_PUBLIC_KEY_B).unwrap();
  let sealed = seal(&key, Direction::Req, &path, &routing, "{}").unwrap();
  let sig = eth::sign_message(KEY_C, &signing_text(&path, &routing, &sealed)).unwrap();
  let second = Envelope {
    from: c(),
    r#box: sealed,
    sig,
    ..first.clone()
  };
  assert_eq!(n.server.handle(&path, &first.to_json()).0, 200);
  assert_eq!(n.server.handle(&path, &second.to_json()).0, 200);
  assert_eq!(n.server.handle(&path, &second.to_json()).0, 409);
  assert_eq!(store.rows.lock().unwrap().len(), 3);
  // Two windows later the rows are gone at the next accepted request.
  n.clock.fetch_add(2 * PEER_WINDOW_MS + 1, Ordering::SeqCst);
  assert_eq!(direct(&n, |e| e, "echo", now(&n)).0, 200);
  assert_eq!(store.rows.lock().unwrap().len(), 1);
}

#[test]
fn a_failing_nonce_store_is_an_internal_error() {
  let n = net_from(
    KEY_A,
    A,
    Arc::new(MemoryNonces {
      broken: true,
      ..MemoryNonces::default()
    }),
  );
  let path = format!("{PEER_PREFIX}echo");
  let (envelope, _) = make_envelope(KEY_A, A, B, TS_PUBLIC_KEY_B, &path, "{}", now(&n)).unwrap();
  assert_eq!(
    n.server.try_handle(&path, &envelope.to_json()),
    Err(Error::other("database is locked"))
  );
  assert_eq!(
    n.server.handle(&path, &envelope.to_json()),
    (500, r#"{"error":"internal error"}"#.to_string())
  );
  let line = parse_json(&n.logs.lock().unwrap()[0]).unwrap();
  assert_eq!(line["msg"], "request failed");
  assert_eq!(line["err"], "database is locked");
  assert_eq!(n.received.lock().unwrap().len(), 0);
}

type Reply = Box<dyn Fn(&Envelope, &[u8; 32]) -> std::result::Result<HttpResponse, String> + Send + Sync>;

/// A client whose peer B answers the request itself with `reply(envelope, pair key)`.
fn client_with_reply(
  reply: impl Fn(&Envelope, &[u8; 32]) -> std::result::Result<HttpResponse, String> + Send + Sync + 'static,
) -> (PeerClient, Arc<Mutex<Vec<HttpRequest>>>) {
  let requests: Arc<Mutex<Vec<HttpRequest>>> = Arc::default();
  let seen = Arc::clone(&requests);
  let http = Arc::new(FnHttp(move |request: &HttpRequest| {
    seen.lock().unwrap().push(request.clone());
    if pathname(&request.url) == format!("{PEER_PREFIX}pubkey") {
      return ok(to_json(&json!({ "address": B, "publicKey": TS_PUBLIC_KEY_B })));
    }
    let envelope = Envelope::parse(request.body.as_deref().unwrap()).unwrap();
    reply(&envelope, &ts_key())
  }));
  (client_for(KEY_A, A, &Arc::new(AtomicI64::new(T0)), http), requests)
}

fn sealed_reply(
  text: &'static str,
) -> impl Fn(&Envelope, &[u8; 32]) -> std::result::Result<HttpResponse, String> + Send + Sync + 'static {
  move |e, key| {
    ok(to_json(
      &json!({ "box": seal(key, Direction::Res, TS_PATH, &e.routing(), text).unwrap() }),
    ))
  }
}

#[test]
fn client_requests_and_the_public_key_cache() {
  let (client, requests) = client_with_reply(sealed_reply(r#"{"ok":true,"result":[1,2]}"#));
  assert_eq!(client.call(B, "echo", &json!({ "a": 1 }), None).unwrap(), json!([1, 2]));
  assert_eq!(
    client.call(B, "echo", &json!({ "a": 2 }), Some(77)).unwrap(),
    json!([1, 2])
  );
  let requests = requests.lock().unwrap().clone();
  // The public key is asked for once.
  assert_eq!(
    requests
      .iter()
      .map(|r| format!("{} {} {}", r.method, r.url, r.timeout_ms))
      .collect::<Vec<_>>(),
    vec![
      format!("GET {URL_B}/peer/v1/pubkey 1000"),
      format!("POST {URL_B}/peer/v1/echo 1000"),
      format!("POST {URL_B}/peer/v1/echo 77"),
    ]
  );
  assert_eq!(
    requests[1].headers,
    vec![("content-type".to_string(), "application/json".to_string())]
  );
  let sent = requests[1].body.clone().unwrap();
  let envelope = Envelope::parse(&sent).unwrap();
  assert_eq!(envelope.to_json(), sent);
  assert_eq!((envelope.from.as_str(), envelope.to.as_str(), envelope.ts), (A, B, T0));
  assert_eq!(
    open(&ts_key(), Direction::Req, TS_PATH, &envelope.routing(), &envelope.r#box).unwrap(),
    r#"{"a":1}"#
  );
  assert_eq!(Peers::peers(&client), vec![peer(B, URL_B)]);
}

#[test]
fn client_maps_answers_as_the_typescript_client_does() {
  let unreachable = |reason: &str| Err(Error::PeerUnreachable(format!("echo to {B}: {reason}")));
  let call = |reply: Reply| client_with_reply(reply).0.call(B, "echo", &json!({}), None);
  let plain = |status: u16, body: &'static str| -> Reply {
    Box::new(move |_, _| {
      Ok(HttpResponse {
        status,
        body: body.to_string(),
      })
    })
  };
  // No HTTP answer, or an answer that is not a sealed box.
  assert_eq!(
    call(Box::new(|_, _| Err("connection refused".to_string()))),
    unreachable("connection refused")
  );
  assert_eq!(
    call(plain(401, r#"{"error":"bad signature"}"#)),
    unreachable("HTTP 401: bad signature")
  );
  assert_eq!(
    call(plain(500, r#"{"error":5}"#)),
    unreachable("HTTP 500: no sealed answer")
  );
  assert_eq!(call(plain(200, r#"{"box":5,"error":"x"}"#)), unreachable("HTTP 200: x"));
  assert_eq!(call(plain(200, "[]")), unreachable("HTTP 200: no sealed answer"));
  assert_eq!(
    call(plain(200, "null")),
    unreachable("Cannot read properties of null (reading 'box')")
  );
  assert_eq!(
    call(plain(503, "null")),
    unreachable("Cannot read properties of null (reading 'error')")
  );
  assert_eq!(call(plain(200, r#"{"box":"zz"}"#)), unreachable("malformed box"));
  assert!(matches!(call(plain(200, "<html>")), Err(Error::PeerUnreachable(_))));
  // A sealed box under a status other than 200 is not read.
  assert_eq!(
    call(Box::new(|e, key| Ok(HttpResponse {
      status: 201,
      ..sealed_reply(r#"{"ok":true}"#)(e, key)?
    }))),
    unreachable("HTTP 201: no sealed answer")
  );
  // A sealed answer that is not JSON.
  assert!(matches!(
    call(Box::new(sealed_reply("not json"))),
    Err(Error::PeerUnreachable(_))
  ));
  // Sealed answers: `ok === true` gives the result, anything else is a refusal with the defaults.
  assert_eq!(call(Box::new(sealed_reply(r#"{"ok":true}"#))), Ok(Value::Null));
  assert_eq!(
    call(Box::new(sealed_reply(r#"{"ok":true,"result":18446744073709551615}"#))),
    Ok(u128_num(u128::from(u64::MAX)))
  );
  let refused = |code: &str, message: &str, data: Value| {
    Err(Error::PeerRefusal {
      code: code.to_string(),
      message: message.to_string(),
      data,
    })
  };
  assert_eq!(
    call(Box::new(sealed_reply(
      r#"{"ok":false,"code":"busy","message":"later","data":null}"#
    ))),
    refused("busy", "later", Value::Null)
  );
  assert_eq!(
    call(Box::new(sealed_reply(
      r#"{"ok":false,"code":"busy","message":"later","data":[1]}"#
    ))),
    refused("busy", "later", json!([1]))
  );
  assert_eq!(
    call(Box::new(sealed_reply(r#"{"ok":1,"code":5,"message":null}"#))),
    refused("refused", "refused", Value::Null)
  );
  assert_eq!(
    call(Box::new(sealed_reply("{}"))),
    refused("refused", "refused", Value::Null)
  );
  assert_eq!(
    call(Box::new(sealed_reply("[true]"))),
    refused("refused", "refused", Value::Null)
  );
  assert_eq!(
    call(Box::new(sealed_reply("7"))),
    refused("refused", "refused", Value::Null)
  );
  // `null` as the sealed answer: the TypeScript client throws a plain TypeError here, not PeerUnreachable.
  assert_eq!(
    call(Box::new(sealed_reply("null"))),
    Err(Error::other("Cannot read properties of null (reading 'ok')"))
  );
}

#[test]
fn client_checks_the_public_key_answer() {
  let call = |body: &'static str| {
    let http = Arc::new(FnHttp(move |_: &HttpRequest| ok(body.to_string())));
    client_for(KEY_A, A, &Arc::new(AtomicI64::new(T0)), http).call(B, "echo", &json!({}), None)
  };
  let mismatch = Err(Error::PeerUnreachable(format!(
    "echo to {B}: peer returned a public key that does not match its address"
  )));
  assert_eq!(call("{}"), mismatch);
  assert_eq!(call("[]"), mismatch);
  assert_eq!(call(r#"{"publicKey":5}"#), mismatch);
  assert_eq!(call(r#"{"publicKey":"0x04"}"#), mismatch);
  // The compressed form of the right key, and the right key without `0x`, are not taken.
  assert_eq!(
    call(r#"{"publicKey":"0x02ba5734d8f7091719471e7f7ed6b9df170dc70cc661ca05e688601ad984f068b0"}"#),
    mismatch
  );
  assert_eq!(
    call(
      r#"{"publicKey":"04ba5734d8f7091719471e7f7ed6b9df170dc70cc661ca05e688601ad984f068b0d67351e5f06073092499336ab0839ef8a521afd334e53807205fa2f08eec74f4"}"#
    ),
    mismatch
  );
  assert_eq!(
    call("null"),
    Err(Error::PeerUnreachable(format!(
      "echo to {B}: Cannot read properties of null (reading 'publicKey')"
    )))
  );
  // A peer configured with an address that is not in checksum form never matches (`!==`).
  let http = Arc::new(FnHttp(move |_: &HttpRequest| {
    ok(to_json(&json!({ "publicKey": TS_PUBLIC_KEY_B })))
  }));
  let lower = B.to_lowercase();
  let client = PeerClient::new(PeerClientOptions {
    key: KEY_A.to_string(),
    address: A.to_string(),
    peers: vec![peer(&lower, URL_B)],
    run_peers: Some(Vec::new()),
    timeout_ms: 1000,
    now: Arc::new(|| T0),
    http,
  });
  assert_eq!(
    client.call(&lower, "echo", &json!({}), None),
    Err(Error::PeerUnreachable(format!(
      "echo to {lower}: peer returned a public key that does not match its address"
    )))
  );
  assert_eq!(
    client.call(B, "echo", &json!({}), None),
    Err(Error::PeerUnreachable(format!("{B} is not a configured peer")))
  );
  // The run-phase list is what `peers()` gives; `call` reaches every configured peer.
  assert_eq!(client.peers(), Vec::new());
}
