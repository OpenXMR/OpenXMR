// SPDX-License-Identifier: GPL-3.0-or-later
//! The wallet RPC part of `signer/test/unit/rpc-store.test.ts`, for `monero/wallet.rs` and
//! `vault/wallet_rpc.rs`: the first three tests are its three wallet cases.
//!
//! The tests after the line "every VaultBackend method" have no TypeScript unit test (the TypeScript
//! suite covers them only against a real wallet, `test/integration/vault.itest.ts`). They replay
//! `vectors/wallet-rpc-typescript.json`: for scripted wallet RPC and node answers, what `WalletRpcVault`
//! of the TypeScript signer sent (URL and request text) and what it answered or which error it threw.
//! The Rust backend must send the same bytes and give the same answers and error texts.

use crate::error::{Error, Result};
use crate::http::{Http, HttpRequest, HttpResponse};
use crate::monero::rpc::JsonRpc;
use crate::monero::wallet::{TransferKind, WalletRpc};
use crate::util::{as_array, as_int, as_object, as_string, field, parse_json, Obj, U64_MAX};
use crate::vault::backend::{Balance, BySigner, Destination, Opened, VaultBackend};
use crate::vault::wallet_rpc::{WalletRpcVault, WalletRpcVaultOptions};
use crate::xmr::Network;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

const XMR: u64 = 1_000_000_000_000;

/// An HTTP double that records requests and answers from a queue of (status, raw response text).
/// With an empty queue the request fails with "connection refused".
struct FakeHttp {
  answers: Mutex<VecDeque<(u16, String)>>,
  sent: Mutex<Vec<(String, String)>>,
}

impl FakeHttp {
  fn sent(&self) -> Vec<(String, String)> {
    self.sent.lock().unwrap().clone()
  }
  fn left(&self) -> usize {
    self.answers.lock().unwrap().len()
  }
}

impl Http for FakeHttp {
  fn send(&self, request: &HttpRequest) -> std::result::Result<HttpResponse, String> {
    assert_eq!(request.method, "POST");
    assert_eq!(
      request.headers,
      vec![("content-type".to_string(), "application/json".to_string())]
    );
    assert_eq!(request.timeout_ms, 1000);
    self
      .sent
      .lock()
      .unwrap()
      .push((request.url.clone(), request.body.clone().unwrap_or_default()));
    match self.answers.lock().unwrap().pop_front() {
      None => Err("connection refused".to_string()),
      Some((status, body)) => Ok(HttpResponse { status, body }),
    }
  }
}

fn fake_http(answers: Vec<(u16, String)>) -> Arc<FakeHttp> {
  Arc::new(FakeHttp {
    answers: Mutex::new(answers.into_iter().collect()),
    sent: Mutex::new(Vec::new()),
  })
}

