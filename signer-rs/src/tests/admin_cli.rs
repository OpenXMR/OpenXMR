// SPDX-License-Identifier: GPL-3.0-or-later
//! The operator commands (`cli/admin.rs`) and the command line of `recover` against the TypeScript signer.
//!
//! The TypeScript unit tests never call `admin(...)` (only the integration tests do, against a real
//! chain), so there is no test file to port here. Instead `vectors/admin_cli.json` holds what the
//! TypeScript `admin` and `recover` commands printed, returned or threw for a list of scenarios, recorded
//! by a throwaway vitest file that put the `FakeEvm` and `MockVault` of `test/unit/helpers.ts` under the
//! commands. `play` builds the same scene from the doubles of `testkit.rs` and runs the Rust command;
//! every printed line, exit code, error text, bridge call, vault call, approval key and payout set state
//! must be the same.
//!
//! An error of the bridge client library ends with a paragraph that names the library and its version
//! (`\n\nVersion: viem@...`); the Rust signer gives the first paragraph only.

use super::testkit::*;
use crate::audit::admin_watcher::admin_message;
use crate::cli::admin::{admin_with, bridge_of, failure_line, CliDeps};
use crate::cli::recover::{recover_with, recovery_account};
use crate::config::{load_config, PeerConfig};
use crate::error::Error;
use crate::evm::client::EvmClientOptions;
use crate::evm::eip712::sign_message;
use crate::evm::{AdminAction, DepositChainState, Evm};
use crate::http::{Http, HttpRequest, HttpResponse};
use crate::log::{Level, Logger};
use crate::peer::transport::{PeerServer, PeerServerOptions, PEER_PREFIX};
use crate::rt::Clock;
use crate::store::{LedgerKind, NewPayoutSet, PlanItem, SetInput, SetPlan, SetRole, SetState, Store};
use crate::u256::U256;
use crate::util::{parse_json, to_json};
use crate::vault::backend::{OutgoingTransfer, TxInfo, VaultBackend};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

const T0: i64 = 1_700_000_000_000;
// PUBLIC TEST VECTOR of BIP-39 (all-zero entropy, 24 words). Never use it for anything.
const ZERO_PHRASE: &str = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art";

fn vectors() -> Value {
  parse_json(include_str!("vectors/admin_cli.json")).unwrap()
}

/// A fresh directory in the temporary directory (`mkdtempSync`).
pub(super) fn temp_dir(tag: &str) -> std::path::PathBuf {
  static NEXT: AtomicU64 = AtomicU64::new(0);
  let nanos = std::time::SystemTime::now()
    .duration_since(std::time::UNIX_EPOCH)
    .unwrap()
    .as_nanos();
  let dir = std::env::temp_dir().join(format!(
    "sg-{tag}-{}-{nanos}-{}",
    std::process::id(),
    NEXT.fetch_add(1, Ordering::SeqCst)
  ));
  std::fs::create_dir_all(&dir).unwrap();
  dir
}

fn clock() -> Clock {
  Arc::new(|| T0)
}

struct FnHttp<F>(F);
impl<F: Fn(&HttpRequest) -> Result<HttpResponse, String> + Send + Sync> Http for FnHttp<F> {
  fn send(&self, request: &HttpRequest) -> Result<HttpResponse, String> {
    (self.0)(request)
  }
}

fn set(
  set_id: &str,
  role: SetRole,
  state: SetState,
  ids: &[u64],
  over: impl FnOnce(&mut NewPayoutSet),
) -> NewPayoutSet {
  let mut s = NewPayoutSet {
    set_id: set_id.to_string(),
    role,
    leader: test_address(0),
    slot: 7,
    state,
    plan: SetPlan {
      withdrawals: ids
        .iter()
        .map(|id| PlanItem {
          id: id.to_string(),
          address: xmr_address(*id),
          amount: "1000".to_string(),
        })
        .collect(),
      self_payments: Vec::new(),
    },
    inputs: vec![SetInput {
      pubkey: hex32(1),
      key_image: hex32(2),
    }],
    extra: String::new(),
    fee: 10,
    txset: None,
    complete: false,
    txid: None,
    txid_own: false,
    tx_key: None,
    conflict_txid: None,
    note: None,
  };
  over(&mut s);
  s
}

