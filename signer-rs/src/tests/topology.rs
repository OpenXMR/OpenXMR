// SPDX-License-Identifier: GPL-3.0-or-later
//! A port of `signer/test/unit/topology.test.ts`.
//! Two machines and an offline recovery key: the signer set with a signer that never answers, who leads,
//! who is asked, how the vault numbers its signers; and the signed answers a machine without a public
//! port gives through its peer.

use super::ledger::{
  api_of, code, describe_tx, input, quiet_processor, refusal, set_id_of, slot_led, FEE, OXIDE, TOKEN,
};
use super::testkit::*;
use crate::api::server::Api;
use crate::api::signed::{
  answer_signer, sign_answer, AnswerKind, AnswerPayload, SignedAnswer, SignedAnswers, SIGNED_PREFIX,
};
use crate::audit::solvency::SolvencyAuditor;
use crate::cli::setup::run_ceremony;
use crate::config::{
  ceremony_id_of, configured_signers, load_config, online_peers, online_signers, vault_participants, Config,
};
use crate::context::running;
use crate::deposits::watcher::DepositWatcher;
use crate::error::{Error, Result};
use crate::eth::{hash_message, recover_address};
use crate::http::{Http, HttpRequest, HttpResponse};
use crate::store::{PlanItem, SetPlan};
use crate::u256::U256;
use crate::util::{parse_json, to_json};
use crate::vault::backend::{Balance, BySigner, KeyState, ProposedTransfer, VaultBackend};
use crate::vault::oxide::{OxideVault, OxideVaultOptions};
use crate::withdrawals::leader::leader_of;
use crate::withdrawals::processor::{sync_settings, sync_settings_value, WithdrawalProcessor};
use crate::withdrawals::reader::WithdrawalReader;
use crate::xmr::Network;
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};

// PUBLIC TEST KEYS (Anvil). A and B have machines; C is the recovery key on paper; T is the throwaway
// address the temporary machine uses during the ceremony.
fn a() -> String {
  test_address(0)
}
fn b() -> String {
  test_address(1)
}
fn c() -> String {
  test_address(2)
}
fn t() -> String {
  test_address(3)
}

type Pairs = Vec<(String, Option<String>)>;

/// Run-phase environment of machine `i` (0 = A, 1 = B): one peer with a URL, C offline.
fn two_machines(i: usize, extra: &[(&str, Option<&str>)]) -> Pairs {
  let mut env: Pairs = OXIDE
    .iter()
    .map(|(k, v)| ((*k).to_string(), v.map(str::to_string)))
    .collect();
  env.push((
    "PEERS".to_string(),
    Some(format!("{}@http://peer.test:7100", if i == 0 { b() } else { a() })),
  ));
  env.push(("OFFLINE_SIGNERS".to_string(), Some(c())));
  env.push(("MIN_UNLOCKED_OUTPUTS".to_string(), Some("1".to_string())));
  env.extend(extra.iter().map(|(k, v)| ((*k).to_string(), v.map(str::to_string))));
  env
}
fn refs(env: &Pairs) -> Vec<(&str, Option<&str>)> {
  env.iter().map(|(k, v)| (k.as_str(), v.as_deref())).collect()
}
fn load(i: usize, env: &Pairs) -> Result<Config> {
  load_config(&test_env(i, &refs(env)), &|_| {
    Err(std::io::Error::other("no files in unit tests"))
  })
}
fn problems(env: &Pairs) -> String {
  match load(0, env) {
    Err(Error::Config(problems)) => problems.join("; "),
    Err(e) => panic!("{e}"),
    Ok(_) => String::new(),
  }
}
fn machine_bed(i: usize) -> TestBed {
  let env = two_machines(i, &[]);
  test_bed(BedOptions {
    i,
    env: &refs(&env),
    ..BedOptions::default()
  })
}

// ---------------------------------------------------------------------------------------------------
// configuration with an offline signer
// ---------------------------------------------------------------------------------------------------