fn result(r: &str) -> (u16, String) {
  (200, format!(r#"{{"id":"0","jsonrpc":"2.0","result":{r}}}"#))
}

fn hex32(n: u64) -> String {
  format!("{n:064x}")
}

fn vault_on(f: &Arc<FakeHttp>, network: Network, threshold: i64) -> WalletRpcVault {
  WalletRpcVault::new(WalletRpcVaultOptions {
    wallet_rpc_url: "http://w".to_string(),
    daemon_rpc_url: "http://d".to_string(),
    wallet_name: "vault".to_string(),
    password: "pw-for-test".to_string(),
    network,
    threshold,
    timeout_ms: 1000,
    http: f.clone(),
  })
}

fn methods(f: &FakeHttp) -> Vec<String> {
  f.sent()
    .iter()
    .map(|(_, body)| parse_json(body).unwrap()["method"].as_str().unwrap().to_string())
    .collect()
}

// --- Monero RPC transport: the wallet cases of rpc-store.test.ts -------------------------------------

// wallet answers: a balance above 2^53 arrives as the exact bigint; a mistyped field fails closed
#[test]
fn wallet_answers_a_balance_above_2_53_arrives_as_the_exact_bigint_a_mistyped_field_fails_closed() {
  let f = fake_http(vec![
    result(r#"{"balance":18446744073709551615,"unlocked_balance":9007199254740993,"multisig_import_needed":false}"#),
    result(r#"{"balance":"5","unlocked_balance":1,"multisig_import_needed":false}"#),
    result(&format!(
      r#"{{"transfers":[{{"amount":3000000000000,"block_height":674,"frozen":false,"global_index":747,"key_image":"","pubkey":"{}","spent":false,"subaddr_index":{{"major":0,"minor":2}},"tx_hash":"{}","unlocked":false}}]}}"#,
      hex32(1),
      hex32(2)
    )),
    result("{}"),
  ]);
  let wallet = WalletRpc::new(JsonRpc::new("w", "http://w", 1000, f.clone()));
  assert_eq!(
    wallet.get_balance().unwrap(),
    Balance {
      balance: U64_MAX,
      unlocked: 9_007_199_254_740_993,
      import_needed: false
    }
  );
  let err = wallet.get_balance().unwrap_err();
  assert!(err.is_fail_closed());
  assert_eq!(err.to_string(), "balance: expected an integer amount");
  let outputs = wallet.incoming_transfers().unwrap();
  assert_eq!(outputs.len(), 1);
  assert_eq!(
    (
      outputs[0].amount,
      outputs[0].minor,
      outputs[0].key_image.as_str(),
      outputs[0].pubkey.clone()
    ),
    (3 * XMR, 2, "", hex32(1))
  );
  assert_eq!(wallet.incoming_transfers().unwrap(), vec![]);
  assert!(f.sent()[2].1.contains(r#""account_index":0"#));
}

// a restarted wallet RPC (-13, no wallet open) is reopened and the call repeated once
#[test]
fn a_restarted_wallet_rpc_13_no_wallet_open_is_reopened_and_the_call_repeated_once() {
  let f = fake_http(vec![
    (
      200,
      r#"{"error":{"code":-13,"message":"No wallet file"},"id":"0"}"#.to_string(),
    ),
    result("{}"),
    result(r#"{"height":7}"#),
  ]);
  let vault = vault_on(&f, Network::Mainnet, 2);
  vault.persist().unwrap();
  assert_eq!(methods(&f), ["store", "open_wallet", "store"]);
}

// transfer on a wallet that is not a ready multisig wallet is refused before it is sent
#[test]
fn transfer_on_a_wallet_that_is_not_a_ready_multisig_wallet_is_refused_before_it_is_sent() {
  let f = fake_http(vec![result(
    r#"{"multisig":false,"ready":false,"threshold":0,"total":0}"#,
  )]);
  let vault = vault_on(&f, Network::Mainnet, 2);
  let err = vault
    .propose_transfer(
      &[Destination {
        address: "A".to_string(),
        amount: 1,
      }],
      &[0],
    )
    .unwrap_err();
  assert!(err.is_fail_closed());
  assert_eq!(f.sent().len(), 1);
}

// --- every VaultBackend method (no TypeScript unit test) ---------------------------------------------

/// A count or an index outside what a JavaScript number holds exactly is refused before anything is
/// sent, with the text of `checkRanges` (rpc.ts).
#[test]
fn counts_and_indices_are_range_checked_before_anything_is_sent() {
  let f = fake_http(vec![]);
  let wallet = WalletRpc::new(JsonRpc::new("w", "http://w", 1000, f.clone()));
  let text = |r: Error| {
    assert!(matches!(r, Error::Range(_)));
    r.to_string()
  };
  let too_big = 9_007_199_254_740_992;
  for bad in [-1, too_big] {
    assert_eq!(
      text(wallet.get_subaddress(bad).unwrap_err()),
      "get_address.params.address_index[0]: not a non-negative safe integer"
    );
    assert_eq!(
      text(wallet.create_addresses(bad).unwrap_err()),
      "create_address.params.count: not a non-negative safe integer"
    );
    assert_eq!(
      text(wallet.make_multisig(&[], bad, "pw").unwrap_err()),
      "make_multisig.params.threshold: not a non-negative safe integer"
    );
    assert_eq!(
      text(wallet.get_transfers(TransferKind::Out, Some(bad)).unwrap_err()),
      "get_transfers.params.min_height: not a non-negative safe integer"
    );
    assert_eq!(
      text(wallet.transfer(&[], &[0, bad, -5]).unwrap_err()),
      "transfer.params.subtract_fee_from_outputs[1]: not a non-negative safe integer"
    );
  }
  assert_eq!(f.sent().len(), 0);
  // "pool" and "pending" are never filtered by height: the height is not part of the request.
  assert!(matches!(
    wallet.get_transfers(TransferKind::Pending, Some(-1)).unwrap_err(),
    Error::MoneroTransport { .. }
  ));
  assert_eq!(
    f.sent()[0].1,
    r#"{"jsonrpc":"2.0","id":"0","method":"get_transfers","params":{"in":false,"out":false,"pool":false,"pending":true,"failed":false,"account_index":0}}"#
  );
}

/// The lock of `exclusive` belongs to the backend object, and the wallet backend has no commitment round.
#[test]
fn the_backend_has_its_own_lock_and_no_commitment_round() {
  let f = fake_http(vec![]);
  let vault = vault_on(&f, Network::Mainnet, 2);
  assert!(!vault.commit_round());
  assert_eq!(crate::vault::backend::exclusive(&vault, || 7), 7);
  assert_eq!(vault.sign_commit("aa").unwrap(), "");
  vault.sign_abort("bb").unwrap();
  assert!(!vault.release_transfer("aa").unwrap());
  assert_eq!(f.sent().len(), 0);
}

// --- replay of the TypeScript vectors ----------------------------------------------------------------

fn int(args: &[Value], i: usize) -> i64 {
  args[i].as_i64().unwrap()
}
fn text(args: &[Value], i: usize) -> &str {
  args[i].as_str().unwrap()
}
fn strings(v: &Value) -> Vec<String> {
  v.as_array()
    .unwrap()
    .iter()
    .map(|x| x.as_str().unwrap().to_string())
    .collect()
}
/// `[[signer, hex], ...]` -> `BySigner`.
fn pairs(v: &Value) -> BySigner {
  v.as_array()
    .unwrap()
    .iter()
    .map(|p| (p[0].as_str().unwrap().to_string(), p[1].as_str().unwrap().to_string()))
    .collect()
}
/// An amount as the vectors hold it: a decimal string.
fn amount(v: u64) -> Value {
  Value::from(v.to_string())
}

/// Calls one `VaultBackend` method by its TypeScript name and gives the answer in the form of the vectors.
fn call(v: &WalletRpcVault, name: &str, args: &[Value]) -> Result<Value> {
  Ok(match name {
    "commitRound" => json!(v.commit_round()),
    "open" => json!(match v.open(args[0].as_bool().unwrap())? {
      Opened::Opened => "opened",
      Opened::Created => "created",
    }),
    "keyState" => {
      let s = v.key_state()?;
      json!({ "started": s.started, "ready": s.ready, "threshold": s.threshold, "total": s.total })
    }
    "ceremonyStep" => json!(v.ceremony_step(int(args, 0), &strings(&args[1]))?),
    "getKeys" => {
      let k = v.get_keys()?;
      json!({ "address": k.address, "spendPub": k.spend_pub, "viewPriv": k.view_priv })
    }
    "persist" => {
      v.persist()?;
      Value::Null
    }
    "getAddress" => json!(v.get_address()?),
    "getHeight" => {
      let h = v.get_height()?;
      json!({ "wallet": h.wallet, "daemon": h.daemon, "synced": h.synced })
    }
    "listIncomingOutputs" => {
      let list = v.list_incoming_outputs(args.first().map(|a| a.as_i64().unwrap()))?;
      let h = list.heights;
      let outputs: Vec<Value> = list
        .outputs
        .iter()
        .map(|o| {
          json!({
            "amount": amount(o.amount), "blockHeight": o.block_height, "frozen": o.frozen, "globalIndex": o.global_index, "keyImage": o.key_image,
            "pubkey": o.pubkey, "spent": o.spent, "major": o.major, "minor": o.minor, "txid": o.txid, "unlocked": o.unlocked,
            "unlockTime": o.unlock_time.map(amount), "transferType": o.transfer_type, "doubleSpendSeen": o.double_spend_seen,
          })
        })
        .collect();
      json!({ "heights": { "wallet": h.wallet, "daemon": h.daemon, "synced": h.synced }, "outputs": outputs })
    }
    "getBalance" => {
      let b = v.get_balance()?;
      json!({ "balance": amount(b.balance), "unlocked": amount(b.unlocked), "importNeeded": b.import_needed })
    }
    "exportSyncData" => json!(v.export_sync_data()?),
    "importSyncData" => json!(v.import_sync_data(&pairs(&args[0]))?),
    "proposeTransfer" => {
      let destinations: Vec<Destination> = args[0]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| Destination { address: d[0].as_str().unwrap().to_string(), amount: d[1].as_str().unwrap().parse().unwrap() })
        .collect();
      let payers: Vec<i64> = args[1].as_array().unwrap().iter().map(|p| p.as_i64().unwrap()).collect();
      let p = v.propose_transfer(&destinations, &payers)?;
      json!({
        "txSet": p.tx_set, "fee": amount(p.fee),
        "amountsByDest": p.amounts_by_dest.iter().map(|a| amount(*a)).collect::<Vec<_>>(), "keyImages": p.key_images,
      })
    }
    "describeTransfer" => Value::Array(
      v.describe_transfer(text(args, 0))?
        .iter()
        .map(|d| {
          json!({
            "amountIn": amount(d.amount_in), "amountOut": amount(d.amount_out), "changeAddress": d.change_address,
            "changeAmount": amount(d.change_amount), "dummyOutputs": d.dummy_outputs, "extra": d.extra, "fee": amount(d.fee),
            "paymentId": d.payment_id,
            "recipients": d.recipients.iter().map(|r| json!({ "address": r.address, "amount": amount(r.amount) })).collect::<Vec<_>>(),
            "ringSize": d.ring_size,
            "sources": d.sources.iter().map(|s| json!({ "pubkey": s.pubkey, "amount": amount(s.amount), "globalIndex": s.global_index })).collect::<Vec<_>>(),
            "unlockTime": amount(d.unlock_time),
          })
        })
        .collect(),
    ),
    "signCommit" => json!(v.sign_commit(text(args, 0))?),
    "signAbort" => {
      v.sign_abort(text(args, 0))?;
      Value::Null
    }
    "releaseTransfer" => json!(v.release_transfer(text(args, 0))?),
    "signTransfer" => {
      let s = v.sign_transfer(text(args, 0), &pairs(&args[1]))?;
      json!({ "txSet": s.tx_set, "share": s.share, "txids": s.txids })
    }
    "submitTransfer" => json!(v.submit_transfer(text(args, 0), &pairs(&args[1]), &pairs(&args[2]))?),
    "ensureSubaddresses" => json!(v.ensure_subaddresses(int(args, 0))?),
    "rescanTx" => {
      v.rescan_tx(text(args, 0))?;
      Value::Null
    }
    "listPoolIncoming" => Value::Array(
      v.list_pool_incoming()?.iter().map(|p| json!({ "txid": p.txid, "major": p.major, "minor": p.minor, "amount": amount(p.amount) })).collect(),
    ),
    "listOutgoing" => Value::Array(
      v.list_outgoing(int(args, 0))?
        .iter()
        .map(|t| json!({ "txid": t.txid, "height": t.height, "amount": amount(t.amount), "fee": amount(t.fee) }))
        .collect(),
    ),
    "getTxs" => Value::Array(
      v.get_txs(&strings(&args[0]))?
        .iter()
        .map(|t| {
          json!({
            "txid": t.txid, "inPool": t.in_pool, "blockHeight": t.block_height, "doubleSpendSeen": t.double_spend_seen, "keyImages": t.key_images,
            "extra": t.extra, "fee": amount(t.fee), "unlockTime": amount(t.unlock_time), "blockHash": t.block_hash, "confirmations": t.confirmations,
          })
        })
        .collect(),
    ),
    "blockHash" => json!(v.block_hash(int(args, 0))?),
    "keyImagesSpent" => json!(v.key_images_spent(&strings(&args[0]))?),
    "getTxKey" => json!(v.get_tx_key(text(args, 0), args[1].as_str())?),
    "checkTxKey" => {
      let c = v.check_tx_key(text(args, 0), text(args, 1), text(args, 2))?;
      json!({ "received": amount(c.received), "inPool": c.in_pool, "confirmations": c.confirmations })
    }
    other => panic!("unknown call {other}"),
  })
}

/// Replays the scenario `name` of the vectors and returns how many steps it has.
fn replay(name: &str) -> usize {
  let file = parse_json(include_str!("vectors/wallet-rpc-typescript.json")).unwrap();
  let scenarios = as_array(&file["scenarios"], "scenarios").unwrap();
  let s: &Obj = scenarios
    .iter()
    .map(|s| as_object(s, "scenario").unwrap())
    .find(|s| field(s, "name") == name)
    .unwrap();
  let answers = as_array(field(s, "answers"), "answers").unwrap();
  let f = fake_http(
    answers
      .iter()
      .map(|a| {
        (
          u16::try_from(a["status"].as_u64().unwrap()).unwrap(),
          a["body"].as_str().unwrap().to_string(),
        )
      })
      .collect(),
  );
  let network = Network::parse(as_string(field(s, "network"), "network").unwrap()).unwrap();
  let vault = vault_on(&f, network, as_int(field(s, "threshold"), "threshold").unwrap());
  let steps = as_array(field(s, "steps"), "steps").unwrap();
  for (i, step) in steps.iter().enumerate() {
    let name_of_call = step["call"].as_str().unwrap();
    let at = format!("{name}, step {i} ({name_of_call})");
    let before = f.sent().len();
    let outcome = call(&vault, name_of_call, step["args"].as_array().unwrap());
    match (&outcome, step.get("ok"), step.get("err")) {
      (Ok(got), Some(want), None) => assert_eq!(got, want, "{at}"),
      (Err(got), None, Some(want)) => {
        assert_eq!(json!({ "name": got.name(), "message": got.to_string() }), *want, "{at}")
      }
      _ => panic!("{at}: got {outcome:?}, expected {step}"),
    }
    assert_eq!(
      f.sent().len() - before,
      usize::try_from(step["requests"].as_u64().unwrap()).unwrap(),
      "{at}: number of requests"
    );
  }
  let sent: Vec<(String, String)> = as_array(field(s, "sent"), "sent")
    .unwrap()
    .iter()
    .map(|x| {
      (
        x["url"].as_str().unwrap().to_string(),
        x["body"].as_str().unwrap().to_string(),
      )
    })
    .collect();
  assert_eq!(f.sent(), sent, "{name}: requests");
  assert_eq!(f.left(), 0, "{name}: every scripted answer is used");
  assert_eq!(field(s, "unused"), &json!(0));
  steps.len()
}

/// The vectors hold no scenario that is not replayed below.
#[test]
fn every_scenario_of_the_vectors_is_replayed() {
  let file = parse_json(include_str!("vectors/wallet-rpc-typescript.json")).unwrap();
  let names: Vec<&str> = file["scenarios"]
    .as_array()
    .unwrap()
    .iter()
    .map(|s| s["name"].as_str().unwrap())
    .collect();
  assert_eq!(
    names,
    [
      "open",
      "open refused",
      "open transport error is never a reason to create",
      "open create fails",
      "open wrong network",
      "open testnet",
      "open stagenet",
      "ceremony",
      "ceremony 3 of 5",
      "ceremony lost or mistyped",
      "reopen after a restart",
      "keys",
      "keys on testnet",
      "heights",
      "incoming outputs",
      "incoming outputs mistyped",
      "balance and sync data",
      "propose transfer",
      "describe sign submit",
      "subaddresses",
      "subaddresses in chunks",
      "subaddresses unexpected answers",
      "rescan pool outgoing",
      "node reads and transaction keys",
    ]
  );
}

/// `open`: the node's network is checked first; the wallet is opened, and created only when asked to
/// and only after the wallet RPC itself refused to open it.
#[test]
fn open_opens_the_wallet_or_creates_it() {
  assert_eq!(replay("open"), 3);
  assert_eq!(replay("open refused"), 1);
  assert_eq!(replay("open create fails"), 1);
}
#[test]
fn open_never_creates_a_wallet_after_a_transport_error() {
  assert_eq!(replay("open transport error is never a reason to create"), 2);
}
#[test]
fn open_refuses_a_node_on_another_network() {
  assert_eq!(replay("open wrong network"), 4);
  assert_eq!(replay("open testnet"), 2);
  assert_eq!(replay("open stagenet"), 2);
}

/// `key_state` and `ceremony_step`: prepare_multisig, make_multisig (with the configured threshold and
/// the wallet password), then exchange_multisig_keys.
#[test]
fn ceremony_stages_call_prepare_make_and_exchange() {
  assert_eq!(replay("ceremony"), 6);
  assert_eq!(replay("ceremony 3 of 5"), 1);
}
#[test]
fn ceremony_refuses_a_stage_that_does_not_fit_the_wallet_and_mistyped_answers() {
  assert_eq!(replay("ceremony lost or mistyped"), 10);
}

/// -13 on any wallet call: open_wallet, then the same call once more; a second -13 or a failed open is the error.
#[test]
fn a_wallet_rpc_without_an_open_wallet_is_reopened_once() {
  assert_eq!(replay("reopen after a restart"), 4);
}

/// `get_keys` and `get_address`: only from a finished multisig wallet, and the view key must belong to the address.
#[test]
fn keys_come_from_a_finished_wallet_and_are_checked_against_the_address() {
  assert_eq!(replay("keys"), 12);
  assert_eq!(replay("keys on testnet"), 2);
}

/// `get_height`: refresh, wallet height, node info.
#[test]
fn heights_are_read_after_a_refresh() {
  assert_eq!(replay("heights"), 7);
}

/// `list_incoming_outputs`: outputs joined with the per-transaction view on txid and subaddress; the
/// wallet height must not move while the list is read.
#[test]
fn incoming_outputs_are_listed_with_their_details() {
  assert_eq!(replay("incoming outputs"), 5);
}
#[test]
fn incoming_outputs_with_a_mistyped_field_fail_closed() {
  assert_eq!(replay("incoming outputs mistyped"), 18);
}

/// `get_balance`, `export_sync_data`, `import_sync_data` (import_multisig_info, then store).
#[test]
fn balance_and_sync_data() {
  assert_eq!(replay("balance and sync data"), 13);
}

/// `propose_transfer`: is_multisig first, then transfer with do_not_relay; the answer must be an
/// unsigned multisig transaction set.
#[test]
fn propose_transfer_builds_only_on_a_ready_multisig_wallet_and_checks_the_answer() {
  assert_eq!(replay("propose transfer"), 19);
}

/// `describe_transfer`, `sign_commit`, `sign_abort`, `release_transfer`, `sign_transfer`, `submit_transfer`;
/// the error codes of sign_multisig (-35) and submit_multisig (-33, -36) reach the caller unchanged.
#[test]
fn describe_sign_and_submit() {
  assert_eq!(replay("describe sign submit"), 30);
}

/// `ensure_subaddresses`: the highest existing index is found by bisection (-15 means "not created"),
/// the rest is created in chunks of 500, then stored.
#[test]
fn subaddresses_are_found_by_bisection_and_created_in_order() {
  assert_eq!(replay("subaddresses"), 10);
  assert_eq!(replay("subaddresses in chunks"), 4);
}
#[test]
fn subaddresses_unexpected_answers_fail_closed() {
  assert_eq!(replay("subaddresses unexpected answers"), 18);
}

/// `rescan_tx`, `list_pool_incoming`, `list_outgoing`.
#[test]
fn rescan_pool_and_outgoing_transfers() {
  assert_eq!(replay("rescan pool outgoing"), 12);
}

/// `get_txs`, `block_hash`, `key_images_spent` (the node), `get_tx_key`, `check_tx_key` (the wallet).
#[test]
fn node_reads_and_transaction_keys() {
  assert_eq!(replay("node reads and transaction keys"), 22);
}

// --- a real wallet RPC (not part of the normal run) --------------------------------------------------

/// The check against real programs, after `signer/test/integration/vault.itest.ts`: a 2-of-3 key
/// ceremony, a deposit, an info exchange and a payout through three `WalletRpcVault`. Needs a regtest
/// monerod and five wallet RPCs as in the integration compose file (three signers, a faucet, a payee):
/// `OXMR_WALLET_E2E_MONEROD`, `OXMR_WALLET_E2E_WALLETS` (three URLs, comma separated),
/// `OXMR_WALLET_E2E_DEV`, `OXMR_WALLET_E2E_USER`. Prints what it saw.
#[test]
#[ignore = "needs a regtest monerod and five wallet RPCs"]
fn end_to_end_against_a_real_wallet_rpc() {
  use crate::vault::backend::get_tx;
  use crate::xmr::{derive_subaddress, DeriveSubaddressParams};
  let env = |name: &str| std::env::var(name).unwrap_or_else(|_| panic!("{name} is not set"));
  let http = crate::http::default_http();
  let monerod_url = env("OXMR_WALLET_E2E_MONEROD");
  let wallet_urls: Vec<String> = env("OXMR_WALLET_E2E_WALLETS").split(',').map(str::to_string).collect();
  assert_eq!(wallet_urls.len(), 3);
  let password = "sgtest-wallet-password";
  let run = format!(
    "{:x}",
    std::time::SystemTime::now()
      .duration_since(std::time::UNIX_EPOCH)
      .unwrap()
      .as_millis()
  );
  let daemon = JsonRpc::new("monerod", &monerod_url, 120_000, http.clone());
  let dev = JsonRpc::new("wallet-dev", &env("OXMR_WALLET_E2E_DEV"), 120_000, http.clone());
  let user = JsonRpc::new("wallet-user", &env("OXMR_WALLET_E2E_USER"), 120_000, http.clone());
  let vault = |i: usize| {
    WalletRpcVault::new(WalletRpcVaultOptions {
      wallet_rpc_url: wallet_urls[i].clone(),
      daemon_rpc_url: monerod_url.clone(),
      wallet_name: format!("sgt-{run}-vault{}", i + 1),
      password: password.to_string(),
      network: Network::Mainnet,
      threshold: 2,
      timeout_ms: 120_000,
      http: http.clone(),
    })
  };
  let vaults = [vault(0), vault(1), vault(2)];
  let (v1, v2, v3) = (&vaults[0], &vaults[1], &vaults[2]);
  let others = |list: &[String], i: usize| -> Vec<String> {
    list
      .iter()
      .enumerate()
      .filter(|(j, _)| *j != i)
      .map(|(_, x)| x.clone())
      .collect()
  };
  let chain_height = || as_int(field(&daemon.call("get_info", &json!({})).unwrap(), "height"), "height").unwrap();

  // Faucet and payee.
  dev
    .call(
      "create_wallet",
      &json!({ "filename": format!("sgt-{run}-dev"), "password": password, "language": "English" }),
    )
    .unwrap();
  let dev_address = as_string(
    field(
      &dev.call("get_address", &json!({ "account_index": 0 })).unwrap(),
      "address",
    ),
    "address",
  )
  .unwrap()
  .to_string();
  let mine = |blocks: i64| {
    daemon
      .call(
        "generateblocks",
        &json!({ "amount_of_blocks": blocks, "wallet_address": dev_address, "starting_nonce": 0 }),
      )
      .unwrap();
    chain_height()
  };
  mine((130 - chain_height()).max(70));
  dev.call("refresh", &json!({})).unwrap();
  user
    .call(
      "create_wallet",
      &json!({ "filename": format!("sgt-{run}-payee"), "password": password, "language": "English" }),
    )
    .unwrap();
  let payee = as_string(
    field(
      &user.call("get_address", &json!({ "account_index": 0 })).unwrap(),
      "address",
    ),
    "address",
  )
  .unwrap()
  .to_string();

  // Key ceremony: open/create, prepare, make, exchange until ready; same address and keys everywhere.
  for v in &vaults {
    assert_eq!(v.open(true).unwrap(), Opened::Created);
  }
  let state = v1.key_state().unwrap();
  assert!(!state.started && !state.ready);
  let mut infos: Vec<String> = vaults.iter().map(|v| v.ceremony_step(0, &[]).unwrap()).collect();
  let mut stage = 1;
  while !v1.key_state().unwrap().ready {
    infos = vaults
      .iter()
      .enumerate()
      .map(|(i, v)| v.ceremony_step(stage, &others(&infos, i)).unwrap())
      .collect();
    stage += 1;
    assert!(stage < 8);
  }
  println!("ceremony: ready after stage {}", stage - 1);
  for v in &vaults {
    let s = v.key_state().unwrap();
    assert_eq!((s.started, s.ready, s.threshold, s.total), (true, true, 2, 3));
  }
  let keys = v1.get_keys().unwrap();
  for v in &vaults {
    assert_eq!(v.get_keys().unwrap(), keys);
  }
  assert_eq!(v2.get_address().unwrap(), keys.address);
  println!("vault address {}", keys.address);
  for v in &vaults {
    v.persist().unwrap();
  }
  // An existing wallet is opened, never replaced. A step of a finished ceremony is refused.
  assert_eq!(v1.open(true).unwrap(), Opened::Opened);
  assert!(v1.ceremony_step(0, &[]).unwrap_err().is_fail_closed());

  // Heights.
  let h = v1.get_height().unwrap();
  assert_eq!((h.wallet, h.daemon, h.synced), (chain_height(), h.wallet, true));

  // Subaddress table: extends in order, is idempotent; a second backend object finds the existing table.
  for v in &vaults {
    assert_eq!(v.ensure_subaddresses(7).unwrap(), 7);
  }
  assert_eq!(v1.ensure_subaddresses(5).unwrap(), 7);
  let again = vault(0);
  assert_eq!(again.ensure_subaddresses(7).unwrap(), 7);
  assert_eq!(again.ensure_subaddresses(9).unwrap(), 9);
  for v in [v2, v3] {
    assert_eq!(v.ensure_subaddresses(9).unwrap(), 9);
  }

  // Incoming outputs: pool entry, then the confirmed outputs with their details.
  let route = |minor: i64| {
    derive_subaddress(&DeriveSubaddressParams {
      spend_pub: keys.spend_pub.as_str().into(),
      view_priv: keys.view_priv.as_str().into(),
      major: 0,
      minor,
      network: Network::Mainnet,
    })
    .unwrap()
  };
  dev.call("refresh", &json!({})).unwrap();
  let sent = dev
    .call(
      "transfer",
      &json!({ "destinations": [{ "address": route(3), "amount": 3 * XMR }, { "address": route(1), "amount": 2 * XMR }], "account_index": 0, "priority": 0 }),
    )
    .unwrap();
  let deposit_tx = as_string(field(&sent, "tx_hash"), "tx_hash").unwrap().to_string();
  v1.get_height().unwrap();
  let mut pool: Vec<(i64, u64)> = v1
    .list_pool_incoming()
    .unwrap()
    .iter()
    .filter(|p| p.txid == deposit_tx)
    .map(|p| (p.minor, p.amount))
    .collect();
  pool.sort_unstable();
  assert_eq!(pool, [(1, 2 * XMR), (3, 3 * XMR)]);
  assert_eq!(v1.list_incoming_outputs(None).unwrap().outputs.len(), 0);
  let height = mine(1) - 1;
  for v in &vaults {
    let list = v.list_incoming_outputs(Some(height)).unwrap();
    assert!(list.heights.synced);
    assert_eq!(list.outputs.len(), 2);
    let o = list.outputs.iter().find(|x| x.minor == 3).unwrap();
    assert_eq!(
      (o.amount, o.txid.as_str(), o.major, o.block_height, o.key_image.as_str()),
      (3 * XMR, deposit_tx.as_str(), 0, height, "")
    );
    assert_eq!(
      (
        o.spent,
        o.unlocked,
        o.unlock_time,
        o.transfer_type.as_deref(),
        o.double_spend_seen
      ),
      (false, false, Some(0), Some("in"), Some(false))
    );
    assert_eq!(o.pubkey.len(), 64);
    assert_eq!(v.list_incoming_outputs(None).unwrap().outputs[0].unlock_time, None);
  }
  let tx = get_tx(v1, &deposit_tx).unwrap().unwrap();
  assert_eq!(
    (
      tx.in_pool,
      tx.block_height,
      tx.confirmations,
      tx.unlock_time,
      tx.double_spend_seen
    ),
    (false, Some(height), 1, 0, false)
  );
  assert_eq!(tx.block_hash, Some(v1.block_hash(height).unwrap()));
  assert_eq!(get_tx(v1, &"ab".repeat(32)).unwrap(), None);
  assert_eq!(
    v1.get_balance().unwrap(),
    Balance {
      balance: 5 * XMR,
      unlocked: 0,
      import_needed: true
    }
  );
  println!("deposit {deposit_tx} seen by all three wallets at height {height}");

  // Info exchange: afterwards every signer has the same key images and the balance can be trusted.
  mine(10);
  let blobs: Vec<String> = vaults.iter().map(|v| v.export_sync_data().unwrap()).collect();
  for (i, v) in vaults.iter().enumerate() {
    let from_others: BySigner = others(&blobs, i)
      .into_iter()
      .enumerate()
      .map(|(j, b)| (format!("peer{j}"), b))
      .collect();
    println!(
      "import_sync_data on signer {}: {} outputs",
      i + 1,
      v.import_sync_data(&from_others).unwrap()
    );
  }
  let mut lists = Vec::new();
  for v in &vaults {
    assert!(!v.get_balance().unwrap().import_needed);
    let outputs = v.list_incoming_outputs(None).unwrap().outputs;
    let list: Vec<(String, String, bool)> = outputs
      .into_iter()
      .map(|o| (o.pubkey, o.key_image, o.unlocked))
      .collect();
    assert!(list
      .iter()
      .all(|(_, key_image, unlocked)| key_image.len() == 64 && *unlocked));
    lists.push(list);
  }
  assert_eq!(lists[1], lists[0]);
  assert_eq!(lists[2], lists[0]);

  // Payout: fee deducted from the payout, a self-payment and change to the vault.
  let self_amount = XMR / 5;
  let destinations = [
    Destination {
      address: payee.clone(),
      amount: XMR,
    },
    Destination {
      address: keys.address.clone(),
      amount: self_amount,
    },
  ];
  let proposal = v1.propose_transfer(&destinations, &[0]).unwrap();
  assert_eq!(proposal.amounts_by_dest, [XMR - proposal.fee, self_amount]);
  let mut description = None;
  for v in &vaults {
    let descs = v.describe_transfer(&proposal.tx_set).unwrap();
    assert_eq!(descs.len(), 1);
    let d = descs[0].clone();
    assert_eq!(
      (
        d.fee,
        d.unlock_time,
        d.ring_size,
        d.dummy_outputs,
        d.change_address.as_str()
      ),
      (proposal.fee, 0, 16, 0, keys.address.as_str())
    );
    assert!(d.payment_id.bytes().all(|b| b == b'0'));
    assert!(d
      .sources
      .iter()
      .all(|s| lists[0].iter().any(|(pubkey, _, _)| *pubkey == s.pubkey)));
    description = Some(d);
  }
  let description = description.unwrap();
  println!(
    "proposal: fee {}, {} input(s), recipients {:?}",
    proposal.fee,
    proposal.key_images.len(),
    description.recipients
  );

  // Signing: a too-early submit and a second signature are refused; the second signer completes the set.
  let none = BySigner::new();
  assert!(matches!(
    v1.submit_transfer(&proposal.tx_set, &none, &none).unwrap_err(),
    Error::MoneroRpc { code: -33, .. }
  ));
  let own = v1.sign_transfer(&proposal.tx_set, &none).unwrap_err();
  assert!(matches!(own, Error::MoneroRpc { .. }));
  println!("proposer signing its own set: {own}");
  assert_eq!(v2.sign_commit(&proposal.tx_set).unwrap(), "");
  let signed = v2.sign_transfer(&proposal.tx_set, &none).unwrap();
  assert_eq!((signed.share.clone(), signed.txids.len()), (None, 1));
  let payout_txid = signed.txids[0].clone();
  let twice = v2.sign_transfer(&proposal.tx_set, &none).unwrap_err();
  assert!(matches!(twice, Error::MoneroRpc { code: -35, .. }));
  println!("second signature of the same signer: {twice}");
  assert_eq!(v1.describe_transfer(&signed.tx_set).unwrap()[0], description);
  let tx_key = v2.get_tx_key(&payout_txid, None).unwrap();
  assert!(!tx_key.is_empty() && tx_key.len() % 64 == 0);
  assert_eq!(
    v1.submit_transfer(&signed.tx_set, &none, &none).unwrap(),
    std::slice::from_ref(&payout_txid)
  );
  assert_eq!(v1.get_tx_key(&payout_txid, None).unwrap(), tx_key);
  println!("payout {payout_txid} submitted");

  // The payout on the node, and the transaction key as a proof for a signer that took no part.
  let sorted = |list: &[String]| {
    let mut list = list.to_vec();
    list.sort();
    list
  };
  let tx = get_tx(v3, &payout_txid).unwrap().unwrap();
  assert_eq!(
    (tx.in_pool, tx.confirmations, tx.fee, tx.extra.as_str(), tx.unlock_time),
    (true, 0, proposal.fee, description.extra.as_str(), 0)
  );
  assert_eq!(sorted(&tx.key_images), sorted(&proposal.key_images));
  assert_eq!(
    v3.key_images_spent(&proposal.key_images).unwrap(),
    vec![2; proposal.key_images.len()]
  );
  for (i, v) in vaults.iter().enumerate() {
    v.get_height().unwrap();
    let out = v.list_outgoing(0).unwrap();
    assert_eq!(out.len(), 1);
    assert_eq!(
      (out[0].txid.as_str(), out[0].height, out[0].fee),
      (payout_txid.as_str(), None, proposal.fee)
    );
    let self_payment = if i == 0 { self_amount } else { 0 };
    assert_eq!(
      v.get_balance().unwrap().balance + out[0].amount + proposal.fee - self_payment,
      5 * XMR
    );
  }
  let height = mine(1) - 1;
  let tx = get_tx(v3, &payout_txid).unwrap().unwrap();
  assert_eq!(
    (tx.in_pool, tx.block_height, tx.confirmations),
    (false, Some(height), 1)
  );
  assert_eq!(
    v3.key_images_spent(&proposal.key_images).unwrap(),
    vec![1; proposal.key_images.len()]
  );
  let proof = v3.check_tx_key(&payout_txid, &tx_key, &payee).unwrap();
  assert_eq!(
    (proof.received, proof.in_pool, proof.confirmations),
    (XMR - proposal.fee, false, 1)
  );
  assert!(v3.check_tx_key(&payout_txid, &tx_key, &keys.address).unwrap().received > 0);
  user.call("refresh", &json!({})).unwrap();
  let user_balance = user.call("get_balance", &json!({ "account_index": 0 })).unwrap();
  assert_eq!(
    crate::util::as_amount(field(&user_balance, "balance"), "balance").unwrap(),
    XMR - proposal.fee
  );
  for (i, v) in vaults.iter().enumerate() {
    v.get_height().unwrap();
    let out = v.list_outgoing(height - 1).unwrap();
    assert_eq!(out.len(), 1);
    assert_eq!(
      (out[0].txid.as_str(), out[0].height, out[0].fee),
      (payout_txid.as_str(), Some(height), proposal.fee)
    );
    let left = out[0].amount + proposal.fee;
    if i == 0 {
      assert!(left == XMR || left == XMR + self_amount);
    } else {
      assert_eq!(left, XMR);
    }
  }
  let balance = v1.get_balance().unwrap();
  assert_eq!((balance.balance, balance.import_needed), (4 * XMR, true));

  // rescan_tx re-processes a transaction without error.
  v3.rescan_tx(&deposit_tx).unwrap();
  assert_eq!(
    v3.list_incoming_outputs(None)
      .unwrap()
      .outputs
      .iter()
      .filter(|o| o.txid == deposit_tx)
      .count(),
    2
  );
  println!(
    "payout mined at height {height}; payee received {}; vault balance {}",
    XMR - proposal.fee,
    balance.balance
  );
}
