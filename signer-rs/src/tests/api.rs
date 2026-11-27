// SPDX-License-Identifier: GPL-3.0-or-later
//! SG-12 (route endpoint, rate limit), SG-23 (public API shapes, no secret in any response): a port of
//! `signer/test/unit/api.test.ts`, the answers recorded from the TypeScript signer
//! (`vectors/api-typescript.json`), and tests of the network side (`HttpServer`).

use super::testkit::*;
use crate::api::server::{Api, ApiDeps, HttpLimits, HttpServer, RateLimiter, Reply};
use crate::audit::solvency::SolvencyAuditor;
use crate::context::{record_objections, record_peer, AdminView, PeerOutcome, PendingAdmin, Phase};
use crate::deposits::watcher::DepositWatcher;
use crate::log::{Level, Logger};
use crate::peer::transport::{PeerServer, PeerServerOptions};
use crate::relayer::Relayer;
use crate::store::{
  ChainStatus, Decision, DepositState, NewPayoutSet, NewWithdrawal, PlanItem, SetInput, SetPlan, SetRole, SetState,
};
use crate::u256::U256;
use crate::util::{parse_json, to_json};
use crate::vault::backend::{Balance, PoolEntry};
use crate::xmr::{AddressType, Network};
use serde_json::{json, Value};
use std::cell::RefCell;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::Arc;
use std::time::Duration;

fn tx_key() -> String {
  "e1".repeat(32)
}
fn tx_set() -> String {
  "d00d".repeat(40)
}

struct T {
  bed: TestBed,
  watcher: Arc<DepositWatcher>,
  api: Arc<Api>,
  healthy: Arc<AtomicBool>,
  /// The raw text of every answer, for the secret scan.
  bodies: RefCell<Vec<String>>,
}

/// `build` of api.test.ts.
fn build(env: &[(&str, Option<&str>)]) -> T {
  let bed = test_bed(BedOptions {
    env,
    ..BedOptions::default()
  });
  let watcher = Arc::new(DepositWatcher::new(bed.ctx.clone()));
  let chain_ctx = bed.ctx.clone();
  let peer_server = Arc::new(PeerServer::new(PeerServerOptions {
    key: bed.cfg.signer_key.clone(),
    address: bed.cfg.signer_address.clone(),
    peers: bed.cfg.peers.clone(),
    store: bed.ctx.store.clone(),
    now: bed.clock.clock(),
    log: Logger::new(Level::Error, Some(Arc::new(|_: &str| {}))),
    on_chain_signers: Box::new(move || chain_ctx.chain().map(|chain| chain.signers)),
  }));
  let healthy = Arc::new(AtomicBool::new(true));
  let is_healthy = healthy.clone();
  let api = Api::new(ApiDeps {
    ctx: bed.ctx.clone(),
    peer_server,
    relayer: Arc::new(Relayer::new(bed.ctx.clone())),
    watcher: watcher.clone(),
    healthy: Arc::new(move || is_healthy.load(Ordering::SeqCst)),
    signed: None,
  });
  T {
    bed,
    watcher,
    api,
    healthy,
    bodies: RefCell::new(Vec::new()),
  }
}

impl T {
  /// Calls the API and remembers the raw response text for the secret scan.
  fn call(&self, method: &str, path: &str, body: &str, client: &str) -> (u16, Value) {
    let Reply { status, body } = self.api.handle(method, path, body, client);
    self.bodies.borrow_mut().push(to_json(&body));
    (status, body)
  }
  fn get(&self, path: &str) -> (u16, Value) {
    self.call("GET", path, "", "10.0.0.1")
  }
  fn post(&self, path: &str, body: &str) -> (u16, Value) {
    self.call("POST", path, body, "10.0.0.1")
  }
}

fn withdrawal(
  id: u64,
  amount: u64,
  xmr_address: String,
  block_number: u64,
  decision: Decision,
  reason: Option<&str>,
) -> NewWithdrawal {
  NewWithdrawal {
    id: U256::from_u64(id),
    requester: test_address(3),
    amount: U256::from_u64(amount),
    xmr_address,
    block_number,
    requested_at: 0,
    decision,
    reason: reason.map(str::to_string),
  }
}