// the set is A, B and C; C has no URL, is no run-phase peer and leads no slot
#[test]
fn the_set_is_a_b_and_c_and_c_has_no_url_is_no_run_phase_peer_and_leads_no_slot() {
  let cfg = load(0, &two_machines(0, &[])).unwrap();
  assert_eq!(configured_signers(&cfg), vec![c(), b(), a()]);
  assert_eq!(online_signers(&cfg), vec![b(), a()]);
  assert_eq!(
    online_peers(&cfg).iter().map(|p| p.address.clone()).collect::<Vec<_>>(),
    vec![b()]
  );
  assert_eq!(cfg.threshold, 2);
}

// the vault numbers the machines first and the offline key last, whatever its address is
#[test]
fn the_vault_numbers_the_machines_first_and_the_offline_key_last() {
  // C (0x3C44...) sorts before B (0x7099...) and A (0xf39F...): by address it would be participant 1.
  assert_eq!(
    vault_participants(&load(0, &two_machines(0, &[])).unwrap()),
    vec![b(), a(), c()]
  );
  assert_eq!(
    vault_participants(&load(1, &two_machines(1, &[])).unwrap()),
    vec![b(), a(), c()]
  );
  // During the ceremony the temporary machine uses another address, T, and is a peer with a URL.
  let ceremony = |i: usize, me: &str| {
    let peers: Vec<String> = [a(), b(), t()]
      .iter()
      .filter(|x| x.as_str() != me)
      .map(|x| format!("{x}@http://{}.test:7100", &x[2..6]))
      .collect();
    let mut env: Pairs = OXIDE
      .iter()
      .map(|(k, v)| ((*k).to_string(), v.map(str::to_string)))
      .collect();
    env.push(("PEERS".to_string(), Some(peers.join(","))));
    env.push(("OFFLINE_SIGNERS".to_string(), Some(t())));
    load(i, &env).unwrap()
  };
  let (on_a, on_b, on_t) = (ceremony(0, &a()), ceremony(1, &b()), ceremony(3, &t()));
  for cfg in [&on_a, &on_b, &on_t] {
    assert_eq!(vault_participants(cfg), vec![b(), a(), t()]);
  }
  // All three compute the same ceremony id; it differs from the id of the same set without an offline signer.
  let ids: BTreeSet<String> = [&on_a, &on_b, &on_t].iter().map(|cfg| ceremony_id_of(cfg)).collect();
  assert_eq!(ids.len(), 1);
  let mut env: Pairs = OXIDE
    .iter()
    .map(|(k, v)| ((*k).to_string(), v.map(str::to_string)))
    .collect();
  env.push((
    "PEERS".to_string(),
    Some(format!("{}@http://b.test:7100,{}@http://t.test:7100", b(), t())),
  ));
  let all_online = load(0, &env).unwrap();
  assert_ne!(ceremony_id_of(&all_online), ceremony_id_of(&on_a));
  // The temporary machine itself: every other signer is a peer of its ceremony, and it is not online.
  assert_eq!(online_signers(&on_t), vec![b(), a()]);
  assert_eq!(on_t.peers.len(), 2);
}

// without an offline signer nothing changes: participants are the sorted set
#[test]
fn without_an_offline_signer_nothing_changes_participants_are_the_sorted_set() {
  let cfg = load(0, &Vec::new()).unwrap();
  assert_eq!(vault_participants(&cfg), configured_signers(&cfg));
  assert_eq!(online_peers(&cfg), cfg.peers);
}

