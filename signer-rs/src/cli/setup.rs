// SPDX-License-Identifier: GPL-3.0-or-later
//! `setup`: the key ceremony among the configured peers (SG-05), a port of `signer/src/cli/setup.ts`.
//!
//! Every signer runs the same loop on its own vault backend and pulls the other signers' messages
//! through the peer protocol, so there is no coordinator and the order in which signers start does not
//! matter:
//!
//! ```text
//!   stage 0  ceremony_step(0, [])                          -> message 0
//!   stage k  ceremony_step(k, all peers' message k-1)      -> message k, until the backend reports `ready`
//! ```
//!
//! What the stages are is the backend's business (oxide: PedPoP commitments, secret shares, digest,
//! confirmation; a single signer: one local step; wallet RPC: prepare, make, exchange). Each message is
//! stored before the next step, so a restarted signer continues where it was. The ceremony ends when
//! the backend is ready and every peer reports the same vault address. It cannot be undone and the set
//! cannot be changed later: a new set means a new vault.

use crate::config::{ceremony_id_of, configured_signers};
use crate::context::Ctx;
use crate::error::{Error, Result};
use crate::peer::transport::PeerServer;
use crate::rt;
use crate::util::{as_int, as_object, as_string, field, to_i64};
use crate::vault::backend::{Opened, VaultKeys};
use serde_json::{json, Value};
use std::sync::Arc;

pub fn ceremony_id(ctx: &Ctx) -> String {
  ceremony_id_of(&ctx.cfg)
}

/// The `setup/info` handler: this signer's ceremony message of one stage, and its vault address.
pub fn setup_info(ctx: &Ctx, body: &Value) -> Result<Value> {
  let b = as_object(body, "request")?;
  if as_string(field(b, "ceremonyId"), "ceremonyId")? != ceremony_id(ctx) {
    return Err(Error::refusal(
      "ceremony",
      "this signer is configured with a different signer set, threshold or network",
    ));
  }
  let infos = ctx.store.ceremony_infos()?;
  let done = ctx.store.get_meta("vault_address")?;
  let stage = as_int(field(b, "stage"), "stage")?;
  let info = usize::try_from(stage).ok().and_then(|i| infos.get(i));
  let address = match &done {
    Some(address) => Some(address.clone()),
    None => ctx.store.get_meta("vault_address_candidate")?,
  };
  Ok(json!({ "info": info, "address": address, "done": done.is_some() }))
}

/// Serves this signer's ceremony messages to the configured peers (also before the bridge exists).
pub fn register_setup_handler(ctx: &Arc<Ctx>, server: &PeerServer) {
  let ctx = Arc::clone(ctx);
  server.register(
    "setup/info",
    Arc::new(move |body: &Value, _from: &str| setup_info(&ctx, body)),
    true,
  );
}

/// The vault keys recorded by a finished ceremony, or `None`.
pub fn recorded_keys(ctx: &Ctx) -> Result<Option<VaultKeys>> {
  let address = ctx.store.get_meta("vault_address")?;
  let spend_pub = ctx.store.get_meta("vault_spend_pub")?;
  let view_priv = ctx.store.get_meta("vault_view_priv")?;
  Ok(match (address, spend_pub, view_priv) {
    (Some(address), Some(spend_pub), Some(view_priv)) => Some(VaultKeys {
      address,
      spend_pub,
      view_priv,
    }),
    _ => None,
  })
}

struct Answer {
  info: Option<String>,
  address: Option<String>,
  done: bool,
}

