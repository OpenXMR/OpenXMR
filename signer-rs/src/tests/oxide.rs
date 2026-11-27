// SPDX-License-Identifier: GPL-3.0-or-later
//! Port of `signer/test/unit/oxide.test.ts`: the oxide backend's client side with a scripted vault
//! daemon: what it sends, how it maps the daemon's answers and refusals, and that it does not take the
//! daemon's word where it can check. The tests after the line "further cases" have no TypeScript
//! counterpart.

use crate::error::Error;
use crate::http::{Http, HttpRequest, HttpResponse};
use crate::util::{parse_json, to_json};
use crate::vault::backend::{
  Balance, BySigner, Destination, Heights, KeyState, Opened, OutgoingTransfer, SignedTransfer, TxInfo, TxKeyCheck,
  VaultBackend, VaultKeys,
};
use crate::vault::oxide::{OxideVault, OxideVaultOptions};
use crate::xmr::{encode_address, view_pub_from_priv, AddressParts, AddressType, BytesLike, Network};
use curve25519_dalek::edwards::EdwardsPoint;
use curve25519_dalek::scalar::Scalar;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

const SIGNERS: [&str; 3] = [
  "0x1000000000000000000000000000000000000001",
  "0x2000000000000000000000000000000000000002",
  "0x3000000000000000000000000000000000000003",
];
const STRANGER: &str = "0x9000000000000000000000000000000000000009";
/// Test-only token.
const TOKEN: &str = "test-only-vault-token-0123456789abcdef";

struct Sent {
  url: String,
  auth: Option<String>,
  /// The request body as it was sent.
  text: String,
  body: Value,
}