// refuses %s (6 cases)
#[test]
fn refuses_a_set_with_an_offline_signer_that_cannot_work() {
  let twice = format!("{},{}", c(), c());
  let two_offline = format!("{},{}", c(), b());
  type Vars<'a> = Vec<(&'a str, Option<&'a str>)>;
  let cases: [(&str, Vars<'_>, &str); 6] = [
    (
      "a malformed address",
      vec![("OFFLINE_SIGNERS", Some("0x1234"))],
      "OFFLINE_SIGNERS must be a comma-separated list",
    ),
    (
      "an address twice",
      vec![("OFFLINE_SIGNERS", Some(twice.as_str()))],
      "OFFLINE_SIGNERS contains an address twice",
    ),
    (
      "fewer machines than the threshold",
      vec![("OFFLINE_SIGNERS", Some(two_offline.as_str()))],
      "OFFLINE_SIGNERS leaves fewer signers online than THRESHOLD",
    ),
    (
      "the wallet-RPC backend",
      vec![
        ("VAULT_BACKEND", Some("wallet-rpc")),
        ("WALLET_PASSWORD", Some("unit-test-wallet-password")),
        ("MONERO_WALLET_RPC_URL", Some("http://w.test:18082")),
        ("VAULT_URL", None),
        ("VAULT_API_TOKEN", None),
      ],
      "OFFLINE_SIGNERS needs VAULT_BACKEND=oxide",
    ),
    (
      "a single-signer vault",
      vec![("THRESHOLD", Some("1")), ("PEERS", None)],
      "OFFLINE_SIGNERS must be empty",
    ),
    (
      "a set in which two of three is no longer a majority of what is configured",
      vec![("THRESHOLD", Some("3"))],
      "OFFLINE_SIGNERS leaves fewer signers online than THRESHOLD",
    ),
  ];
  for (name, env, message) in cases {
    let found = problems(&two_machines(0, &env));
    assert!(found.contains(message), "{name}: {found}");
  }
}

/// A vault daemon that answers `{"completed": 1}` to everything and keeps the bodies it was sent.
struct Daemon {
  sent: Mutex<Vec<Value>>,
}
impl Http for Daemon {
  fn send(&self, request: &HttpRequest) -> std::result::Result<HttpResponse, String> {
    self
      .sent
      .lock()
      .unwrap()
      .push(parse_json(request.body.as_deref().unwrap_or("{}")).unwrap());
    Ok(HttpResponse {
      status: 200,
      body: to_json(&json!({ "completed": 1 })),
    })
  }
}

#[test]
fn the_oxide_backend_sends_the_participant_number_of_that_order_to_the_vault_daemon() {
  let cfg = load(0, &two_machines(0, &[])).unwrap();
  let daemon = Arc::new(Daemon {
    sent: Mutex::new(Vec::new()),
  });
  let vault = OxideVault::new(OxideVaultOptions {
    vault_url: "http://vault.test:7400".to_string(),
    api_token: TOKEN.to_string(),
    daemon_rpc_url: "http://monerod.test:18081".to_string(),
    network: Network::Mainnet,
    threshold: 2,
    signers: vault_participants(&cfg),
    self_address: a(),
    peers: cfg.peers.iter().map(|p| p.address.clone()).collect(),
    offline: cfg.offline_signers.clone(),
    ceremony_id: ceremony_id_of(&cfg),
    timeout_ms: 1000,
    http: daemon.clone(),
  })
  .unwrap();
  // B is participant 1, A is 2, the recovery key C is 3.
  let mut blobs = BySigner::new();
  blobs.insert(b(), "aa".to_string());
  blobs.insert(c(), "bb".to_string());
  vault.import_sync_data(&blobs).unwrap();
  assert_eq!(
    *daemon.sent.lock().unwrap(),
    vec![json!({ "from": 1, "info": "aa" }), json!({ "from": 3, "info": "bb" })]
  );
  // A ceremony cannot be run from the run-phase configuration: C's temporary machine is not a peer in it.
  let err = vault.ceremony_step(0, &[]).unwrap_err().to_string();
  assert!(
    err.contains("every other signer of the set must be a configured peer"),
    "{err}"
  );
}

#[test]
fn the_key_ceremony_refuses_to_start_when_a_signer_of_the_set_is_not_a_peer_with_a_url() {
  let bed = machine_bed(0);
  bed.vault.s().key_state_result = KeyState {
    started: false,
    ready: false,
    threshold: 2,
    total: 3,
  };
  assert!(run_ceremony(&bed.ctx, &|| false).unwrap_err().is_fail_closed());
  assert!(bed.vault.calls().iter().all(|call| !call.starts_with("ceremony")));
}

// ---------------------------------------------------------------------------------------------------
// two machines sign day to day; the offline key is never asked
// ---------------------------------------------------------------------------------------------------

struct Rig {
  bed: TestBed,
  reader: Arc<WithdrawalReader>,
  processor: Arc<WithdrawalProcessor>,
}

fn machine(i: usize) -> Rig {
  let bed = machine_bed(i);
  {
    let mut v = bed.vault.s();
    v.commit_round = true;
    v.outputs = vec![input()];
    v.balance = Balance {
      balance: 10 * XMR,
      unlocked: 10 * XMR,
      import_needed: false,
    };
  }
  let reader = Arc::new(WithdrawalReader::new(Arc::clone(&bed.ctx)));
  let processor = quiet_processor(&bed, &reader);
  Rig { bed, reader, processor }
}

impl Rig {
  /// The peer handler of `method` (`handlers.get(method)(body, from)`).
  fn call(&self, method: &str, body: &Value, from: &str) -> Result<Value> {
    self.processor.handle(method, body, from)
  }
  /// Moves the clock into the next slot led by `who`, as the machines (not the offline key) take turns.
  fn slot_led_by(&self, who: &str) -> i64 {
    slot_led(&self.bed, &online_signers(&self.bed.ctx.cfg), who)
  }
}

fn one_withdrawal(amount: u64) -> SetPlan {
  SetPlan {
    withdrawals: vec![PlanItem {
      id: "1".to_string(),
      address: xmr_address(0),
      amount: amount.to_string(),
    }],
    self_payments: Vec::new(),
  }
}

// the bridge holds three signers, the machines run, and only A and B lead slots
#[test]
fn the_bridge_holds_three_signers_the_machines_run_and_only_a_and_b_lead_slots() {
  let r = machine(0);
  let run = running(&r.bed.ctx).unwrap();
  assert_eq!(run.signers, vec![c(), b(), a()]);
  assert_eq!(run.active, vec![b(), a()]);
  let leaders: BTreeSet<String> = (0..12).map(|slot| leader_of(&run.active, slot).unwrap()).collect();
  assert_eq!(leaders, BTreeSet::from([b(), a()]));
}

// a set on the bridge without the offline key is not this signer's set: nothing runs
#[test]
fn a_set_on_the_bridge_without_the_offline_key_is_not_this_signers_set_nothing_runs() {
  let r = machine(0);
  let mut chain = r.bed.evm.s().chain.clone();
  chain.signers = vec![a(), b()];
  r.bed.ctx.set_chain(Some(chain));
  assert!(running(&r.bed.ctx).is_none());
}

// B co-signs for A without anybody else answering: the strict mode does not wait for a signer that has no machine
#[test]
fn b_co_signs_for_a_without_anybody_else_answering() {
  let m = machine(1);
  let slot = m.slot_led_by(&a());
  m.bed.evm.request(1, U256::from_u64(XMR), &xmr_address(0));
  m.reader.sync().unwrap();
  let plan = one_withdrawal(XMR);
  let d = describe_tx(&plan, |_| {});
  m.bed
    .vault
    .s()
    .descriptions
    .insert("c0ffee".to_string(), vec![d.clone()]);
  let set_id = set_id_of(&plan, &d);
  let asked: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
  let seen = Arc::clone(&asked);
  m.bed.peers.set("payout/conflicts", move |to, _| {
    seen.lock().unwrap().push(to.to_string());
    Ok(Value::Null)
  });
  assert!(m.bed.ctx.cfg.require_all_peers_clear);
  let request =
    |slot: i64| json!({ "slot": slot, "setId": set_id, "txSet": "c0ffee", "withdrawalIds": ["1"], "selfPayments": [] });
  assert_eq!(
    m.call("payout/prepare", &request(slot), &a()).unwrap(),
    json!({ "commitment": "c0" })
  );
  assert!(asked.lock().unwrap().is_empty());
  // The offline key cannot act as a leader: a proposal under its address is refused in every slot.
  for s in slot..slot + 3 {
    assert_eq!(code(m.call("payout/prepare", &request(s), &c())), "not-leader");
  }
}

// A leads a round with B alone: one co-signer is asked, the offline key never
#[test]
fn a_leads_a_round_with_b_alone_one_co_signer_is_asked_the_offline_key_never() {
  let m = machine(0);
  m.slot_led_by(&a());
  m.bed.evm.request(1, U256::from_u64(XMR / 2), &xmr_address(0));
  m.reader.sync().unwrap();
  let plan = one_withdrawal(XMR / 2);
  let d = describe_tx(&plan, |_| {});
  {
    let mut v = m.bed.vault.s();
    v.descriptions.insert("c0ffee".to_string(), vec![d.clone()]);
    v.propose_result = Ok(ProposedTransfer {
      tx_set: "c0ffee".to_string(),
      fee: FEE,
      amounts_by_dest: d.recipients.iter().map(|x| x.amount).collect(),
      key_images: vec![input().key_image],
    });
  }
  let asked: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
  let answer = |method: &'static str, result: Value| {
    let seen = Arc::clone(&asked);
    m.bed.peers.set(method, move |to, _| {
      seen.lock().unwrap().push(format!("{method} {to}"));
      Ok(result.clone())
    });
  };
  answer("sync/export", json!({ "info": "ab" }));
  answer("sync/import", json!({ "outputs": 1 }));
  answer("payout/prepare", json!({ "commitment": "bb" }));
  answer("payout/sign", json!({ "share": "ee" }));
  m.processor.leader_round().unwrap();
  let expected: Vec<String> = ["sync/export", "sync/import", "payout/prepare", "payout/sign"]
    .iter()
    .map(|method| format!("{method} {}", b()))
    .collect();
  assert_eq!(*asked.lock().unwrap(), expected);
  assert!(m.bed.vault.calls().contains(&"submit:2:1".to_string()));
}

