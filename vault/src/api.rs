// SPDX-License-Identifier: GPL-3.0-or-later
//! The daemon's API: JSON over HTTP for the signer process next to it, and for nobody else. Every
//! request except `GET /health` needs the shared token. Amounts are decimal strings.
//!
//! No call returns the key share, a nonce or anything derived from them other than what the protocol
//! sends to the other signers anyway (ceremony messages, key-image shares, preprocesses, signature
//! shares). The private VIEW key is returned by `/v1/keys`: it is public in this system (SPEC A6).

use std::{collections::HashMap, time::Duration};

use serde_json::{json, Map, Value};

use crate::{
  config::network_name,
  error::{bad, internal, not_ready, refused, Error, Result},
  keys::{self, Ceremony},
  store::OutputRec,
  tx::{ChainView, Mode, Proposal},
  vault::{is_unlocked, log, Heights, Spent, Vault},
};

const SCAN_BUDGET: Duration = Duration::from_secs(20);

fn object(body: &Value) -> Result<&Map<String, Value>> {
  body
    .as_object()
    .ok_or_else(|| bad("the request body must be a JSON object"))
}

fn string<'a>(o: &'a Map<String, Value>, name: &str) -> Result<&'a str> {
  o.get(name)
    .and_then(Value::as_str)
    .ok_or_else(|| bad(format!("{name} must be a string")))
}

fn integer(o: &Map<String, Value>, name: &str) -> Result<u64> {
  o.get(name)
    .and_then(Value::as_u64)
    .ok_or_else(|| bad(format!("{name} must be a non-negative integer")))
}

fn small(o: &Map<String, Value>, name: &str) -> Result<u16> {
  u16::try_from(integer(o, name)?).map_err(|_| bad(format!("{name} is out of range")))
}

/// A map from participant index (as a decimal key) to a string.
fn index_map(o: &Map<String, Value>, name: &str) -> Result<HashMap<u16, String>> {
  let map = o
    .get(name)
    .and_then(Value::as_object)
    .ok_or_else(|| bad(format!("{name} must be an object")))?;
  let mut out = HashMap::new();
  for (key, value) in map {
    let index = key.parse::<u16>().ok().filter(|i| *i > 0 && key == &i.to_string());
    let index = index.ok_or_else(|| bad(format!("{name}: \"{key}\" is not a participant index")))?;
    let text = value
      .as_str()
      .ok_or_else(|| bad(format!("{name}: values must be strings")))?;
    out.insert(index, text.to_owned());
  }
  Ok(out)
}

fn decimal(text: &str, what: &str) -> Result<u64> {
  if text.is_empty() || text.len() > 20 || !text.bytes().all(|b| b.is_ascii_digit()) {
    return Err(bad(format!("{what} is not a decimal amount")));
  }
  text
    .parse::<u64>()
    .map_err(|_| bad(format!("{what} does not fit an amount")))
}

fn heights_json(h: Heights) -> Value {
  json!({ "wallet": h.wallet, "daemon": h.daemon, "synced": h.synced })
}

struct View {
  heights: Heights,
  status: HashMap<String, Spent>,
}

impl Vault {
  async fn view(&mut self) -> Result<View> {
    let heights = self.refresh(SCAN_BUDGET).await?;
    let status = self.spent_status().await?;
    Ok(View { heights, status })
  }

  /// For calls that build or sign: the vault must be at the node's tip.
  async fn synced_view(&mut self) -> Result<View> {
    let view = self.view().await?;
    if !view.heights.synced {
      return Err(not_ready("not-synced", "the vault is not at the node's height yet"));
    }
    Ok(view)
  }

  fn output_json(&self, o: &OutputRec, view: &View) -> Value {
    let spent = o.spend.is_some() || matches!(view.status.get(&o.pubkey), Some(Spent::Chain | Spent::Pool));
    json!({
      "pubkey": o.pubkey,
      "amount": o.amount.to_string(),
      "txid": o.txid,
      "major": 0,
      "minor": o.minor,
      "blockHeight": o.height,
      "blockHash": o.block_hash,
      "globalIndex": o.global_index.to_string(),
      "keyImage": o.key_image.clone().unwrap_or_default(),
      "spent": spent,
      "spentTxid": o.spend.as_ref().map(|s| s.txid.clone()),
      "unlocked": is_unlocked(o, view.heights.daemon),
      "duplicate": o.duplicate,
      "unlockTime": o.unlock_time.to_string(),
      "coinbase": o.coinbase,
    })
  }