/// Asks every configured peer for its message of `stage`. `None` when a peer cannot be reached yet.
fn ask(ctx: &Ctx, stage: i64) -> Result<Option<Vec<Answer>>> {
  let id = ceremony_id(ctx);
  let mut out = Vec::new();
  for peer in &ctx.cfg.peers {
    let not_reachable = |err: String| {
      ctx
        .log
        .debug("peer not reachable yet", json!({ "peer": peer.address, "err": err }))
    };
    match ctx.peers.call(
      &peer.address,
      "setup/info",
      &json!({ "ceremonyId": id, "stage": stage }),
      None,
    ) {
      Ok(Value::Null) => {
        not_reachable("Cannot read properties of null (reading 'info')".to_string());
        return Ok(None);
      }
      Ok(res) => {
        let text = |key: &str| res.get(key).and_then(Value::as_str).map(str::to_string);
        out.push(Answer {
          info: text("info"),
          address: text("address"),
          done: res.get("done") == Some(&Value::Bool(true)),
        });
      }
      Err(e) if e.is_peer_refusal() => {
        return Err(Error::fail_closed(format!(
          "peer {} refuses the ceremony: {e}",
          peer.address
        )))
      }
      Err(e) => {
        not_reachable(e.to_string());
        return Ok(None);
      }
    }
  }
  Ok(Some(out))
}

/// Runs the ceremony to its end (idempotent). `stopping` lets the caller abort the wait for peers.
pub fn run_ceremony(ctx: &Ctx, stopping: &dyn Fn() -> bool) -> Result<VaultKeys> {
  let store = &ctx.store;
  let vault = &*ctx.vault;
  let cfg = &ctx.cfg;
  let log = &ctx.log;
  let done = recorded_keys(ctx)?;
  let opened = vault.open(done.is_none())?;
  if let Some(done) = done {
    let keys = vault.get_keys()?;
    if keys.address != done.address || keys.spend_pub != done.spend_pub || keys.view_priv != done.view_priv {
      return Err(Error::fail_closed(
        "the wallet file is not the vault this signer set up",
      ));
    }
    return Ok(keys);
  }
  if opened == Opened::Created {
    log.info(
      "vault key store is empty; starting the key ceremony",
      json!({ "backend": cfg.vault_backend.as_str() }),
    );
  }
  // The ceremony needs every signer of the set at a URL, the temporary machine of an offline key included.
  let total = to_i64(configured_signers(cfg).len());
  if to_i64(cfg.peers.len()).saturating_add(1) != total {
    return Err(Error::fail_closed("the key ceremony needs every signer of the set in PEERS (an offline signer too, at the URL of its temporary machine)"));
  }

  loop {
    if stopping() {
      return Err(Error::other("stopped"));
    }
    let state = vault.key_state()?;
    if state.started && state.ready {
      break;
    }
    let stage = to_i64(store.ceremony_infos()?.len());
    if stage == 0 {
      store.put_ceremony(0, &vault.ceremony_step(0, &[])?)?;
      log.info(
        "key ceremony: started",
        json!({ "signers": total, "threshold": cfg.threshold }),
      );
      continue;
    }
    let answers = ask(ctx, stage.saturating_sub(1))?;
    let infos: Option<Vec<String>> = answers.and_then(|list| list.into_iter().map(|a| a.info).collect());
    let Some(infos) = infos else {
      rt::sleep_ms(1000);
      continue;
    };
    let message = vault.ceremony_step(stage, &infos)?;
    store.put_ceremony(stage, &message)?;
    log.info("key ceremony: round done", json!({ "stage": stage }));
  }

  let state = vault.key_state()?;
  if state.threshold != cfg.threshold || state.total != total {
    return Err(Error::fail_closed(format!(
      "the vault key is {}-of-{}, configured is {}-of-{total}",
      state.threshold, state.total, cfg.threshold
    )));
  }
  let keys = vault.get_keys()?;
  vault.persist()?;
  store.set_meta("vault_address_candidate", &keys.address)?;

  // Every signer must hold the same vault before anybody publishes its keys.
  loop {
    if stopping() {
      return Err(Error::other("stopped"));
    }
    if let Some(answers) = ask(ctx, 0)? {
      if answers.iter().all(|a| a.address.is_some()) {
        if answers
          .iter()
          .any(|a| a.address.as_deref() != Some(keys.address.as_str()))
        {
          return Err(Error::fail_closed(
            "the signers ended the ceremony with different vault addresses",
          ));
        }
        break;
      }
    }
    rt::sleep_ms(1000);
  }
  store.tx(|| {
    store.set_meta("vault_address", &keys.address)?;
    store.set_meta("vault_spend_pub", &keys.spend_pub)?;
    store.set_meta("vault_view_priv", &keys.view_priv)
  })?;
  log.info(
    "key ceremony complete",
    json!({ "vaultAddress": keys.address, "spendPub": keys.spend_pub, "viewPriv": keys.view_priv }),
  );
  Ok(keys)
}