// both machines must name the same offline signers: a difference stops the exchange and is named
#[test]
fn both_machines_must_name_the_same_offline_signers() {
  let m = machine(1);
  let slot = m.slot_led_by(&a());
  let mine = sync_settings(&m.bed.ctx.cfg);
  assert_eq!(
    mine.iter().find(|(k, _)| k == "offlineSigners").map(|(_, v)| v.clone()),
    Some(c().to_lowercase())
  );
  let mut settings = sync_settings_value(&m.bed.ctx.cfg);
  settings["offlineSigners"] = json!("");
  let (code, message) = refusal(m.call(
    "sync/export",
    &json!({ "slot": slot, "height": 100, "digest": "x", "planIds": [], "settings": settings }),
    &a(),
  ));
  assert_eq!(code, "settings");
  assert!(message.contains("offlineSigners"), "{message}");
}

// ---------------------------------------------------------------------------------------------------
// signed answers: a machine without a public port answers through its peer
// ---------------------------------------------------------------------------------------------------

type Tamper = Box<dyn Fn(Value) -> Value + Send + Sync>;

/// Machine A (public API) and machine B (no public port); A's peer calls reach B's handler in memory.
struct Pair {
  a: TestBed,
  b: TestBed,
  /// Every `public/answer` call A made: (to, body).
  calls: Arc<Mutex<Vec<(String, Value)>>>,
  tamper: Arc<Mutex<Tamper>>,
  /// B's `public/answer` handler.
  signed_b: Arc<SignedAnswers>,
  api: Arc<Api>,
}

