// SPDX-License-Identifier: GPL-3.0-or-later
//! A port of `signer/test/unit/recover.test.ts`.
//! The recovery command: the bridge key of the phrase (known vectors), the admin messages, and the sweep
//! against scripted vault daemons (every refusal leaves nothing signed).
//!
//! After the ported tests: the phrase vectors checked against the TypeScript library, the command line
//! of `recover` replayed from `vectors/admin_cli.json` (see `admin_cli.rs`), and details the TypeScript
//! tests do not reach.

use super::admin_cli::{replay, temp_dir, RECOVER};
use super::testkit::*;
use crate::cli::admin::CliDeps;
use crate::cli::recover::{
  recover, recover_with, recovery_account, recovery_message, sweep_vault, RecoveryCall, RecoveryMessage, SweepDaemon,
  SweepOptions,
};
use crate::evm::eip712::signers_hash;
use crate::evm::{AbiValue, Admin, BridgeMessage, ChainState, Evm};
use crate::http::{Http, HttpRequest, HttpResponse};
use crate::store::{LedgerKind, Store};
use crate::u256::U256;
use crate::util::{parse_json, to_json, Obj};
use crate::xmr::{AddressType, Network};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

// PUBLIC TEST VECTORS of BIP-39 (all-zero entropy and the "legal winner" vector, 24 words). Never use them for anything.
const ZERO_PHRASE: &str = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art";
const LEGAL_PHRASE: &str = "legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth title";
const ZERO_ADDRESS: &str = "0xF278cF59F82eDcf871d630F28EcC8056f25C1cdb";

fn abandon(n: usize) -> String {
  "abandon ".repeat(n)
}

// ---------------------------------------------------------------------------------------------------
// the bridge key of the recovery phrase
// ---------------------------------------------------------------------------------------------------

// is the standard Ethereum account of the phrase (BIP-39 seed, BIP-32, m/44'/60'/0'/0/0): known vectors
#[test]
fn is_the_standard_ethereum_account_of_the_phrase_known_vectors() {
  assert_eq!(recovery_account(ZERO_PHRASE).unwrap().address, ZERO_ADDRESS);
  assert_eq!(
    recovery_account(LEGAL_PHRASE).unwrap().address,
    "0x2f826cb22E80a2c40f149Ecb92b2Fa5ecBf67170"
  );
  let key = recovery_account(ZERO_PHRASE).unwrap().key;
  assert!(
    key.len() == 66
      && key.starts_with("0x")
      && key[2..]
        .bytes()
        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
  );
}

#[test]
fn accepts_the_phrase_as_typed_capitals_line_breaks_and_extra_spaces_do_not_matter() {
  let typed = format!("  {}\n", ZERO_PHRASE.to_uppercase().replace(' ', "  \n"));
  assert_eq!(recovery_account(&typed).unwrap().address, ZERO_ADDRESS);
}

// refuses %s, and the error does not repeat the phrase
#[test]
fn refuses_a_bad_phrase_and_the_error_does_not_repeat_the_phrase() {
  let cases = [
    ("a wrong checksum (last word changed)", format!("{}zoo", abandon(23))),
    ("a word that is not in the list", format!("{}abandonn art", abandon(22))),
    (
      "12 words",
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about".to_string(),
    ),
    ("23 words", format!("{}art", abandon(22))),
    ("nothing", String::new()),
  ];
  for (name, phrase) in cases {
    let message = recovery_account(&phrase)
      .map(|_| String::new())
      .unwrap_or_else(|e| e.to_string());
    assert!(message.contains("recovery phrase"), "{name}: {message}");
    assert!(!message.contains("abandon"), "{name}");
  }
}

#[test]
fn the_command_prints_the_address_and_nothing_of_the_phrase() {
  let lines: Mutex<Vec<String>> = Mutex::new(Vec::new());
  let print = |l: &str| lines.lock().unwrap().push(l.to_string());
  let env = HashMap::new();
  assert_eq!(
    recover(&["address".to_string()], &env, &print, &|| format!("{ZERO_PHRASE}\n")),
    0
  );
  assert_eq!(*lines.lock().unwrap(), vec![ZERO_ADDRESS.to_string()]);
  assert_eq!(recover(&["nonsense".to_string()], &env, &print, &String::new), 1);
}

// ---------------------------------------------------------------------------------------------------
// admin messages of a recovery
// ---------------------------------------------------------------------------------------------------

fn state() -> ChainState {
  let mut state = FakeEvm::new(TEST_KEYS[0], Arc::new(|| 0)).state().unwrap();
  state.admin_nonce = U256::from_u64(7);
  state.epoch = 3;
  state.paused = true;
  state.pause_count = 2;
  state.pending_recovery_id = U256::from_u64(5);
  state
}
const ADMIN: Admin = Admin {
  nonce: U256::from_u64(7),
  deadline: 99,
  epoch: 3,
};

fn obj(v: Value) -> Obj {
  v.as_object().unwrap().clone()
}