/// Every number of a JSON value as a string (the two fake bridges record numbers differently).
fn numbers_as_text(v: &Value) -> Value {
  match v {
    Value::Number(n) => json!(n.to_string()),
    Value::Array(list) => Value::Array(list.iter().map(numbers_as_text).collect()),
    Value::Object(map) => Value::Object(map.iter().map(|(k, x)| (k.clone(), numbers_as_text(x))).collect()),
    other => other.clone(),
  }
}

/// Signer `i` (1 or 2) as a peer in memory; `mode` says how its `admin/sign` answers.
fn peer_server(i: usize, mode: &str, evm: &Arc<FakeEvm>) -> Arc<PeerServer> {
  let on_chain = Arc::clone(evm);
  let server = Arc::new(PeerServer::new(PeerServerOptions {
    key: TEST_KEYS[i].to_string(),
    address: test_address(i),
    peers: (0..3)
      .filter(|j| *j != i)
      .map(|j| PeerConfig {
        address: test_address(j),
        url: format!("http://signer{}.test:7100", j + 1),
      })
      .collect(),
    store: Arc::new(Store::new(":memory:", clock()).unwrap()),
    now: clock(),
    log: Logger::new(Level::Error, Some(Arc::new(|_: &str| {}))),
    on_chain_signers: Box::new(move || Some(on_chain.s().chain.signers.clone())),
  }));
  let (mode, evm) = (mode.to_string(), Arc::clone(evm));
  server.register(
    "admin/sign",
    Arc::new(move |body: &Value, _from: &str| {
      let chain = evm.s().chain.clone();
      let message = admin_message(
        body["kind"].as_str().unwrap(),
        &chain,
        body["deadline"].as_str().unwrap().parse().unwrap(),
      )?;
      let by = |key: usize| {
        sign_message(TEST_KEYS[key], &evm.domain, &message).map(|signature| json!({ "signature": signature }))
      };
      match (mode.as_str(), i) {
        ("signs", 1) | ("wrong", 2) => by(i),
        ("refuses", 1) => Err(Error::refusal(
          "not-approved",
          "this operator has not approved that digest",
        )),
        ("refuses", 2) => Ok(json!({ "signature": 5 })),
        ("wrong", 1) => by(3),
        _ => Err(Error::other("unexpected")),
      }
    }),
    false,
  );
  server
}