fn pair() -> Pair {
  let (a, b) = (machine_bed(0), machine_bed(1));
  for bed in [&a, &b] {
    bed.ctx.store.set_meta("covered_index", "20").unwrap();
    bed.ctx.store.set_meta("confirmed_next_route", "2").unwrap();
  }
  let signed_b = Arc::new(SignedAnswers::new(
    Arc::clone(&b.ctx),
    Arc::new(|| Ok(json!({ "verifiedIn": "7", "signedOut": "2", "available": "5" }))),
  ));
  let calls: Arc<Mutex<Vec<(String, Value)>>> = Arc::new(Mutex::new(Vec::new()));
  let tamper: Arc<Mutex<Tamper>> = Arc::new(Mutex::new(Box::new(|x| x)));
  let (seen, forge, handler) = (Arc::clone(&calls), Arc::clone(&tamper), Arc::clone(&signed_b));
  a.peers.set("public/answer", move |to, body| {
    seen.lock().unwrap().push((to.to_string(), body.clone()));
    let answer = handler.public_answer(body)?;
    Ok((forge.lock().unwrap())(answer))
  });
  let api = api_of(&a, Arc::new(DepositWatcher::new(Arc::clone(&a.ctx))));
  Pair {
    a,
    b,
    calls,
    tamper,
    signed_b,
    api,
  }
}