#[test]
fn builds_each_kind_for_the_current_nonce_and_epoch_with_the_call_that_proposes_it() {
  let (a, b, c) = (test_address(0), test_address(1), test_address(2));
  let state = state();
  let (upper, lower, view) = (
    format!("0x{}", "AB".repeat(32)),
    format!("0x{}", "ab".repeat(32)),
    format!("0x{}", "cd".repeat(32)),
  );
  let keys = obj(json!({ "spendPub": upper, "viewPriv": view }));
  assert_eq!(
    recovery_message("set-vault-keys", &keys, &state, 99).unwrap(),
    RecoveryMessage {
      message: BridgeMessage::SetVaultKeys {
        spend_pub: lower.clone(),
        view_priv: view.clone(),
        admin: ADMIN
      },
      call: RecoveryCall {
        function: "proposeSetVaultKeys".to_string(),
        args: vec![AbiValue::Bytes32(lower), AbiValue::Bytes32(view)]
      },
    }
  );
  let rotation = obj(json!({ "signers": [a, b, c], "threshold": 2 }));
  let list = vec![a.clone(), b.clone(), c.clone()];
  let addresses = AbiValue::Array(list.iter().cloned().map(AbiValue::Address).collect());
  assert_eq!(
    recovery_message("rotate-signers", &rotation, &state, 99).unwrap(),
    RecoveryMessage {
      message: BridgeMessage::RotateSigners {
        signers_hash: signers_hash(&list),
        threshold: 2,
        admin: ADMIN
      },
      call: RecoveryCall {
        function: "proposeRotateSigners".to_string(),
        args: vec![addresses, AbiValue::Uint(U256::from_u64(2))]
      },
    }
  );
  let recovery = recovery_message("recovery-rotation", &rotation, &state, 99).unwrap();
  assert_eq!(recovery.message.primary_type(), "RecoveryRotation");
  assert_eq!(recovery.call.function, "proposeRecoveryRotation");
  assert_eq!(
    recovery_message("unpause", &Obj::new(), &state, 99).unwrap(),
    RecoveryMessage {
      message: BridgeMessage::Unpause {
        pause_count: 2,
        admin: ADMIN
      },
      call: RecoveryCall {
        function: "proposeUnpause".to_string(),
        args: Vec::new()
      },
    }
  );
  let cancel = recovery_message("cancel-recovery", &Obj::new(), &state, 99).unwrap();
  assert_eq!(
    cancel.message,
    BridgeMessage::CancelRecovery {
      id: U256::from_u64(5),
      admin: ADMIN
    }
  );
}

// refuses %s
#[test]
fn refuses_a_malformed_admin_message() {
  let (a, b) = (test_address(0), test_address(1));
  let cases = [
    ("an unknown kind", "set-limits", json!({})),
    (
      "vault keys that are not 32 bytes",
      "set-vault-keys",
      json!({ "spendPub": "0x12", "viewPriv": format!("0x{}", "cd".repeat(32)) }),
    ),
    (
      "a signer list with a bad address",
      "rotate-signers",
      json!({ "signers": [a, "0x12"], "threshold": 2 }),
    ),
    (
      "an empty signer list",
      "rotate-signers",
      json!({ "signers": [], "threshold": 1 }),
    ),
    (
      "a signer twice",
      "recovery-rotation",
      json!({ "signers": [a, a], "threshold": 2 }),
    ),
    (
      "a threshold above the set",
      "rotate-signers",
      json!({ "signers": [a, b], "threshold": 3 }),
    ),
    (
      "a threshold of zero",
      "rotate-signers",
      json!({ "signers": [a, b], "threshold": 0 }),
    ),
  ];
  for (name, kind, input) in cases {
    assert!(recovery_message(kind, &obj(input), &state(), 99).is_err(), "{name}");
  }
}

#[test]
fn unpause_is_only_built_while_the_bridge_is_paused() {
  let mut state = state();
  state.paused = false;
  assert!(recovery_message("unpause", &Obj::new(), &state, 99)
    .unwrap_err()
    .to_string()
    .contains("not paused"));
}

// ---------------------------------------------------------------------------------------------------
// recovery sweep
// ---------------------------------------------------------------------------------------------------

fn token(i: i64) -> String {
  format!("test-only-vault-token-{i}-0123456789abcdef")
}
fn new_vault() -> String {
  xmr_address(77)
}
const FEE: u128 = 2_400_000_000;
const X: u128 = XMR as u128;

#[derive(Clone)]
struct Out {
  pubkey: String,
  amount: u128,
  spent: bool,
  unlocked: bool,
  duplicate: bool,
  coinbase: bool,
  unlock_time: u128,
}
fn out(n: u64, amount: u128) -> Out {
  Out {
    pubkey: hex32(n),
    amount,
    spent: false,
    unlocked: true,
    duplicate: false,
    coinbase: false,
    unlock_time: 0,
  }
}

type Describe = Arc<dyn Fn(Value) -> Value + Send + Sync>;