/// A store with deposits in every state, withdrawals, a payout set holding a transaction key, and a
/// reserve snapshot (`populate` of api.test.ts). `more` adds what the recorded TypeScript answers were
/// made with: a parked and a minted deposit, a second pool entry, a payout set without a transaction,
/// counted peer failures and pending admin actions.
fn populate(t: &T, more: bool) {
  let bed = &t.bed;
  let store = &bed.ctx.store;
  let mut outputs = vec![
    output(1, |o| o.block_height = 80),
    output(2, |o| o.block_height = 95),
    output(3, |o| {
      o.block_height = 80;
      o.unlock_time = Some(99);
    }),
    output(4, |o| {
      o.block_height = 80;
      o.minor = 0;
      o.spent = true;
    }),
  ];
  if more {
    outputs.push(output(5, |o| o.block_height = 80));
    outputs.push(output(6, |o| {
      o.block_height = 80;
      o.amount = 3 * XMR;
    }));
  }
  for o in &outputs {
    bed.vault.confirm(o);
  }
  let balance = if more { 9 * XMR } else { 4 * XMR };
  {
    let mut s = bed.vault.s();
    s.outputs = outputs;
    s.pool = vec![PoolEntry {
      txid: hex32(0x99),
      major: 0,
      minor: 1,
      amount: XMR,
    }];
    if more {
      s.pool.push(PoolEntry {
        txid: hex32(0x98),
        major: 0,
        minor: 2,
        amount: 5,
      });
    }
    s.balance = Balance {
      balance,
      unlocked: balance,
      import_needed: false,
    };
  }
  t.watcher.scan().unwrap();
  t.watcher.scan().unwrap();
  if more {
    store
      .set_deposit_note(
        store.live_deposit(&hex32(0x1005)).unwrap().unwrap().id,
        Some("parked: vetoed 3 times in epoch 1"),
      )
      .unwrap();
    store
      .set_deposit_state(
        store.live_deposit(&hex32(0x1006)).unwrap().unwrap().id,
        DepositState::Minted,
        None,
      )
      .unwrap();
  }
  store.set_meta("covered_index", "20").unwrap();
  store.set_meta("confirmed_next_route", "2").unwrap();
  store
    .insert_withdrawal(&withdrawal(1, XMR, xmr_address(1), 5, Decision::Pay, None))
    .unwrap();
  let testnet = xmr_address_of(0, Network::Testnet, AddressType::Standard);
  store
    .insert_withdrawal(&withdrawal(
      2,
      XMR,
      testnet,
      6,
      Decision::Refund,
      Some("invalid Monero address: address is for testnet, expected mainnet"),
    ))
    .unwrap();
  store
    .insert_withdrawal(&withdrawal(3, XMR, xmr_address(2), 7, Decision::Pay, None))
    .unwrap();
  if more {
    store
      .insert_withdrawal(&withdrawal(4, 2 * XMR, xmr_address(3), 8, Decision::Pay, None))
      .unwrap();
  }
  store
    .set_withdrawal_status(&U256::from_u64(3), ChainStatus::Paid, Some(&hex32(0x61)))
    .unwrap();
  store
    .record_set(
      &NewPayoutSet {
        set_id: "set-1".to_string(),
        role: SetRole::Leader,
        leader: bed.cfg.signer_address.clone(),
        slot: 1,
        state: SetState::Signed,
        plan: SetPlan {
          withdrawals: vec![PlanItem {
            id: "1".to_string(),
            address: xmr_address(1),
            amount: XMR.to_string(),
          }],
          self_payments: Vec::new(),
        },
        inputs: vec![SetInput {
          pubkey: hex32(0x1001),
          key_image: hex32(0x3001),
        }],
        extra: "01".to_string(),
        fee: 12345,
        txset: Some(tx_set()),
        complete: true,
        txid: Some(hex32(0x60)),
        txid_own: true,
        tx_key: Some(tx_key()),
        conflict_txid: None,
        note: None,
      },
      u128::from(XMR),
    )
    .unwrap();
  if more {
    store
      .record_set(
        &NewPayoutSet {
          set_id: "set-2".to_string(),
          role: SetRole::Cosigner,
          leader: test_address(1),
          slot: 2,
          state: SetState::Signing,
          plan: SetPlan {
            withdrawals: vec![PlanItem {
              id: "4".to_string(),
              address: xmr_address(3),
              amount: (2 * XMR).to_string(),
            }],
            self_payments: Vec::new(),
          },
          inputs: vec![SetInput {
            pubkey: hex32(0x1005),
            key_image: hex32(0x3005),
          }],
          extra: "01".to_string(),
          fee: 777,
          txset: None,
          complete: false,
          txid: None,
          txid_own: false,
          tx_key: None,
          conflict_txid: None,
          note: None,
        },
        u128::from(2 * XMR),
      )
      .unwrap();
  }
  store.put_ceremony(0, "MultisigxV2R1-ceremony-message").unwrap();
  store.set_meta("admin_approved:0xabc", "now").unwrap();
  SolvencyAuditor::new(bed.ctx.clone()).audit().unwrap();
  if more {
    record_peer(&bed.ctx, &test_address(1), PeerOutcome::Failed, "sigs/mint: timeout");
    record_peer(&bed.ctx, &test_address(2), PeerOutcome::Refused, "no");
    record_objections(&bed.ctx, &test_address(1), &["7".to_string()]);
    let plain = PendingAdmin {
      id: "3".to_string(),
      kind: "set-limits".to_string(),
      executable_at: 1_700_000_600,
      approved: false,
      veto_at: Some(1_700_000_300),
      stale: false,
    };
    let recovery = PendingAdmin {
      id: "4".to_string(),
      kind: "recovery-rotation".to_string(),
      executable_at: 1_700_001_200,
      approved: false,
      veto_at: None,
      stale: false,
    };
    bed.ctx.set_admin(AdminView {
      pending: vec![plain, recovery.clone()],
      recovery_alert: Some(recovery),
    });
  }
}