impl Pair {
  fn get(&self, path: &str) -> (u16, Value) {
    let reply = self.api.handle("GET", path, "", "client");
    (reply.status, reply.body)
  }
  fn answers(&self, path: &str) -> Vec<SignedAnswer> {
    answers_of(&self.get(path).1)
  }
  fn set_tamper(&self, f: impl Fn(Value) -> Value + Send + Sync + 'static) {
    *self.tamper.lock().unwrap() = Box::new(f);
  }
  fn calls(&self) -> usize {
    self.calls.lock().unwrap().len()
  }
}

fn answers_of(body: &Value) -> Vec<SignedAnswer> {
  body["answers"]
    .as_array()
    .unwrap()
    .iter()
    .map(|x| SignedAnswer {
      signer: x["signer"].as_str().unwrap().to_string(),
      payload: x["payload"].as_str().unwrap().to_string(),
      signature: x["signature"].as_str().unwrap().to_string(),
    })
    .collect()
}
fn parse(x: &SignedAnswer) -> Value {
  parse_json(&x.payload).unwrap()
}
fn signers(list: &[SignedAnswer]) -> Vec<String> {
  list.iter().map(|x| x.signer.clone()).collect()
}
/// (signer, `body.ready`) of each answer.
fn ready(list: &[SignedAnswer]) -> Vec<(String, Value)> {
  list
    .iter()
    .map(|x| (x.signer.clone(), parse(x)["body"]["ready"].clone()))
    .collect()
}
fn recovered(message: &str, signature: &str) -> String {
  recover_address(&hash_message(message), signature).unwrap()
}

// A serves its own answer and B's, each signed by its author over the prefixed payload; nobody answers for the offline key
#[test]
fn a_serves_its_own_answer_and_bs_each_signed_by_its_author_over_the_prefixed_payload() {
  let p = pair();
  let (status, body) = p.get("/v1/signed/routes/1");
  assert_eq!(status, 200);
  assert_eq!(body["route"], json!(1));
  let answers = answers_of(&body);
  assert_eq!(signers(&answers), vec![a(), b()]);
  for x in &answers {
    assert_eq!(
      recovered(&format!("{SIGNED_PREFIX}{}", x.payload), &x.signature),
      x.signer
    );
    assert_eq!(
      parse(x),
      json!({
        "v": 1, "chainId": 31337, "bridge": BRIDGE, "kind": "route", "issuedAt": p.a.clock.get() / 1000,
        "body": { "route": 1, "registered": true, "covered": true, "ready": true },
      })
    );
    // The same signature is not a signature over the bare payload: the prefix is part of what was signed.
    assert_ne!(recovered(&x.payload, &x.signature), x.signer);
  }
  assert_eq!(
    *p.calls.lock().unwrap(),
    vec![(b(), json!({ "kind": "route", "route": 1 }))]
  );
  // The signer key is in no answer.
  let text = to_json(&body);
  assert!(!text.contains(&TEST_KEYS[0][2..]));
  assert!(!text.contains(&TEST_KEYS[1][2..]));
}

