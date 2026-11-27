// SPDX-License-Identifier: GPL-3.0-or-later
//! Signed answers (a port of `signer/src/api/signed.ts`): what a signer says about a route or about its
//! reserves, in a form that anybody can check without reaching that signer. A signer without a public
//! port is asked by a peer over the peer protocol, and the peer hands the answer on unchanged.
//!
//! ```text
//!   payload    JSON text: {"v":1,"chainId":..,"bridge":"0x..","kind":"route"|"reserves","issuedAt":<unix s>,"body":{..}}
//!   signature  EIP-191 personal signature by the signer key over  "xmrdex-signed-answer v1\n" + payload
//! ```
//!
//! The text that is signed starts with a prefix no other message of this system starts with: bridge
//! messages are EIP-712 typed data (another signature scheme prefix altogether) and peer envelopes start
//! with "xmrdex-peer v1". A signed answer is therefore never valid as anything else.
//!
//! A reader accepts an answer only when the signature recovers to a member of the bridge's signer set,
//! chain and bridge are its own, and `issuedAt` is recent (SIGNED_MAX_AGE_SECONDS). A relay can withhold
//! an answer or serve an old one inside that window; it cannot make one.
//!
//! The payload text is what is signed, so its key order and number formatting are exactly those of
//! `JSON.stringify` in the TypeScript signer.

use crate::audit::queue_watcher::{as_f64, meta_number};
use crate::context::{running, Ctx};
use crate::error::{Error, Result};
use crate::eth;
use crate::peer::transport::PeerServer;
use crate::rt;
use crate::util::{as_int, as_object, as_string, field, to_json};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};

pub const SIGNED_PREFIX: &str = "xmrdex-signed-answer v1\n";
/// Readers reject an answer older than this.
pub const SIGNED_MAX_AGE_SECONDS: i64 = 120;
/// How long a relayed answer is served from memory before the peer is asked again.
const RELAY_CACHE_MS: i64 = 3_000;
const RELAY_TIMEOUT_MS: u64 = 4_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AnswerKind {
  Route,
  Reserves,
}

impl AnswerKind {
  pub fn as_str(self) -> &'static str {
    match self {
      AnswerKind::Route => "route",
      AnswerKind::Reserves => "reserves",
    }
  }
  pub fn parse(text: &str) -> Option<AnswerKind> {
    match text {
      "route" => Some(AnswerKind::Route),
      "reserves" => Some(AnswerKind::Reserves),
      _ => None,
    }
  }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignedAnswer {
  pub signer: String,
  pub payload: String,
  pub signature: String,
}

impl SignedAnswer {
  /// `{"signer", "payload", "signature"}`, as the API and the peer protocol carry it.
  pub fn to_value(&self) -> Value {
    json!({ "signer": self.signer, "payload": self.payload, "signature": self.signature })
  }
}

/// What is signed. `v` is always 1.
#[derive(Debug, Clone, PartialEq)]
pub struct AnswerPayload {
  pub chain_id: u64,
  pub bridge: String,
  pub kind: AnswerKind,
  /// Unix seconds on the signer's clock.
  pub issued_at: i64,
  pub body: Value,
}

impl AnswerPayload {
  pub fn to_value(&self) -> Value {
    json!({ "v": 1, "chainId": self.chain_id, "bridge": self.bridge, "kind": self.kind.as_str(), "issuedAt": self.issued_at, "body": self.body })
  }
}

pub fn sign_answer(key: &str, payload: &AnswerPayload) -> Result<SignedAnswer> {
  let text = to_json(&payload.to_value());
  let signature = eth::sign_message(key, &format!("{SIGNED_PREFIX}{text}"))?;
  Ok(SignedAnswer {
    signer: eth::address_of_key(key)?,
    payload: text,
    signature,
  })
}

/// The address that signed `answer`, or `None` when the signature is not by `answer.signer`.
pub fn answer_signer(answer: &SignedAnswer) -> Option<String> {
  let hash = eth::hash_message(&format!("{SIGNED_PREFIX}{}", answer.payload));
  let recovered = eth::recover_address(&hash, &answer.signature).ok()?;
  (recovered.to_lowercase() == answer.signer.to_lowercase()).then_some(recovered)
}