/// `/^0x[0-9a-f]{n}$/`
fn is_0x_lower_hex(v: &Value, digits: usize) -> bool {
  v.as_str()
    .and_then(|s| s.strip_prefix("0x"))
    .is_some_and(|h| h.len() == digits && h.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
}

// ------------------------------------------------------------------------------------------------
// public read API (SG-23)
// ------------------------------------------------------------------------------------------------

/// GET /v1/status: signer, heights, epoch, and the vault keys the deployer needs (32 bytes of hex each)
#[test]
fn get_v1_status_signer_heights_epoch_and_the_vault_keys_the_deployer_needs() {
  let t = build(&[]);
  populate(&t, false);
  let (status, json) = t.get("/v1/status");
  assert_eq!(status, 200);
  let keys = vault_keys();
  assert_eq!(json["signer"], json!(test_address(0)));
  assert_eq!(json["phase"], "run");
  assert_eq!(json["epoch"], 1);
  assert_eq!(json["moneroHeight"], 100);
  assert_eq!(json["evmBlock"], 1000);
  assert_eq!(json["synced"], true);
  assert_eq!(json["threshold"], 2);
  assert_eq!(json["relayer"], false);
  assert_eq!(
    json["vault"],
    json!({ "address": keys.address, "spendPub": format!("0x{}", keys.spend_pub), "viewPriv": format!("0x{}", keys.view_priv), "network": "mainnet" })
  );
  assert_eq!(json["bridge"]["chainId"], 31337);
  assert_eq!(json["bridge"]["paused"], false);
  assert_eq!(json["bridge"]["signerSetMatches"], true);
  assert_eq!(json["payoutSets"]["signed"], 1);
  assert_eq!(json["payoutSets"]["conflicted"], 0);
  assert_eq!(json["solvencyAlarm"], false);
  assert_eq!(json["admin"], json!({ "pending": [], "recoveryAlert": null }));
  assert!(is_0x_lower_hex(&json["vault"]["spendPub"], 64));
  assert!(is_0x_lower_hex(&json["vault"]["viewPriv"], 64));
}

#[test]
fn get_v1_status_before_setup_is_complete_and_before_the_bridge_is_known() {
  let t = build(&[]);
  t.bed.ctx.with(|s| {
    s.phase = Phase::Setup;
    s.keys = None;
    s.evm = None;
    s.chain = None;
  });
  let json = t.get("/v1/status").1;
  assert_eq!(json["phase"], "setup");
  assert_eq!(json["vault"], Value::Null);
  assert_eq!(json["bridge"], Value::Null);
  assert_eq!(json["epoch"], 0);
  assert_eq!(json["evmBlock"], 0);
  assert_eq!(json["moneroHeight"], 0);
  assert_eq!(json["synced"], false);
  assert_eq!(json["leader"], Value::Null);
  t.bed.ctx.with(|s| {
    s.phase = Phase::WaitingForBridge;
    s.keys = Some(vault_keys());
  });
  let json = t.get("/v1/status").1;
  assert_eq!(json["phase"], "waiting-for-bridge");
  assert_eq!(
    json["vault"]["spendPub"],
    json!(format!("0x{}", vault_keys().spend_pub))
  );
  assert_eq!(json["bridge"], Value::Null);
}

/// GET /v1/deposits?route=: every deposit with confirmations and state; pool transfers as "seen"
#[test]
fn get_v1_deposits_route_every_deposit_with_confirmations_and_state_pool_transfers_as_seen() {
  let t = build(&[]);
  populate(&t, false);
  let json = t.get("/v1/deposits?route=1").1;
  assert_eq!(json["route"], 1);
  let deposits = json["deposits"].as_array().unwrap();
  assert_eq!(deposits.len(), 3);
  assert_eq!(deposits[0]["outPubKey"], json!(hex32(0x1001)));
  assert_eq!(deposits[0]["txid"], json!(hex32(0x2001)));
  assert_eq!(deposits[0]["amount"], json!((2 * XMR).to_string()));
  assert_eq!(deposits[0]["confirmations"], 20);
  assert_eq!(deposits[0]["state"], "attested");
  assert_eq!(deposits[0]["epoch"], 1);
  assert_eq!(deposits[0]["signer"], json!(test_address(0)));
  assert_eq!(deposits[1]["outPubKey"], json!(hex32(0x1002)));
  assert_eq!(deposits[1]["confirmations"], 5);
  assert_eq!(deposits[1]["state"], "confirming");
  assert_eq!(deposits[2]["outPubKey"], json!(hex32(0x1003)));
  assert_eq!(deposits[2]["state"], "rejected");
  assert!(deposits[2]["reason"].as_str().unwrap().contains("unlock time"));
  assert!(is_0x_lower_hex(&deposits[0]["signature"], 130));
  assert!(deposits[1].get("reason").is_none());
  assert_eq!(
    json["pending"],
    json!([{ "txid": hex32(0x99), "amount": XMR.to_string(), "confirmations": 0, "state": "seen" }])
  );
  assert_eq!(t.get("/v1/deposits?route=0").1["deposits"].as_array().unwrap().len(), 1);
  assert_eq!(t.get("/v1/deposits?route=x").0, 400);
  assert_eq!(t.get("/v1/deposits").0, 400);
}

/// GET /v1/withdrawals/:id: unknown, pending with its payout, refund decision, paid with the Monero txid
#[test]
fn get_v1_withdrawals_id_unknown_pending_with_its_payout_refund_decision_paid() {
  let t = build(&[]);
  populate(&t, false);
  assert_eq!(t.get("/v1/withdrawals/9").1, json!({ "id": 9, "status": "unknown" }));
  assert_eq!(
    t.get("/v1/withdrawals/1").1,
    json!({
      "id": 1, "status": "pending", "requester": test_address(3), "amount": XMR.to_string(), "xmrAddress": xmr_address(1), "decision": "pay",
      "payout": { "state": "signed", "txid": hex32(0x60), "fee": "12345" },
    })
  );
  let refund = t.get("/v1/withdrawals/2").1;
  assert_eq!(refund["status"], "pending");
  assert_eq!(refund["decision"], "refund");
  assert!(refund["reason"].as_str().unwrap().contains("testnet"));
  let paid = t.get("/v1/withdrawals/3").1;
  assert_eq!(paid["status"], "paid");
  assert_eq!(paid["xmrTxid"], json!(hex32(0x61)));
  assert_eq!(t.get("/v1/withdrawals/abc").0, 404);
}

/// GET /v1/routes/:index: ready only when the route is registered at confirmed depth and covered by the wallet
#[test]
fn get_v1_routes_index_ready_only_when_registered_at_confirmed_depth_and_covered() {
  let t = build(&[]);
  populate(&t, false);
  assert_eq!(
    t.get("/v1/routes/1").1,
    json!({ "route": 1, "registered": true, "covered": true, "ready": true })
  );
  assert_eq!(
    t.get("/v1/routes/2").1,
    json!({ "route": 2, "registered": false, "covered": true, "ready": false })
  );
  assert_eq!(t.get("/v1/routes/0").1["ready"], false);
  t.bed.ctx.store.set_meta("confirmed_next_route", "40").unwrap();
  assert_eq!(
    t.get("/v1/routes/30").1,
    json!({ "route": 30, "registered": true, "covered": false, "ready": false })
  );
  t.bed.clock.advance(10 * 60_000); // stale view of the bridge: not ready
  assert_eq!(t.get("/v1/routes/1").1["ready"], false);
}

#[test]
fn get_v1_reserves_balance_supply_pending_and_every_vault_output() {
  let t = build(&[]);
  assert_eq!(t.get("/v1/reserves").0, 503);
  populate(&t, false);
  let json = t.get("/v1/reserves").1;
  assert_eq!(json["height"], 100);
  assert_eq!(json["vaultBalance"], json!((4 * XMR).to_string()));
  assert_eq!(json["supply"], "0");
  assert_eq!(json["pendingWithdrawals"], "0");
  assert_eq!(json["trusted"], true);
  assert_eq!(json["solvent"], true);
  let outputs = json["outputs"].as_array().unwrap();
  assert_eq!(outputs.len(), 4);
  assert_eq!(
    outputs[0],
    json!({ "outputKey": hex32(0x1001), "amount": (2 * XMR).to_string(), "height": 80, "txid": hex32(0x2001), "route": 1, "isSpent": false, "spent": null })
  );
}

#[test]
fn get_health_unknown_paths_wrong_methods() {
  let t = build(&[]);
  assert_eq!(t.get("/health"), (200, json!({ "ok": true, "phase": "run" })));
  t.healthy.store(false, Ordering::SeqCst);
  assert_eq!(t.get("/health").0, 503);
  assert_eq!(t.get("/v1/nothing").0, 404);
  assert_eq!(t.post("/v1/status", "{}").0, 405);
  assert_eq!(t.call("DELETE", "/v1/status", "", "10.0.0.1").0, 405);
}

/// returns no secret in any response: not the signer key, not the wallet password, not a transaction key or set
#[test]
fn returns_no_secret_in_any_response() {
  let t = build(&[]);
  populate(&t, false);
  for path in [
    "/health",
    "/v1/status",
    "/v1/reserves",
    "/v1/deposits?route=0",
    "/v1/deposits?route=1",
    "/v1/routes/1",
    "/v1/withdrawals/1",
    "/v1/withdrawals/2",
    "/v1/withdrawals/3",
    "/v1/withdrawals/9",
    "/peer/v1/pubkey",
    "/v1/unknown",
  ] {
    t.get(path);
  }
  t.post("/v1/routes", &to_json(&json!({ "recipient": test_address(3) })));
  t.post("/v1/rescan", &to_json(&json!({ "txid": hex32(5) })));
  t.post("/peer/v1/echo", "{\"v\":1}");
  t.post("/peer/v1/echo", "garbage");
  let all = t.bodies.borrow().join("\n").to_lowercase();
  assert!(t.bodies.borrow().len() >= 16);
  let key = TEST_KEYS[0][2..].to_lowercase();
  for secret in [
    key,
    TEST_PASSWORD.to_lowercase(),
    tx_key(),
    tx_set(),
    "multisigxv2r1".to_string(),
    "admin_approved".to_string(),
  ] {
    assert!(!all.contains(&secret), "{secret}");
  }
  // The private view key of the vault is public by design and is the one key that is returned.
  assert!(all.contains(&vault_keys().view_priv));
  // The peer endpoint hands out the public key only.
  let public = t.get("/peer/v1/pubkey").1;
  assert_eq!(public["address"], json!(test_address(0)));
  let key = public["publicKey"].as_str().unwrap();
  assert!(key.starts_with("0x04") && is_0x_lower_hex(&public["publicKey"], 130));
}

// ------------------------------------------------------------------------------------------------
// POST /v1/routes and /v1/rescan (SG-12)
// ------------------------------------------------------------------------------------------------

#[test]
fn registers_a_route_through_the_relayer_with_a_per_client_rate_limit() {
  let t = build(&[
    ("RELAYER_ENABLED", Some("true")),
    ("ROUTE_RATE_LIMIT_PER_HOUR", Some("2")),
  ]);
  let body = to_json(&json!({ "recipient": test_address(3) }));
  let first = t.post("/v1/routes", &body);
  assert_eq!(first.0, 200);
  assert_eq!(first.1["index"], 2);
  assert!(is_0x_lower_hex(&first.1["txHash"], 64));
  assert_eq!(t.post("/v1/routes", &body).0, 200);
  assert_eq!(t.post("/v1/routes", &body).0, 429);
  assert_eq!(t.call("POST", "/v1/routes", &body, "10.0.0.2").0, 200);
  assert_eq!(
    t.bed
      .evm
      .sent()
      .iter()
      .filter(|s| s.function == "registerRoute")
      .count(),
    3
  );
  t.bed.clock.advance(3_600_001);
  refresh_chain(&t.bed);
  assert_eq!(t.post("/v1/routes", &body).0, 200);
}

#[test]
fn refuses_a_malformed_recipient_and_is_off_unless_the_relayer_is_enabled() {
  let t = build(&[("RELAYER_ENABLED", Some("true"))]);
  let zero = format!("{{\"recipient\":\"0x{}\"}}", "0".repeat(40));
  for bad in ["{\"recipient\":\"0x1234\"}", zero.as_str(), "{}", "x", "[]"] {
    assert_eq!(t.post("/v1/routes", bad).0, 400, "{bad}");
  }
  assert_eq!(t.bed.evm.sent(), Vec::new());
  let t = build(&[]);
  assert_eq!(
    t.post("/v1/routes", &to_json(&json!({ "recipient": test_address(3) })))
      .0,
    503
  );
}

/// POST /v1/rescan re-processes a transaction, rate-limited per client and overall
#[test]
fn post_v1_rescan_re_processes_a_transaction_rate_limited_per_client_and_overall() {
  let t = build(&[("RESCAN_RATE_LIMIT_PER_HOUR", Some("1"))]);
  let body = |n: u64| to_json(&json!({ "txid": format!("0x{}", hex32(n)) }));
  assert_eq!(t.post("/v1/rescan", &body(1)), (200, json!({ "accepted": true })));
  assert_eq!(t.post("/v1/rescan", &body(2)).0, 429);
  let rescans: Vec<String> = t
    .bed
    .vault
    .calls()
    .into_iter()
    .filter(|c| c.starts_with("rescan"))
    .collect();
  assert_eq!(rescans, vec![format!("rescan:{}", hex32(1))]);
  for client in ["a", "b", "c"] {
    assert_eq!(t.call("POST", "/v1/rescan", &body(3), client).0, 200);
  }
  assert_eq!(t.call("POST", "/v1/rescan", &body(4), "d").0, 429);
  assert_eq!(t.call("POST", "/v1/rescan", "{\"txid\":\"zz\"}", "e").0, 400);
}

#[test]
fn rate_limiter_a_sliding_window_per_key() {
  let t = Arc::new(AtomicI64::new(0));
  let clock = t.clone();
  let limiter = RateLimiter::new(2, 1000, Arc::new(move || clock.load(Ordering::SeqCst)));
  assert_eq!(
    [
      limiter.allow("a"),
      limiter.allow("a"),
      limiter.allow("a"),
      limiter.allow("b")
    ],
    [true, true, false, true]
  );
  t.store(1001, Ordering::SeqCst);
  assert!(limiter.allow("a"));
}

// ------------------------------------------------------------------------------------------------
// address of the route recipient
// ------------------------------------------------------------------------------------------------

#[test]
fn is_checksummed_before_it_reaches_the_bridge() {
  let t = build(&[("RELAYER_ENABLED", Some("true"))]);
  t.post(
    "/v1/routes",
    &to_json(&json!({ "recipient": test_address(3).to_lowercase() })),
  );
  assert_eq!(t.bed.evm.sent()[0].args, vec![json!(test_address(3))]);
}

// ------------------------------------------------------------------------------------------------
// The answers of the TypeScript signer (not in api.test.ts)
// ------------------------------------------------------------------------------------------------

/// Sends the recorded requests of one state in their order and compares status and JSON text.
fn replay(t: &T, states: &Value, state: &str) {
  let requests = states[state].as_array().unwrap();
  assert!(requests.len() > 80);
  for (i, r) in requests.iter().enumerate() {
    let (method, url, body) = (
      r["method"].as_str().unwrap(),
      r["url"].as_str().unwrap(),
      r["body"].as_str().unwrap(),
    );
    let reply = t.api.handle(method, url, body, "10.0.0.1");
    let what = format!("{state} #{i}: {method} {url} {body}");
    assert_eq!(to_json(&reply.body), r["json"].as_str().unwrap(), "{what}");
    assert_eq!(u64::from(reply.status), r["status"].as_u64().unwrap(), "{what}");
  }
}

/// Every answer is the same text, byte for byte and key for key, as the TypeScript signer gave for the
/// same state (`JSON.stringify` of the reply body of `createApi(...).handle`): a fresh test bed; a
/// populated one (deposits attested, confirming, rejected, parked and minted, pool entries, withdrawals,
/// payout sets, an audit, peer failures, pending admin actions); the same after a halt; before setup is
/// complete; and with the relayer on and small rate limits.
#[test]
fn answers_are_byte_identical_to_the_typescript_signer() {
  let fixture = parse_json(include_str!("vectors/api-typescript.json")).unwrap();
  let states = &fixture["states"];
  assert_eq!(states.as_object().unwrap().len(), 5);

  replay(&build(&[]), states, "fresh");

  let t = build(&[]);
  populate(&t, true);
  replay(&t, states, "populated");
  t.bed.ctx.with(|s| {
    s.phase = Phase::Halted;
    s.halt_reason = Some("conservation ledger mismatch".to_string());
    s.solvency_alarm = true;
    s.import_needed = Some(true);
  });
  t.healthy.store(false, Ordering::SeqCst);
  replay(&t, states, "halted");

  let t = build(&[]);
  t.bed.ctx.with(|s| {
    s.phase = Phase::Setup;
    s.keys = None;
    s.evm = None;
    s.chain = None;
  });
  replay(&t, states, "setup");

  let t = build(&[
    ("RELAYER_ENABLED", Some("true")),
    ("ROUTE_RATE_LIMIT_PER_HOUR", Some("3")),
    ("RESCAN_RATE_LIMIT_PER_HOUR", Some("2")),
  ]);
  populate(&t, true);
  replay(&t, states, "relayer");
}

/// An error inside `handle` is logged once as `request failed` and answered with 500 (the `catch` of
/// the request callback in server.ts).
#[test]
fn an_error_inside_is_logged_as_request_failed_and_answered_with_500() {
  let t = build(&[]);
  // The store is closed: every read of it fails.
  t.bed.ctx.store.close().unwrap();
  t.bed.clear_logs();
  let (status, body) = t.get("/v1/status");
  assert_eq!((status, body), (500, json!({ "error": "internal error" })));
  let failed = t.bed.logged("request failed");
  assert_eq!(failed.len(), 1);
  assert_eq!(failed[0]["level"], "error");
  assert!(failed[0]["err"].is_string());
  // A URL that `new URL(url, 'http://signer')` refuses.
  t.bed.clear_logs();
  assert_eq!(t.get("http://[").0, 500);
  assert_eq!(t.bed.logged("request failed")[0]["err"], "Invalid URL");
}

// ------------------------------------------------------------------------------------------------
// The network side (not in api.test.ts). These tests start the server's own threads; the test thread
// only talks to the socket.
// ------------------------------------------------------------------------------------------------

/// Sends raw request text on a new connection and reads until the server closes it.
fn raw(port: u16, request: &[u8]) -> String {
  let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
  stream.set_read_timeout(Some(Duration::from_secs(20))).unwrap();
  stream.write_all(request).unwrap();
  let mut out = Vec::new();
  let _ = stream.read_to_end(&mut out);
  String::from_utf8_lossy(&out).into_owned()
}

const CHUNKED: &str = "Transfer-Encoding: chunked";

/// (status line, header lines without the date, body) of one answer.
fn parts(answer: &str) -> (String, Vec<String>, String) {
  let (head, body) = answer
    .split_once("\r\n\r\n")
    .unwrap_or_else(|| panic!("no header end in {answer:?}"));
  let mut lines = head.split("\r\n").map(str::to_string);
  let status = lines.next().unwrap();
  let headers: Vec<String> = lines.filter(|l| !l.starts_with("Date: ")).collect();
  let body = if headers.iter().any(|l| l == CHUNKED) {
    unchunk(body)
  } else {
    body.to_string()
  };
  (status, headers, body)
}

/// The body of an answer that was sent in chunks.
fn unchunk(body: &str) -> String {
  let mut out = String::new();
  let mut rest = body;
  loop {
    let (size, after) = rest.split_once("\r\n").unwrap();
    let n = usize::from_str_radix(size, 16).unwrap();
    if n == 0 {
      assert_eq!(after, "\r\n");
      return out;
    }
    out.push_str(&after[..n]);
    assert_eq!(&after[n..n + 2], "\r\n");
    rest = &after[n + 2..];
  }
}

/// The header lines of an answer without the date, as the Node server sends them.
fn headers(keep_alive: bool, chunked: bool) -> Vec<String> {
  let mut list: Vec<String> = [
    "content-type: application/json",
    "cache-control: no-store",
    "x-content-type-options: nosniff",
    "access-control-allow-origin: *",
    "access-control-allow-methods: GET, POST, OPTIONS",
    "access-control-allow-headers: content-type",
  ]
  .iter()
  .map(|s| s.to_string())
  .collect();
  if keep_alive {
    list.push("Connection: keep-alive".to_string());
    list.push("Keep-Alive: timeout=5".to_string());
  } else {
    list.push("Connection: close".to_string());
  }
  if chunked {
    list.push(CHUNKED.to_string());
  }
  list
}

const CLOSE: &str = "Host: x\r\nConnection: close\r\n";
const HEALTH: &str = "{\"ok\":true,\"phase\":\"run\"}";

#[test]
fn http_server_status_headers_and_body_of_every_kind_of_answer() {
  let t = build(&[]);
  let server = HttpServer::bind("127.0.0.1", 0, t.api.clone()).unwrap();
  let port = server.port();
  assert_ne!(port, 0);

  let answer = raw(port, format!("GET /health HTTP/1.1\r\n{CLOSE}\r\n").as_bytes());
  assert_eq!(
    parts(&answer),
    ("HTTP/1.1 200 OK".to_string(), headers(false, true), HEALTH.to_string())
  );
  assert!(answer.contains("\r\nDate: ") && answer.contains(" GMT\r\n"));
  assert!(!answer.to_lowercase().contains("server:"));

  // The preflight: 204, the same headers, no body; the body of the request is not looked at.
  let answer = raw(port, format!("OPTIONS /v1/routes HTTP/1.1\r\n{CLOSE}\r\n").as_bytes());
  assert_eq!(
    parts(&answer),
    (
      "HTTP/1.1 204 No Content".to_string(),
      headers(false, false),
      String::new()
    )
  );
  let answer = raw(
    port,
    format!("OPTIONS * HTTP/1.1\r\n{CLOSE}Content-Length: 2\r\n\r\n{{}}").as_bytes(),
  );
  assert_eq!(parts(&answer).0, "HTTP/1.1 204 No Content");

  let not_found = "{\"error\":\"not found\"}";
  let answer = raw(port, format!("GET /v1/nothing?x=1 HTTP/1.1\r\n{CLOSE}\r\n").as_bytes());
  assert_eq!(
    parts(&answer),
    (
      "HTTP/1.1 404 Not Found".to_string(),
      headers(false, true),
      not_found.to_string()
    )
  );

  let answer = raw(port, format!("DELETE /v1/status HTTP/1.1\r\n{CLOSE}\r\n").as_bytes());
  assert_eq!(
    (parts(&answer).0.as_str(), parts(&answer).2.as_str()),
    ("HTTP/1.1 405 Method Not Allowed", "{\"error\":\"method not allowed\"}")
  );

  // HEAD is not a method of this API: 405, and as for every HEAD no body is sent.
  let answer = raw(port, format!("HEAD /health HTTP/1.1\r\n{CLOSE}\r\n").as_bytes());
  assert_eq!(
    parts(&answer),
    (
      "HTTP/1.1 405 Method Not Allowed".to_string(),
      headers(false, false),
      String::new()
    )
  );

  let post = |path: &str, body: &[u8]| {
    let mut request = format!("POST {path} HTTP/1.1\r\n{CLOSE}Content-Length: {}\r\n\r\n", body.len()).into_bytes();
    request.extend_from_slice(body);
    let answer = raw(port, &request);
    (parts(&answer).0, parts(&answer).2)
  };
  assert_eq!(
    post("/v1/rescan", b"{"),
    (
      "HTTP/1.1 400 Bad Request".to_string(),
      "{\"error\":\"body must be a JSON object\"}".to_string()
    )
  );
  assert_eq!(
    post("/v1/rescan", b"{\"txid\":\"zz\"}").1,
    "{\"error\":\"txid must be 32 bytes of hex\"}"
  );
  assert_eq!(post("/v1/rescan", b"").1, "{\"error\":\"body must be a JSON object\"}");
  assert_eq!(
    post("/v1/routes", b"{}"),
    (
      "HTTP/1.1 503 Service Unavailable".to_string(),
      "{\"error\":\"this signer does not relay\"}".to_string()
    )
  );
  // Bytes that are not UTF-8 become U+FFFD, as in Node; the body is then not JSON.
  assert_eq!(post("/v1/rescan", b"\xff{}").0, "HTTP/1.1 400 Bad Request");
  // 16 KiB is the largest public body; one byte more is refused.
  let mut largest = b"{\"a\":\"".to_vec();
  largest.resize(16 * 1024 - 2, b'x');
  largest.extend_from_slice(b"\"}");
  assert_eq!(
    post("/v1/routes", &largest).1,
    "{\"error\":\"this signer does not relay\"}"
  );
  largest.insert(0, b' ');
  assert_eq!(
    post("/v1/routes", &largest),
    (
      "HTTP/1.1 413 Payload Too Large".to_string(),
      "{\"error\":\"body too large\"}".to_string()
    )
  );
  // The peer endpoint takes more than that (its limit is 64 MiB).
  assert_eq!(
    post("/peer/v1/echo", &largest),
    (
      "HTTP/1.1 400 Bad Request".to_string(),
      "{\"error\":\"malformed request\"}".to_string()
    )
  );
  let answer = raw(port, format!("GET /peer/v1/pubkey HTTP/1.1\r\n{CLOSE}\r\n").as_bytes());
  assert_eq!(
    parse_json(&parts(&answer).2).unwrap()["address"],
    json!(test_address(0))
  );

  // A body sent in chunks (with a chunk extension and a trailer), and one that is too large.
  let chunks = "5;x=1\r\n{\"txi\r\n8\r\nd\":\"zz\"}\r\n0\r\nTrailer: 1\r\n\r\n";
  let answer = raw(
    port,
    format!("POST /v1/rescan HTTP/1.1\r\n{CLOSE}Transfer-Encoding: chunked\r\n\r\n{chunks}").as_bytes(),
  );
  assert_eq!(parts(&answer).2, "{\"error\":\"txid must be 32 bytes of hex\"}");
  let big = format!(
    "2000\r\n{}\r\n2001\r\n{}\r\n0\r\n\r\n",
    " ".repeat(0x2000),
    " ".repeat(0x2001)
  );
  let answer = raw(
    port,
    format!("POST /v1/rescan HTTP/1.1\r\n{CLOSE}Transfer-Encoding: chunked\r\n\r\n{big}").as_bytes(),
  );
  assert_eq!(parts(&answer).0, "HTTP/1.1 413 Payload Too Large");
  let answer = raw(
    port,
    format!("POST /v1/rescan HTTP/1.1\r\n{CLOSE}Transfer-Encoding: chunked\r\n\r\nzz\r\n").as_bytes(),
  );
  assert_eq!(answer, "HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");

  // `Expect: 100-continue` is answered before the body is read.
  let answer = raw(
    port,
    format!("POST /v1/rescan HTTP/1.1\r\n{CLOSE}Expect: 100-continue\r\nContent-Length: 2\r\n\r\n{{}}").as_bytes(),
  );
  let rest = answer.strip_prefix("HTTP/1.1 100 Continue\r\n\r\n").unwrap();
  assert_eq!(parts(rest).2, "{\"error\":\"txid must be 32 bytes of hex\"}");

  // Two requests on one connection (and an empty line between them); an HTTP/1.0 request closes it and has no chunks.
  let answer = raw(
    port,
    format!("GET /health HTTP/1.1\r\nHost: x\r\n\r\n\r\nGET /v1/routes/1 HTTP/1.1\r\n{CLOSE}\r\n").as_bytes(),
  );
  let (first, second) = answer.split_at(answer.rfind("HTTP/1.1 200 OK\r\n").unwrap());
  assert_eq!(
    parts(first),
    ("HTTP/1.1 200 OK".to_string(), headers(true, true), HEALTH.to_string())
  );
  assert_eq!(
    parts(second).2,
    "{\"route\":1,\"registered\":true,\"covered\":false,\"ready\":false}"
  );
  let answer = raw(port, b"GET /health HTTP/1.0\r\n\r\n");
  assert_eq!(
    parts(&answer),
    ("HTTP/1.1 200 OK".to_string(), headers(false, false), HEALTH.to_string())
  );

  // The client address is the rate-limit key: the second rescan from this address is refused.
  let t2 = build(&[("RESCAN_RATE_LIMIT_PER_HOUR", Some("1"))]);
  let server2 = HttpServer::bind("127.0.0.1", 0, t2.api.clone()).unwrap();
  let rescan = |n: u64| {
    let body = to_json(&json!({ "txid": hex32(n) }));
    let answer = raw(
      server2.port(),
      format!(
        "POST /v1/rescan HTTP/1.1\r\n{CLOSE}Content-Length: {}\r\n\r\n{body}",
        body.len()
      )
      .as_bytes(),
    );
    parts(&answer).0
  };
  assert_eq!(rescan(1), "HTTP/1.1 200 OK");
  assert_eq!(rescan(2), "HTTP/1.1 429 Too Many Requests");
  server2.stop();
  // The rescan runs on a thread of its own after the answer.
  for _ in 0..200 {
    if t2.bed.vault.calls().iter().any(|c| c.starts_with("rescan")) {
      break;
    }
    std::thread::sleep(Duration::from_millis(10));
  }
  assert_eq!(
    t2.bed
      .vault
      .calls()
      .into_iter()
      .filter(|c| c.starts_with("rescan"))
      .collect::<Vec<_>>(),
    vec![format!("rescan:{}", hex32(1))]
  );

  server.stop();
  server.stop();
  assert!(TcpStream::connect(("127.0.0.1", port)).is_err());
}

/// What the HTTP parser of Node refuses is refused here, with the same answer.
#[test]
fn http_server_refuses_what_the_node_server_refuses() {
  let t = build(&[]);
  let server = HttpServer::bind("127.0.0.1", 0, t.api.clone()).unwrap();
  let port = server.port();
  let bad_request = "HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n";
  let long = "x".repeat(17_000);
  for request in [
    // A method Node does not know; a method in lower case.
    "FOO /health HTTP/1.1\r\nHost: x\r\n\r\n".to_string(),
    "get /health HTTP/1.1\r\nHost: x\r\n\r\n".to_string(),
    // Not HTTP/1.x; too many or too few words; a space, a control character or a byte above ASCII in the target.
    "GET /health HTTP/2.0\r\nHost: x\r\n\r\n".to_string(),
    "GET /health\r\nHost: x\r\n\r\n".to_string(),
    "GET /health x HTTP/1.1\r\nHost: x\r\n\r\n".to_string(),
    "GET /he\talth HTTP/1.1\r\nHost: x\r\n\r\n".to_string(),
    "GET /health/\u{e9} HTTP/1.1\r\nHost: x\r\n\r\n".to_string(),
    // HTTP/1.1 without Host, or with two.
    "GET /health HTTP/1.1\r\n\r\n".to_string(),
    "GET /health HTTP/1.1\r\nHost: x\r\nHost: y\r\n\r\n".to_string(),
    // Headers: no colon, a space before the colon, a folded line, a control character in the value.
    "GET /health HTTP/1.1\r\nHost: x\r\nnonsense\r\n\r\n".to_string(),
    "GET /health HTTP/1.1\r\nHost : x\r\n\r\n".to_string(),
    "GET /health HTTP/1.1\r\nHost: x\r\n folded\r\n\r\n".to_string(),
    "GET /health HTTP/1.1\r\nHost: x\r\nX: a\u{1}b\r\n\r\n".to_string(),
    "GET /health HTTP/1.1\r\nHost: x\nX: y\r\n\r\n".to_string(),
    // The length of the body: both ways at once (request smuggling), twice, not a number, too large for 64 bits.
    "POST /v1/routes HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\nTransfer-Encoding: chunked\r\n\r\n{}".to_string(),
    "POST /v1/routes HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\nContent-Length: 2\r\n\r\n{}".to_string(),
    "POST /v1/routes HTTP/1.1\r\nHost: x\r\nContent-Length: +2\r\n\r\n{}".to_string(),
    "POST /v1/routes HTTP/1.1\r\nHost: x\r\nContent-Length: 18446744073709551616\r\n\r\n{}".to_string(),
    "POST /v1/routes HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: gzip\r\n\r\n{}".to_string(),
  ] {
    assert_eq!(raw(port, request.as_bytes()), bad_request, "{request:?}");
  }
  // Request line and headers above 16 KiB.
  let too_large = "HTTP/1.1 431 Request Header Fields Too Large\r\nConnection: close\r\n\r\n";
  assert_eq!(
    raw(
      port,
      format!("GET /health HTTP/1.1\r\nHost: x\r\nX-Big: {long}\r\n\r\n").as_bytes()
    ),
    too_large
  );
  assert_eq!(
    raw(port, format!("GET /v1/{long} HTTP/1.1\r\nHost: x\r\n\r\n").as_bytes()),
    too_large
  );
  assert_eq!(raw(port, long.as_bytes()), too_large);
  // An expectation this server does not know; CONNECT gets no answer at all.
  assert!(raw(port, b"GET /health HTTP/1.1\r\nHost: x\r\nExpect: other\r\n\r\n")
    .starts_with("HTTP/1.1 417 Expectation Failed\r\n"));
  assert_eq!(raw(port, b"CONNECT example.test:443 HTTP/1.1\r\nHost: x\r\n\r\n"), "");
  // Methods Node knows and this API does not have: 405 from the API.
  for method in ["PUT", "PATCH", "TRACE", "PROPFIND"] {
    assert_eq!(
      parts(&raw(
        port,
        format!("{method} /health HTTP/1.1\r\n{CLOSE}\r\n").as_bytes()
      ))
      .0,
      "HTTP/1.1 405 Method Not Allowed"
    );
  }
  // After all that the server still answers.
  assert_eq!(
    parts(&raw(port, format!("GET /health HTTP/1.1\r\n{CLOSE}\r\n").as_bytes())).2,
    HEALTH
  );
  server.stop();
}

/// A body that is declared and never comes cannot hold the server up or bring it down, and requests are
/// served side by side.
#[test]
fn http_server_a_declared_body_that_never_comes() {
  let t = build(&[]);
  let server = HttpServer::bind("127.0.0.1", 0, t.api.clone()).unwrap();
  let port = server.port();
  let status = |request: &str| parts(&raw(port, request.as_bytes())).0;

  // Declared lengths far above any memory. A GET is answered without its body (as in Node); a POST above its limit is refused at once.
  assert_eq!(
    status("GET /health HTTP/1.1\r\nHost: x\r\nContent-Length: 9999999999999999\r\n\r\n"),
    "HTTP/1.1 200 OK"
  );
  assert_eq!(
    status("POST /v1/routes HTTP/1.1\r\nHost: x\r\nContent-Length: 18446744073709551615\r\n\r\n{}"),
    "HTTP/1.1 413 Payload Too Large"
  );
  assert_eq!(
    status("POST /peer/v1/echo HTTP/1.1\r\nHost: x\r\nContent-Length: 4611686018427387904\r\n\r\nabc"),
    "HTTP/1.1 413 Payload Too Large"
  );
  assert_eq!(
    status("POST /peer/v1/echo HTTP/1.1\r\nHost: x\r\nContent-Length: 67108865\r\n\r\n"),
    "HTTP/1.1 413 Payload Too Large"
  );
  assert_eq!(
    status("OPTIONS /v1/routes HTTP/1.1\r\nHost: x\r\nContent-Length: 134217729\r\n\r\n"),
    "HTTP/1.1 204 No Content"
  );
  // The connection is closed after such an answer: what follows on it is not read as a request.
  let answer = raw(
    port,
    b"GET /health HTTP/1.1\r\nHost: x\r\nContent-Length: 40\r\n\r\nGET /v1/status HTTP/1.1\r\nHost: x\r\n\r\n",
  );
  assert_eq!(
    parts(&answer),
    ("HTTP/1.1 200 OK".to_string(), headers(false, true), HEALTH.to_string())
  );

  // A body that stops half way. While that request waits, another one is answered.
  let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
  let body = to_json(&json!({ "txid": hex32(1) }));
  stream
    .write_all(format!("POST /v1/rescan HTTP/1.1\r\nHost: x\r\nContent-Length: 5000\r\n\r\n{body}").as_bytes())
    .unwrap();
  assert_eq!(
    status(&format!("GET /health HTTP/1.1\r\n{CLOSE}\r\n")),
    "HTTP/1.1 200 OK"
  );
  // The client goes away: nothing is handled, though what came is a whole request. `request failed`
  // with `aborted`, as in Node.
  t.bed.clear_logs();
  stream.shutdown(std::net::Shutdown::Write).unwrap();
  stream.set_read_timeout(Some(Duration::from_secs(20))).unwrap();
  let mut out = Vec::new();
  let _ = stream.read_to_end(&mut out);
  assert_eq!(out, Vec::<u8>::new());
  assert_eq!(t.bed.logged("request failed")[0]["err"], "aborted");
  assert!(!t.bed.vault.calls().iter().any(|c| c.starts_with("rescan")));
  server.stop();
}

/// Reads one answer with a chunked body from a connection that stays open.
fn read_answer(stream: &mut TcpStream) -> String {
  let mut out = Vec::new();
  let mut byte = [0u8; 1];
  while !out.ends_with(b"\r\n0\r\n\r\n") {
    assert_eq!(
      stream.read(&mut byte).unwrap(),
      1,
      "connection closed after {:?}",
      String::from_utf8_lossy(&out)
    );
    out.push(byte[0]);
  }
  String::from_utf8_lossy(&out).into_owned()
}

/// The time limits of the Node server (here much shorter) and the limit on connections.
#[test]
fn http_server_time_limits() {
  let t = build(&[]);
  let limits = HttpLimits {
    headers_timeout: Duration::from_millis(300),
    request_timeout: Duration::from_millis(600),
    keep_alive_timeout: Duration::from_millis(1200),
    ..HttpLimits::default()
  };
  let server = HttpServer::bind_with("127.0.0.1", 0, t.api.clone(), limits).unwrap();
  let port = server.port();
  let timed_out = "HTTP/1.1 408 Request Timeout\r\nConnection: close\r\n\r\n";
  let started = std::time::Instant::now();
  // Nothing is sent; the headers do not end; the body does not come.
  assert_eq!(raw(port, b""), timed_out);
  assert!(started.elapsed() >= Duration::from_millis(300));
  assert_eq!(raw(port, b"GET /health HTTP/1.1\r\nHost: x\r\n"), timed_out);
  let started = std::time::Instant::now();
  assert_eq!(
    raw(
      port,
      b"POST /v1/rescan HTTP/1.1\r\nHost: x\r\nContent-Length: 10\r\n\r\n{}"
    ),
    timed_out
  );
  assert!(started.elapsed() >= Duration::from_millis(600));

  // A connection that is kept: a second request after a pause, then silence until the server closes it without a word.
  let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
  stream.set_read_timeout(Some(Duration::from_secs(20))).unwrap();
  let request = b"GET /health HTTP/1.1\r\nHost: x\r\n\r\n";
  stream.write_all(request).unwrap();
  let answer = read_answer(&mut stream);
  assert!(
    answer.contains("\r\nConnection: keep-alive\r\nKeep-Alive: timeout=1\r\n"),
    "{answer}"
  );
  std::thread::sleep(Duration::from_millis(500));
  stream.write_all(request).unwrap();
  assert_eq!(parts(&read_answer(&mut stream)).2, HEALTH);
  let started = std::time::Instant::now();
  let mut rest = Vec::new();
  let _ = stream.read_to_end(&mut rest);
  assert_eq!(rest, Vec::<u8>::new());
  assert!(started.elapsed() >= Duration::from_millis(1100) && started.elapsed() < Duration::from_secs(10));
  server.stop();

  // One connection at most: a second one is closed at once, until the first is gone.
  let limits = HttpLimits {
    max_connections: 1,
    ..HttpLimits::default()
  };
  let server = HttpServer::bind_with("127.0.0.1", 0, t.api.clone(), limits).unwrap();
  let port = server.port();
  let mut first = TcpStream::connect(("127.0.0.1", port)).unwrap();
  first.set_read_timeout(Some(Duration::from_secs(20))).unwrap();
  first.write_all(request).unwrap();
  assert_eq!(parts(&read_answer(&mut first)).2, HEALTH);
  assert_eq!(raw(port, format!("GET /health HTTP/1.1\r\n{CLOSE}\r\n").as_bytes()), "");
  // `stop` closes the connection that is still open and does not wait for its time limit.
  let started = std::time::Instant::now();
  server.stop();
  assert!(started.elapsed() < Duration::from_secs(3));
  let mut rest = Vec::new();
  let _ = first.read_to_end(&mut rest);
  assert_eq!(rest, Vec::<u8>::new());
  assert!(TcpStream::connect(("127.0.0.1", port)).is_err());
}
