// SPDX-License-Identifier: GPL-3.0-or-later
//! A port of the cases of `signer/test/unit/admin.test.ts` that need the daemon (`App`): the `admin/sign`
//! and `sigs/mint` peer handlers, asked through the real peer channel (envelope, sealed body).
//! Bridge v2 admin flow: Unpause and CancelRecovery are signed for a peer on operator approval only.
//!
//! The admin-watcher cases of that file are unit tests inside `audit/admin_watcher.rs`.

use super::testkit::*;
use crate::app::{App, AppOptions};
use crate::audit::admin_watcher::{signed_unpause_key, APPROVED_DIGEST};
use crate::config::{load_config, PeerConfig};
use crate::context::Phase;
use crate::error::{Error, Result};
use crate::evm::{Admin, BridgeMessage, Evm};
use crate::http::{Http, HttpRequest, HttpResponse};
use crate::log::{Level, Logger};
use crate::peer::transport::{PeerClient, PeerClientOptions, PeerServer, PEER_PREFIX};
use crate::u256::U256;
use crate::util::to_json;
use crate::vault::backend::VaultBackend;
use serde_json::{json, Value};
use std::sync::atomic::AtomicI64;
use std::sync::Arc;

const PEER_URL: &str = "http://signer2.test";

/// The `fetchImpl` of the scene: requests of the asking peer go straight into the daemon's peer server.
struct Wire {
  server: Arc<PeerServer>,
}

impl Http for Wire {
  fn send(&self, request: &HttpRequest) -> std::result::Result<HttpResponse, String> {
    let path = request.url.strip_prefix(PEER_URL).unwrap_or(&request.url);
    if path == format!("{PEER_PREFIX}pubkey") {
      return Ok(HttpResponse {
        status: 200,
        body: to_json(&self.server.public_key_answer().map_err(|e| e.to_string())?),
      });
    }
    let (status, body) = self.server.handle(path, request.body.as_deref().unwrap_or("undefined"));
    Ok(HttpResponse { status, body })
  }
}

/// Signer 2 as a daemon in the run phase (never started: no network), and signer 1 as the asking peer.
struct Scene {
  app: Arc<App>,
  evm: Arc<FakeEvm>,
  peer: PeerClient,
  deadline: u64,
  /// The address of the daemon.
  to: String,
  dir: std::path::PathBuf,
}

impl Drop for Scene {
  fn drop(&mut self) {
    let _ = self.app.stop();
    let _ = std::fs::remove_dir_all(&self.dir);
  }
}

fn scene(env: &[(&str, Option<&str>)]) -> Scene {
  let clock = TestClock(Arc::new(AtomicI64::new(1_700_000_000_000)));
  let nanos = std::time::SystemTime::now()
    .duration_since(std::time::UNIX_EPOCH)
    .unwrap()
    .as_nanos();
  let dir = std::env::temp_dir().join(format!("sg-admin-{}-{nanos}", std::process::id()));
  let dir_text = dir.to_string_lossy().into_owned();
  let mut all: Vec<(&str, Option<&str>)> = vec![("DATA_DIR", Some(dir_text.as_str()))];
  all.extend_from_slice(env);
  let cfg = load_config(&test_env(1, &all), &|_| {
    Err(std::io::Error::other("no files in unit tests"))
  })
  .unwrap();
  let vault: Arc<dyn VaultBackend> = Arc::new(MockVault::new());
  let app = App::new(
    cfg.clone(),
    AppOptions {
      clock: Some(clock.clock()),
      vault: Some(vault),
      log: Some(Logger::new(Level::Error, Some(Arc::new(|_: &str| {})))),
      ..AppOptions::default()
    },
  )
  .unwrap();
  let evm = Arc::new(FakeEvm::new(&cfg.signer_key, clock.clock()));
  let (chain, static_info) = {
    let s = evm.s();
    (s.chain.clone(), s.static_info.clone())
  };
  let ctx_evm: Arc<dyn Evm> = evm.clone();
  app.ctx.with(|s| {
    s.phase = Phase::Run;
    s.evm = Some(ctx_evm);
    s.keys = Some(vault_keys());
    s.chain = Some(chain);
    s.bridge_static = Some(static_info);
  });
  let peer = PeerClient::new(PeerClientOptions {
    key: TEST_KEYS[0].to_string(),
    address: test_address(0),
    peers: vec![PeerConfig {
      address: cfg.signer_address.clone(),
      url: PEER_URL.to_string(),
    }],
    run_peers: None,
    timeout_ms: 1000,
    now: clock.clock(),
    http: Arc::new(Wire {
      server: Arc::clone(&app.peer_server),
    }),
  });
  let deadline = u64::try_from(evm.s().chain.block_time).unwrap() + 600;
  Scene {
    app,
    evm,
    peer,
    deadline,
    to: cfg.signer_address,
    dir,
  }
}