// each machine states its own view: B not ready is B saying so, and A cannot change it
#[test]
fn each_machine_states_its_own_view() {
  let p = pair();
  p.b.ctx.store.set_meta("covered_index", "0").unwrap();
  assert_eq!(
    ready(&p.answers("/v1/signed/routes/1")),
    vec![(a(), json!(true)), (b(), json!(false))]
  );
}

// a peer answer with %s is not handed on (5 cases)
#[test]
fn a_forged_peer_answer_is_not_handed_on() {
  let cases: Vec<(&str, Tamper)> = vec![
    (
      "a changed payload",
      Box::new(|mut x| {
        x["payload"] = json!(x["payload"]
          .as_str()
          .unwrap()
          .replace("\"ready\":false", "\"ready\":true"));
        x
      }),
    ),
    (
      "a signature by another key",
      Box::new(|x| {
        let payload = parse_json(x["payload"].as_str().unwrap()).unwrap();
        let forged = sign_answer(
          TEST_KEYS[3],
          &AnswerPayload {
            chain_id: payload["chainId"].as_u64().unwrap(),
            bridge: payload["bridge"].as_str().unwrap().to_string(),
            kind: AnswerKind::parse(payload["kind"].as_str().unwrap()).unwrap(),
            issued_at: payload["issuedAt"].as_i64().unwrap(),
            body: payload["body"].clone(),
          },
        )
        .unwrap();
        SignedAnswer {
          signer: test_address(1),
          ..forged
        }
        .to_value()
      }),
    ),
    (
      "a malformed signature",
      Box::new(|mut x| {
        x["signature"] = json!("0x1234");
        x
      }),
    ),
    ("no payload", Box::new(|x| json!({ "signature": x["signature"] }))),
    (
      "an oversized payload",
      Box::new(|mut x| {
        x["payload"] = json!(format!("{}{}", x["payload"].as_str().unwrap(), " ".repeat(5000)));
        x
      }),
    ),
  ];
  for (name, forge) in cases {
    let p = pair();
    p.b.ctx.store.set_meta("covered_index", "0").unwrap();
    p.set_tamper(forge);
    assert_eq!(signers(&p.answers("/v1/signed/routes/1")), vec![a()], "{name}");
    assert_eq!(p.calls(), 1, "{name}");
  }
}

#[test]
fn answer_signer_accepts_only_a_signature_by_the_named_signer() {
  let payload = AnswerPayload {
    chain_id: 31337,
    bridge: BRIDGE.to_string(),
    kind: AnswerKind::Route,
    issued_at: 1,
    body: json!({ "route": 1, "ready": true }),
  };
  let good = sign_answer(TEST_KEYS[1], &payload).unwrap();
  assert_eq!(answer_signer(&good), Some(b()));
  assert_eq!(
    answer_signer(&SignedAnswer {
      signer: a(),
      ..good.clone()
    }),
    None
  );
  assert_eq!(
    answer_signer(&SignedAnswer {
      payload: good.payload.replace("true", "false"),
      ..good.clone()
    }),
    None
  );
  assert_eq!(
    answer_signer(&SignedAnswer {
      signature: "0xzz".to_string(),
      ..good.clone()
    }),
    None
  );
}