/// For the stand-alone `setup` command: keeps answering the peers until each of them has finished too
/// (they need this signer's last messages), or until the timeout. The timeout runs on the system clock
/// (`Date.now()` in setup.ts), not on the clock of the context.
pub fn wait_for_peers(ctx: &Ctx, timeout_ms: i64) -> bool {
  let clock = rt::system_clock();
  let deadline = clock().saturating_add(timeout_ms);
  while clock() < deadline {
    if let Ok(Some(answers)) = ask(ctx, 0) {
      if answers.iter().all(|a| a.done) {
        return true;
      }
    }
    rt::sleep_ms(1000);
  }
  false
}

#[cfg(test)]
#[allow(
  clippy::panic,
  clippy::unwrap_used,
  clippy::expect_used,
  clippy::indexing_slicing,
  clippy::arithmetic_side_effects
)]
mod tests {
  use super::*;
  use crate::tests::testkit::{test_address, test_bed, vault_keys, BedOptions, TestBed};
  use crate::vault::backend::KeyState;
  use std::sync::atomic::{AtomicUsize, Ordering};
  use std::sync::Mutex;

  const NOT_STARTED: KeyState = KeyState {
    started: false,
    ready: false,
    threshold: 2,
    total: 3,
  };
  const READY: KeyState = KeyState {
    started: true,
    ready: true,
    threshold: 2,
    total: 3,
  };

  fn fresh() -> TestBed {
    let bed = test_bed(BedOptions::default());
    bed.vault.s().key_state_result = NOT_STARTED;
    bed
  }
  fn ceremony_calls(bed: &TestBed) -> Vec<String> {
    bed
      .vault
      .calls()
      .into_iter()
      .filter(|c| c.starts_with("ceremony") || c == "persist")
      .collect()
  }
  fn err(r: Result<VaultKeys>) -> Error {
    r.unwrap_err()
  }

  #[test]
  fn the_handler_serves_stored_messages_to_a_peer_of_the_same_ceremony() {
    let bed = fresh();
    let id = ceremony_id(&bed.ctx);
    assert_eq!(id.len(), 64);
    let ask = |stage: Value| setup_info(&bed.ctx, &json!({ "ceremonyId": id, "stage": stage }));
    assert_eq!(
      crate::util::to_json(&ask(json!(0)).unwrap()),
      r#"{"info":null,"address":null,"done":false}"#
    );
    bed.ctx.store.put_ceremony(0, "m0").unwrap();
    bed.ctx.store.put_ceremony(1, "m1").unwrap();
    assert_eq!(
      ask(json!(1)).unwrap(),
      json!({ "info": "m1", "address": null, "done": false })
    );
    assert_eq!(ask(json!(2)).unwrap()["info"], Value::Null);
    bed.ctx.store.set_meta("vault_address_candidate", "4candidate").unwrap();
    assert_eq!(
      ask(json!(0)).unwrap(),
      json!({ "info": "m0", "address": "4candidate", "done": false })
    );
    bed.ctx.store.set_meta("vault_address", "4final").unwrap();
    assert_eq!(
      ask(json!(0)).unwrap(),
      json!({ "info": "m0", "address": "4final", "done": true })
    );
    match setup_info(&bed.ctx, &json!({ "ceremonyId": "other", "stage": 0 })) {
      Err(Error::PeerRefusal { code, message, .. }) => {
        assert_eq!(
          (code.as_str(), message.as_str()),
          (
            "ceremony",
            "this signer is configured with a different signer set, threshold or network"
          )
        );
      }
      other => panic!("{other:?}"),
    }
    assert_eq!(
      ask(json!(-1)).unwrap_err().to_string(),
      "stage: expected a non-negative integer"
    );
    assert_eq!(
      setup_info(&bed.ctx, &json!({ "stage": 0 })).unwrap_err().to_string(),
      "ceremonyId: expected a string"
    );
  }