/// What this signer says about a route.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RouteBody {
  pub route: i64,
  pub registered: bool,
  pub covered: bool,
  pub ready: bool,
}

impl RouteBody {
  pub fn to_value(&self) -> Value {
    json!({ "route": self.route, "registered": self.registered, "covered": self.covered, "ready": self.ready })
  }
}

/// What this signer says about route `index`: the same facts as `GET /v1/routes/:index`.
pub fn route_body(ctx: &Ctx, index: i64) -> Result<RouteBody> {
  let covered = meta_number(&ctx.store, "covered_index", "0")?;
  let registered = index >= 1 && as_f64(index) < meta_number(&ctx.store, "confirmed_next_route", "0")?;
  let is_covered = as_f64(index) <= covered;
  Ok(RouteBody {
    route: index,
    registered,
    covered: is_covered,
    ready: running(ctx).is_some() && registered && index >= 1 && is_covered,
  })
}

/// One question to one peer: empty while the peer is being asked, then its answer (or `None`).
struct Relay {
  answer: Mutex<Option<Option<SignedAnswer>>>,
  ready: Condvar,
}

impl Relay {
  fn guard(&self) -> MutexGuard<'_, Option<Option<SignedAnswer>>> {
    self.answer.lock().unwrap_or_else(PoisonError::into_inner)
  }
  fn set(&self, answer: Option<SignedAnswer>) {
    *self.guard() = Some(answer);
    self.ready.notify_all();
  }
  /// The answer; waits for it (without the logic lock) while another task is still asking the peer.
  fn get(&self) -> Option<SignedAnswer> {
    if let Some(answer) = self.guard().as_ref() {
      return answer.clone();
    }
    rt::blocking(|| {
      let mut slot = self.guard();
      loop {
        if let Some(answer) = slot.as_ref() {
          return answer.clone();
        }
        slot = self.ready.wait(slot).unwrap_or_else(PoisonError::into_inner);
      }
    })
  }
}

struct Cached {
  at: i64,
  relay: Arc<Relay>,
}

/// The ledger view of `GET /v1/status`: `{"verifiedIn", "signedOut", "available"}` as decimal strings.
pub type LedgerView = Arc<dyn Fn() -> Result<Value> + Send + Sync>;

pub struct SignedAnswers {
  ctx: Arc<Ctx>,
  ledger: LedgerView,
  cache: Mutex<HashMap<String, Cached>>,
}

impl SignedAnswers {
  pub fn new(ctx: Arc<Ctx>, ledger: LedgerView) -> SignedAnswers {
    SignedAnswers {
      ctx,
      ledger,
      cache: Mutex::new(HashMap::new()),
    }
  }

  /// Serves this signer's own answers to its peers. Only once the bridge is known, and only to on-chain signers.
  pub fn register(self: &Arc<Self>, server: &PeerServer) {
    let this = Arc::clone(self);
    server.register(
      "public/answer",
      Arc::new(move |body: &Value, _from: &str| this.public_answer(body)),
      false,
    );
  }

  /// The `public/answer` handler.
  pub fn public_answer(&self, body: &Value) -> Result<Value> {
    let b = as_object(body, "request")?;
    let Some(kind) = AnswerKind::parse(as_string(field(b, "kind"), "kind")?) else {
      return Err(Error::refusal("malformed", "kind must be \"route\" or \"reserves\""));
    };
    let route = if kind == AnswerKind::Route {
      as_int(field(b, "route"), "route")?
    } else {
      0
    };
    match self.own(kind, route)? {
      Some(own) => Ok(own.to_value()),
      None => Err(Error::refusal("not-ready", "this signer has no such answer yet")),
    }
  }