  fn keys_json(&self) -> Result<Value> {
    let k = self.keys()?;
    Ok(json!({
      "address": k.address,
      "spendPub": hex::encode(k.spend_pub),
      "viewPriv": hex::encode(k.view_priv),
      "threshold": k.threshold,
      "total": k.total,
      "index": k.index,
      "paper": k.paper,
    }))
  }

  async fn install_keys(&mut self, keys: keys::Keys) -> Result<()> {
    let state = self.initial_state().await?;
    // State first: a key file without a scan position is refused at start-up, the reverse is harmless
    // to redo. Both are written before the key is used for anything.
    self.store.save_state(&state)?;
    if let Err(e) = self.store.save_keys(&keys::to_file(&keys, self.cfg.network)) {
      let _ = std::fs::remove_file(self.cfg.data_dir.join(crate::store::STATE_FILE));
      return Err(e);
    }
    log(&format!(
      "vault key stored: {}-of-{}, participant {}, address {}, scanning from block {}",
      keys.threshold, keys.total, keys.index, keys.address, state.scan_next
    ));
    self.keys = Some(keys);
    self.state = Some(state);
    self.ceremony = None;
    self.ceremony_paper = false;
    Ok(())
  }

  fn no_key_yet(&self) -> Result<()> {
    if self.keys.is_some() || self.store.has_keys() {
      return Err(refused(
        "key-exists",
        "this vault already has a key; a key share is never replaced",
      ));
    }
    Ok(())
  }

