// SPDX-License-Identifier: GPL-3.0-or-later
//! Relayer (optional per signer; port of `signer/src/relayer/relayer.ts`): collects M `Mint` signatures and
//! submits `mint`, executes queued mints that are due and that this signer approved, and registers routes
//! on request.
//!
//! A relayer only moves signatures that already exist. Every signature is checked (recovered signer is
//! the peer that sent it) before it is submitted: the bridge rejects a call if one supplied signature is
//! invalid. Capacity is checked first, so a deposit that does not fit under the supply cap is reported as
//! waiting instead of being retried blindly.

use crate::context::{outcome_of, record_peer, running, Ctx, PeerOutcome, Running};
use crate::error::{Error, Result};
use crate::evm::eip712::to_bytes32;
use crate::evm::{sort_signatures, BridgeMessage, DepositChainState, RouteRegistered, SignerSignature};
use crate::store::{DepositRow, DepositState, QueuedMintState};
use crate::u256::U256;
use crate::util::to_i64;
use crate::withdrawals::leader::is_leader_now;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};

/// The notes a relayer leaves on a deposit (`NOTES` of relayer.ts).
pub mod notes {
  pub const PAUSED: &str = "bridge is paused";
  pub const CAPACITY: &str = "waiting for capacity under the supply cap";
  pub const QUEUED: &str = "queued on the bridge (large deposit or full mint window)";
}

pub struct Relayer {
  ctx: Arc<Ctx>,
  /// When an action was last tried, by `mint:<output key>` or `exec:<output key>` (ms).
  last_try: Mutex<HashMap<String, i64>>,
}

impl Relayer {
  pub fn new(ctx: Arc<Ctx>) -> Relayer {
    Relayer {
      ctx,
      last_try: Mutex::new(HashMap::new()),
    }
  }

  /// Leader of the slot acts at once; everybody else only after two slots, as a fallback.
  fn my_turn(&self, r: &Running, since: i64) -> Result<bool> {
    let ctx = &*self.ctx;
    if is_leader_now(&r.active, &ctx.cfg.signer_address, ctx.now(), ctx.cfg.slot_seconds)? {
      return Ok(true);
    }
    Ok(ctx.now().saturating_sub(since) > ctx.cfg.slot_seconds.saturating_mul(2).saturating_mul(1000))
  }

  fn cooled_down(&self, key: &str) -> bool {
    let ctx = &*self.ctx;
    let mut last_try = self.last_try.lock().unwrap_or_else(PoisonError::into_inner);
    let last = last_try.get(key).copied().unwrap_or(0);
    if ctx.now().saturating_sub(last) < ctx.cfg.poll_seconds.saturating_mul(3).saturating_mul(1000) {
      return false;
    }
    last_try.insert(key.to_string(), ctx.now());
    true
  }

  pub fn run(&self) -> Result<()> {
    let ctx = &*self.ctx;
    let Some(r) = running(ctx) else {
      return Ok(());
    };
    if !ctx.cfg.relayer {
      return Ok(());
    }
    for d in ctx.store.deposits_in_state(DepositState::Attested)? {
      if !self.my_turn(&r, d.updated)? {
        continue;
      }
      if let Err(e) = self.relay_mint(&r, &d) {
        ctx.log.warn(
          "mint relay failed",
          json!({ "outPubKey": d.out_pubkey, "err": e.to_string() }),
        );
      }
    }
    for q in ctx.store.queued_mints(&[QueuedMintState::Approved])? {
      // Bridge v2: a queued mint also waits largeMintDelay after the last unpause.
      let delay = i64::try_from(r.chain.limits.large_mint_delay).unwrap_or(i64::MAX);
      let ready_at = q.executable_at.max(r.chain.last_unpaused_at.saturating_add(delay));
      if r.chain.paused || r.chain.block_time < ready_at || !self.cooled_down(&format!("exec:{}", q.out_pubkey)) {
        continue;
      }
      let executed = (|| -> Result<Option<String>> {
        let key = to_bytes32(&q.out_pubkey)?;
        if r.evm.deposit_state(&key)? != DepositChainState::Queued {
          return Ok(None);
        }
        Ok(Some(r.evm.execute_queued_mint(&key)?))
      })();
      match executed {
        Ok(Some(hash)) => ctx
          .log
          .info("queued mint executed", json!({ "outPubKey": q.out_pubkey, "tx": hash })),
        Ok(None) => {}
        Err(e) => ctx.log.warn(
          "executing a queued mint failed",
          json!({ "outPubKey": q.out_pubkey, "err": e.to_string() }),
        ),
      }
    }
    Ok(())
  }

  fn note(&self, d: &DepositRow, note: Option<&str>) -> Result<()> {
    if d.note.as_deref() != note {
      self.ctx.store.set_deposit_note(d.id, note)?;
    }
    Ok(())
  }