enum Ans {
  /// Status and a JSON body.
  Json(u16, Value),
  /// Status and the body text as it is.
  Raw(u16, String),
  /// No answer: the request fails.
  Fail(&'static str),
}

type Handler = Box<dyn Fn(&Value) -> Ans + Send + Sync>;

/// Daemon and node answer from `answers` (by URL path); anything else is a 404 that is not JSON.
struct Script {
  answers: HashMap<&'static str, Handler>,
  sent: Mutex<Vec<Sent>>,
}

impl Script {
  fn bodies(&self) -> Vec<String> {
    self.sent.lock().unwrap().iter().map(|s| s.text.clone()).collect()
  }
  fn urls(&self) -> Vec<String> {
    self.sent.lock().unwrap().iter().map(|s| s.url.clone()).collect()
  }
  fn count(&self) -> usize {
    self.sent.lock().unwrap().len()
  }
}

impl Http for Script {
  fn send(&self, request: &HttpRequest) -> Result<HttpResponse, String> {
    assert_eq!(request.method, "POST");
    let rest = request.url.split_once("://").unwrap().1;
    let path = &rest[rest.find('/').unwrap()..];
    let text = request.body.clone().unwrap_or_else(|| "{}".to_string());
    let body = parse_json(&text).unwrap();
    let auth = request
      .headers
      .iter()
      .find(|(name, _)| name == "authorization")
      .map(|(_, value)| value.clone());
    self.sent.lock().unwrap().push(Sent {
      url: request.url.clone(),
      auth,
      text,
      body: body.clone(),
    });
    match self.answers.get(path) {
      None => Ok(HttpResponse {
        status: 404,
        body: "not found".to_string(),
      }),
      Some(answer) => match answer(&body) {
        Ans::Json(status, value) => Ok(HttpResponse {
          status,
          body: to_json(&value),
        }),
        Ans::Raw(status, body) => Ok(HttpResponse { status, body }),
        Ans::Fail(why) => Err(why.to_string()),
      },
    }
  }
}

fn h(f: impl Fn(&Value) -> Ans + Send + Sync + 'static) -> Handler {
  Box::new(f)
}
fn ok(body: Value) -> Ans {
  Ans::Json(200, body)
}
fn refused(code: &str, message: &str) -> Ans {
  Ans::Json(422, json!({ "error": { "code": code, "message": message } }))
}

fn options(signers: &[String], me: usize, threshold: i64, http: Arc<dyn Http>) -> OxideVaultOptions {
  OxideVaultOptions {
    vault_url: "http://vault.test:7400".to_string(),
    api_token: TOKEN.to_string(),
    daemon_rpc_url: "http://monerod.test:18081".to_string(),
    network: Network::Mainnet,
    threshold,
    signers: signers.to_vec(),
    self_address: signers[me].clone(),
    peers: signers
      .iter()
      .enumerate()
      .filter(|(i, _)| *i != me)
      .map(|(_, s)| s.clone())
      .collect(),
    offline: Vec::new(),
    ceremony_id: "ceremony-1".to_string(),
    timeout_ms: 1000,
    http,
  }
}

/// A vault backend for signer `me` of `signers` whose daemon and node answer from `answers`.
fn scripted_set(
  signers: &[String],
  me: usize,
  threshold: i64,
  answers: Vec<(&'static str, Handler)>,
) -> (OxideVault, Arc<Script>) {
  let script = Arc::new(Script {
    answers: answers.into_iter().collect(),
    sent: Mutex::new(Vec::new()),
  });
  (
    OxideVault::new(options(signers, me, threshold, script.clone())).unwrap(),
    script,
  )
}

fn signers(n: usize) -> Vec<String> {
  SIGNERS.iter().take(n).map(|s| s.to_string()).collect()
}

/// `scripted(self, answers)` of the TypeScript test: three signers, threshold 2.
fn scripted(me: usize, answers: Vec<(&'static str, Handler)>) -> (OxideVault, Arc<Script>) {
  scripted_set(&signers(3), me, 2, answers)
}

fn by(entries: &[(&str, &str)]) -> BySigner {
  entries.iter().map(|(a, v)| (a.to_string(), v.to_string())).collect()
}

fn strings(list: &[&str]) -> Vec<String> {
  list.iter().map(|s| s.to_string()).collect()
}

fn hex32(n: u64) -> String {
  format!("{n:064x}")
}

/// A valid ed25519 public key: the n-th multiple of the base point (`point` of helpers.ts).
fn point(n: u64) -> String {
  hex::encode(EdwardsPoint::mul_base(&Scalar::from(n + 1)).compress().to_bytes())
}

fn address(network: Network, spend_pub: &str, view_pub: &str) -> String {
  encode_address(&AddressParts {
    network,
    kind: AddressType::Standard,
    spend_pub: BytesLike::Hex(spend_pub),
    view_pub: BytesLike::Hex(view_pub),
    payment_id: None,
  })
  .unwrap()
}

/// A consistent test vault: the view public key in the address belongs to the private view key (`VAULT_KEYS` of helpers.ts).
fn vault_keys() -> VaultKeys {
  let view_priv = format!("{}07", "0".repeat(62));
  let view_pub = hex::encode(view_pub_from_priv(&view_priv).unwrap());
  VaultKeys {
    address: address(Network::Mainnet, &point(1000), &view_pub),
    spend_pub: point(1000),
    view_priv,
  }
}

/// `keysAnswer(over)`: the daemon's `/v1/keys` answer with some fields replaced.
fn keys_answer(over: Value) -> Ans {
  let keys = vault_keys();
  let mut body = json!({ "address": keys.address, "spendPub": keys.spend_pub, "viewPriv": keys.view_priv, "threshold": 2, "total": 3, "index": 2 });
  for (key, value) in over.as_object().unwrap() {
    body[key.as_str()] = value.clone();
  }
  ok(body)
}

fn assert_fail_closed<T: std::fmt::Debug>(r: crate::error::Result<T>, text: &str) {
  let e = r.unwrap_err();
  assert!(e.is_fail_closed(), "{e:?}");
  assert_eq!(e.to_string(), text);
}

fn is_transport<T: std::fmt::Debug>(r: &crate::error::Result<T>) -> bool {
  matches!(r, Err(Error::VaultTransport { .. }))
}

fn daemon_code<T: std::fmt::Debug>(r: crate::error::Result<T>) -> String {
  match r.unwrap_err() {
    Error::VaultDaemon { code, .. } => code,
    other => panic!("not a daemon refusal: {other:?}"),
  }
}

#[test]
fn sends_the_token_with_every_request_and_numbers_the_signers_by_their_place_in_the_sorted_set() {
  let (vault, script) = scripted(
    1,
    vec![
      ("/v1/keyimages/import", h(|_| ok(json!({ "completed": 1 })))),
      ("/v1/transfer/share", h(|_| ok(json!({ "share": "ee" })))),
    ],
  );
  assert!(vault.commit_round());
  let upper = SIGNERS[2].to_uppercase().replace("0X", "0x");
  assert_eq!(
    vault
      .import_sync_data(&by(&[(SIGNERS[0], "aa"), (&upper, "bb")]))
      .unwrap(),
    2
  );
  assert_eq!(
    script.bodies(),
    [r#"{"from":1,"info":"aa"}"#, r#"{"from":3,"info":"bb"}"#]
  );
  assert!(script
    .sent
    .lock()
    .unwrap()
    .iter()
    .all(|s| s.auth.as_deref() == Some("Bearer test-only-vault-token-0123456789abcdef")));
  assert_eq!(
    vault
      .sign_transfer("c0ffee", &by(&[(SIGNERS[0], "a1"), (SIGNERS[1], "a2")]))
      .unwrap(),
    SignedTransfer {
      tx_set: "c0ffee".to_string(),
      share: Some("ee".to_string()),
      txids: Vec::new()
    }
  );
  assert_eq!(
    script.bodies()[2],
    r#"{"proposal":"c0ffee","commitments":{"1":"a1","2":"a2"}}"#
  );
  assert_eq!(script.urls()[2], "http://vault.test:7400/v1/transfer/share");
  // Data from an address outside the set never reaches the daemon.
  let not_a_signer = format!("oxide vault: {STRANGER} is not a signer of this vault");
  assert_fail_closed(vault.import_sync_data(&by(&[(STRANGER, "aa")])), &not_a_signer);
  assert_fail_closed(vault.sign_transfer("c0ffee", &by(&[(STRANGER, "aa")])), &not_a_signer);
  assert_eq!(script.count(), 3);
}

// one signer's refused key-image shares do not stop the import of the others; too few accepted is the daemon's refusal
#[test]
fn one_signers_refused_key_image_shares_do_not_stop_the_import_of_the_others() {
  let answers = || {
    vec![(
      "/v1/keyimages/import",
      h(|b| {
        if b["from"] == json!(2) {
          refused("keyimage-proof", "a key-image share of participant 2 does not verify")
        } else {
          ok(json!({ "completed": 3 }))
        }
      }),
    )]
  };
  // 2-of-3: the shares of one other signer are enough.
  let (vault, script) = scripted(0, answers());
  assert_eq!(
    vault
      .import_sync_data(&by(&[(SIGNERS[1], "aa"), (SIGNERS[2], "bb")]))
      .unwrap(),
    3
  );
  assert_eq!(
    script
      .sent
      .lock()
      .unwrap()
      .iter()
      .map(|s| s.body["from"].clone())
      .collect::<Vec<_>>(),
    [json!(2), json!(3)]
  );
  let e = vault.import_sync_data(&by(&[(SIGNERS[1], "aa")])).unwrap_err();
  assert_eq!(
    e,
    Error::VaultDaemon {
      path: "/v1/keyimages/import".to_string(),
      status: 422,
      code: "keyimage-proof".to_string(),
      daemon_message: "a key-image share of participant 2 does not verify".to_string()
    }
  );
  // A daemon that does not answer is not a refusal: the outcome is unknown and the call fails.
  let (vault, script) = scripted(0, vec![("/v1/keyimages/import", h(|_| Ans::Fail("down")))]);
  let r = vault.import_sync_data(&by(&[(SIGNERS[1], "aa"), (SIGNERS[2], "bb")]));
  assert!(is_transport(&r));
  assert_eq!(r.unwrap_err().to_string(), "vault daemon /v1/keyimages/import: down");
  assert_eq!(script.count(), 1);
}

#[test]
fn refuses_an_inconsistent_signer_set_at_construction() {
  let make = |change: &dyn Fn(&mut OxideVaultOptions)| {
    let script: Arc<dyn Http> = Arc::new(Script {
      answers: HashMap::new(),
      sent: Mutex::new(Vec::new()),
    });
    let mut o = options(&signers(3), 0, 2, script);
    change(&mut o);
    OxideVault::new(o).map(|_| ())
  };
  assert!(make(&|_| {}).is_ok());
  assert_fail_closed(
    make(&|o| o.self_address = STRANGER.to_string()),
    "oxide vault: the signer set is inconsistent",
  );
  assert_fail_closed(
    make(&|o| o.peers = strings(&[SIGNERS[1]])),
    "oxide vault: peers and signer set differ",
  );
  assert_fail_closed(make(&|o| o.threshold = 4), "oxide vault: threshold out of range");
  assert_fail_closed(make(&|o| o.threshold = 0), "oxide vault: threshold out of range");
}

#[test]
fn maps_a_daemon_refusal_to_its_code_and_a_broken_answer_or_no_answer_to_a_transport_error() {
  let (vault, _script) = scripted(
    0,
    vec![
      (
        "/v1/transfer/commit",
        h(|_| refused("reserved-input", "input x is reserved")),
      ),
      ("/v1/transfer/describe", h(|_| ok(json!("not an object")))),
      ("/v1/height", h(|_| Ans::Fail("connection refused"))),
    ],
  );
  let e = vault.sign_commit("c0ffee").unwrap_err();
  assert_eq!(
    e,
    Error::VaultDaemon {
      path: "/v1/transfer/commit".to_string(),
      status: 422,
      code: "reserved-input".to_string(),
      daemon_message: "input x is reserved".to_string()
    }
  );
  assert_eq!(e.name(), "VaultDaemonError");
  assert_eq!(
    e.to_string(),
    "vault daemon /v1/transfer/commit: reserved-input: input x is reserved"
  );
  let e = vault.describe_transfer("c0ffee").unwrap_err();
  assert_eq!(
    e,
    Error::VaultTransport {
      path: "/v1/transfer/describe".to_string(),
      why: "HTTP 200: response is not a JSON object".to_string()
    }
  );
  assert_eq!(e.name(), "VaultTransportError");
  assert_eq!(
    vault.get_height().unwrap_err(),
    Error::VaultTransport {
      path: "/v1/height".to_string(),
      why: "connection refused".to_string()
    }
  );
  // 404, not JSON
  assert_eq!(
    vault.export_sync_data().unwrap_err().to_string(),
    "vault daemon /v1/keyimages/export: HTTP 404: response is not a JSON object"
  );
}

#[test]
fn does_not_accept_vault_keys_whose_address_does_not_belong_to_them_or_a_key_share_for_another_set() {
  let keys = vault_keys();
  let (good, _) = scripted(1, vec![("/v1/keys", h(|_| keys_answer(json!({}))))]);
  assert_eq!(good.get_keys().unwrap(), keys);
  assert_eq!(good.get_address().unwrap(), keys.address);
  // The address everybody else derives from the two public values is the address the daemon reports
  // (`vault_keys` builds it that way; the text is the one the TypeScript helpers give).
  assert_eq!(
    keys.address,
    "4ALgHhHcg8cRhZkMZKhv9z11Pds9ZFKerQVJGEMRZjiqdi5nziSAfM7AR2hJ4aBuQu4JkQtLWx6qe6NZWxW7wkcCL3hSZo9"
  );
  let wrong_set = "the vault daemon holds a key share for another signer set, threshold or position";
  let wrong_keys = "the vault address does not belong to the vault keys";
  for (over, text) in [
    (json!({ "spendPub": hex32(5) }), wrong_keys),
    (json!({ "viewPriv": hex32(9) }), wrong_keys),
    (json!({ "threshold": 3 }), wrong_set),
    (json!({ "total": 5 }), wrong_set),
    (json!({ "index": 1 }), wrong_set),
  ] {
    let (vault, _) = scripted(1, vec![("/v1/keys", h(move |_| keys_answer(over.clone())))]);
    assert_fail_closed(vault.get_keys(), text);
  }
  let view_pub = hex::encode(view_pub_from_priv(&keys.view_priv).unwrap());
  let stagenet = address(Network::Stagenet, &keys.spend_pub, &view_pub);
  let (vault, _) = scripted(
    1,
    vec![("/v1/keys", h(move |_| keys_answer(json!({ "address": stagenet }))))],
  );
  assert_fail_closed(vault.get_keys(), "vault address has an unexpected network or type");
}

// key ceremony, three signers: each stage sends the peers' messages under their participant numbers
#[test]
fn key_ceremony_three_signers_each_stage_sends_the_peers_messages_under_their_participant_numbers() {
  let digest = "dd".repeat(32);
  let d = digest.clone();
  let (vault, script) = scripted(
    1,
    vec![
      ("/v1/keygen/start", h(|_| ok(json!({ "message": "c1" })))),
      (
        "/v1/keygen/shares",
        h(|_| ok(json!({ "shares": { "1": "f1", "3": "f3" } }))),
      ),
      ("/v1/keygen/finish", h(move |_| ok(json!({ "digest": d })))),
      ("/v1/keygen/confirm", h(|_| keys_answer(json!({})))),
    ],
  );
  assert_eq!(vault.ceremony_step(0, &[]).unwrap(), "c1");
  assert_eq!(
    script.bodies()[0],
    r#"{"threshold":2,"total":3,"index":2,"ceremonyId":"ceremony-1"}"#
  );
  // Peers in configuration order are signers 1 and 3.
  assert_eq!(
    vault.ceremony_step(1, &strings(&["a1", "a3"])).unwrap(),
    r#"{"1":"f1","3":"f3"}"#
  );
  assert_eq!(script.bodies()[1], r#"{"commitments":{"1":"a1","3":"a3"}}"#);
  // Stage 2: from each peer's map, the entry made for this signer (participant 2).
  assert_eq!(
    vault
      .ceremony_step(2, &strings(&[r#"{"2":"b1","3":"x"}"#, r#"{"1":"y","2":"b3"}"#]))
      .unwrap(),
    digest
  );
  assert_eq!(script.bodies()[2], r#"{"shares":{"1":"b1","3":"b3"}}"#);
  assert_eq!(
    vault.ceremony_step(3, &[digest.clone(), digest.clone()]).unwrap(),
    "confirmed"
  );
  assert_eq!(script.bodies()[3], format!(r#"{{"digests":["{digest}","{digest}"]}}"#));
  assert_eq!(
    script.urls(),
    ["start", "shares", "finish", "confirm"].map(|s| format!("http://vault.test:7400/v1/keygen/{s}"))
  );
  // A peer that sent nothing for this signer, a missing message, an unknown stage.
  assert_fail_closed(
    vault.ceremony_step(2, &strings(&[r#"{"3":"x"}"#, r#"{"2":"b3"}"#])),
    &format!("key ceremony: peer {} sent no secret share for this signer", SIGNERS[0]),
  );
  assert_fail_closed(
    vault.ceremony_step(2, &strings(&["not json", r#"{"2":"b3"}"#])),
    &format!("key ceremony: peer {} sent no secret share for this signer", SIGNERS[0]),
  );
  assert_fail_closed(
    vault.ceremony_step(1, &strings(&["a1"])),
    "key ceremony: a peer message is missing",
  );
  assert_fail_closed(
    vault.ceremony_step(4, &strings(&["x", "y"])),
    "key ceremony: no such stage",
  );
  assert_eq!(script.count(), 4);
}

// key ceremony: a daemon that lost the ceremony, a refused message and a digest mismatch stop it for good
#[test]
fn key_ceremony_a_lost_ceremony_a_refused_message_and_a_digest_mismatch_stop_it_for_good() {
  let lost = "the vault daemon has no key ceremony at the expected stage (it was restarted, or a step was lost). The ceremony cannot continue: remove the data directory of the signer AND of the vault daemon on EVERY signer and run setup again";
  let failed = "key ceremony failed: no. Remove the data directories of signer and vault daemon on EVERY signer and run setup again";
  for (code, text) in [
    ("ceremony-state", lost),
    ("ceremony", failed),
    ("ceremony-digest", failed),
  ] {
    let (vault, _) = scripted(
      0,
      vec![
        ("/v1/keygen/shares", h(move |_| refused(code, "no"))),
        ("/v1/keygen/confirm", h(move |_| refused(code, "no"))),
      ],
    );
    assert_fail_closed(vault.ceremony_step(1, &strings(&["a", "b"])), text);
    assert_fail_closed(vault.ceremony_step(3, &strings(&["a", "b"])), text);
  }
  // Anything else (the daemon is down, ...) is not final: the caller may try the step again.
  let (vault, _) = scripted(0, vec![("/v1/keygen/start", h(|_| Ans::Fail("down")))]);
  assert!(is_transport(&vault.ceremony_step(0, &[])));
}

#[test]
fn key_ceremony_one_signer_a_single_local_step() {
  let (vault, script) = scripted_set(
    &signers(1),
    0,
    1,
    vec![
      (
        "/v1/keygen/single",
        h(|_| keys_answer(json!({ "threshold": 1, "total": 1, "index": 1 }))),
      ),
      (
        "/v1/status",
        h(|_| ok(json!({ "state": "ready", "network": "mainnet", "threshold": 1, "total": 1 }))),
      ),
    ],
  );
  assert_eq!(vault.ceremony_step(0, &[]).unwrap(), "single");
  assert_eq!(script.urls()[0], "http://vault.test:7400/v1/keygen/single");
  assert_eq!(script.bodies()[0], "{}");
  assert_fail_closed(
    vault.ceremony_step(1, &[]),
    "key ceremony: a single-signer vault has one stage",
  );
  assert_eq!(
    vault.key_state().unwrap(),
    KeyState {
      started: true,
      ready: true,
      threshold: 1,
      total: 1
    }
  );
}

// a completed transaction the node refused is NotBroadcast with its id; a refused completion is the daemon's refusal
#[test]
fn a_completed_transaction_the_node_refused_is_not_broadcast_with_its_id() {
  let txid = hex32(0x99);
  let t = txid.clone();
  let (vault, _) = scripted(
    0,
    vec![(
      "/v1/transfer/complete",
      h(move |_| {
        ok(json!({ "txid": t, "tx": "ab", "keyImages": [], "published": false, "publishError": "node down" }))
      }),
    )],
  );
  let e = vault
    .submit_transfer("c0ffee", &by(&[(SIGNERS[0], "a1")]), &by(&[]))
    .unwrap_err();
  assert_eq!(
    e,
    Error::NotBroadcast {
      txid: txid.clone(),
      reason: "node down".to_string()
    }
  );
  assert_eq!(
    e.to_string(),
    format!("the signed transaction {txid} was not accepted by the node: node down")
  );
  let t = txid.clone();
  let (vault, script) = scripted(
    0,
    vec![
      ("/v1/transfer/complete", h(|_| refused("share", "bad share"))),
      ("/v1/transfer/publish", h(move |_| ok(json!({ "txid": t })))),
    ],
  );
  assert_eq!(
    daemon_code(vault.submit_transfer(
      "c0ffee",
      &by(&[(SIGNERS[0], "a1"), (SIGNERS[1], "a2")]),
      &by(&[(SIGNERS[1], "ee")])
    )),
    "share"
  );
  assert_eq!(
    script.bodies()[0],
    r#"{"proposal":"c0ffee","commitments":{"1":"a1","2":"a2"},"shares":{"2":"ee"}}"#
  );
  // Without commitments: broadcast again what the daemon completed earlier.
  assert_eq!(vault.submit_transfer("c0ffee", &by(&[]), &by(&[])).unwrap(), vec![txid]);
  assert_eq!(script.urls()[1], "http://vault.test:7400/v1/transfer/publish");
  assert_eq!(script.bodies()[1], r#"{"proposal":"c0ffee"}"#);
}

fn description(key_image: &str) -> Value {
  let keys = vault_keys();
  json!({
    "proposalId": hex32(1), "amountIn": "10", "amountOut": "9", "fee": "1", "changeAmount": "4", "changeAddress": keys.address, "ringSize": 16, "unlockTime": "0", "extra": "01",
    "recipients": [{ "address": keys.address, "amount": "5" }], "sources": [{ "pubkey": hex32(2), "amount": "10", "keyImage": key_image }],
  })
}

#[test]
fn refuses_a_proposal_answer_of_an_unexpected_shape_and_a_subaddress_index_out_of_range() {
  let keys = vault_keys();
  let (vault, script) = scripted(
    0,
    vec![
      (
        "/v1/transfer/propose",
        h(|_| ok(json!({ "proposal": "c0ffee", "amountsByDest": ["5"], "description": description("") }))),
      ),
      (
        "/v1/transfer/describe",
        h(|_| ok(json!({ "description": description("") }))),
      ),
    ],
  );
  // A proposal whose input has no key image is not something to sign.
  assert_fail_closed(
    vault.propose_transfer(
      &[Destination {
        address: keys.address.clone(),
        amount: 6,
      }],
      &[0],
    ),
    "the vault daemon answered a proposal of an unexpected shape",
  );
  assert_eq!(
    script.bodies()[0],
    format!(
      r#"{{"destinations":[{{"address":"{}","amount":"6"}}],"feePayers":[0]}}"#,
      keys.address
    )
  );
  let list = vault.describe_transfer("c0ffee").unwrap();
  assert_eq!(list.len(), 1);
  let d = &list[0];
  assert_eq!(
    (
      d.amount_in,
      d.amount_out,
      d.fee,
      d.change_amount,
      d.dummy_outputs,
      d.ring_size,
      d.unlock_time
    ),
    (10, 9, 1, 4, 0, 16, 0)
  );
  assert_eq!(d.payment_id, "0".repeat(16));
  assert_eq!(d.change_address, keys.address);
  assert_eq!(d.extra, "01");
  assert_eq!(
    d.recipients
      .iter()
      .map(|r| (r.address.clone(), r.amount))
      .collect::<Vec<_>>(),
    [(keys.address.clone(), 5)]
  );
  assert_eq!(
    d.sources
      .iter()
      .map(|s| (s.pubkey.clone(), s.amount, s.global_index))
      .collect::<Vec<_>>(),
    [(hex32(2), 10, 0)]
  );
  // (`TransferDescription` has no field for key images: nothing to check for `not.toHaveProperty('keyImages')`.)
  assert_fail_closed(vault.ensure_subaddresses(-1), "subaddress index out of range");
  assert_fail_closed(vault.ensure_subaddresses(1 << 32), "subaddress index out of range");
  assert_eq!(script.count(), 2);
}

// --- further cases (no TypeScript counterpart) ------------------------------------------------------

#[test]
fn a_good_proposal_and_the_small_calls() {
  let (vault, script) = scripted(
    0,
    vec![
      (
        "/v1/transfer/propose",
        h(|_| ok(json!({ "proposal": "C0FFEE", "amountsByDest": ["5", "3"], "description": description(&hex32(7)) }))),
      ),
      ("/v1/transfer/commit", h(|_| ok(json!({ "commitment": "AB" })))),
      ("/v1/transfer/abort", h(|_| ok(json!({ "aborted": true })))),
      (
        "/v1/transfer/release",
        h(|b| ok(json!({ "released": if b["proposal"] == json!("aa") { json!(true) } else { json!("true") } }))),
      ),
      ("/v1/subaddresses", h(|_| ok(json!({ "highest": 40 })))),
      ("/v1/keyimages/export", h(|_| ok(json!({ "info": "0A" })))),
      (
        "/v1/outgoing",
        h(|_| {
          ok(json!({ "transfers": [{ "txid": hex32(3), "height": 12, "amount": "18446744073709551615", "fee": "2" }] }))
        }),
      ),
    ],
  );
  let keys = vault_keys();
  let p = vault
    .propose_transfer(
      &[
        Destination {
          address: keys.address.clone(),
          amount: u64::MAX,
        },
        Destination {
          address: keys.address.clone(),
          amount: 3,
        },
      ],
      &[0, 1],
    )
    .unwrap();
  assert_eq!(
    (
      p.tx_set.as_str(),
      p.fee,
      p.amounts_by_dest.clone(),
      p.key_images.clone()
    ),
    ("c0ffee", 1, vec![5, 3], vec![hex32(7)])
  );
  assert_eq!(
    script.bodies()[0],
    format!(
      r#"{{"destinations":[{{"address":"{a}","amount":"18446744073709551615"}},{{"address":"{a}","amount":"3"}}],"feePayers":[0,1]}}"#,
      a = keys.address
    )
  );
  assert_eq!(vault.sign_commit("c0ffee").unwrap(), "ab");
  vault.sign_abort("").unwrap();
  vault.sign_abort("ab").unwrap();
  assert!(vault.release_transfer("aa").unwrap());
  assert!(!vault.release_transfer("bb").unwrap());
  assert_eq!(vault.ensure_subaddresses(0xffff_ffff).unwrap(), 40);
  assert_eq!(vault.export_sync_data().unwrap(), "0a");
  assert_eq!(
    vault.list_outgoing(10).unwrap(),
    vec![OutgoingTransfer {
      txid: hex32(3),
      height: Some(12),
      amount: u64::MAX,
      fee: 2
    }]
  );
  assert!(vault.list_pool_incoming().unwrap().is_empty());
  vault.persist().unwrap();
  assert_eq!(
    script.bodies()[1..],
    [
      r#"{"proposal":"c0ffee"}"#,
      r#"{"commitment":"ab"}"#,
      r#"{"proposal":"aa"}"#,
      r#"{"proposal":"bb"}"#,
      r#"{"upTo":4294967295}"#,
      "{}",
      r#"{"aboveHeight":10}"#
    ]
  );
  assert_eq!(crate::vault::backend::exclusive(&vault, || 7), 7);
}

#[test]
fn participant_objects_and_the_stage_1_message_are_written_as_javascript_writes_them() {
  // Eleven signers: JavaScript orders the keys "2" and "10" by their number, whatever the order they were set in.
  let set: Vec<String> = (1..=11).map(|i| format!("0x{i:040x}")).collect();
  let shares = r#"{"shares":{"10":"fa","2":"f2","x":1.0,"11":1e21,"1":"f1","4294967295":18446744073709551616,"b":{"3":[1.50,-0,1e-7],"a":"é\n"}}}"#;
  let (vault, script) = scripted_set(
    &set,
    0,
    2,
    vec![
      ("/v1/transfer/share", h(|_| ok(json!({ "share": "ee" })))),
      ("/v1/keygen/shares", h(move |_| Ans::Raw(200, shares.to_string()))),
    ],
  );
  vault
    .sign_transfer("c0ffee", &by(&[(&set[9], "b"), (&set[1], "a"), (&set[0], "c")]))
    .unwrap();
  assert_eq!(
    script.bodies()[0],
    r#"{"proposal":"c0ffee","commitments":{"1":"c","2":"a","10":"b"}}"#
  );
  // The peers in an order that is not the participant order.
  let peers: Vec<String> = set.iter().skip(1).rev().cloned().collect();
  let (vault, script) = {
    let http: Arc<Script> = script.clone();
    let mut o = options(&set, 0, 2, http);
    o.peers = peers.clone();
    (OxideVault::new(o).unwrap(), script)
  };
  let messages: Vec<String> = peers
    .iter()
    .map(|p| format!("m{}", u64::from_str_radix(&p[2..], 16).unwrap()))
    .collect();
  // The text is what `toJson(parseJson(text).shares)` gives in Node.js for the answer above.
  assert_eq!(
    vault.ceremony_step(1, &messages).unwrap(),
    "{\"1\":\"f1\",\"2\":\"f2\",\"10\":\"fa\",\"11\":1e+21,\"x\":1,\"4294967295\":18446744073709551616,\"b\":{\"3\":[1.5,0,1e-7],\"a\":\"é\\n\"}}"
  );
  assert_eq!(
    script.bodies()[1],
    r#"{"commitments":{"2":"m2","3":"m3","4":"m4","5":"m5","6":"m6","7":"m7","8":"m8","9":"m9","10":"m10","11":"m11"}}"#
  );
}

#[test]
fn a_signer_without_a_machine_starts_the_ceremony_as_paper_and_a_partial_peer_list_cannot_run_it() {
  let script = Arc::new(Script {
    answers: [("/v1/keygen/start", h(|_| ok(json!({ "message": "C1" }))))]
      .into_iter()
      .collect(),
    sent: Mutex::new(Vec::new()),
  });
  let mut o = options(&signers(3), 2, 2, script.clone());
  o.offline = strings(&[&SIGNERS[2].to_uppercase().replace("0X", "0x")]);
  let vault = OxideVault::new(o).unwrap();
  assert_eq!(vault.ceremony_step(0, &[]).unwrap(), "c1");
  assert_eq!(
    script.bodies()[0],
    r#"{"threshold":2,"total":3,"index":3,"ceremonyId":"ceremony-1","paper":true}"#
  );
  // Run phase: the offline signer is no peer. The set is accepted, a ceremony is not possible.
  let mut o = options(&signers(3), 0, 2, script.clone());
  o.peers = strings(&[SIGNERS[1]]);
  o.offline = strings(&[SIGNERS[2]]);
  let vault = OxideVault::new(o).unwrap();
  assert_fail_closed(
    vault.ceremony_step(0, &[]),
    "key ceremony: every other signer of the set must be a configured peer",
  );
  // Peers given twice, an offline address outside the set.
  let mut o = options(&signers(3), 0, 2, script.clone());
  o.peers = strings(&[SIGNERS[1], SIGNERS[2], &SIGNERS[1].to_uppercase().replace("0X", "0x")]);
  assert_fail_closed(
    OxideVault::new(o).map(|_| ()),
    "oxide vault: peers and signer set differ",
  );
  let mut o = options(&signers(3), 0, 2, script.clone());
  o.offline = strings(&[STRANGER]);
  assert_fail_closed(
    OxideVault::new(o).map(|_| ()),
    "oxide vault: peers and signer set differ",
  );
  let mut o = options(&signers(3), 0, 2, script.clone());
  o.signers.push(SIGNERS[0].to_uppercase().replace("0X", "0x"));
  assert_fail_closed(
    OxideVault::new(o).map(|_| ()),
    "oxide vault: the signer set is inconsistent",
  );
  assert_eq!(script.count(), 1);
}

#[test]
fn open_checks_the_network_of_node_and_daemon() {
  let run = |nettype: &'static str, network: &'static str, state: &'static str, create: bool| {
    let (vault, _) = scripted(
      0,
      vec![
        (
          "/json_rpc",
          h(move |_| {
            ok(
              json!({ "id": "0", "jsonrpc": "2.0", "result": { "height": 5, "nettype": nettype, "synchronized": true } }),
            )
          }),
        ),
        (
          "/v1/status",
          h(move |_| ok(json!({ "state": state, "network": network }))),
        ),
      ],
    );
    (vault.open(create), vault.key_state())
  };
  assert_eq!(run("fakechain", "mainnet", "ready", false).0.unwrap(), Opened::Opened);
  assert_eq!(run("mainnet", "mainnet", "empty", true).0.unwrap(), Opened::Created);
  assert_fail_closed(
    run("mainnet", "mainnet", "empty", false).0,
    "the vault daemon has no key, but this signer has finished a key ceremony: the daemon lost its data directory",
  );
  assert_fail_closed(
    run("stagenet", "mainnet", "ready", true).0,
    "the node is on network \"stagenet\", configured is mainnet",
  );
  assert_fail_closed(
    run("mainnet", "stagenet", "ready", true).0,
    "the vault daemon is configured for another network",
  );
  assert_eq!(
    run("mainnet", "mainnet", "empty", true).1.unwrap(),
    KeyState {
      started: false,
      ready: false,
      threshold: 2,
      total: 3
    }
  );
  assert_eq!(
    run("mainnet", "mainnet", "ceremony", true).1.unwrap(),
    KeyState {
      started: true,
      ready: false,
      threshold: 2,
      total: 3
    }
  );
}

#[test]
fn outputs_are_sorted_by_height_and_global_index_and_read_strictly() {
  let output = |n: u64, height: i64, global: &str, key_image: &str| {
    json!({
      "pubkey": hex32(n), "amount": "18446744073709551615", "txid": hex32(100 + n), "major": 0, "minor": n, "blockHeight": height, "globalIndex": global,
      "keyImage": key_image, "spent": false, "unlocked": true, "duplicate": n == 3, "unlockTime": "0", "coinbase": n == 2,
    })
  };
  let books = move |outputs: Value| {
    ok(
      json!({ "heights": { "wallet": 30, "daemon": 31, "synced": false }, "outputs": outputs, "balance": "7", "unlocked": "5", "importNeeded": true }),
    )
  };
  let image = hex32(9).to_uppercase();
  let (vault, script) = scripted(
    0,
    vec![(
      "/v1/outputs",
      h(move |_| {
        books(json!([
          output(1, 20, "7", ""),
          output(2, 10, "9", &image),
          output(3, 10, "8", ""),
          output(4, 20, "7", "")
        ]))
      }),
    )],
  );
  let list = vault.list_incoming_outputs(Some(5)).unwrap();
  assert_eq!(
    list.heights,
    Heights {
      wallet: 30,
      daemon: 31,
      synced: false
    }
  );
  assert_eq!(list.outputs.iter().map(|o| o.minor).collect::<Vec<_>>(), [3, 2, 1, 4]);
  let second = &list.outputs[1];
  assert_eq!(
    (
      second.pubkey.clone(),
      second.amount,
      second.txid.clone(),
      second.block_height,
      second.global_index
    ),
    (hex32(2), u64::MAX, hex32(102), 10, 9)
  );
  assert_eq!(
    (second.key_image.clone(), second.spent, second.unlocked, second.frozen),
    (hex32(9), false, true, false)
  );
  assert_eq!(
    (
      second.unlock_time,
      second.transfer_type.as_deref(),
      second.double_spend_seen
    ),
    (Some(0), Some("block"), Some(false))
  );
  assert_eq!(
    (
      list.outputs[0].frozen,
      list.outputs[0].transfer_type.as_deref(),
      list.outputs[0].key_image.as_str()
    ),
    (true, Some("in"), "")
  );
  assert_eq!(
    vault.get_balance().unwrap(),
    Balance {
      balance: 7,
      unlocked: 5,
      import_needed: true
    }
  );
  assert_eq!(script.bodies(), ["{}", "{}"]);
  for (global, text) in [
    ("9007199254740992", "global output index out of range"),
    ("x", "globalIndex: expected a decimal string"),
  ] {
    let (vault, _) = scripted(
      0,
      vec![("/v1/outputs", h(move |_| books(json!([output(1, 20, global, "")]))))],
    );
    assert_fail_closed(vault.list_incoming_outputs(None), text);
  }
  let (vault, _) = scripted(
    0,
    vec![(
      "/v1/outputs",
      h(move |_| books(json!([output(1, 20, "9007199254740991", "abcd")]))),
    )],
  );
  assert_fail_closed(vault.get_balance(), "keyImage: expected 32-byte hex");
}

/// A node that knows transaction `hex32(1)` in block 40 (or in the pool) at chain height 50.
fn node(in_pool: bool) -> Vec<(&'static str, Handler)> {
  vec![
    (
      "/get_transactions",
      h(move |b| {
        if b["txs_hashes"] != json!([hex32(1)]) {
          return ok(json!({ "status": "OK" }));
        }
        let as_json = json!({ "unlock_time": 0, "vin": [{ "key": { "k_image": hex32(5) } }], "extra": [1, 171], "rct_signatures": { "txnFee": 44 } });
        let mut tx =
          json!({ "tx_hash": hex32(1), "in_pool": in_pool, "double_spend_seen": false, "as_json": to_json(&as_json) });
        if !in_pool {
          tx["block_height"] = json!(40);
        }
        ok(json!({ "status": "OK", "txs": [tx] }))
      }),
    ),
    (
      "/json_rpc",
      h(|b| {
        let result = match b["method"].as_str().unwrap() {
          "get_info" => json!({ "height": 50, "nettype": "fakechain", "synchronized": true }),
          "get_block_header_by_height" => {
            json!({ "block_header": { "height": b["params"]["height"], "hash": hex32(0x40) } })
          }
          other => panic!("unexpected method {other}"),
        };
        ok(json!({ "id": "0", "jsonrpc": "2.0", "result": result }))
      }),
    ),
    (
      "/is_key_image_spent",
      h(|_| ok(json!({ "status": "OK", "spent_status": [0, 2] }))),
    ),
  ]
}

#[test]
fn transactions_are_read_from_the_node_and_a_rescan_covers_the_block_of_the_transaction() {
  let mut answers = node(false);
  answers.push(("/v1/rescan", h(|_| ok(json!({})))));
  let (vault, script) = scripted(0, answers);
  assert!(vault.get_txs(&[]).unwrap().is_empty());
  assert_eq!(script.count(), 0);
  let mined = TxInfo {
    txid: hex32(1),
    in_pool: false,
    block_height: Some(40),
    block_hash: Some(hex32(0x40)),
    confirmations: 10,
    key_images: vec![hex32(5)],
    extra: "01ab".to_string(),
    fee: 44,
    unlock_time: 0,
    double_spend_seen: false,
  };
  assert_eq!(vault.get_txs(&[hex32(1)]).unwrap(), vec![mined.clone()]);
  assert_eq!(crate::vault::backend::get_tx(&vault, &hex32(1)).unwrap(), Some(mined));
  assert!(vault.get_txs(&[hex32(2)]).unwrap().is_empty());
  assert_eq!(vault.block_hash(40).unwrap(), hex32(0x40));
  assert_eq!(vault.key_images_spent(&[hex32(5), hex32(6)]).unwrap(), vec![0, 2]);
  let before = script.count();
  vault.rescan_tx(&hex32(1)).unwrap();
  assert_eq!(
    script.urls()[before..],
    [
      "http://monerod.test:18081/get_transactions",
      "http://vault.test:7400/v1/rescan"
    ]
  );
  assert_eq!(script.bodies()[before + 1], r#"{"from":40,"to":40}"#);
  // Requests to the node carry no token of the vault daemon.
  assert_eq!(script.sent.lock().unwrap()[before].auth, None);
  // Unknown to the node, or still in the pool: nothing to scan.
  vault.rescan_tx(&hex32(2)).unwrap();
  assert_eq!(script.count(), before + 3);
  let (vault, script) = scripted(0, node(true));
  vault.rescan_tx(&hex32(1)).unwrap();
  assert_eq!(script.count(), 1);
  let pooled = vault.get_txs(&[hex32(1)]).unwrap();
  assert_eq!(
    (
      pooled[0].in_pool,
      pooled[0].block_height,
      pooled[0].block_hash.clone(),
      pooled[0].confirmations
    ),
    (true, None, None, 0)
  );
}

#[test]
fn the_payment_proof_is_the_proposal_and_a_check_counts_what_it_pays_to_the_address() {
  let keys = vault_keys();
  let other = address(Network::Mainnet, &point(2), &point(3));
  let (mine, theirs) = (keys.address.clone(), other.clone());
  let mut answers = node(false);
  answers.push((
    "/v1/transfer/stored",
    h(|b| {
      ok(if b["txid"] == json!(hex32(1)) {
        json!({ "proposal": "c0ffee" })
      } else {
        json!({ "proposal": null })
      })
    }),
  ));
  answers.push((
    "/v1/payment/check",
    h(move |b| {
      let mut d = description("");
      d["recipients"] = json!([{ "address": mine, "amount": "5" }, { "address": theirs, "amount": "7" }, { "address": mine, "amount": "2" }]);
      ok(json!({ "matches": b["proposal"] == json!("c0ffee"), "description": d }))
    }),
  ));
  let (vault, script) = scripted(0, answers);
  assert_eq!(vault.get_tx_key(&hex32(1), Some("aabb")).unwrap(), "aabb");
  assert_eq!(script.count(), 0);
  assert_eq!(vault.get_tx_key(&hex32(1), Some("")).unwrap(), "c0ffee");
  assert_eq!(vault.get_tx_key(&hex32(1), None).unwrap(), "c0ffee");
  assert_eq!(script.bodies()[1], format!(r#"{{"txid":"{}"}}"#, hex32(1)));
  assert_fail_closed(
    vault.get_tx_key(&hex32(2), None),
    "no proposal is on record for this transaction",
  );
  assert_eq!(
    vault.check_tx_key(&hex32(1), "c0ffee", &keys.address).unwrap(),
    TxKeyCheck {
      received: 7,
      in_pool: false,
      confirmations: 10
    }
  );
  assert_eq!(
    script.bodies().last().unwrap(),
    &format!(r#"{{"proposal":"c0ffee","txid":"{}"}}"#, hex32(1))
  );
  assert_eq!(vault.check_tx_key(&hex32(1), "c0ffee", &other).unwrap().received, 7);
  // A proof that does not fit the transaction pays nothing.
  assert_eq!(
    vault.check_tx_key(&hex32(1), "dd", &keys.address).unwrap(),
    TxKeyCheck {
      received: 0,
      in_pool: false,
      confirmations: 10
    }
  );
  assert_fail_closed(
    vault.check_tx_key(&hex32(2), "c0ffee", &keys.address),
    "the node does not know the transaction",
  );
}

#[test]
fn the_stage_1_message_keeps_the_key_order_and_number_texts_of_javascript() {
  let answer = r#"{"shares":{"4294967294":1,"a":2,"n":[1.5e300,0.000001,123.456,-2.5e-10,9007199254740993.5,1e999,5e-324,123456789012345680000,1E3,120000000000000000000.0,0.1e22,-1e21,0.00000123,true,null],"4294967295":3,"01":4,"0":5,"-1":6,"a":7}}"#;
  let (vault, _) = scripted(
    0,
    vec![("/v1/keygen/shares", h(move |_| Ans::Raw(200, answer.to_string())))],
  );
  // The text is what `toJson(parseJson(text).shares)` gives in Node.js for the answer above.
  assert_eq!(
    vault.ceremony_step(1, &strings(&["a", "b"])).unwrap(),
    r#"{"0":5,"4294967294":1,"a":7,"n":[1.5e+300,0.000001,123.456,-2.5e-10,9007199254740994,null,5e-324,123456789012345680000,1000,120000000000000000000,1e+21,-1e+21,0.00000123,true,null],"4294967295":3,"01":4,"-1":6}"#
  );
  let (vault, _) = scripted(0, vec![("/v1/keygen/shares", h(|_| ok(json!({ "shares": ["f1"] }))))]);
  assert_fail_closed(
    vault.ceremony_step(1, &strings(&["a", "b"])),
    "shares: expected an object",
  );
}