impl Scene {
  fn unpause(&self) -> BridgeMessage {
    self.unpause_with(1, 0, self.deadline)
  }
  fn unpause_with(&self, pause_count: u64, nonce: u64, deadline: u64) -> BridgeMessage {
    BridgeMessage::Unpause {
      pause_count,
      admin: Admin {
        nonce: U256::from_u64(nonce),
        deadline,
        epoch: 1,
      },
    }
  }
  fn ask(&self, kind: &str, message: &BridgeMessage) -> Result<Value> {
    self.ask_at(kind, message, self.deadline)
  }
  fn ask_at(&self, kind: &str, message: &BridgeMessage, deadline: u64) -> Result<Value> {
    self.peer.call(
      &self.to,
      "admin/sign",
      &json!({ "kind": kind, "deadline": deadline.to_string(), "digest": self.evm.digest(message) }),
      None,
    )
  }
  fn pause(&self) {
    let mut s = self.evm.s();
    s.chain.paused = true;
    s.chain.pause_count = 1;
  }
  fn approve(&self, m: &BridgeMessage) {
    self
      .app
      .ctx
      .store
      .set_meta(
        &format!("{APPROVED_DIGEST}{}", self.evm.digest(m).to_lowercase()),
        "now",
      )
      .unwrap();
  }
  fn signed(&self) -> usize {
    self.evm.s().signed_messages.len()
  }
}

fn code(res: Result<Value>) -> String {
  match res {
    Err(Error::PeerRefusal { code, .. }) => code,
    other => panic!("expected a refusal, got {other:?}"),
  }
}

// ---------------------------------------------------------------------------------------------------
// admin signatures for a peer (admin/sign)
// ---------------------------------------------------------------------------------------------------

#[test]
fn unpause_is_not_signed_while_the_bridge_is_not_paused_whatever_was_approved() {
  let s = scene(&[("AUTO_APPROVE_ADMIN", Some("1"))]);
  s.approve(&s.unpause());
  assert_eq!(code(s.ask("unpause", &s.unpause())), "not-paused");
  assert_eq!(s.signed(), 0);
}

// Unpause is not signed without this operator's approval of exactly that digest; the request is noted
#[test]
fn unpause_is_not_signed_without_this_operators_approval_of_exactly_that_digest() {
  let s = scene(&[]);
  s.pause();
  assert_eq!(code(s.ask("unpause", &s.unpause())), "not-approved");
  assert_eq!(s.app.ctx.store.meta_with_prefix("admin_requested:").unwrap().len(), 1);
  // Another pause count, nonce or deadline is another message.
  s.approve(&s.unpause());
  assert_eq!(code(s.ask("unpause", &s.unpause_with(2, 0, s.deadline))), "digest");
  assert_eq!(code(s.ask("unpause", &s.unpause_with(1, 1, s.deadline))), "digest");
  assert_eq!(
    code(s.ask_at("unpause", &s.unpause_with(1, 0, s.deadline + 1), s.deadline + 1)),
    "not-approved"
  );
  assert_eq!(s.signed(), 0);
}