  #[test]
  fn recorded_keys_need_all_three_values() {
    let bed = fresh();
    assert_eq!(recorded_keys(&bed.ctx).unwrap(), None);
    let keys = vault_keys();
    bed.ctx.store.set_meta("vault_address", &keys.address).unwrap();
    bed.ctx.store.set_meta("vault_spend_pub", &keys.spend_pub).unwrap();
    assert_eq!(recorded_keys(&bed.ctx).unwrap(), None);
    bed.ctx.store.set_meta("vault_view_priv", &keys.view_priv).unwrap();
    assert_eq!(recorded_keys(&bed.ctx).unwrap(), Some(keys));
  }

  #[test]
  fn a_finished_ceremony_is_only_checked_against_the_wallet() {
    let bed = fresh();
    let keys = vault_keys();
    for (k, v) in [
      ("vault_address", &keys.address),
      ("vault_spend_pub", &keys.spend_pub),
      ("vault_view_priv", &keys.view_priv),
    ] {
      bed.ctx.store.set_meta(k, v).unwrap();
    }
    assert_eq!(run_ceremony(&bed.ctx, &|| true).unwrap(), keys);
    assert!(ceremony_calls(&bed).is_empty());
    assert!(bed.peers.calls().is_empty());
    // Another wallet behind the same store is refused.
    bed.ctx.store.set_meta("vault_spend_pub", &"11".repeat(32)).unwrap();
    let e = err(run_ceremony(&bed.ctx, &|| false));
    assert!(e.is_fail_closed());
    assert_eq!(e.to_string(), "the wallet file is not the vault this signer set up");
  }

  #[test]
  fn refuses_to_start_when_a_signer_of_the_set_is_not_a_peer_with_a_url() {
    // topology.test.ts: the run-phase configuration of two machines with an offline third key.
    let offline = test_address(2);
    let peers = format!("{}@http://signer2.test:7100", test_address(1));
    let env = [
      ("VAULT_BACKEND", Some("oxide")),
      ("VAULT_URL", Some("http://vault.test:7400")),
      ("VAULT_API_TOKEN", Some("test-only-vault-token-0123456789abcdef")),
      ("WALLET_PASSWORD", None),
      ("MONERO_WALLET_RPC_URL", None),
      ("PEERS", Some(peers.as_str())),
      ("OFFLINE_SIGNERS", Some(offline.as_str())),
      ("MIN_UNLOCKED_OUTPUTS", Some("1")),
    ];
    let bed = test_bed(BedOptions {
      env: &env,
      ..BedOptions::default()
    });
    bed.vault.s().key_state_result = NOT_STARTED;
    let e = err(run_ceremony(&bed.ctx, &|| false));
    assert!(e.is_fail_closed());
    assert_eq!(e.to_string(), "the key ceremony needs every signer of the set in PEERS (an offline signer too, at the URL of its temporary machine)");
    assert!(ceremony_calls(&bed).is_empty());
  }

  /// Peers that hold the messages `stage-0 .. stage-(upto-1)` and, once asked for the last of them, let
  /// the mocked vault report a complete key (the mock has no ceremony of its own).
  fn scripted_peers(bed: &TestBed, upto: i64, address: Option<String>) {
    let vault = Arc::clone(&bed.vault);
    bed.peers.set("setup/info", move |_to, body| {
      let stage = body["stage"].as_i64().unwrap();
      if stage == upto - 1 {
        vault.s().key_state_result = READY;
      }
      Ok(json!({ "info": if stage < upto { json!(format!("peer-{stage}")) } else { Value::Null }, "address": address, "done": false }))
    });
  }