/// Runs one recorded scenario on the Rust commands and compares everything that was recorded.
fn play(s: &Value) {
  let name = s["name"].as_str().unwrap();
  let dir = temp_dir("cli");
  let data = dir.join("data");
  std::fs::create_dir_all(&data).unwrap();
  let data_dir = data.to_string_lossy().into_owned();
  let mut env = test_env(0, &[("DATA_DIR", Some(data_dir.as_str()))]);
  if let Some(kind) = s["deployments"].as_str() {
    env.remove("BRIDGE_ADDRESS");
    let file = dir.join("deployments.json");
    env.insert("DEPLOYMENTS_FILE".to_string(), file.to_string_lossy().into_owned());
    match kind {
      "valid" => std::fs::write(&file, to_json(&json!({ "bridge": BRIDGE.to_lowercase() }))).unwrap(),
      "invalid" => std::fs::write(&file, to_json(&json!({ "bridge": "0x12" }))).unwrap(),
      "nobridge" => std::fs::write(&file, to_json(&json!({ "oxmr": BRIDGE }))).unwrap(),
      _ => {}
    }
  }
  if let Some(overrides) = s["env"].as_object() {
    for (key, value) in overrides {
      match value.as_str() {
        Some(value) => env.insert(key.clone(), value.to_string()),
        None => env.remove(key),
      };
    }
  }

  let evm = Arc::new(FakeEvm::new(TEST_KEYS[0], clock()));
  let vault = Arc::new(MockVault::new());
  vault.s().commit_round = s["commitRound"].as_bool().unwrap_or(false);
  let need = 30;
  let store_file = data.join("signer.sqlite").to_string_lossy().into_owned();
  let store = Store::new(&store_file, clock()).unwrap();
  match s["fixture"].as_str().unwrap_or("plain") {
    "busy" => {
      {
        let mut e = evm.s();
        e.chain.paused = true;
        e.chain.pause_count = 3;
        e.chain.epoch = 2;
        e.chain.admin_nonce = U256::from_u64(5);
        e.chain.next_admin_action_id = U256::from_u64(7);
        e.chain.pending_recovery_id = U256::from_u64(4);
        let mut action = |id: u64, kind: &str, executable_at: i64, over: &dyn Fn(&mut AdminAction)| {
          let mut a = AdminAction {
            id: U256::from_u64(id),
            kind: kind.to_string(),
            executable_at,
            epoch: 2,
            pause_count: 0,
            threshold: 0,
            signers: Vec::new(),
            spend_pub: ZERO32.to_string(),
            view_priv: ZERO32.to_string(),
          };
          over(&mut a);
          e.admin_actions.insert(U256::from_u64(id), a);
        };
        action(1, "unpause", 1_699_999_000, &|a| a.pause_count = 3);
        action(2, "rotate-signers", 1_700_000_600, &|a| {
          a.signers = vec![test_address(3), test_address(0)];
          a.threshold = 2;
        });
        action(4, "recovery-rotation", 1_700_001_200, &|a| {
          a.signers = vec![test_address(1)];
          a.threshold = 1;
        });
        action(5, "set-vault-keys", 1_700_000_600, &|a| {
          a.epoch = 1;
          a.spend_pub = format!("0x{}", "11".repeat(32));
          a.view_priv = format!("0x{}", "22".repeat(32));
        });
        action(6, "set-limits", 0, &|_| {});
      }
      store.set_meta("admin_approved_id:2", "x").unwrap();
      store.set_meta("admin_signed_unpause:3:2", "digest").unwrap();
      store
        .set_meta(&format!("admin_approved:0x{}", "aa".repeat(32)), "then")
        .unwrap();
      store
        .set_meta(
          &format!("admin_requested:0x{}", "bb".repeat(32)),
          &format!("unpause requested by {}", test_address(1)),
        )
        .unwrap();
      store
        .ledger_funding("fund:1", 100 * u128::from(XMR), "opening")
        .unwrap();
      store
        .ledger_deposit(&hex32(1), 5 * u128::from(XMR), Some("a deposit"))
        .unwrap();
      for i in 0..22u128 {
        store
          .ledger_fact(LedgerKind::Observed, &format!("seen:{i}"), i + 1, None)
          .unwrap();
      }
      store
        .record_set(
          &set("set-1", SetRole::Leader, SetState::Signing, &[1, 2], |x| {
            x.txset = Some("aabb".to_string())
          }),
          2 * u128::from(XMR),
        )
        .unwrap();
      let conflicted = set("set-2", SetRole::Cosigner, SetState::Conflicted, &[3], |x| {
        x.txid = Some(hex32(0x51));
        x.conflict_txid = Some(hex32(0x52));
        x.note = Some("conflict seen".to_string());
      });
      store.record_set(&conflicted, u128::from(XMR)).unwrap();
      let observed = set("set-3", SetRole::Observer, SetState::Signed, &[4], |x| {
        x.txset = Some("ccdd".to_string());
        x.txid = Some(hex32(0x53));
      });
      store.record_set(&observed, u128::from(XMR)).unwrap();
      let paid = set("set-4", SetRole::Leader, SetState::Paid, &[5], |x| {
        x.txset = Some("eeff".to_string());
        x.txid = Some(hex32(0x54));
      });
      store.record_set(&paid, u128::from(XMR)).unwrap();
    }
    "fund" => {
      let a = output(1, |o| {
        o.minor = 0;
        o.txid = hex32(0xf1);
        o.block_height = 50;
      });
      let b = output(2, |o| {
        o.minor = 0;
        o.txid = hex32(0xf1);
        o.block_height = 50;
        o.amount = 3 * XMR;
      });
      vault.s().outputs = vec![a.clone(), b];
      vault.confirm(&a);
    }
    "rebuild" => {
      let outputs = vec![
        output(1, |o| o.block_height = 50),
        output(2, |o| o.block_height = 50),
        output(3, |o| o.block_height = 95),
      ];
      vault.s().outputs = outputs.clone();
      for o in &outputs {
        vault.confirm(o);
      }
      evm
        .s()
        .deposits
        .insert(format!("0x{}", outputs[0].pubkey), DepositChainState::Minted);
      vault.s().outgoing = vec![OutgoingTransfer {
        txid: hex32(0x91),
        height: Some(60),
        amount: XMR,
        fee: 1000,
      }];
    }
    _ => {}
  }
  store.close().unwrap();
  {
    let chain = &s["chain"];
    let mut e = evm.s();
    if let Some(paused) = chain["paused"].as_bool() {
      e.chain.paused = paused;
    }
    if let Some(count) = chain["pauseCount"].as_u64() {
      e.chain.pause_count = count;
    }
    if let Some(id) = chain["pendingRecoveryId"].as_u64() {
      e.chain.pending_recovery_id = U256::from_u64(id);
    }
    if chain["signersWithRecovery"] == true {
      e.chain.signers = vec![
        test_address(0),
        test_address(1),
        recovery_account(ZERO_PHRASE).unwrap().address,
      ];
    }
  }
  if s["failRelease"] == true {
    vault.fail("release_transfer", Error::other("vault daemon down"));
  }
  if let Some(tx) = s["conflictTx"].as_object() {
    let info = TxInfo {
      txid: hex32(0x52),
      in_pool: tx["inPool"].as_bool().unwrap(),
      block_height: Some(60),
      block_hash: Some(hex32(1)),
      confirmations: need + tx["offset"].as_i64().unwrap(),
      key_images: Vec::new(),
      extra: String::new(),
      fee: 1,
      unlock_time: 0,
      double_spend_seen: false,
    };
    vault.s().txs.insert(hex32(0x52), info);
  }

  // Peers: signer 2 and signer 3 in memory.
  let mode = s["peers"].as_str().unwrap_or("down").to_string();
  let servers: HashMap<String, Arc<PeerServer>> = [1usize, 2]
    .into_iter()
    .map(|i| (format!("signer{}.test", i + 1), peer_server(i, &mode, &evm)))
    .collect();
  let http: Arc<dyn Http> = Arc::new(FnHttp(move |request: &HttpRequest| {
    let rest = request.url.strip_prefix("http://").unwrap();
    let (host_port, path) = rest.split_once('/').unwrap();
    let host = host_port.split(':').next().unwrap();
    let up = mode != "down" && !(mode == "signs" && host == "signer3.test");
    let server = match servers.get(host) {
      Some(server) if up => server,
      _ => return Err("connect ECONNREFUSED".to_string()),
    };
    let path = format!("/{path}");
    if path == format!("{PEER_PREFIX}pubkey") {
      return Ok(HttpResponse {
        status: 200,
        body: to_json(&server.public_key_answer().unwrap()),
      });
    }
    let (status, body) = server.handle(&path, request.body.as_deref().unwrap());
    Ok(HttpResponse { status, body })
  }));

  let (factory_evm, factory_vault) = (Arc::clone(&evm), Arc::clone(&vault));
  let progress: Arc<Mutex<Vec<String>>> = Arc::default();
  let progress_lines = Arc::clone(&progress);
  let deps = CliDeps {
    http,
    clock: clock(),
    sleep: Arc::new(|ms| panic!("no scenario waits, but a sleep of {ms} ms was asked for")),
    evm: Arc::new(move |o: EvmClientOptions| {
      assert_eq!(o.bridge, BRIDGE);
      assert_eq!(o.chain_id, 31337);
      assert_eq!(o.rpc_url, "http://evm.test:8545");
      if o.signer_key == TEST_KEYS[0] {
        return Ok(factory_evm.clone() as Arc<dyn Evm>);
      }
      // Another key (the recovery key) looks at the same bridge.
      let other = FakeEvm::new(&o.signer_key, clock());
      let chain = factory_evm.s().chain.clone();
      other.s().chain = chain;
      Ok(Arc::new(other) as Arc<dyn Evm>)
    }),
    vault: Arc::new(move |_| Ok(factory_vault.clone() as Arc<dyn VaultBackend>)),
    read_file: Arc::new(|path| std::fs::read_to_string(path)),
    progress: Arc::new(move |line| progress_lines.lock().unwrap().push(line.to_string())),
  };

  let args: Vec<String> = s["args"]
    .as_array()
    .unwrap()
    .iter()
    .map(|a| a.as_str().unwrap().to_string())
    .collect();
  let stdin = s["stdin"].as_str().unwrap_or("").to_string();
  let expect = &s["expect"];
  for (n, run) in expect["runs"].as_array().unwrap().iter().enumerate() {
    let lines: Mutex<Vec<String>> = Mutex::new(Vec::new());
    let print = |line: &str| lines.lock().unwrap().push(line.to_string());
    let result = match s["cmd"].as_str().unwrap() {
      "admin" => admin_with(&args, &env, &print, &deps),
      _ => recover_with(&args, &env, &print, &|| stdin.clone(), &deps),
    };
    let lines = lines.into_inner().unwrap();
    let want_lines: Vec<String> = run["lines"]
      .as_array()
      .unwrap()
      .iter()
      .map(|l| l.as_str().unwrap().to_string())
      .collect();
    assert_eq!(lines, want_lines, "{name} (run {n}): printed lines");
    match (&result, run["error"].as_str()) {
      (Ok(code), None) => assert_eq!(
        Some(i64::from(*code)),
        run["code"].as_i64(),
        "{name} (run {n}): exit code"
      ),
      (Err(e), Some(want)) => {
        // The first paragraph of an error of the TypeScript bridge client library.
        let first = want.split("\n\n").next().unwrap();
        let text = e.to_string();
        assert!(
          text == want || (want.contains("\n\nVersion: viem@") && text == first),
          "{name} (run {n}): error {text:?}, TypeScript {want:?}"
        );
        assert!(
          failure_line(e) == format!("error: {text}") || (matches!(e, Error::Config(_)) && failure_line(e) == text)
        );
      }
      (got, want) => panic!("{name} (run {n}): got {got:?}, TypeScript threw {want:?}"),
    }
    // Nothing secret is ever printed.
    for line in &lines {
      assert!(
        !line.contains(&TEST_KEYS[0][2..]) && !line.contains("abandon"),
        "{name}: a secret was printed"
      );
    }
  }
  assert!(progress.lock().unwrap().iter().all(|l| !l.contains("abandon")));

  let sent: Vec<Value> = evm
    .sent()
    .iter()
    .map(|x| json!({ "fn": x.function, "args": numbers_as_text(&Value::Array(x.args.clone())) }))
    .collect();
  assert_eq!(
    Value::Array(sent),
    numbers_as_text(&expect["sent"]),
    "{name}: bridge calls"
  );
  assert_eq!(json!(vault.calls()), expect["vaultCalls"], "{name}: vault calls");
  let after = Store::new(&store_file, clock()).unwrap();
  let meta: Vec<String> = ["admin_approved_id:", "admin_approved:", "admin_signed_unpause:"]
    .iter()
    .flat_map(|p| after.meta_with_prefix(p).unwrap())
    .map(|m| m.key)
    .collect();
  assert_eq!(json!(meta), expect["meta"], "{name}: approvals in the store");
  let sets: Vec<Option<&str>> = ["set-1", "set-2", "set-3", "set-4"]
    .iter()
    .map(|id| after.get_set(id).unwrap().map(|x| x.state.as_str()))
    .collect();
  assert_eq!(json!(sets), expect["sets"], "{name}: payout set states");
  let totals = after.ledger_totals().unwrap();
  assert_eq!(
    json!({ "verifiedIn": totals.verified_in.to_string(), "signedOut": totals.signed_out.to_string() }),
    expect["ledger"],
    "{name}: ledger totals"
  );
  after.close().unwrap();
  let _ = std::fs::remove_dir_all(&dir);
}