  fn relay_mint(&self, r: &Running, d: &DepositRow) -> Result<()> {
    let ctx = &*self.ctx;
    let key = to_bytes32(&d.out_pubkey)?;
    if r.chain.paused {
      return self.note(d, Some(notes::PAUSED));
    }
    let state = r.evm.deposit_state(&key)?;
    if state == DepositChainState::Queued {
      return self.note(d, Some(notes::QUEUED));
    }
    if state != DepositChainState::None {
      return Ok(());
    }
    // `committed > supplyCap || amount > supplyCap - committed`. A sum that does not fit 256 bits is above every cap.
    let cap = r.chain.limits.supply_cap;
    let committed = r
      .chain
      .total_supply
      .checked_add(&r.chain.queued)
      .and_then(|sum| sum.checked_add(&r.chain.pending_withdrawals));
    let room = committed.and_then(|committed| cap.checked_sub(&committed));
    if !room.is_some_and(|room| U256::from_u64(d.amount) <= room) {
      return self.note(d, Some(notes::CAPACITY));
    }

    // The signatures must be over the deposit's current attempt number (it rises with every veto).
    let attempt = r.evm.mint_attempt(&key)?;
    let Some(mine) = ctx.store.attestation(&d.out_pubkey, r.chain.epoch, attempt)? else {
      return Ok(());
    };
    let Some(recipient) = d.recipient.as_deref() else {
      return Ok(());
    };
    if !self.cooled_down(&format!("mint:{}", d.out_pubkey)) {
      return Ok(());
    }
    let txid = to_bytes32(&d.txid)?;
    // The route index and the attempt number are `uint32` on the bridge: a value outside that range is never relayed.
    let message = BridgeMessage::Mint {
      out_pub_key: key.clone(),
      txid: txid.clone(),
      route_index: u32::try_from(d.minor)
        .map_err(|_| Error::fail_closed("Mint: route index out of the uint32 range"))?,
      recipient: recipient.to_string(),
      amount: U256::from_u64(d.amount),
      attempt: u32::try_from(attempt)
        .map_err(|_| Error::fail_closed("Mint: attempt number out of the uint32 range"))?,
      epoch: r.chain.epoch,
    };
    let request = json!({ "outPubKey": d.out_pubkey, "epoch": r.chain.epoch.to_string(), "attempt": attempt });
    let sigs = collect_signatures(ctx, r, &message, &mine, "sigs/mint", &request, false)?;
    if to_i64(sigs.len()) < r.chain.threshold {
      return self.note(
        d,
        Some(&format!(
          "waiting for signatures ({} of {})",
          sigs.len(),
          r.chain.threshold
        )),
      );
    }
    match r
      .evm
      .mint(&key, &txid, d.minor, &U256::from_u64(d.amount), &sort_signatures(&sigs))
    {
      Ok(hash) => {
        self.note(d, None)?;
        ctx.log.info(
          "mint submitted",
          json!({ "outPubKey": d.out_pubkey, "route": d.minor, "amount": d.amount, "tx": hash }),
        );
      }
      Err(Error::EvmRevert { error_name, .. }) => {
        let note = if error_name == "SupplyCapExceeded" {
          notes::CAPACITY.to_string()
        } else {
          format!("mint was refused by the bridge: {error_name}")
        };
        self.note(d, Some(&note))?;
        ctx.log.warn(
          "mint reverted",
          json!({ "outPubKey": d.out_pubkey, "error": error_name }),
        );
      }
      Err(e) => return Err(e),
    }
    Ok(())
  }

  /// `POST /v1/routes`: registers a route for `recipient` and pays the gas.
  pub fn register_route(&self, recipient: &str) -> Result<RouteRegistered> {
    let ctx = &*self.ctx;
    let r = match running(ctx) {
      Some(r) if ctx.cfg.relayer => r,
      _ => return Err(Error::other("relayer is not available")),
    };
    let out = r.evm.register_route(recipient)?;
    ctx.log.info(
      "route registered",
      json!({ "index": out.index, "recipient": recipient }),
    );
    Ok(out)
  }
}

/// `/^0x[0-9a-f]{130}$/`: a 65-byte signature in lower-case hex.
fn is_signature(text: &str) -> bool {
  text
    .strip_prefix("0x")
    .is_some_and(|hex| hex.len() == 130 && hex.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
}

/// Own signature plus signatures of peers for one bridge message, exactly `threshold` of them when
/// available. A peer signature is used only if it recovers to that peer's address.
pub fn collect_signatures(
  ctx: &Ctx,
  r: &Running,
  message: &BridgeMessage,
  mine: &str,
  method: &str,
  request: &Value,
  ask_all: bool,
) -> Result<Vec<SignerSignature>> {
  let mut sigs = vec![SignerSignature {
    signer: ctx.cfg.signer_address.clone(),
    signature: mine.to_string(),
  }];
  for peer in ctx.peers.peers() {
    if !ask_all && to_i64(sigs.len()) >= r.chain.threshold {
      break;
    }
    let answer = (|| -> Result<Option<String>> {
      let res = ctx.peers.call(&peer.address, method, request, None)?;
      if res.is_null() {
        // `res.signature` of relayer.ts: reading a field of `null` is a TypeError there.
        return Err(Error::other("Cannot read properties of null (reading 'signature')"));
      }
      let Some(signature) = res.get("signature").and_then(Value::as_str) else {
        return Ok(None);
      };
      if !is_signature(signature) {
        return Ok(None);
      }
      if !r.evm.recover(message, signature)?.eq_ignore_ascii_case(&peer.address) {
        record_peer(
          ctx,
          &peer.address,
          PeerOutcome::Failed,
          &format!("{method}: signature does not recover to the peer"),
        );
        return Ok(None);
      }
      Ok(Some(signature.to_string()))
    })();
    match answer {
      Ok(Some(signature)) => {
        sigs.push(SignerSignature {
          signer: peer.address.clone(),
          signature,
        });
        record_peer(ctx, &peer.address, PeerOutcome::Ok, "");
      }
      Ok(None) => {}
      Err(e) => record_peer(ctx, &peer.address, outcome_of(&e), &format!("{method}: {e}")),
    }
  }
  sigs.truncate(usize::try_from(r.chain.threshold.max(1)).unwrap_or(usize::MAX));
  Ok(sigs)
}