// a peer is asked at most once per three seconds for the same question, and not at all for a route the bridge does not have
#[test]
fn a_peer_is_asked_at_most_once_per_three_seconds_for_the_same_question() {
  let p = pair();
  p.get("/v1/signed/routes/1");
  p.get("/v1/signed/routes/1");
  assert_eq!(p.calls(), 1);
  p.a.clock.advance(3_001);
  p.b.clock.advance(3_001);
  let later = p.answers("/v1/signed/routes/1");
  assert_eq!(p.calls(), 2);
  assert!(parse(&later[1])["issuedAt"].as_i64().unwrap() > 1_700_000_000);
  // The bridge has routes below 2 only.
  for route in [0u64, 2, 7, 4_000_000_000] {
    assert_eq!(
      ready(&p.answers(&format!("/v1/signed/routes/{route}"))),
      vec![(a(), json!(false))],
      "route {route}"
    );
  }
  assert_eq!(p.calls(), 2);
}

// a peer that does not answer leaves A's own answer; the request does not fail
#[test]
fn a_peer_that_does_not_answer_leaves_as_own_answer_the_request_does_not_fail() {
  let p = pair();
  p.a.peers.remove("public/answer");
  let (status, body) = p.get("/v1/signed/routes/1");
  assert_eq!(status, 200);
  assert_eq!(signers(&answers_of(&body)), vec![a()]);
}

// reserves: each machine signs its own figures and ledger totals, without the output list; nothing before the first audit
#[test]
fn reserves_each_machine_signs_its_own_figures_and_ledger_totals_without_the_output_list() {
  let p = pair();
  assert_eq!(p.get("/v1/signed/reserves").0, 503);
  for bed in [&p.a, &p.b] {
    {
      let mut v = bed.vault.s();
      v.outputs = vec![output(1, |o| o.block_height = 60)];
      v.balance = Balance {
        balance: 2 * XMR,
        unlocked: 2 * XMR,
        import_needed: false,
      };
    }
    SolvencyAuditor::new(Arc::clone(&bed.ctx)).audit().unwrap();
  }
  // B's "nothing yet" is remembered for three seconds like any other answer.
  p.a.clock.advance(3_001);
  let (status, body) = p.get("/v1/signed/reserves");
  assert_eq!(status, 200);
  let answers = answers_of(&body);
  assert_eq!(signers(&answers), vec![a(), b()]);
  for x in &answers {
    assert_eq!(answer_signer(x), Some(x.signer.clone()));
    let payload = parse(x);
    assert_eq!(
      (&payload["v"], &payload["chainId"], &payload["bridge"], &payload["kind"]),
      (&json!(1), &json!(31337), &json!(BRIDGE), &json!("reserves"))
    );
    let body = &payload["body"];
    assert_eq!(body["height"], json!(100));
    assert_eq!(body["vaultBalance"], json!((2 * XMR).to_string()));
    assert_eq!(body["supply"], json!("0"));
    assert_eq!(body["pendingWithdrawals"], json!("0"));
    assert_eq!(body["trusted"], json!(true));
    assert_eq!(body["solvent"], json!(true));
    assert!(body.get("outputs").is_none());
    let mut keys: Vec<&String> = body["ledger"].as_object().unwrap().keys().collect();
    keys.sort();
    assert_eq!(keys, vec!["available", "signedOut", "verifiedIn"]);
  }
  assert_eq!(
    parse(&answers[1])["body"]["ledger"],
    json!({ "verifiedIn": "7", "signedOut": "2", "available": "5" })
  );
}

// the peer handler refuses a question it does not know and says when it has no answer yet
#[test]
fn the_peer_handler_refuses_a_question_it_does_not_know_and_says_when_it_has_no_answer_yet() {
  let p = pair();
  let ask = |body: Value| p.signed_b.public_answer(&body);
  assert_eq!(code(ask(json!({ "kind": "status" }))), "malformed");
  assert_eq!(code(ask(json!({ "kind": "reserves" }))), "not-ready");
  assert!(ask(json!({ "kind": "route", "route": -1 }))
    .unwrap_err()
    .is_fail_closed());
}