  /// This signer's own answer, signed now. `None` while it has nothing to say (bridge unknown, no audit yet).
  pub fn own(&self, kind: AnswerKind, route: i64) -> Result<Option<SignedAnswer>> {
    let ctx = &self.ctx;
    let Some(evm) = ctx.evm() else {
      return Ok(None);
    };
    let body = match kind {
      AnswerKind::Route => {
        if route > 0xffff_ffff {
          return Ok(None);
        }
        route_body(ctx, route)?.to_value()
      }
      AnswerKind::Reserves => {
        let Some(r) = ctx.reserves() else {
          return Ok(None);
        };
        // The snapshot without its output list, then the ledger totals.
        json!({
          "height": r.height, "vaultBalance": r.vault_balance, "unlockedBalance": r.unlocked_balance, "supply": r.supply,
          "pendingWithdrawals": r.pending_withdrawals, "queuedMints": r.queued_mints, "inFlight": r.in_flight,
          "attestedNotMinted": r.attested_not_minted, "trusted": r.trusted, "solvent": r.solvent, "updatedAt": r.updated_at,
          "ledger": (self.ledger)()?,
        })
      }
    };
    let payload = AnswerPayload {
      chain_id: evm.chain_id(),
      bridge: evm.bridge(),
      kind,
      issued_at: ctx.now().div_euclid(1000),
      body,
    };
    sign_answer(&ctx.cfg.signer_key, &payload).map(Some)
  }

  /// This signer's answer and the answers of its peers, each signed by its author. A peer's answer is
  /// handed on only when its signature is by that peer; it is asked for at most once per RELAY_CACHE_MS.
  pub fn all(&self, kind: AnswerKind, route: i64) -> Result<Vec<SignedAnswer>> {
    let own = self.own(kind, route)?;
    // A route the bridge does not have cannot be ready anywhere: no peer is asked about it, so that a
    // stranger cannot make this signer send a request to its peers for every number it names.
    if kind == AnswerKind::Route
      && !self
        .ctx
        .chain()
        .is_some_and(|chain| route >= 1 && route < chain.next_route_index)
    {
      return Ok(own.into_iter().collect());
    }
    let peers = self.ctx.peers.peers();
    let jobs: Vec<Box<dyn FnOnce() -> Option<SignedAnswer> + Send + '_>> = peers
      .iter()
      .map(|p| {
        Box::new(move || self.relayed(&p.address, kind, route)) as Box<dyn FnOnce() -> Option<SignedAnswer> + Send + '_>
      })
      .collect();
    let relayed = rt::parallel(jobs);
    Ok(own.into_iter().chain(relayed.into_iter().flatten()).collect())
  }

  fn relayed(&self, peer: &str, kind: AnswerKind, route: i64) -> Option<SignedAnswer> {
    let key = format!("{peer}|{}|{route}", kind.as_str());
    let now = self.ctx.now();
    let fresh = |at: i64| now.saturating_sub(at) < RELAY_CACHE_MS;
    let relay = Arc::new(Relay {
      answer: Mutex::new(None),
      ready: Condvar::new(),
    });
    let hit = {
      let mut cache = self.cache.lock().unwrap_or_else(PoisonError::into_inner);
      let hit = cache.get(&key).filter(|c| fresh(c.at)).map(|c| Arc::clone(&c.relay));
      if hit.is_none() {
        cache.insert(
          key,
          Cached {
            at: now,
            relay: Arc::clone(&relay),
          },
        );
        if cache.len() > 2_000 {
          cache.retain(|_, c| fresh(c.at));
        }
      }
      hit
    };
    if let Some(hit) = hit {
      return hit.get();
    }
    let answer = self.ask(peer, kind, route);
    relay.set(answer.clone());
    answer
  }

  /// Asks one peer. Anything but a well-formed answer signed by that peer is `None`.
  fn ask(&self, peer: &str, kind: AnswerKind, route: i64) -> Option<SignedAnswer> {
    let ctx = &self.ctx;
    let gave_none = |err: String| {
      ctx.log.debug(
        "a peer gave no signed answer",
        json!({ "peer": peer, "kind": kind.as_str(), "err": err }),
      );
      None
    };
    let body = if kind == AnswerKind::Route {
      json!({ "kind": kind.as_str(), "route": route })
    } else {
      json!({ "kind": kind.as_str() })
    };
    let res = match ctx.peers.call(
      peer,
      "public/answer",
      &body,
      Some(ctx.cfg.peer_timeout_ms.min(RELAY_TIMEOUT_MS)),
    ) {
      Ok(res) => res,
      Err(e) => return gave_none(e.to_string()),
    };
    if res.is_null() {
      return gave_none("Cannot read properties of null (reading 'payload')".to_string());
    }
    let payload = res.get("payload")?.as_str()?;
    let signature = res.get("signature")?.as_str()?;
    // `/^0x[0-9a-fA-F]{130}$/`, and at most 4096 UTF-16 code units of payload.
    let well_formed = signature.len() == 132
      && signature
        .strip_prefix("0x")
        .is_some_and(|hex| hex.bytes().all(|b| b.is_ascii_hexdigit()));
    if payload.encode_utf16().count() > 4096 || !well_formed {
      return None;
    }
    let candidate = SignedAnswer {
      signer: peer.to_string(),
      payload: payload.to_string(),
      signature: signature.to_string(),
    };
    answer_signer(&candidate).map(|_| candidate)
  }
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
  use crate::audit::solvency::SolvencyAuditor;
  use crate::context::Phase;
  use crate::tests::testkit::{
    hex32, output, refresh_chain, test_address, test_bed, BedOptions, TestBed, BRIDGE, TEST_KEYS, XMR,
  };
  use crate::vault::backend::{Balance, Heights, OutgoingTransfer};