/// A pattern that ends with `-` names every scenario that starts with it; any other pattern is a name.
fn named(pattern: &str, name: &str) -> bool {
  if pattern.ends_with('-') {
    name.starts_with(pattern)
  } else {
    name == pattern
  }
}

/// Plays every recorded scenario of `cmd` that one of `patterns` names; `count` is how many there are.
pub(super) fn replay(cmd: &str, patterns: &[&str], count: usize) {
  let all = vectors();
  let chosen: Vec<&Value> = all["scenarios"]
    .as_array()
    .unwrap()
    .iter()
    .filter(|s| s["cmd"] == cmd && patterns.iter().any(|p| named(p, s["name"].as_str().unwrap())))
    .collect();
  assert_eq!(chosen.len(), count, "scenarios {patterns:?}");
  for s in chosen {
    play(s);
  }
}

const STATUS: &[&str] = &["status-", "list-"];
const USAGE: &[&str] = &["usage-"];
const ACTIONS: &[&str] = &[
  "pause",
  "pause-paused",
  "execute",
  "execute-",
  "cancel",
  "cancel-bad-id",
];
const APPROVE: &[&str] = &["approve-"];
const SIGN: &[&str] = &["sign-"];
const RELEASE: &[&str] = &["release-"];
const LEDGER: &[&str] = &["ledger-", "fund-", "rebuild", "rebuild-"];
const COLLECT: &[&str] = &["unpause-", "cancel-recovery-"];
const SETTINGS: &[&str] = &["bridge-", "config-"];
/// The scenarios of the `recover` command; `recover.rs` plays them.
pub(super) const RECOVER: &[&str] = &["recover-"];