struct Fake {
  index: i64,
  state: String,
  address: String,
  spend_pub: String,
  threshold: i64,
  outputs: Vec<Out>,
  import_needed: bool,
  synced: bool,
  subaddresses: i64,
  calls: Vec<String>,
  /// Changes what this daemon says the proposal does.
  describe: Describe,
  propose_error: Option<(u16, &'static str)>,
  published: bool,
}
type Daemon = Arc<Mutex<Fake>>;

fn fake(index: i64) -> Daemon {
  let keys = vault_keys();
  let mut spent = out(3, 9 * X);
  spent.spent = true;
  Arc::new(Mutex::new(Fake {
    index,
    state: "ready".to_string(),
    address: keys.address,
    spend_pub: keys.spend_pub,
    threshold: 2,
    import_needed: false,
    synced: true,
    subaddresses: if index == 2 { 12 } else { 0 },
    outputs: vec![out(1, 3 * X), out(2, 4 * X), spent],
    calls: Vec::new(),
    describe: Arc::new(|d| d),
    propose_error: None,
    published: true,
  }))
}
fn fake_with(index: i64, over: impl FnOnce(&mut Fake)) -> Daemon {
  let d = fake(index);
  over(&mut d.lock().unwrap());
  d
}

struct FnHttp<F>(F);
impl<F: Fn(&HttpRequest) -> Result<HttpResponse, String> + Send + Sync> Http for FnHttp<F> {
  fn send(&self, request: &HttpRequest) -> Result<HttpResponse, String> {
    (self.0)(request)
  }
}

fn answer(status: u16, body: Value) -> Result<HttpResponse, String> {
  Ok(HttpResponse {
    status,
    body: to_json(&body),
  })
}

/// `http://<host>/<path>` -> (host, `/<path>`).
fn split_url(url: &str) -> (String, String) {
  let rest = url.strip_prefix("http://").unwrap();
  let (host, path) = rest.split_once('/').unwrap();
  (host.to_string(), format!("/{path}"))
}

/// What one scripted vault daemon answers.
fn serve(daemon: &Daemon, request: &HttpRequest) -> Result<HttpResponse, String> {
  let (_, path) = split_url(&request.url);
  let body = parse_json(request.body.as_deref().unwrap_or("{}")).unwrap();
  let mut d = daemon.lock().unwrap();
  let authorized = request
    .headers
    .iter()
    .any(|(name, value)| name.eq_ignore_ascii_case("authorization") && *value == format!("Bearer {}", token(d.index)));
  if !authorized {
    return answer(401, json!({ "error": { "code": "unauthorized", "message": "no" } }));
  }
  assert!(request.method == "POST" && request.timeout_ms == 180_000);
  assert!(request
    .headers
    .iter()
    .any(|(name, value)| name == "content-type" && value == "application/json"));
  d.calls.push(path.clone());
  let ok = |o: Value| answer(200, o);
  let unspent: Vec<Out> = d.outputs.iter().filter(|o| !o.spent).cloned().collect();
  let spendable: Vec<Out> = unspent
    .iter()
    .filter(|o| o.unlocked && !o.duplicate && !o.coinbase && o.unlock_time == 0)
    .cloned()
    .collect();
  let total = |list: &[Out]| list.iter().map(|o| o.amount).sum::<u128>();
  let description = |amount: u128| {
    json!({
      "amountIn": total(&spendable).to_string(), "amountOut": (total(&spendable) - FEE).to_string(), "fee": FEE.to_string(), "changeAddress": "",
      "changeAmount": (total(&spendable) - amount).to_string(), "extra": "01", "ringSize": 16, "unlockTime": "0",
      "recipients": [{ "address": new_vault(), "amount": (amount - FEE).to_string() }],
      "sources": spendable.iter().map(|o| json!({ "pubkey": o.pubkey, "amount": o.amount.to_string(), "keyImage": hex32(9) })).collect::<Vec<Value>>(),
    })
  };
  match path.as_str() {
    "/v1/status" => ok(json!({ "state": d.state })),
    "/v1/keys" => ok(
      json!({ "address": d.address, "spendPub": d.spend_pub, "viewPriv": vault_keys().view_priv, "threshold": d.threshold, "total": 3, "index": d.index }),
    ),
    "/v1/subaddresses" => {
      d.subaddresses = d.subaddresses.max(body["upTo"].as_i64().unwrap());
      ok(json!({ "highest": d.subaddresses }))
    }
    "/v1/rescan" => ok(json!({ "found": 0 })),
    "/v1/outputs" => {
      let not_duplicate: Vec<Out> = unspent.iter().filter(|o| !o.duplicate).cloned().collect();
      let outputs: Vec<Value> = d
        .outputs
        .iter()
        .map(|o| {
          json!({
            "pubkey": o.pubkey, "amount": o.amount.to_string(), "txid": hex32(0x100), "blockHeight": 400, "spent": o.spent, "unlocked": o.unlocked,
            "duplicate": o.duplicate, "coinbase": o.coinbase, "unlockTime": o.unlock_time.to_string(), "keyImage": hex32(9),
          })
        })
        .collect();
      ok(json!({
        "heights": { "wallet": 500, "daemon": 500, "synced": d.synced }, "importNeeded": d.import_needed, "balance": total(&not_duplicate).to_string(),
        "unlocked": total(&spendable).to_string(), "outputs": outputs,
      }))
    }
    "/v1/keyimages/export" => ok(json!({ "info": "ab" })),
    "/v1/keyimages/import" => {
      d.import_needed = false;
      ok(json!({ "completed": 1 }))
    }
    "/v1/transfer/propose" => {
      if let Some((status, code)) = d.propose_error {
        return answer(status, json!({ "error": { "code": code, "message": "no" } }));
      }
      let amount: u128 = body["destinations"][0]["amount"]
        .as_str()
        .unwrap_or("0")
        .parse()
        .unwrap();
      ok(
        json!({ "proposal": format!("aa{amount:030x}"), "description": description(amount), "amountsByDest": [(amount - FEE).to_string()] }),
      )
    }
    "/v1/transfer/describe" => {
      let amount = u128::from_str_radix(&body["proposal"].as_str().unwrap()[2..], 16).unwrap();
      ok(json!({ "description": (d.describe)(description(amount)) }))
    }
    "/v1/transfer/commit" => ok(json!({ "commitment": format!("c{}", d.index) })),
    "/v1/transfer/share" => ok(json!({ "share": format!("e{}", d.index) })),
    "/v1/transfer/complete" => ok(
      json!({ "txid": hex32(0x7001), "published": d.published, "publishError": if d.published { Value::Null } else { json!("node busy") } }),
    ),
    "/v1/transfer/publish" => {
      d.published = true;
      ok(json!({ "txid": hex32(0x7001) }))
    }
    _ => answer(404, json!({})),
  }
}

/// The scripted daemons as an HTTP client: daemon `i` is at `http://d<i>.test`.
fn daemons_http(daemons: &[Daemon]) -> Arc<dyn Http> {
  let by_host: HashMap<String, Daemon> = daemons
    .iter()
    .map(|d| (format!("d{}.test", d.lock().unwrap().index), Arc::clone(d)))
    .collect();
  Arc::new(FnHttp(move |request: &HttpRequest| {
    serve(&by_host[&split_url(&request.url).0], request)
  }))
}

/// Two (or more) scripted vault daemons at http://d<index>.test.
fn world(daemons: &[Daemon]) -> (SweepOptions, Arc<Mutex<Vec<String>>>) {
  let log: Arc<Mutex<Vec<String>>> = Arc::default();
  let lines = Arc::clone(&log);
  let options = SweepOptions {
    daemons: daemons
      .iter()
      .map(|d| {
        let index = d.lock().unwrap().index;
        SweepDaemon {
          index,
          url: format!("http://d{index}.test"),
          token: token(index),
        }
      })
      .collect(),
    to: new_vault(),
    network: Network::Mainnet,
    max_fee: U256::from_u64(50_000_000_000),
    wait_ms: 50.0,
    poll_ms: Some(5),
    log: Arc::new(move |l: &str| lines.lock().unwrap().push(l.to_string())),
    http: daemons_http(daemons),
    clock: crate::rt::system_clock(),
  };
  (options, log)
}

fn calls(d: &Daemon) -> Vec<String> {
  d.lock().unwrap().calls.clone()
}
fn signing_calls(d: &Daemon) -> Vec<String> {
  calls(d)
    .into_iter()
    .filter(|c| c.contains("commit") || c.contains("share") || c.contains("complete"))
    .collect()
}
fn position(d: &Daemon, path: &str) -> usize {
  calls(d).iter().position(|c| c == path).unwrap()
}
fn big(v: u128) -> U256 {
  U256::from_u128(v)
}

// moves everything spendable in one transaction: the survivor proposes, both describe it themselves,
// then commitments, share, completion
#[test]
fn moves_everything_spendable_in_one_transaction() {
  let (b, c) = (fake(2), fake(3));
  let (options, _) = world(&[b.clone(), c.clone()]);
  let report = sweep_vault(&options).unwrap();
  assert_eq!(report.txid, Some(hex32(0x7001)));
  assert_eq!(
    (report.swept, report.received, report.fee, report.inputs),
    (big(7 * X), big(7 * X - FEE), big(FEE), 2)
  );
  assert!(report.left_behind.is_empty() && report.locked_now.is_zero() && report.complete);
  assert_eq!(report.swept, report.received.checked_add(&report.fee).unwrap());
  assert_eq!(signing_calls(&b), ["/v1/transfer/commit", "/v1/transfer/complete"]);
  assert_eq!(signing_calls(&c), ["/v1/transfer/commit", "/v1/transfer/share"]);
  assert!(calls(&b).contains(&"/v1/transfer/describe".to_string()));
  assert!(calls(&c).contains(&"/v1/transfer/describe".to_string()));
  // The restored daemon got the survivor's route addresses before its outputs were compared.
  assert_eq!(c.lock().unwrap().subaddresses, 12);
  assert!(position(&c, "/v1/subaddresses") < position(&c, "/v1/outputs"));
}

#[test]
fn exchanges_key_images_first_when_a_daemon_misses_them() {
  let (b, c) = (fake(2), fake_with(3, |d| d.import_needed = true));
  sweep_vault(&world(&[b, c.clone()]).0).unwrap();
  assert!(calls(&c).contains(&"/v1/keyimages/import".to_string()));
  assert!(position(&c, "/v1/keyimages/import") < position(&c, "/v1/transfer/commit"));
}

#[test]
fn reports_exactly_what_stays_behind_outputs_that_can_never_be_spent() {
  let make = |i: i64| {
    fake_with(i, |d| {
      let mut duplicate = out(4, 5);
      duplicate.duplicate = true;
      let mut locked = out(5, 6);
      locked.unlock_time = 900;
      locked.unlocked = false;
      let mut reward = out(6, 7);
      reward.coinbase = true;
      reward.unlocked = false;
      d.outputs.extend([duplicate, locked, reward]);
    })
  };
  let report = sweep_vault(&world(&[make(2), make(3)]).0).unwrap();
  let left: Vec<(String, U256, &str)> = report
    .left_behind
    .iter()
    .map(|l| (l.pubkey.clone(), l.amount, l.why.as_str()))
    .collect();
  assert_eq!(
    left,
    [
      (hex32(4), big(5), "repeated one-time key"),
      (hex32(5), big(6), "time-locked output"),
      (hex32(6), big(7), "block reward")
    ]
  );
  assert!(report.swept == big(7 * X) && report.complete);
}

#[test]
fn nothing_to_sweep_is_a_report_not_a_transaction() {
  let make = |i: i64| {
    fake_with(i, |d| {
      let mut spent = out(3, 9 * X);
      spent.spent = true;
      d.outputs = vec![spent];
    })
  };
  let (b, c) = (make(2), make(3));
  let report = sweep_vault(&world(&[b.clone(), c]).0).unwrap();
  assert!(report.txid.is_none() && report.swept.is_zero() && report.complete);
  assert!(signing_calls(&b).is_empty());
}

#[test]
fn a_signed_sweep_the_node_did_not_take_is_published_again() {
  let (b, c) = (fake_with(2, |d| d.published = false), fake(3));
  assert_eq!(
    sweep_vault(&world(&[b.clone(), c]).0).unwrap().txid,
    Some(hex32(0x7001))
  );
  assert!(calls(&b).contains(&"/v1/transfer/publish".to_string()));
}

// a sweep that does not fit one transaction is tried with half; the report says it is partial
#[test]
fn a_sweep_that_does_not_fit_one_transaction_is_tried_with_half() {
  let (b, c) = (fake(2), fake(3));
  let (mut options, log) = world(&[b.clone(), c.clone()]);
  let first = Mutex::new(true);
  let inner = Arc::clone(&options.http);
  options.http = Arc::new(FnHttp(move |request: &HttpRequest| {
    if request.url.ends_with("/v1/transfer/propose") && std::mem::replace(&mut *first.lock().unwrap(), false) {
      return answer(
        422,
        json!({ "error": { "code": "build", "message": "too many inputs" } }),
      );
    }
    inner.send(request)
  }));
  // The scripted daemon describes a half sweep with change, which a real one sends back to the old vault.
  for d in [&b, &c] {
    d.lock().unwrap().describe = Arc::new(|mut d| {
      d["changeAddress"] = json!(vault_keys().address);
      d
    });
  }
  let report = sweep_vault(&options).unwrap();
  assert!(!report.complete);
  assert_eq!(report.received, big(7 * X / 2 - FEE));
  let log = log.lock().unwrap();
  assert!(log.contains(&format!("a sweep of {} could not be built (build: vault daemon /v1/transfer/propose: build: too many inputs); trying half of it", 7 * X)));
  assert!(log
    .iter()
    .any(|l| l.ends_with(" (PARTIAL: run the sweep again after ten blocks)")));
}

type Arrange = Box<dyn Fn(&Daemon, &Daemon, &mut SweepOptions)>;

// refuses %s; no commitment, share or transaction is made
#[test]
fn refuses_a_sweep_that_is_not_safe_no_commitment_share_or_transaction_is_made() {
  fn edit(f: impl Fn(Value) -> Value + Send + Sync + 'static) -> Describe {
    Arc::new(f)
  }
  let refusals: Vec<(&str, Arrange, &[&str])> = vec![
    (
      "a daemon without a key",
      Box::new(|_, c, _| c.lock().unwrap().state = "empty".to_string()),
      &["holds no key"],
    ),
    (
      "a daemon that holds another participant's share than named",
      Box::new(|_, _, o| o.daemons[1].index = 1),
      &["unauthorized", "holds the share"],
    ),
    (
      "daemons of different vaults",
      Box::new(|_, c, _| c.lock().unwrap().spend_pub = hex32(0xbad)),
      &["same vault"],
    ),
    (
      "fewer daemons than the threshold",
      Box::new(|_, _, o| {
        o.daemons.pop();
      }),
      &["needs 2 daemons"],
    ),
    (
      "a destination that is not a valid address",
      Box::new(|_, _, o| o.to = "not-an-address".to_string()),
      &["not a valid address"],
    ),
    (
      "a destination on another network",
      Box::new(|_, _, o| o.to = xmr_address_of(77, Network::Stagenet, AddressType::Standard)),
      &["not a valid address"],
    ),
    (
      "a subaddress as destination",
      Box::new(|_, _, o| o.to = xmr_address_of(77, Network::Mainnet, AddressType::Subaddress)),
      &["primary address"],
    ),
    (
      "the old vault itself as destination",
      Box::new(|_, _, o| o.to = vault_keys().address),
      &["old vault itself"],
    ),
    (
      "a daemon that never catches up with its node",
      Box::new(|_, c, _| c.lock().unwrap().synced = false),
      &["timed out waiting"],
    ),
    (
      "daemons that list different outputs",
      Box::new(|_, c, _| {
        c.lock().unwrap().outputs.pop();
      }),
      &["different vault outputs"],
    ),
    (
      "XMR that is still locked (change of a recent payout)",
      Box::new(|b, c, _| {
        for d in [b, c] {
          let mut locked = out(8, X);
          locked.unlocked = false;
          d.lock().unwrap().outputs.push(locked);
        }
      }),
      &["locked for now"],
    ),
    (
      "a proposal the survivor's daemon refuses because an input is reserved for a payout",
      Box::new(|b, _, _| b.lock().unwrap().propose_error = Some((422, "reserved-input"))),
      &["reserved-input"],
    ),
    (
      "a co-signer whose own rebuild pays somebody else",
      Box::new(|_, c, _| {
        c.lock().unwrap().describe = edit(|mut d| {
          d["recipients"] = json!([{ "address": xmr_address(5), "amount": d["recipients"][0]["amount"] }]);
          d
        })
      }),
      &["does not pay the destination alone"],
    ),
    (
      "a second recipient",
      Box::new(|_, c, _| {
        c.lock().unwrap().describe = edit(|mut d| {
          d["recipients"]
            .as_array_mut()
            .unwrap()
            .push(json!({ "address": xmr_address(5), "amount": "1" }));
          d
        })
      }),
      &["does not pay the destination alone"],
    ),
    (
      "change in a complete sweep",
      Box::new(|_, c, _| {
        c.lock().unwrap().describe = edit(|mut d| {
          let number = |v: &Value| v.as_str().unwrap().parse::<u128>().unwrap();
          d["amountOut"] = json!((number(&d["amountOut"]) + 5).to_string());
          d["fee"] = json!((number(&d["fee"]) - 5).to_string());
          d["changeAmount"] = json!("5");
          d
        })
      }),
      &["amounts do not add up", "leaves change"],
    ),
    (
      "a fee above the limit",
      Box::new(|_, _, o| o.max_fee = U256::from_u128(FEE - 1)),
      &["above the limit"],
    ),
    (
      "a fee that is not inputs minus outputs",
      Box::new(|_, c, _| {
        c.lock().unwrap().describe = edit(|mut d| {
          d["fee"] = json!("1");
          d
        })
      }),
      &["fee is not inputs minus outputs"],
    ),
    (
      "an unlock time",
      Box::new(|_, c, _| {
        c.lock().unwrap().describe = edit(|mut d| {
          d["unlockTime"] = json!("100");
          d
        })
      }),
      &["unlock time"],
    ),
    (
      "an input that is not an unspent vault output",
      Box::new(|_, c, _| {
        c.lock().unwrap().describe = edit(|mut d| {
          d["sources"] = json!([{ "pubkey": hex32(3), "amount": (9 * X).to_string(), "keyImage": "" }]);
          d
        })
      }),
      &["not an unspent output"],
    ),
  ];
  assert_eq!(refusals.len(), 19);
  for (name, arrange, messages) in refusals {
    let (b, c) = (fake(2), fake(3));
    let (mut options, _) = world(&[b.clone(), c.clone()]);
    arrange(&b, &c, &mut options);
    let message = sweep_vault(&options).unwrap_err().to_string();
    assert!(messages.iter().any(|m| message.contains(m)), "{name}: {message}");
    assert!(signing_calls(&b).is_empty() && signing_calls(&c).is_empty(), "{name}");
  }
}

#[test]
fn the_report_and_the_log_contain_no_api_token() {
  let (b, c) = (fake(2), fake(3));
  let (options, log) = world(&[b, c]);
  let text = to_json(&sweep_vault(&options).unwrap().to_value()) + &log.lock().unwrap().join("\n");
  assert!(!text.contains("test-only-vault-token"));
}

// ---------------------------------------------------------------------------------------------------
// Beyond recover.test.ts
// ---------------------------------------------------------------------------------------------------

// The accounts the TypeScript signer (viem `mnemonicToAccount`) derives for public BIP-39 test phrases.
#[test]
fn the_account_of_a_phrase_is_the_one_the_typescript_signer_derives() {
  let all = parse_json(include_str!("vectors/admin_cli.json")).unwrap();
  let accounts = all["accounts"].as_array().unwrap();
  assert_eq!(accounts.len(), 8);
  for account in accounts {
    let phrase = account["phrase"].as_str().unwrap();
    let derived = recovery_account(phrase).unwrap();
    assert_eq!(derived.address, account["address"].as_str().unwrap());
    assert_eq!(crate::eth::address_of_key(&derived.key).unwrap(), derived.address);
    assert!(!format!("{derived:?}").contains(&derived.key[2..]));
  }
}

#[test]
fn the_phrase_must_be_24_words_of_the_english_list_in_ascii() {
  // Twelve valid words are a valid BIP-39 phrase, but not a recovery phrase of the vault.
  let twelve = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
  assert_eq!(
    recovery_account(twelve).unwrap_err().to_string(),
    "the recovery phrase has 24 words"
  );
  assert_eq!(
    recovery_account(&format!("{ZERO_PHRASE} art")).unwrap_err().to_string(),
    "the recovery phrase has 24 words"
  );
  let invalid = "the recovery phrase is not valid: a word is not in the list or the checksum does not match";
  assert_eq!(
    recovery_account(&format!("{}zoo", abandon(23)))
      .unwrap_err()
      .to_string(),
    invalid
  );
  // Tabs, no-break spaces and line separators between the words are white space for JavaScript too.
  assert_eq!(
    recovery_account(&ZERO_PHRASE.replace(' ', "\t\u{a0}\u{2028}"))
      .unwrap()
      .address,
    ZERO_ADDRESS
  );
  // A comma is not white space.
  assert_eq!(
    recovery_account(&ZERO_PHRASE.replace(' ', ", "))
      .unwrap_err()
      .to_string(),
    invalid
  );
}

// The command line of `recover` as the TypeScript command prints, returns and throws (see admin_cli.rs).
#[test]
fn the_recover_command_line_as_the_typescript_command() {
  replay("recover", RECOVER, 35);
}

fn sweep_deps(daemons: &[Daemon]) -> (CliDeps, Arc<Mutex<Vec<String>>>) {
  let mut deps = CliDeps::with_http(daemons_http(daemons));
  let progress: Arc<Mutex<Vec<String>>> = Arc::default();
  let lines = Arc::clone(&progress);
  deps.progress = Arc::new(move |l| lines.lock().unwrap().push(l.to_string()));
  deps.read_file = Arc::new(|path| {
    if path == "/run/token-3" {
      Ok(format!("{}\n", token(3)))
    } else {
      Err(std::io::Error::other("no such file"))
    }
  });
  (deps, progress)
}

fn args(list: &[&str]) -> Vec<String> {
  list.iter().map(|a| a.to_string()).collect()
}

#[test]
fn the_sweep_command_reads_the_tokens_prints_the_report_and_records_the_sweep_when_asked() {
  let (b, c) = (fake(2), fake(3));
  let (deps, progress) = sweep_deps(&[b.clone(), c.clone()]);
  let dir = temp_dir("sweep");
  let data_dir = dir.to_string_lossy().into_owned();
  let token_2 = format!("  {}  ", token(2));
  let env: HashMap<String, String> = [
    ("MONERO_NETWORK", "mainnet"),
    ("RECOVER_VAULT_TOKEN_2", token_2.as_str()),
    ("RECOVER_VAULT_TOKEN_FILE_3", "/run/token-3"),
    ("DATA_DIR", data_dir.as_str()),
  ]
  .into_iter()
  .map(|(k, v)| (k.to_string(), v.to_string()))
  .collect();
  let to = new_vault();
  let lines: Mutex<Vec<String>> = Mutex::new(Vec::new());
  let print = |l: &str| lines.lock().unwrap().push(l.to_string());
  let command = args(&[
    "sweep",
    "--to",
    &to,
    "--daemon",
    "2@http://d2.test/",
    "--daemon",
    "03@http://d3.test",
    "--wait-seconds",
    "0.05",
    "--record",
  ]);
  assert_eq!(recover_with(&command, &env, &print, &String::new, &deps).unwrap(), 0);
  let lines = lines.into_inner().unwrap();
  assert_eq!(lines.len(), 1);
  let proposal = format!("aa{:030x}", 7 * X);
  let expected = [
    "{".to_string(),
    format!("  \"txid\": \"{}\",", hex32(0x7001)),
    format!("  \"swept\": \"{}\",", 7 * X),
    format!("  \"received\": \"{}\",", 7 * X - FEE),
    format!("  \"fee\": \"{FEE}\","),
    "  \"inputs\": 2,".to_string(),
    "  \"leftBehind\": [],".to_string(),
    "  \"lockedNow\": \"0\",".to_string(),
    "  \"complete\": true,".to_string(),
    format!("  \"proposalId\": \"{}\"", crate::util::sha256_hex(proposal.as_bytes())),
    "}".to_string(),
  ];
  assert_eq!(lines[0], expected.join("\n"));
  let keys = vault_keys();
  assert_eq!(
    *progress.lock().unwrap(),
    [
      format!(
        "old vault {} (2 of 3); signing with participants 2, 3; destination {to}",
        keys.address
      ),
      format!(
        "sweep of {} piconero from 2 inputs: {} to the new vault, fee {FEE}",
        7 * X,
        7 * X - FEE
      ),
      format!("sweep broadcast: {}", hex32(0x7001)),
    ]
  );
  // The proposer got the commitments of both and the share of the other, by participant number.
  assert_eq!(signing_calls(&b), ["/v1/transfer/commit", "/v1/transfer/complete"]);
  // --record: the sweep is in this signer's conservation ledger.
  let store = Store::new(&dir.join("signer.sqlite").to_string_lossy(), crate::rt::system_clock()).unwrap();
  let entries = store.ledger_entries(Some(&hex32(0x7001))).unwrap();
  assert_eq!(entries.len(), 1);
  assert_eq!(
    (entries[0].kind, entries[0].amount, entries[0].note.clone()),
    (LedgerKind::Sweep, 7 * X, Some(format!("recovery sweep to {to}")))
  );
  store.close().unwrap();
  let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_partial_sweep_gives_exit_code_3_and_nothing_is_recorded_without_record() {
  let (b, c) = (fake(2), fake(3));
  for d in [&b, &c] {
    d.lock().unwrap().describe = Arc::new(|mut d| {
      d["changeAddress"] = json!(vault_keys().address);
      d
    });
  }
  let (mut deps, progress) = sweep_deps(&[b.clone(), c.clone()]);
  let first = Mutex::new(true);
  let inner = Arc::clone(&deps.http);
  deps.http = Arc::new(FnHttp(move |request: &HttpRequest| {
    if request.url.ends_with("/v1/transfer/propose") && std::mem::replace(&mut *first.lock().unwrap(), false) {
      return answer(
        422,
        json!({ "error": { "code": "build", "message": "too many inputs" } }),
      );
    }
    inner.send(request)
  }));
  let dir = temp_dir("partial");
  let data_dir = dir.to_string_lossy().into_owned();
  let (token_2, token_3) = (token(2), token(3));
  let env: HashMap<String, String> = [
    ("MONERO_NETWORK", "mainnet"),
    ("RECOVER_VAULT_TOKEN_2", token_2.as_str()),
    ("RECOVER_VAULT_TOKEN_3", token_3.as_str()),
    ("DATA_DIR", data_dir.as_str()),
  ]
  .into_iter()
  .map(|(k, v)| (k.to_string(), v.to_string()))
  .collect();
  let to = new_vault();
  let command = args(&[
    "sweep",
    "--to",
    &to,
    "--daemon",
    "2@http://d2.test",
    "--daemon",
    "3@http://d3.test",
    "--wait-seconds",
    "0.05",
  ]);
  let lines: Mutex<Vec<String>> = Mutex::new(Vec::new());
  assert_eq!(
    recover_with(
      &command,
      &env,
      &|l| lines.lock().unwrap().push(l.to_string()),
      &String::new,
      &deps
    )
    .unwrap(),
    3
  );
  assert!(lines.lock().unwrap()[0].contains("\"complete\": false"));
  assert!(progress.lock().unwrap().iter().any(|l| l.contains("trying half of it")));
  assert!(!dir.join("signer.sqlite").exists());
  // No token in what was printed.
  assert!(
    !lines.lock().unwrap().join("\n").contains("test-only-vault-token")
      && !progress.lock().unwrap().join("\n").contains("test-only-vault-token")
  );
  let _ = std::fs::remove_dir_all(&dir);
}

// What the daemons are sent in the two signing rounds: commitments and shares by participant number.
#[test]
fn the_signing_rounds_send_commitments_and_shares_by_participant_number() {
  // The survivor is participant 3 here and proposes; participant 2 is the restored one.
  let (c, b) = (
    fake_with(3, |d| d.subaddresses = 12),
    fake_with(2, |d| d.subaddresses = 0),
  );
  let (mut options, _) = world(&[c.clone(), b.clone()]);
  let bodies: Arc<Mutex<Vec<(String, String)>>> = Arc::default();
  let seen = Arc::clone(&bodies);
  let inner = Arc::clone(&options.http);
  options.http = Arc::new(FnHttp(move |request: &HttpRequest| {
    seen
      .lock()
      .unwrap()
      .push((request.url.clone(), request.body.clone().unwrap()));
    inner.send(request)
  }));
  sweep_vault(&options).unwrap();
  let bodies = bodies.lock().unwrap();
  let body_of = |url: &str| bodies.iter().find(|(u, _)| u == url).unwrap().1.clone();
  let proposal = format!("aa{:030x}", 7 * X);
  assert_eq!(
    body_of("http://d2.test/v1/transfer/share"),
    format!("{{\"proposal\":\"{proposal}\",\"commitments\":{{\"2\":\"c2\",\"3\":\"c3\"}}}}")
  );
  assert_eq!(
    body_of("http://d3.test/v1/transfer/complete"),
    format!(
      "{{\"proposal\":\"{proposal}\",\"commitments\":{{\"2\":\"c2\",\"3\":\"c3\"}},\"shares\":{{\"2\":\"e2\"}}}}"
    )
  );
  assert_eq!(
    body_of("http://d3.test/v1/transfer/propose"),
    format!(
      "{{\"destinations\":[{{\"address\":\"{}\",\"amount\":\"{}\"}}],\"feePayers\":[0]}}",
      new_vault(),
      7 * X
    )
  );
  assert_eq!(body_of("http://d3.test/v1/status"), "{}");
  assert_eq!(signing_calls(&c), ["/v1/transfer/commit", "/v1/transfer/complete"]);
  assert_eq!(signing_calls(&b), ["/v1/transfer/commit", "/v1/transfer/share"]);
}

#[test]
fn an_answer_of_a_daemon_that_is_not_what_was_asked_for_ends_the_sweep() {
  let (b, c) = (fake(2), fake(3));
  let (mut options, _) = world(&[b.clone(), c.clone()]);
  options.http = Arc::new(FnHttp(|_: &HttpRequest| Err("connect ECONNREFUSED".to_string())));
  assert_eq!(
    sweep_vault(&options).unwrap_err().to_string(),
    "vault daemon 2 /v1/status: connect ECONNREFUSED"
  );
  options.http = Arc::new(FnHttp(|_: &HttpRequest| {
    Ok(HttpResponse {
      status: 502,
      body: "<html>".to_string(),
    })
  }));
  assert_eq!(
    sweep_vault(&options).unwrap_err().to_string(),
    "vault daemon 2 /v1/status: HTTP 502, not a JSON object"
  );
  options.http = Arc::new(FnHttp(|_: &HttpRequest| {
    Ok(HttpResponse {
      status: 200,
      body: "[]".to_string(),
    })
  }));
  assert_eq!(
    sweep_vault(&options).unwrap_err().to_string(),
    "vault daemon 2 /v1/status: HTTP 200, not a JSON object"
  );
  options.http = Arc::new(FnHttp(|_: &HttpRequest| {
    Ok(HttpResponse {
      status: 500,
      body: "{}".to_string(),
    })
  }));
  assert_eq!(
    sweep_vault(&options).unwrap_err().to_string(),
    "vault daemon /v1/status: unknown: HTTP 500"
  );
  options.http = Arc::new(FnHttp(|_: &HttpRequest| {
    Ok(HttpResponse {
      status: 200,
      body: "{\"error\":null}".to_string(),
    })
  }));
  assert_eq!(
    sweep_vault(&options).unwrap_err().to_string(),
    "vault daemon /v1/status: unknown: HTTP 200"
  );
  let (same, _) = world(&[fake(2), fake(2)]);
  assert_eq!(
    sweep_vault(&same).unwrap_err().to_string(),
    "two daemons are named with the same participant number"
  );
  assert!(signing_calls(&b).is_empty() && signing_calls(&c).is_empty());
}