  #[test]
  fn runs_the_stages_stores_each_message_and_ends_when_every_peer_reports_the_same_address() {
    let bed = fresh();
    scripted_peers(&bed, 2, Some(vault_keys().address));
    let keys = run_ceremony(&bed.ctx, &|| false).unwrap();
    assert_eq!(keys, vault_keys());
    // Stage 0 alone; stage 1 with the two peers' messages of stage 0; stage 2 with those of stage 1.
    assert_eq!(
      ceremony_calls(&bed),
      vec!["ceremony:0:0", "ceremony:1:2", "ceremony:2:2", "persist"]
    );
    assert_eq!(
      bed.ctx.store.ceremony_infos().unwrap(),
      vec!["stage-0", "stage-1", "stage-2"]
    );
    assert_eq!(recorded_keys(&bed.ctx).unwrap(), Some(vault_keys()));
    assert_eq!(
      bed.ctx.store.get_meta("vault_address_candidate").unwrap(),
      Some(vault_keys().address)
    );
    // Every peer was asked, in the order of PEERS, with this signer's ceremony id.
    let calls = bed.peers.calls();
    let asked: Vec<(String, i64)> = calls
      .iter()
      .map(|c| (c.0.clone(), c.2["stage"].as_i64().unwrap()))
      .collect();
    let (b, c) = (test_address(1), test_address(2));
    assert_eq!(
      asked,
      vec![
        (b.clone(), 0),
        (c.clone(), 0),
        (b.clone(), 1),
        (c.clone(), 1),
        (b, 0),
        (c, 0)
      ]
    );
    assert_eq!(
      crate::util::to_json(&calls[0].2),
      format!(r#"{{"ceremonyId":"{}","stage":0}}"#, ceremony_id(&bed.ctx))
    );
    assert_eq!(
      bed
        .log_messages()
        .iter()
        .filter(|m| m.starts_with("key ceremony"))
        .cloned()
        .collect::<Vec<_>>(),
      vec![
        "key ceremony: started",
        "key ceremony: round done",
        "key ceremony: round done",
        "key ceremony complete",
      ]
    );
    assert_eq!(bed.logged("key ceremony: started")[0]["signers"], json!(3));
    assert_eq!(bed.logged("key ceremony: round done")[1]["stage"], json!(2));
    let complete = &bed.logged("key ceremony complete")[0];
    assert_eq!(
      (&complete["vaultAddress"], &complete["spendPub"], &complete["viewPriv"]),
      (&json!(keys.address), &json!(keys.spend_pub), &json!(keys.view_priv))
    );
  }

  #[test]
  fn a_restarted_signer_continues_at_the_stage_it_stored() {
    let bed = fresh();
    bed.ctx.store.put_ceremony(0, "stage-0").unwrap();
    bed.ctx.store.put_ceremony(1, "stage-1").unwrap();
    scripted_peers(&bed, 2, Some(vault_keys().address));
    run_ceremony(&bed.ctx, &|| false).unwrap();
    assert_eq!(ceremony_calls(&bed), vec!["ceremony:2:2", "persist"]);
  }

  #[test]
  fn a_peer_that_refuses_ends_the_ceremony_and_one_that_is_not_there_yet_is_waited_for() {
    let bed = fresh();
    bed.peers.set("setup/info", |_to, _body| {
      Err(Error::refusal(
        "ceremony",
        "this signer is configured with a different signer set, threshold or network",
      ))
    });
    let e = err(run_ceremony(&bed.ctx, &|| false));
    assert!(e.is_fail_closed());
    assert_eq!(
      e.to_string(),
      format!(
        "peer {} refuses the ceremony: this signer is configured with a different signer set, threshold or network",
        test_address(1)
      )
    );
    assert_eq!(ceremony_calls(&bed), vec!["ceremony:0:0"]);

    // Unreachable peers (the default of the test bed): one wait, then the caller stops the loop.
    let bed = fresh();
    let passes = AtomicUsize::new(0);
    let e = err(run_ceremony(&bed.ctx, &|| passes.fetch_add(1, Ordering::SeqCst) >= 2));
    assert_eq!(e, Error::other("stopped"));
    assert_eq!(ceremony_calls(&bed), vec!["ceremony:0:0"]);
    // The first peer failed, so the second was not asked.
    assert_eq!(bed.peers.calls().len(), 1);
    let line = &bed.logged("peer not reachable yet")[0];
    assert_eq!(
      (&line["peer"], &line["err"]),
      (
        &json!(test_address(1)),
        &json!(format!("peer {} unreachable", test_address(1)))
      )
    );
    // The message of stage 0 is stored: the next start continues from there.
    assert_eq!(bed.ctx.store.ceremony_infos().unwrap(), vec!["stage-0"]);
  }

  #[test]
  fn a_peer_without_its_message_yet_is_asked_again() {
    let bed = fresh();
    let vault = Arc::clone(&bed.vault);
    let asked = Mutex::new(0usize);
    bed.peers.set("setup/info", move |_to, body| {
      let mut n = asked.lock().unwrap();
      *n += 1;
      // The first round of questions finds the second peer without a message.
      if *n == 2 {
        return Ok(json!({ "info": null, "address": null, "done": false }));
      }
      if *n >= 4 && body["stage"] == json!(0) {
        vault.s().key_state_result = READY;
      }
      Ok(json!({ "info": "m", "address": vault_keys().address, "done": false }))
    });
    run_ceremony(&bed.ctx, &|| false).unwrap();
    assert_eq!(ceremony_calls(&bed), vec!["ceremony:0:0", "ceremony:1:2", "persist"]);
  }

  #[test]
  fn refuses_a_key_of_another_shape_and_different_vault_addresses() {
    let bed = fresh();
    bed.vault.s().key_state_result = KeyState {
      started: true,
      ready: true,
      threshold: 3,
      total: 3,
    };
    let e = err(run_ceremony(&bed.ctx, &|| false));
    assert!(e.is_fail_closed());
    assert_eq!(e.to_string(), "the vault key is 3-of-3, configured is 2-of-3");
    assert!(!bed.vault.calls().contains(&"persist".to_string()));

    let bed = fresh();
    bed.vault.s().key_state_result = READY;
    bed.peers.set("setup/info", |to, _body| {
      Ok(json!({ "info": "x", "address": if to == test_address(2) { "4other" } else { "4same" }, "done": true }))
    });
    let e = err(run_ceremony(&bed.ctx, &|| false));
    assert!(e.is_fail_closed());
    assert_eq!(
      e.to_string(),
      "the signers ended the ceremony with different vault addresses"
    );
    // The vault is persisted and the candidate recorded, but the keys are not published.
    assert_eq!(
      bed.ctx.store.get_meta("vault_address_candidate").unwrap(),
      Some(vault_keys().address)
    );
    assert_eq!(recorded_keys(&bed.ctx).unwrap(), None);
  }

  #[test]
  fn wait_for_peers_ends_when_every_peer_is_done_or_at_the_timeout() {
    let bed = fresh();
    bed.peers.set("setup/info", |_to, _body| {
      Ok(json!({ "info": null, "address": "4x", "done": true }))
    });
    assert!(wait_for_peers(&bed.ctx, 60_000));
    assert_eq!(bed.peers.calls().len(), 2);
    // A refusal or a peer that is not done does not end the wait; the timeout does.
    assert!(!wait_for_peers(&bed.ctx, 0));
    bed
      .peers
      .set("setup/info", |_to, _body| Err(Error::refusal("ceremony", "no")));
    assert!(!wait_for_peers(&bed.ctx, 300));
  }
}