#[test]
fn every_recorded_scenario_is_played_by_a_test() {
  let all = vectors();
  let names: Vec<&str> = all["scenarios"]
    .as_array()
    .unwrap()
    .iter()
    .map(|s| s["name"].as_str().unwrap())
    .collect();
  let groups = [
    STATUS, USAGE, ACTIONS, APPROVE, SIGN, RELEASE, LEDGER, COLLECT, SETTINGS, RECOVER,
  ];
  for name in &names {
    assert_eq!(
      groups
        .iter()
        .filter(|patterns| patterns.iter().any(|p| named(p, name)))
        .count(),
      1,
      "{name}"
    );
  }
  assert_eq!(names.len(), 114);
}

#[test]
fn status_and_list_print_the_bridge_state_as_the_typescript_command() {
  replay("admin", STATUS, 5);
}

#[test]
fn an_unknown_command_prints_the_usage_and_gives_exit_code_1() {
  replay("admin", USAGE, 2);
}

#[test]
fn pause_execute_and_cancel() {
  replay("admin", ACTIONS, 8);
}

#[test]
fn approve_takes_an_id_or_a_digest_and_nothing_else() {
  replay("admin", APPROVE, 7);
}

#[test]
fn sign_prints_the_message_its_digest_and_the_signature() {
  replay("admin", SIGN, 21);
}