  // The constants below were made by the TypeScript signer (`signAnswer` and `SignedAnswers.own` of
  // signer/src/api/signed.ts, run in vitest with the same test bed and the public Anvil test keys).
  const TS_PLAIN_PAYLOAD: &str = r#"{"v":1,"chainId":31337,"bridge":"0x13c03FfD55853d8B68EF5dB130FA457F35950a4b","kind":"route","issuedAt":1,"body":{"route":1,"ready":true}}"#;
  const TS_PLAIN_SIGNATURE: &str =
    "0xc3ae3ea798c0ffd6a397f409b26e77b39df86f87495219cf24e80ed5a40fca367895101c20fcd6ec0570dac6beeb7463cb7bd7ccf5918cc0299ec5a9ea4d74a81c";
  const TS_ROUTE1_PAYLOAD: &str = r#"{"v":1,"chainId":31337,"bridge":"0x13c03FfD55853d8B68EF5dB130FA457F35950a4b","kind":"route","issuedAt":1700000000,"body":{"route":1,"registered":true,"covered":true,"ready":true}}"#;
  const TS_ROUTE1_SIGNATURE: &str =
    "0x42c14d7fe39fd5dd62771b60e3cee67db5ef0212c5a4f4b076a8fe2d3d2478ed766f5623f303637624bfe634ac4f1bdc8031c576eebf967de3e55c91624683571b";
  const TS_ROUTE2_PAYLOAD: &str = r#"{"v":1,"chainId":31337,"bridge":"0x13c03FfD55853d8B68EF5dB130FA457F35950a4b","kind":"route","issuedAt":1700000000,"body":{"route":2,"registered":false,"covered":true,"ready":false}}"#;
  const TS_ROUTE2_SIGNATURE: &str =
    "0xd633a88935218bbcf05c69cd10302d8dc35295141dddfdaed88a50e6fd287aac412047b104aafcb2f3a17ef8deb194142af7daadbadbee932273ca82caca2e3d1b";
  const TS_RESERVES_PAYLOAD: &str = r#"{"v":1,"chainId":31337,"bridge":"0x13c03FfD55853d8B68EF5dB130FA457F35950a4b","kind":"reserves","issuedAt":1700000061,"body":{"height":100,"vaultBalance":"4000000000000","unlockedBalance":"3000000000000","supply":"4000000000000","pendingWithdrawals":"1000000000000","queuedMints":"5","inFlight":"1000000000000","attestedNotMinted":"0","trusted":true,"solvent":true,"updatedAt":1700000001234,"ledger":{"verifiedIn":"7","signedOut":"2","available":"5"}}}"#;
  const TS_RESERVES_SIGNATURE: &str =
    "0x1cf8b591f7158b38e5ab26e54d0d2efc0c5adb24cd7525505b9b2ff1551ca3bb141b02d1c1286385434b2cdc07140a4f0429d1ae47ec29933a2e3b8f41a5ab7a1c";
  /// The TypeScript signature over the reserves answer of an audit that could not trust the balance
  /// (height 99, `"trusted":false,"solvent":null`, updated at 1700000061234).
  const TS_UNTRUSTED_SIGNATURE: &str =
    "0xe140f122da97b535764b1e181a0f415254e8752f57c9568af03118f31769cefd2d14f942d0c5bc9a08b72d1a22062066e845d69d21300a00b7573ae1001f8e121b";