  pub async fn handle(&mut self, path: &str, body: &Value) -> Result<Value> {
    let o = object(body)?;
    match path {
      "/v1/status" => {
        let state = match (&self.keys, &self.ceremony) {
          (Some(_), _) => "ready",
          (None, Some(_)) => "ceremony",
          (None, None) => "empty",
        };
        let mut out = json!({
          "version": env!("CARGO_PKG_VERSION"),
          "state": state,
          "network": network_name(self.cfg.network),
          "openSigningAttempts": self.sessions.len(),
        });
        if let (Some(k), Some(map)) = (&self.keys, out.as_object_mut()) {
          map.insert("threshold".to_owned(), json!(k.threshold));
          map.insert("total".to_owned(), json!(k.total));
          map.insert("index".to_owned(), json!(k.index));
          map.insert("address".to_owned(), json!(k.address));
        }
        Ok(out)
      }

      // --- key ceremony ---------------------------------------------------------------------------
      "/v1/keygen/single" => {
        self.no_key_yet()?;
        let keys = keys::generate_single(self.cfg.network)?;
        self.install_keys(keys).await?;
        self.keys_json()
      }
      "/v1/keygen/start" => {
        self.no_key_yet()?;
        let (threshold, total, index) = (small(o, "threshold")?, small(o, "total")?, small(o, "index")?);
        let params = keys::ceremony_params(threshold, total, index)?;
        let id = string(o, "ceremonyId")?;
        if id.is_empty() || id.len() > 256 {
          return Err(bad("ceremonyId must be between 1 and 256 characters"));
        }
        let context = keys::ceremony_context(self.cfg.network, threshold, total, id.as_bytes());
        let ceremony = keys::ceremony_start(params, context);
        let Ceremony::Commitments { own, .. } = &ceremony else {
          return Err(internal("ceremony state"));
        };
        let message = own.clone();
        // Optional: this participant is a signer without a machine, whose share will be written down as
        // a recovery phrase. Only such a share is ever shown by `recovery-export`.
        let paper = match o.get("paper") {
          None => false,
          Some(Value::Bool(paper)) => *paper,
          Some(_) => return Err(bad("paper must be true or false")),
        };
        // Starting again replaces a ceremony that was not finished: its secrets are dropped.
        self.ceremony = Some(ceremony);
        self.ceremony_paper = paper;
        Ok(json!({ "message": message }))
      }
      "/v1/keygen/shares" => {
        self.no_key_yet()?;
        let commitments = index_map(o, "commitments")?;
        match self.ceremony.take() {
          Some(Ceremony::Commitments { params, machine, .. }) => {
            // On an error the ceremony is gone (the machine was consumed) and has to start again.
            let next = keys::ceremony_shares(params, machine, &commitments)?;
            let Ceremony::Shares { own, .. } = &next else {
              return Err(internal("ceremony state"));
            };
            let shares: Map<String, Value> = own.iter().map(|(i, s)| (i.to_string(), json!(s))).collect();
            self.ceremony = Some(next);
            Ok(json!({ "shares": shares }))
          }
          Some(Ceremony::Shares { params, machine, own }) => {
            // The same call again (the signer process lost the answer): the same shares, nothing new.
            let shares: Map<String, Value> = own.iter().map(|(i, s)| (i.to_string(), json!(s))).collect();
            self.ceremony = Some(Ceremony::Shares { params, machine, own });
            Ok(json!({ "shares": shares }))
          }
          other => {
            self.ceremony = other;
            Err(refused(
              "ceremony-state",
              "no key ceremony is waiting for commitments (was the daemon restarted?)",
            ))
          }
        }
      }
      "/v1/keygen/finish" => {
        self.no_key_yet()?;
        let shares = index_map(o, "shares")?;
        let network = self.cfg.network;
        match self.ceremony.take() {
          Some(Ceremony::Shares { params, machine, .. }) => {
            self.ceremony = Some(keys::ceremony_finish(params, machine, &shares, network)?);
          }
          Some(done @ Ceremony::Complete { .. }) => self.ceremony = Some(done),
          other => {
            self.ceremony = other;
            return Err(refused(
              "ceremony-state",
              "no key ceremony is waiting for secret shares (was the daemon restarted?)",
            ));
          }
        }
        let Some(Ceremony::Complete { keys }) = &self.ceremony else {
          return Err(internal("ceremony state"));
        };
        Ok(
          json!({ "digest": keys.ceremony_digest()?, "spendPub": hex::encode(keys.spend_pub), "address": keys.address }),
        )
      }
      "/v1/keygen/confirm" => {
        self.no_key_yet()?;
        let digests = o
          .get("digests")
          .and_then(Value::as_array)
          .ok_or_else(|| bad("digests must be an array"))?;
        let Some(Ceremony::Complete { keys }) = self.ceremony.take() else {
          return Err(refused(
            "ceremony-state",
            "no completed key ceremony is waiting for confirmation",
          ));
        };
        let mine = keys.ceremony_digest()?;
        let expected = usize::from(keys.total).saturating_sub(1);
        if digests.len() != expected || digests.iter().any(|d| d.as_str() != Some(mine.as_str())) {
          // The ceremony is dropped: signers that disagree must not end up with a key.
          return Err(refused(
            "ceremony-digest",
            "the signers did not all report this signer's ceremony digest",
          ));
        }
        let mut keys = *keys;
        keys.paper = self.ceremony_paper;
        self.install_keys(keys).await?;
        self.keys_json()
      }
      "/v1/keys" => self.keys_json(),
      // What a restore of a share from paper needs besides the words. Public values only.
      "/v1/keygen/public" => {
        let scan_from = self.state()?.scan_start;
        let package = crate::recovery::public_package(self.keys()?, self.cfg.network, scan_from)?;
        serde_json::to_value(package).map_err(|_| internal("cannot encode the public package"))
      }

      // --- scanning and books ---------------------------------------------------------------------
      "/v1/subaddresses" => {
        let up_to = u32::try_from(integer(o, "upTo")?).map_err(|_| bad("upTo is out of range"))?;
        Ok(json!({ "highest": self.ensure_subaddresses(up_to)? }))
      }
      "/v1/height" => Ok(json!({ "heights": heights_json(self.refresh(SCAN_BUDGET).await?) })),
      "/v1/outputs" => {
        let view = self.view().await?;
        let state = self.state()?;
        let mut balance = 0u64;
        let mut unlocked = 0u64;
        let reserved = self.reserved()?;
        for out in state.outputs.iter().filter(|x| !x.duplicate && x.spend.is_none()) {
          // A spend that is only in the pool does not change the balance yet; neither does its change.
          balance = balance
            .checked_add(out.amount)
            .ok_or_else(|| internal("balance overflow"))?;
          if out.key_image.is_some()
            && view.status.get(&out.pubkey) == Some(&Spent::No)
            && is_unlocked(out, view.heights.daemon)
            && !reserved.contains_key(&out.pubkey)
          {
            unlocked = unlocked
              .checked_add(out.amount)
              .ok_or_else(|| internal("balance overflow"))?;
          }
        }
        let outputs: Vec<Value> = state.outputs.iter().map(|x| self.output_json(x, &view)).collect();
        Ok(json!({
          "heights": heights_json(view.heights),
          "importNeeded": self.import_needed(&view.status)?,
          "balance": balance.to_string(),
          "unlocked": unlocked.to_string(),
          "outputs": outputs,
        }))
      }
      "/v1/outgoing" => {
        let above = integer(o, "aboveHeight")?;
        self.view().await?;
        let state = self.state()?;
        // Per spending transaction: what it took from the vault minus what it gave back to the vault.
        let mut by_tx: HashMap<String, (u64, u64, u64)> = HashMap::new();
        for out in state.outputs.iter().filter(|x| !x.duplicate) {
          if let Some(spend) = &out.spend {
            if spend.height > above {
              let entry = by_tx.entry(spend.txid.clone()).or_insert((spend.height, 0, spend.fee));
              entry.1 = entry
                .1
                .checked_add(out.amount)
                .ok_or_else(|| internal("amount overflow"))?;
            }
          }
        }
        let mut transfers = Vec::new();
        for (txid, (height, spent, fee)) in by_tx {
          let mut back = 0u64;
          for out in state.outputs.iter().filter(|x| !x.duplicate && x.txid == txid) {
            back = back
              .checked_add(out.amount)
              .ok_or_else(|| internal("amount overflow"))?;
          }
          let left = spent
            .checked_sub(back)
            .ok_or_else(|| internal("a transaction returned more than it spent"))?;
          let amount = left
            .checked_sub(fee)
            .ok_or_else(|| internal("fee above what left the vault"))?;
          transfers
            .push(json!({ "txid": txid, "height": height, "amount": amount.to_string(), "fee": fee.to_string() }));
        }
        Ok(json!({ "transfers": transfers }))
      }
      "/v1/rescan" => {
        let found = self.rescan(integer(o, "from")?, integer(o, "to")?).await?;
        Ok(json!({ "found": found }))
      }
      "/v1/keyimages/export" => {
        self.synced_view().await?;
        Ok(json!({ "info": self.export_key_image_shares()? }))
      }
      "/v1/keyimages/import" => {
        let completed = self.import_key_image_shares(small(o, "from")?, string(o, "info")?)?;
        Ok(json!({ "completed": completed }))
      }

      // --- payouts --------------------------------------------------------------------------------
      "/v1/transfer/propose" => {
        let list = o
          .get("destinations")
          .and_then(Value::as_array)
          .ok_or_else(|| bad("destinations must be an array"))?;
        let mut destinations = Vec::with_capacity(list.len());
        for item in list {
          let d = object(item)?;
          destinations.push((
            string(d, "address")?.to_owned(),
            decimal(string(d, "amount")?, "amount")?,
          ));
        }
        let payers = o
          .get("feePayers")
          .and_then(Value::as_array)
          .ok_or_else(|| bad("feePayers must be an array"))?;
        let mut fee_payers = Vec::with_capacity(payers.len());
        for p in payers {
          let index = p
            .as_u64()
            .and_then(|n| usize::try_from(n).ok())
            .ok_or_else(|| bad("feePayers must hold indices"))?;
          fee_payers.push(index);
        }
        let view = self.synced_view().await?;
        let chain = ChainView {
          node_height: view.heights.daemon,
          status: &view.status,
        };
        let (proposal, amounts, built) = self.propose(&destinations, &fee_payers, &chain).await?;
        Ok(json!({
          "proposal": proposal.encode()?,
          "amountsByDest": amounts.iter().map(u64::to_string).collect::<Vec<_>>(),
          "description": built.description,
        }))
      }
      "/v1/transfer/describe" => {
        let proposal = Proposal::decode(string(o, "proposal")?)?;
        let mode = match o.get("mode").and_then(Value::as_str) {
          None | Some("sign") => Mode::Sign,
          Some("verify") => Mode::Verify,
          Some(_) => return Err(bad("mode must be sign or verify")),
        };
        let view = self.synced_view().await?;
        let chain = ChainView {
          node_height: view.heights.daemon,
          status: &view.status,
        };
        Ok(json!({ "description": self.rebuild(&proposal, mode, &chain)?.description }))
      }
      "/v1/transfer/commit" => {
        let proposal = Proposal::decode(string(o, "proposal")?)?;
        let view = self.synced_view().await?;
        let chain = ChainView {
          node_height: view.heights.daemon,
          status: &view.status,
        };
        Ok(json!({ "commitment": self.sign_commit(&proposal, &chain)? }))
      }
      "/v1/transfer/share" => {
        let proposal = Proposal::decode(string(o, "proposal")?)?;
        let commitments = index_map(o, "commitments")?;
        let view = self.synced_view().await?;
        let chain = ChainView {
          node_height: view.heights.daemon,
          status: &view.status,
        };
        Ok(json!({ "share": self.sign_share(&proposal, &commitments, &chain)? }))
      }
      "/v1/transfer/complete" => {
        let proposal = Proposal::decode(string(o, "proposal")?)?;
        let commitments = index_map(o, "commitments")?;
        let shares = index_map(o, "shares")?;
        let view = self.synced_view().await?;
        let chain = ChainView {
          node_height: view.heights.daemon,
          status: &view.status,
        };
        let done = self.sign_complete(&proposal, &commitments, &shares, &chain).await?;
        Ok(json!({
          "txid": done.txid,
          "tx": done.tx,
          "keyImages": done.key_images,
          "published": done.published,
          "publishError": done.publish_error,
        }))
      }
      "/v1/transfer/publish" => {
        let proposal = Proposal::decode(string(o, "proposal")?)?;
        let view = self.view().await?;
        let chain = ChainView {
          node_height: view.heights.daemon,
          status: &view.status,
        };
        let id = self.rebuild(&proposal, Mode::Verify, &chain)?.description.proposal_id;
        Ok(json!({ "txid": self.republish(&id).await? }))
      }
      "/v1/transfer/abort" => Ok(json!({ "aborted": self.sessions.abort(string(o, "commitment")?) })),
      "/v1/transfer/release" => {
        // By id, or by the proposal itself (its id is computed from this daemon's own rebuild).
        let id = match o.get("proposalId").and_then(Value::as_str) {
          Some(id) => id.to_owned(),
          None => {
            let proposal = Proposal::decode(string(o, "proposal")?)?;
            let view = self.view().await?;
            let chain = ChainView {
              node_height: view.heights.daemon,
              status: &view.status,
            };
            self.rebuild(&proposal, Mode::Verify, &chain)?.description.proposal_id
          }
        };
        Ok(json!({ "released": self.release(&id)? }))
      }
      "/v1/transfer/stored" => {
        let txid = string(o, "txid")?;
        let record = self.state()?.txs.iter().find(|t| t.txid == txid);
        Ok(json!({ "proposal": record.map(|t| t.proposal.clone()) }))
      }
      "/v1/payment/check" => {
        let proposal = Proposal::decode(string(o, "proposal")?)?;
        let txid = string(o, "txid")?.to_owned();
        let view = self.view().await?;
        let chain = ChainView {
          node_height: view.heights.daemon,
          status: &view.status,
        };
        let (matches, description) = self.check_payment(&proposal, &txid, &chain).await?;
        Ok(json!({ "matches": matches, "description": description }))
      }
      _ => Err(Error::BadRequest("unknown path".to_owned())),
    }
  }
}