#[test]
fn release_payout_frees_only_what_the_runbook_allows() {
  replay("admin", RELEASE, 12);
}

#[test]
fn ledger_ledger_fund_and_ledger_rebuild() {
  replay("admin", LEDGER, 8);
}

#[test]
fn propose_unpause_and_cancel_recovery_collect_the_signatures_of_the_peers() {
  replay("admin", COLLECT, 10);
}

#[test]
fn the_bridge_address_and_the_configuration() {
  replay("admin", SETTINGS, 6);
}

// The released set carries the operator's note, and a payout it counted is taken back in the ledger.
#[test]
fn release_payout_notes_the_time_and_voids_the_payout_in_the_ledger() {
  let all = vectors();
  let scenario = all["scenarios"]
    .as_array()
    .unwrap()
    .iter()
    .find(|s| s["name"] == "release-force")
    .unwrap();
  // `play` removes its directory, so this test builds the same store again and looks at it before that.
  let dir = temp_dir("release");
  let data_dir = dir.to_string_lossy().into_owned();
  let env = test_env(0, &[("DATA_DIR", Some(data_dir.as_str()))]);
  let store_file = dir.join("signer.sqlite").to_string_lossy().into_owned();
  let store = Store::new(&store_file, clock()).unwrap();
  store
    .ledger_funding("fund:1", 100 * u128::from(XMR), "opening")
    .unwrap();
  store
    .record_set(
      &set("set-1", SetRole::Leader, SetState::Signing, &[1, 2], |x| {
        x.txset = Some("aabb".to_string())
      }),
      2 * u128::from(XMR),
    )
    .unwrap();
  store.close().unwrap();
  let evm = Arc::new(FakeEvm::new(TEST_KEYS[0], clock()));
  let vault = Arc::new(MockVault::new());
  let mut deps = CliDeps::with_http(Arc::new(FnHttp(|_: &HttpRequest| {
    Err("no network in unit tests".to_string())
  })));
  deps.clock = clock();
  deps.evm = Arc::new(move |_| Ok(evm.clone() as Arc<dyn Evm>));
  let factory_vault = Arc::clone(&vault);
  deps.vault = Arc::new(move |_| Ok(factory_vault.clone() as Arc<dyn VaultBackend>));
  let args: Vec<String> = scenario["args"]
    .as_array()
    .unwrap()
    .iter()
    .map(|a| a.as_str().unwrap().to_string())
    .collect();
  assert_eq!(admin_with(&args, &env, &|_| {}, &deps).unwrap(), 0);
  let after = Store::new(&store_file, clock()).unwrap();
  let released = after.get_set("set-1").unwrap().unwrap();
  assert_eq!(released.state, SetState::Released);
  assert_eq!(
    released.note.as_deref(),
    Some("released by the operator at 2023-11-14T22:13:20.000Z (--force)")
  );
  assert!(after.bound_set(&U256::from_u64(1)).unwrap().is_none());
  let kinds: Vec<&str> = after
    .ledger_entries(Some("set-1"))
    .unwrap()
    .iter()
    .map(|e| e.kind.as_str())
    .collect();
  assert_eq!(kinds, ["payout", "payout-void"]);
  assert_eq!(after.ledger_totals().unwrap().signed_out, 0);
  after.close().unwrap();
  let _ = std::fs::remove_dir_all(&dir);
}