  fn ledger() -> LedgerView {
    Arc::new(|| Ok(json!({ "verifiedIn": "7", "signedOut": "2", "available": "5" })))
  }
  fn signed(bed: &TestBed) -> Arc<SignedAnswers> {
    bed.ctx.store.set_meta("covered_index", "20").unwrap();
    Arc::new(SignedAnswers::new(Arc::clone(&bed.ctx), ledger()))
  }

  #[test]
  fn sign_answer_gives_the_payload_text_and_signature_of_the_typescript_signer() {
    let payload = AnswerPayload {
      chain_id: 31337,
      bridge: BRIDGE.to_string(),
      kind: AnswerKind::Route,
      issued_at: 1,
      body: json!({ "route": 1, "ready": true }),
    };
    let good = sign_answer(TEST_KEYS[1], &payload).unwrap();
    assert_eq!(
      good,
      SignedAnswer {
        signer: test_address(1),
        payload: TS_PLAIN_PAYLOAD.to_string(),
        signature: TS_PLAIN_SIGNATURE.to_string()
      }
    );
    // topology.test.ts, "answerSigner accepts only a signature by the named signer".
    assert_eq!(answer_signer(&good), Some(test_address(1)));
    assert_eq!(
      answer_signer(&SignedAnswer {
        signer: test_address(1).to_lowercase(),
        ..good.clone()
      }),
      Some(test_address(1))
    );
    assert_eq!(
      answer_signer(&SignedAnswer {
        signer: test_address(0),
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
    // The prefix is part of what was signed: the signature is not one over the bare payload.
    assert_ne!(
      eth::recover_address(&eth::hash_message(&good.payload), &good.signature).unwrap(),
      test_address(1)
    );
    assert_eq!(
      to_json(&good.to_value()),
      format!(
        r#"{{"signer":"{}","payload":{},"signature":"{}"}}"#,
        test_address(1),
        to_json(&json!(TS_PLAIN_PAYLOAD)),
        TS_PLAIN_SIGNATURE
      )
    );
  }

  #[test]
  fn own_answers_are_those_of_the_typescript_signer() {
    let bed = test_bed(BedOptions::default());
    let signed = signed(&bed);
    let answer = |payload: &str, signature: &str| {
      Some(SignedAnswer {
        signer: test_address(0),
        payload: payload.to_string(),
        signature: signature.to_string(),
      })
    };
    assert_eq!(
      signed.own(AnswerKind::Route, 1).unwrap(),
      answer(TS_ROUTE1_PAYLOAD, TS_ROUTE1_SIGNATURE)
    );
    assert_eq!(
      signed.own(AnswerKind::Route, 2).unwrap(),
      answer(TS_ROUTE2_PAYLOAD, TS_ROUTE2_SIGNATURE)
    );
    // Nothing about the reserves before the first audit.
    assert_eq!(signed.own(AnswerKind::Reserves, 0).unwrap(), None);
    {
      let mut v = bed.vault.s();
      v.outputs = vec![
        output(1, |o| {
          o.amount = 3 * XMR;
          o.spent = true;
        }),
        output(2, |o| o.amount = 4 * XMR),
      ];
      v.balance = Balance {
        balance: 4 * XMR,
        unlocked: 3 * XMR,
        import_needed: false,
      };
      v.outgoing = vec![OutgoingTransfer {
        txid: hex32(0x51),
        height: None,
        amount: XMR - 7,
        fee: 7,
      }];
    }
    {
      let mut e = bed.evm.s();
      e.chain.total_supply = crate::u256::U256::from_u64(4 * XMR);
      e.chain.pending_withdrawals = crate::u256::U256::from_u64(XMR);
      e.chain.queued = crate::u256::U256::from_u64(5);
    }
    bed.clock.advance(1234);
    let auditor = SolvencyAuditor::new(Arc::clone(&bed.ctx));
    assert_eq!(auditor.audit().unwrap().solvent, Some(true));
    bed.clock.advance(60_000);
    assert_eq!(
      signed.own(AnswerKind::Reserves, 0).unwrap(),
      answer(TS_RESERVES_PAYLOAD, TS_RESERVES_SIGNATURE)
    );

    bed.vault.s().heights = Heights {
      wallet: 99,
      daemon: 100,
      synced: false,
    };
    refresh_chain(&bed);
    assert!(!auditor.audit().unwrap().evaluated);
    let untrusted = signed.own(AnswerKind::Reserves, 0).unwrap().unwrap();
    let expected = TS_RESERVES_PAYLOAD
      .replace(r#""height":100"#, r#""height":99"#)
      .replace(
        r#""trusted":true,"solvent":true,"updatedAt":1700000001234"#,
        r#""trusted":false,"solvent":null,"updatedAt":1700000061234"#,
      );
    assert_eq!(untrusted.payload, expected);
    assert_eq!(untrusted.signature, TS_UNTRUSTED_SIGNATURE);
  }

  #[test]
  fn own_says_nothing_without_a_bridge_or_for_a_route_number_beyond_32_bits() {
    let bed = test_bed(BedOptions::default());
    let signed = signed(&bed);
    assert_eq!(signed.own(AnswerKind::Route, 0x1_0000_0000).unwrap(), None);
    let top = signed.own(AnswerKind::Route, 0xffff_ffff).unwrap().unwrap();
    assert!(top
      .payload
      .ends_with(r#""body":{"route":4294967295,"registered":false,"covered":false,"ready":false}}"#));
    // Route 0 is the vault's primary address: never registered, never ready.
    assert_eq!(
      route_body(&bed.ctx, 0).unwrap(),
      RouteBody {
        route: 0,
        registered: false,
        covered: true,
        ready: false
      }
    );
    // Not in the run phase: registered and covered are still facts of the store, ready is not.
    bed.ctx.set_phase(Phase::Halted);
    assert_eq!(
      route_body(&bed.ctx, 1).unwrap(),
      RouteBody {
        route: 1,
        registered: true,
        covered: true,
        ready: false
      }
    );
    bed.ctx.set_phase(Phase::Run);
    bed.ctx.store.set_meta("covered_index", "0").unwrap();
    assert_eq!(
      route_body(&bed.ctx, 1).unwrap(),
      RouteBody {
        route: 1,
        registered: true,
        covered: false,
        ready: false
      }
    );
    bed.ctx.set_evm(None);
    assert_eq!(signed.own(AnswerKind::Route, 1).unwrap(), None);
    assert!(signed.all(AnswerKind::Route, 1).unwrap().is_empty());
  }

  #[test]
  fn the_peer_handler_answers_route_and_reserves_and_refuses_the_rest() {
    let bed = test_bed(BedOptions::default());
    let signed = signed(&bed);
    let answer = signed.public_answer(&json!({ "kind": "route", "route": 1 })).unwrap();
    assert_eq!(
      answer,
      json!({ "signer": test_address(0), "payload": TS_ROUTE1_PAYLOAD, "signature": TS_ROUTE1_SIGNATURE })
    );
    let refusal = |body: Value| match signed.public_answer(&body) {
      Err(Error::PeerRefusal { code, message, .. }) => (code, message),
      other => panic!("{other:?}"),
    };
    assert_eq!(
      refusal(json!({ "kind": "status" })),
      (
        "malformed".to_string(),
        "kind must be \"route\" or \"reserves\"".to_string()
      )
    );
    assert_eq!(
      refusal(json!({ "kind": "reserves" })),
      (
        "not-ready".to_string(),
        "this signer has no such answer yet".to_string()
      )
    );
    assert_eq!(
      refusal(json!({ "kind": "route", "route": 4_294_967_296_i64 })).0,
      "not-ready"
    );
    assert_eq!(
      signed
        .public_answer(&json!({ "kind": "route" }))
        .unwrap_err()
        .to_string(),
      "route: expected a non-negative integer"
    );
    assert_eq!(
      signed
        .public_answer(&json!({ "kind": "route", "route": "1" }))
        .unwrap_err()
        .to_string(),
      "route: expected a non-negative integer"
    );
    assert_eq!(
      signed.public_answer(&json!({ "route": 1 })).unwrap_err().to_string(),
      "kind: expected a string"
    );
    assert_eq!(
      signed.public_answer(&json!("route")).unwrap_err().to_string(),
      "request: expected an object"
    );
  }

  /// Machine A (the bed) and a peer B whose `public/answer` handler is reached in memory.
  fn pair() -> (TestBed, Arc<SignedAnswers>, TestBed) {
    let a = test_bed(BedOptions::default());
    let b = test_bed(BedOptions {
      i: 1,
      ..BedOptions::default()
    });
    let signed_a = signed(&a);
    let signed_b = signed(&b);
    a.peers
      .set("public/answer", move |_to, body| signed_b.public_answer(body));
    (a, signed_a, b)
  }
  fn signers(list: &[SignedAnswer]) -> Vec<String> {
    list.iter().map(|x| x.signer.clone()).collect()
  }

  #[test]
  fn all_hands_on_the_answers_of_the_peers_each_signed_by_its_author() {
    let (a, signed, _b) = pair();
    // Only the peer at address 1 answers for itself; the answer of that peer is not valid for the other.
    let answers = signed.all(AnswerKind::Route, 1).unwrap();
    assert_eq!(signers(&answers), vec![test_address(0), test_address(1)]);
    for x in &answers {
      assert_eq!(answer_signer(x).as_ref(), Some(&x.signer));
      assert_eq!(
        crate::util::parse_json(&x.payload).unwrap()["body"],
        json!({ "route": 1, "registered": true, "covered": true, "ready": true })
      );
    }
    let calls = a.peers.calls();
    assert_eq!(calls.len(), 2);
    assert_eq!(
      calls[0],
      (
        test_address(1),
        "public/answer".to_string(),
        json!({ "kind": "route", "route": 1 })
      )
    );
    assert_eq!(calls[1].0, test_address(2));
    assert_eq!(to_json(&calls[0].2), r#"{"kind":"route","route":1}"#);
    // The signer key is in no answer.
    let text = to_json(&Value::Array(answers.iter().map(SignedAnswer::to_value).collect()));
    assert!(!text.contains(&TEST_KEYS[0][2..]) && !text.contains(&TEST_KEYS[1][2..]));
  }

  #[test]
  fn a_peer_is_asked_at_most_once_per_three_seconds_and_not_for_a_route_the_bridge_does_not_have() {
    let (a, signed, b) = pair();
    signed.all(AnswerKind::Route, 1).unwrap();
    signed.all(AnswerKind::Route, 1).unwrap();
    assert_eq!(a.peers.calls().len(), 2);
    a.clock.advance(2_999);
    assert_eq!(
      signers(&signed.all(AnswerKind::Route, 1).unwrap()),
      vec![test_address(0), test_address(1)]
    );
    assert_eq!(a.peers.calls().len(), 2);
    a.clock.advance(1);
    b.clock.advance(3_000);
    let later = signed.all(AnswerKind::Route, 1).unwrap();
    assert_eq!(a.peers.calls().len(), 4);
    assert_eq!(
      crate::util::parse_json(&later[1].payload).unwrap()["issuedAt"],
      json!(1_700_000_003)
    );
    // The bridge has routes below 2 only.
    for route in [0, 2, 7, 4_000_000_000, 5_000_000_000] {
      let answers = signed.all(AnswerKind::Route, route).unwrap();
      assert_eq!(
        signers(&answers),
        if route > 0xffff_ffff {
          vec![]
        } else {
          vec![test_address(0)]
        }
      );
    }
    a.ctx.set_chain(None);
    assert_eq!(
      signers(&signed.all(AnswerKind::Route, 1).unwrap()),
      vec![test_address(0)]
    );
    assert_eq!(a.peers.calls().len(), 4);
  }

  #[test]
  fn a_peer_answer_that_is_not_signed_by_that_peer_is_not_handed_on() {
    type Forge = fn(&SignedAnswer) -> Value;
    let forges: Vec<(&str, Forge)> = vec![
      (
        "a changed payload",
        |x| json!({ "signer": x.signer, "payload": x.payload.replace(r#""ready":false"#, r#""ready":true"#), "signature": x.signature }),
      ),
      ("a signature by another key", |x| {
        let body = crate::util::parse_json(&x.payload).unwrap();
        let payload = AnswerPayload {
          chain_id: 31337,
          bridge: BRIDGE.to_string(),
          kind: AnswerKind::Route,
          issued_at: 1_700_000_000,
          body: body["body"].clone(),
        };
        let other = sign_answer(TEST_KEYS[3], &payload).unwrap();
        assert_eq!(other.payload, x.payload);
        json!({ "signer": test_address(1), "payload": other.payload, "signature": other.signature })
      }),
      (
        "a malformed signature",
        |x| json!({ "signer": x.signer, "payload": x.payload, "signature": "0x1234" }),
      ),
      (
        "a signature without 0x",
        |x| json!({ "signer": x.signer, "payload": x.payload, "signature": format!("{}00", &x.signature[2..]) }),
      ),
      (
        "a signature that is not a string",
        |x| json!({ "signer": x.signer, "payload": x.payload, "signature": 5 }),
      ),
      ("no payload", |x| json!({ "signature": x.signature })),
      (
        "an oversized payload",
        |x| json!({ "signer": x.signer, "payload": format!("{}{}", x.payload, " ".repeat(5000)), "signature": x.signature }),
      ),
      ("an answer that is not an object", |_| json!("yes")),
      ("null", |_| Value::Null),
    ];
    for (name, forge) in forges {
      let a = test_bed(BedOptions::default());
      let b = test_bed(BedOptions {
        i: 1,
        ..BedOptions::default()
      });
      let signed_a = signed(&a);
      let signed_b = Arc::new(SignedAnswers::new(Arc::clone(&b.ctx), ledger()));
      a.peers.set("public/answer", move |to, body| {
        if to != test_address(1) {
          return Err(Error::PeerUnreachable("no route to the peer".to_string()));
        }
        let own = signed_b
          .own(AnswerKind::Route, body["route"].as_i64().unwrap())?
          .unwrap();
        Ok(forge(&own))
      });
      assert_eq!(
        signers(&signed_a.all(AnswerKind::Route, 1).unwrap()),
        vec![test_address(0)],
        "{name}"
      );
      // Only a failed call and a `null` answer are logged; a malformed answer is dropped silently.
      let logged = a.bed_debug();
      assert_eq!(logged.len(), if name == "null" { 2 } else { 1 }, "{name}");
      assert_eq!(
        logged[0],
        json!({ "peer": test_address(2), "kind": "route", "err": "no route to the peer" }),
        "{name}"
      );
    }
  }

  trait DebugLines {
    fn bed_debug(&self) -> Vec<Value>;
  }
  impl DebugLines for TestBed {
    /// The fields of every "a peer gave no signed answer" line.
    fn bed_debug(&self) -> Vec<Value> {
      let mut lines = self.logged("a peer gave no signed answer");
      lines.sort_by_key(|l| l["peer"].as_str().unwrap() != test_address(2));
      lines
        .iter()
        .map(|l| json!({ "peer": l["peer"], "kind": l["kind"], "err": l["err"] }))
        .collect()
    }
  }

  #[test]
  fn reserves_each_machine_signs_its_own_figures_and_nothing_before_the_first_audit() {
    let (a, signed, b) = pair();
    assert!(signed.all(AnswerKind::Reserves, 0).unwrap().is_empty());
    for bed in [&a, &b] {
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
    assert_eq!(
      signers(&signed.all(AnswerKind::Reserves, 0).unwrap()),
      vec![test_address(0)]
    );
    a.clock.advance(3_001);
    let answers = signed.all(AnswerKind::Reserves, 0).unwrap();
    assert_eq!(signers(&answers), vec![test_address(0), test_address(1)]);
    for x in &answers {
      assert_eq!(answer_signer(x).as_ref(), Some(&x.signer));
      let p = crate::util::parse_json(&x.payload).unwrap();
      assert_eq!(
        (&p["v"], &p["chainId"], &p["bridge"], &p["kind"]),
        (&json!(1), &json!(31337), &json!(BRIDGE), &json!("reserves"))
      );
      let body = p["body"].as_object().unwrap();
      assert_eq!(body["height"], json!(100));
      assert_eq!(body["vaultBalance"], json!((2 * XMR).to_string()));
      assert_eq!(
        (
          &body["supply"],
          &body["pendingWithdrawals"],
          &body["trusted"],
          &body["solvent"]
        ),
        (&json!("0"), &json!("0"), &json!(true), &json!(true))
      );
      assert_eq!(
        body["ledger"],
        json!({ "verifiedIn": "7", "signedOut": "2", "available": "5" })
      );
      assert!(!body.contains_key("outputs"));
    }
    // The body the peer was sent names the kind only.
    assert_eq!(to_json(&a.peers.calls().last().unwrap().2), r#"{"kind":"reserves"}"#);
  }
}