// Unpause is signed after `admin approve <digest>`; the resulting proposal then counts as approved by this signer
#[test]
fn unpause_is_signed_after_admin_approve_digest() {
  let s = scene(&[]);
  s.pause();
  s.approve(&s.unpause());
  let answer = s.ask("unpause", &s.unpause()).unwrap();
  assert_eq!(
    s.evm
      .recover(&s.unpause(), answer["signature"].as_str().unwrap())
      .unwrap(),
    test_address(1)
  );
  assert!(s.app.ctx.store.get_meta(&signed_unpause_key(1, 1)).unwrap().is_some());
  // The approval does not carry over to the next pause.
  s.evm.s().chain.pause_count = 2;
  assert_eq!(code(s.ask("unpause", &s.unpause())), "digest");
}

#[test]
fn only_a_short_deadline_is_signed() {
  let s = scene(&[
    ("AUTO_APPROVE_ADMIN", Some("1")),
    ("ADMIN_SIGNATURE_SECONDS", Some("600")),
  ]);
  s.pause();
  let block_time = u64::try_from(s.evm.s().chain.block_time).unwrap();
  let far = block_time + 601;
  assert_eq!(code(s.ask_at("unpause", &s.unpause_with(1, 0, far), far)), "deadline");
  let past = block_time;
  assert_eq!(code(s.ask_at("unpause", &s.unpause_with(1, 0, past), past)), "deadline");
  let answer = s.ask("unpause", &s.unpause()).unwrap();
  // /^0x[0-9a-f]{130}$/
  let signature = answer["signature"].as_str().unwrap();
  let bare = signature.strip_prefix("0x").unwrap();
  assert!(
    bare.len() == 130 && bare.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)),
    "{signature}"
  );
}

// CancelRecovery is signed for the pending recovery rotation on approval; nothing else is signed for a peer
#[test]
fn cancel_recovery_is_signed_for_the_pending_recovery_rotation_on_approval() {
  let s = scene(&[]);
  let cancel = BridgeMessage::CancelRecovery {
    id: U256::from_u64(7),
    admin: Admin {
      nonce: U256::ZERO,
      deadline: s.deadline,
      epoch: 1,
    },
  };
  assert_eq!(code(s.ask("cancel-recovery", &cancel)), "no-recovery");
  s.evm.s().chain.pending_recovery_id = U256::from_u64(7);
  assert_eq!(code(s.ask("cancel-recovery", &cancel)), "not-approved");
  s.approve(&cancel);
  let answer = s.ask("cancel-recovery", &cancel).unwrap();
  assert_eq!(
    s.evm.recover(&cancel, answer["signature"].as_str().unwrap()).unwrap(),
    test_address(1)
  );
  assert_eq!(code(s.ask("rotate-signers", &cancel)), "kind");
  assert_eq!(code(s.ask("set-limits", &cancel)), "kind");
}

#[test]
fn nothing_is_signed_for_a_peer_when_this_signer_is_not_running_or_its_signer_set_differs() {
  let s = scene(&[("AUTO_APPROVE_ADMIN", Some("1"))]);
  s.pause();
  let mut chain = s.evm.s().chain.clone();
  chain.threshold = 3;
  s.app.ctx.set_chain(Some(chain));
  assert_eq!(code(s.ask("unpause", &s.unpause())), "not-ready");
}

#[test]
fn a_relayer_gets_the_stored_mint_signature_of_a_deposit_for_one_epoch_and_attempt_or_nothing() {
  let s = scene(&[]);
  s.app.ctx.store.put_attestation(&hex32(7), 1, 1, "0xsignature").unwrap();
  let mint = |key: &str, attempt: i64| {
    s.peer.call(
      &s.to,
      "sigs/mint",
      &json!({ "outPubKey": key, "epoch": "1", "attempt": attempt }),
      None,
    )
  };
  assert_eq!(mint(&hex32(7), 1).unwrap(), json!({ "signature": "0xsignature" }));
  assert_eq!(mint(&hex32(7), 0).unwrap(), json!({ "signature": null }));
  assert_eq!(code(mint("zz", 0)), "malformed");
}