// `propose-unpause --wait`: the peers are asked again every three seconds until the time is over.
#[test]
fn collecting_signatures_asks_again_every_three_seconds_until_the_wait_is_over() {
  let dir = temp_dir("wait");
  let data_dir = dir.to_string_lossy().into_owned();
  let env = test_env(0, &[("DATA_DIR", Some(data_dir.as_str()))]);
  let evm = Arc::new(FakeEvm::new(TEST_KEYS[0], clock()));
  evm.s().chain.paused = true;
  let now = TestClock(Arc::new(std::sync::atomic::AtomicI64::new(T0)));
  let asked: Arc<Mutex<Vec<String>>> = Arc::default();
  let asked_urls = Arc::clone(&asked);
  let mut deps = CliDeps::with_http(Arc::new(FnHttp(move |request: &HttpRequest| {
    asked_urls.lock().unwrap().push(request.url.clone());
    Err("connect ECONNREFUSED".to_string())
  })));
  deps.clock = now.clock();
  let sleeps: Arc<Mutex<Vec<u64>>> = Arc::default();
  let (slept, sleeper) = (Arc::clone(&sleeps), now.clone());
  deps.sleep = Arc::new(move |ms| {
    slept.lock().unwrap().push(ms);
    sleeper.advance(i64::try_from(ms).unwrap());
  });
  let factory_evm = Arc::clone(&evm);
  deps.evm = Arc::new(move |_| Ok(factory_evm.clone() as Arc<dyn Evm>));
  let lines: Mutex<Vec<String>> = Mutex::new(Vec::new());
  let args: Vec<String> = ["propose-unpause", "--wait", "7"]
    .iter()
    .map(|a| a.to_string())
    .collect();
  assert_eq!(
    admin_with(&args, &env, &|l| lines.lock().unwrap().push(l.to_string()), &deps).unwrap(),
    2
  );
  // Rounds at 0, 3, 6 and 9 seconds: the fourth is the first one after the seven seconds.
  assert_eq!(*sleeps.lock().unwrap(), vec![3_000, 3_000, 3_000]);
  assert_eq!(asked.lock().unwrap().len(), 8);
  assert!(asked.lock().unwrap().iter().all(|url| url.ends_with("/peer/v1/pubkey")));
  let lines = lines.into_inner().unwrap();
  assert_eq!(lines.len(), 4);
  assert!(lines[1].starts_with("only 1 of 2 signatures. On each of these signers run: admin approve 0x"));
  assert!(evm.sent().is_empty());
  let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn the_bridge_address_comes_from_the_configuration_or_the_deployments_file() {
  let dir = temp_dir("bridge");
  let file = dir.join("deployments.json");
  let read = |_: &str| -> std::io::Result<String> { Err(std::io::Error::other("no files in unit tests")) };
  let with_address = load_config(&test_env(0, &[]), &read).unwrap();
  assert_eq!(bridge_of(&with_address).unwrap(), BRIDGE);
  let file_text = file.to_string_lossy().into_owned();
  let from_file = load_config(
    &test_env(
      0,
      &[("BRIDGE_ADDRESS", None), ("DEPLOYMENTS_FILE", Some(file_text.as_str()))],
    ),
    &read,
  )
  .unwrap();
  assert_eq!(
    bridge_of(&from_file).unwrap_err().to_string(),
    "the bridge address is not known yet (BRIDGE_ADDRESS or DEPLOYMENTS_FILE)"
  );
  std::fs::write(
    &file,
    format!("{{\"bridge\":\"{}\"}}", BRIDGE.to_uppercase().replace("0X", "0x")),
  )
  .unwrap();
  assert_eq!(bridge_of(&from_file).unwrap(), BRIDGE);
  std::fs::write(&file, "{\"bridge\":5}").unwrap();
  assert_eq!(
    bridge_of(&from_file).unwrap_err().to_string(),
    "deployments file has no valid \"bridge\" address"
  );
  let _ = std::fs::remove_dir_all(&dir);
}

// vault/create.rs: the backend of the configuration, with the caller's HTTP client under it.
#[test]
fn create_vault_builds_the_backend_the_configuration_names() {
  let seen: Arc<Mutex<Vec<HttpRequest>>> = Arc::default();
  let requests = Arc::clone(&seen);
  let http: Arc<dyn Http> = Arc::new(FnHttp(move |request: &HttpRequest| {
    requests.lock().unwrap().push(request.clone());
    Err("no network in unit tests".to_string())
  }));
  let read = |_: &str| -> std::io::Result<String> { Err(std::io::Error::other("no files in unit tests")) };

  let plain = load_config(&test_env(0, &[]), &read).unwrap();
  let wallet_rpc = crate::vault::create::create_vault(&plain, Arc::clone(&http)).unwrap();
  assert!(!wallet_rpc.commit_round());
  assert!(wallet_rpc.get_address().is_err());
  assert!(seen.lock().unwrap()[0].url.starts_with("http://wallet.test:18082/"));
  assert_eq!(seen.lock().unwrap()[0].timeout_ms, plain.rpc_timeout_ms);

  let oxide_env = test_env(
    0,
    &[
      ("VAULT_BACKEND", Some("oxide")),
      ("VAULT_URL", Some("http://vault.test:7200/")),
      ("VAULT_API_TOKEN", Some("kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk")),
      ("WALLET_PASSWORD", None),
      ("MONERO_WALLET_RPC_URL", None),
    ],
  );
  seen.lock().unwrap().clear();
  let oxide = crate::vault::create::create_vault(&load_config(&oxide_env, &read).unwrap(), http).unwrap();
  assert!(oxide.commit_round());
  assert!(oxide.key_state().is_err());
  let first = seen.lock().unwrap()[0].clone();
  assert!(first.url.starts_with("http://vault.test:7200/"));
  assert!(first.headers.iter().any(
    |(name, value)| name.eq_ignore_ascii_case("authorization") && value == "Bearer kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk"
  ));
}
