// SPDX-License-Identifier: GPL-3.0-or-later
//! `VaultBackend` on the vault daemon of `vault/` (monero-oxide, FROSTLASS threshold signatures): a port
//! of `signer/src/vault/oxide.ts`. One daemon runs next to each signer and holds that signer's key
//! share; this module is its only client. The same backend serves a single signer (1-of-1) and t-of-n:
//! only the key ceremony differs.
//!
//! What travels between signers (ceremony messages, key-image shares, commitments, signature shares) is
//! produced by the daemon as opaque hex and carried by the signer's peer protocol. The daemons never
//! talk to each other.
//!
//! Signers are numbered for the threshold scheme by their position in `vault_participants` (config.rs):
//! the signers with a machine sorted by address, then the offline ones. The numbering is fixed by the
//! ceremony; a different signer set is a different vault.
//!
//! The two error classes of oxide.ts are `Error::VaultDaemon` and `Error::VaultTransport`.

use crate::error::{Error, Result};
use crate::http::{Http, HttpRequest};
use crate::monero::daemon::DaemonRpc;
use crate::monero::rpc::JsonRpc;
use crate::rt::FifoLock;
use crate::util::{
  as_array, as_bool, as_hex, as_int, as_object, as_string, dec_to_u64, field, is_dec, is_lower_hex_of, js_num,
  parse_json, to_i64, to_json, JsNum, Obj, MAX_SAFE_INTEGER,
};
use crate::vault::backend::{
  Balance, BySigner, Destination, Heights, KeyState, Opened, OutgoingTransfer, OutputList, PoolEntry, ProposedTransfer,
  Recipient, SignedTransfer, Source, TransferDescription, TxInfo, TxKeyCheck, VaultBackend, VaultKeys, VaultOutput,
};
use crate::xmr::{decode_address, to_hex, view_pub_from_priv, AddressType, Network};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

pub struct OxideVaultOptions {
  /// URL of this signer's vault daemon (loopback or the private container network).
  pub vault_url: String,
  /// Secret. The token the daemon expects.
  pub api_token: String,
  /// This signer's own monerod, for the reads the signer does itself.
  pub daemon_rpc_url: String,
  pub network: Network,
  pub threshold: i64,
  /// All signer addresses of the set in participant order (`vault_participants`).
  pub signers: Vec<String>,
  /// This signer's address (`self` in TypeScript).
  pub self_address: String,
  /// The configured peers, in configuration order (the order of `ceremony_step`'s messages). The
  /// ceremony needs all other signers here.
  pub peers: Vec<String>,
  /// Signers of the set without a machine (a recovery key on paper). In the run phase they need not be peers.
  pub offline: Vec<String>,
  /// Identifies the ceremony: every signer of the set must use the same value.
  pub ceremony_id: String,
  pub timeout_ms: u64,
  pub http: Arc<dyn Http>,
}

const ZERO_PAYMENT_ID: &str = "0000000000000000";
const LOST: &str =
  "the vault daemon has no key ceremony at the expected stage (it was restarted, or a step was lost). The ceremony \
cannot continue: remove the data directory of the signer AND of the vault daemon on EVERY signer and run setup again";

/// The `nettype` values of monerod that fit a configured network.
fn nettypes(network: Network) -> &'static [&'static str] {
  match network {
    Network::Mainnet => &["mainnet", "fakechain"],
    Network::Testnet => &["testnet"],
    Network::Stagenet => &["stagenet"],
  }
}

fn lower(a: &str) -> String {
  a.to_lowercase()
}

// --- JSON text as JavaScript writes it ------------------------------------------------------------------

/// True for a key JavaScript treats as an array index (`"0"`, `"17"`; at most 2^32 - 2): such keys come
/// first in an object, in ascending order.
fn array_index(key: &str) -> Option<u32> {
  let canonical = key == "0" || (!key.starts_with('0') && !key.is_empty());
  if !canonical || !key.bytes().all(|b| b.is_ascii_digit()) {
    return None;
  }
  key.parse::<u32>().ok().filter(|i| *i < u32::MAX)
}

/// A double as JavaScript prints it (`Number.prototype.toString`); `null` when it is not finite.
fn js_number_text(f: f64) -> String {
  if !f.is_finite() {
    return "null".to_string();
  }
  if f == 0.0 {
    return "0".to_string();
  }
  // Rust prints the shortest digits that read back as the same double, as JavaScript does: "d.ddde-7".
  let text = format!("{:e}", f.abs());
  let (mantissa, exponent) = text.split_once('e').unwrap_or((text.as_str(), "0"));
  let digits: String = mantissa.chars().filter(char::is_ascii_digit).collect();
  let k = to_i64(digits.len());
  // The value is 0.<digits> * 10^n.
  let n = exponent.parse::<i64>().unwrap_or(0).saturating_add(1);
  let sign = if f < 0.0 { "-" } else { "" };
  let zeros = |count: i64| "0".repeat(usize::try_from(count).unwrap_or(0));
  if k <= n && n <= 21 {
    return format!("{sign}{digits}{}", zeros(n.saturating_sub(k)));
  }
  if 0 < n && n <= 21 {
    let (whole, fraction) = digits.split_at(usize::try_from(n).unwrap_or(0).min(digits.len()));
    return format!("{sign}{whole}.{fraction}");
  }
  if -6 < n && n <= 0 {
    return format!("{sign}0.{}{digits}", zeros(n.saturating_neg()));
  }
  let e = n.saturating_sub(1);
  let e_sign = if e < 0 { "-" } else { "+" };
  let (first, rest) = digits.split_at(1.min(digits.len()));
  let point = if rest.is_empty() { "" } else { "." };
  format!("{sign}{first}{point}{rest}e{e_sign}{}", e.unsigned_abs())
}

/// Writes `v` as `toJson(parseJson(text))` of the TypeScript signer writes the same value: object keys
/// that are array indices first and ascending, then the others in their order; numbers as JavaScript
/// prints them.
fn js_json_into(v: &Value, out: &mut String) {
  match v {
    Value::Number(n) => match js_num(n) {
      JsNum::Safe(i) => out.push_str(&i.to_string()),
      JsNum::Big(text) => out.push_str(&text),
      JsNum::Float(f) => out.push_str(&js_number_text(f)),
    },
    Value::Array(list) => {
      out.push('[');
      for (i, item) in list.iter().enumerate() {
        if i > 0 {
          out.push(',');
        }
        js_json_into(item, out);
      }
      out.push(']');
    }
    Value::Object(map) => {
      let mut indexed: Vec<(u32, &String, &Value)> = Vec::new();
      let mut named: Vec<(&String, &Value)> = Vec::new();
      for (key, value) in map {
        match array_index(key) {
          Some(i) => indexed.push((i, key, value)),
          None => named.push((key, value)),
        }
      }
      indexed.sort_by_key(|(i, _, _)| *i);
      out.push('{');
      let entries = indexed.into_iter().map(|(_, key, value)| (key, value)).chain(named);
      for (i, (key, value)) in entries.enumerate() {
        if i > 0 {
          out.push(',');
        }
        out.push_str(&to_json(&Value::String(key.clone())));
        out.push(':');
        js_json_into(value, out);
      }
      out.push('}');
    }
    Value::Null | Value::Bool(_) | Value::String(_) => out.push_str(&to_json(v)),
  }
}

/// An object keyed by participant index, in the key order JavaScript gives it (ascending).
fn index_object(entries: BTreeMap<i64, String>) -> Value {
  let mut out = Obj::new();
  for (index, value) in entries {
    out.insert(index.to_string(), Value::String(value));
  }
  Value::Object(out)
}

pub struct OxideVault {
  options: OxideVaultOptions,
  daemon: DaemonRpc,
  mutex: FifoLock,
  /// Participant index by lower-case signer address.
  index: HashMap<String, i64>,
}

impl OxideVault {
  pub fn new(options: OxideVaultOptions) -> Result<OxideVault> {
    let daemon = DaemonRpc::new(JsonRpc::new(
      "monerod",
      &options.daemon_rpc_url,
      options.timeout_ms,
      options.http.clone(),
    ));
    let mut index = HashMap::new();
    for (i, address) in options.signers.iter().enumerate() {
      index.insert(lower(address), to_i64(i).saturating_add(1));
    }
    if index.len() != options.signers.len() || !index.contains_key(&lower(&options.self_address)) {
      return Err(Error::fail_closed("oxide vault: the signer set is inconsistent"));
    }
    // Every other signer of the set is a peer, or is declared to have no machine.
    let peers: Vec<String> = options.peers.iter().map(|p| lower(p)).collect();
    let offline: Vec<String> = options.offline.iter().map(|p| lower(p)).collect();
    let me = lower(&options.self_address);
    let reachable = |s: &str| s == me || peers.iter().any(|p| p == s) || offline.iter().any(|p| p == s);
    let repeated_peer = peers
      .iter()
      .enumerate()
      .any(|(i, p)| peers.iter().take(i).any(|q| q == p));
    if peers.iter().any(|p| !index.contains_key(p))
      || offline.iter().any(|p| !index.contains_key(p))
      || repeated_peer
      || options.signers.iter().any(|s| !reachable(&lower(s)))
    {
      return Err(Error::fail_closed("oxide vault: peers and signer set differ"));
    }
    if options.threshold < 1 || options.threshold > to_i64(options.signers.len()) {
      return Err(Error::fail_closed("oxide vault: threshold out of range"));
    }
    Ok(OxideVault {
      options,
      daemon,
      mutex: FifoLock::new(),
      index,
    })
  }

  // --- transport ------------------------------------------------------------------------------------

  fn call(&self, path: &str, body: &Value) -> Result<Obj> {
    let transport = |why: String| Error::VaultTransport {
      path: path.to_string(),
      why,
    };
    let request = HttpRequest::post_json(
      &format!("{}{path}", self.options.vault_url),
      to_json(body),
      self.options.timeout_ms,
    )
    .header("authorization", &format!("Bearer {}", self.options.api_token));
    let response = self.options.http.send(&request).map_err(transport)?;
    let status = response.status;
    let parsed = match parse_json(&response.body) {
      Ok(Value::Object(map)) => map,
      _ => return Err(transport(format!("HTTP {status}: response is not a JSON object"))),
    };
    if status != 200 || parsed.contains_key("error") {
      // An `error` that is not an object has no fields (as `null`, a string or a number in JavaScript).
      let err = parsed.get("error");
      let text = |key: &str| err.and_then(|e| e.get(key)).and_then(Value::as_str).map(str::to_string);
      return Err(Error::VaultDaemon {
        path: path.to_string(),
        status,
        code: text("code").unwrap_or_else(|| "unknown".to_string()),
        daemon_message: text("message").unwrap_or_else(|| format!("HTTP {status}")),
      });
    }
    Ok(parsed)
  }

  fn participant(&self, address: &str) -> Result<i64> {
    self
      .index
      .get(&lower(address))
      .copied()
      .ok_or_else(|| Error::fail_closed(format!("oxide vault: {address} is not a signer of this vault")))
  }
  fn me(&self) -> Result<i64> {
    self.participant(&self.options.self_address)
  }
  fn total(&self) -> i64 {
    to_i64(self.options.signers.len())
  }
  /// `{address: hex}` as the daemon wants it: `{"<participant index>": hex}`.
  fn by_index(&self, values: &BySigner) -> Result<Value> {
    let mut out = BTreeMap::new();
    for (address, value) in values {
      out.insert(self.participant(address)?, value.clone());
    }
    Ok(index_object(out))
  }

  // --- lifecycle and ceremony -----------------------------------------------------------------------

  /// The stages of `ceremony_step` (the body of the `try` in oxide.ts).
  fn ceremony_stage(&self, stage: i64, peer_messages: &[String], peer_index: &[i64]) -> Result<String> {
    let missing = || Error::fail_closed("key ceremony: a peer message is missing");
    if self.total() == 1 {
      if stage != 0 {
        return Err(Error::fail_closed("key ceremony: a single-signer vault has one stage"));
      }
      self.call("/v1/keygen/single", &json!({}))?;
      return Ok("single".to_string());
    }
    if stage == 0 {
      // `paper`: this signer is one without a machine. Its vault daemon then marks the share as a recovery
      // key, the only kind it ever shows as a phrase (vault/README.md, "Recovery key on paper").
      let me = lower(&self.options.self_address);
      let paper = self.options.offline.iter().any(|a| lower(a) == me);
      let mut body = json!({ "threshold": self.options.threshold, "total": self.total(), "index": self.me()?, "ceremonyId": self.options.ceremony_id });
      if let (true, Some(map)) = (paper, body.as_object_mut()) {
        map.insert("paper".to_string(), Value::Bool(true));
      }
      let r = self.call("/v1/keygen/start", &body)?;
      return as_hex(field(&r, "message"), "message", None);
    }
    if stage == 1 {
      if peer_messages.len() != peer_index.len() {
        return Err(missing());
      }
      let commitments: BTreeMap<i64, String> = peer_index.iter().copied().zip(peer_messages.iter().cloned()).collect();
      let r = self.call(
        "/v1/keygen/shares",
        &json!({ "commitments": index_object(commitments) }),
      )?;
      let shares = field(&r, "shares");
      as_object(shares, "shares")?;
      let mut text = String::new();
      js_json_into(shares, &mut text);
      return Ok(text);
    }
    if stage == 2 {
      if peer_messages.len() != peer_index.len() {
        return Err(missing());
      }
      let me = self.me()?.to_string();
      let mut shares = BTreeMap::new();
      for (i, (message, index)) in peer_messages.iter().zip(peer_index).enumerate() {
        let mine = match parse_json(message) {
          Ok(Value::Object(map)) => map.get(&me).and_then(Value::as_str).map(str::to_string),
          _ => None,
        };
        let peer = self.options.peers.get(i).map(String::as_str).unwrap_or("undefined");
        let mine = mine.ok_or_else(|| {
          Error::fail_closed(format!(
            "key ceremony: peer {peer} sent no secret share for this signer"
          ))
        })?;
        shares.insert(*index, mine);
      }
      let r = self.call("/v1/keygen/finish", &json!({ "shares": index_object(shares) }))?;
      return as_hex(field(&r, "digest"), "digest", Some(32));
    }
    if stage == 3 {
      if peer_messages.len() != peer_index.len() {
        return Err(missing());
      }
      self.call("/v1/keygen/confirm", &json!({ "digests": peer_messages }))?;
      return Ok("confirmed".to_string());
    }
    Err(Error::fail_closed("key ceremony: no such stage"))
  }

  // --- books ----------------------------------------------------------------------------------------

  fn heights(v: &Value) -> Result<Heights> {
    let h = as_object(v, "heights")?;
    Ok(Heights {
      wallet: as_int(field(h, "wallet"), "heights.wallet")?,
      daemon: as_int(field(h, "daemon"), "heights.daemon")?,
      synced: as_bool(field(h, "synced"), "heights.synced")?,
    })
  }

  fn books(&self) -> Result<(OutputList, Balance)> {
    let r = self.call("/v1/outputs", &json!({}))?;
    let mut outputs = Vec::new();
    for v in as_array(field(&r, "outputs"), "outputs")? {
      let o = as_object(v, "output")?;
      // `Number(decToBig(..))` of TypeScript must give a safe integer.
      let global_index = field(o, "globalIndex")
        .as_str()
        .filter(|s| is_dec(s))
        .ok_or_else(|| Error::fail_closed("globalIndex: expected a decimal string"))?
        .parse::<i64>()
        .ok()
        .filter(|g| *g <= MAX_SAFE_INTEGER)
        .ok_or_else(|| Error::fail_closed("global output index out of range"))?;
      let key_image = as_string(field(o, "keyImage"), "keyImage")?;
      outputs.push(VaultOutput {
        pubkey: as_hex(field(o, "pubkey"), "pubkey", Some(32))?,
        amount: dec_to_u64(field(o, "amount"), "amount")?,
        txid: as_hex(field(o, "txid"), "txid", Some(32))?,
        major: as_int(field(o, "major"), "major")?,
        minor: as_int(field(o, "minor"), "minor")?,
        block_height: as_int(field(o, "blockHeight"), "blockHeight")?,
        global_index,
        key_image: if key_image.is_empty() {
          String::new()
        } else {
          as_hex(field(o, "keyImage"), "keyImage", Some(32))?
        },
        spent: as_bool(field(o, "spent"), "spent")?,
        unlocked: as_bool(field(o, "unlocked"), "unlocked")?,
        // A repeated one-time key (burning bug) is never spent by the daemon.
        frozen: as_bool(field(o, "duplicate"), "duplicate")?,
        unlock_time: Some(dec_to_u64(field(o, "unlockTime"), "unlockTime")?),
        transfer_type: Some(
          if as_bool(field(o, "coinbase"), "coinbase")? {
            "block"
          } else {
            "in"
          }
          .to_string(),
        ),
        // Only outputs in blocks are listed; a conflicting spend of their inputs cannot be pending.
        double_spend_seen: Some(false),
      });
    }
    // A stable sort, as `Array.prototype.sort`.
    outputs.sort_by(|a, b| {
      a.block_height
        .cmp(&b.block_height)
        .then(a.global_index.cmp(&b.global_index))
    });
    let list = OutputList {
      heights: Self::heights(field(&r, "heights"))?,
      outputs,
    };
    let balance = Balance {
      balance: dec_to_u64(field(&r, "balance"), "balance")?,
      unlocked: dec_to_u64(field(&r, "unlocked"), "unlocked")?,
      import_needed: as_bool(field(&r, "importNeeded"), "importNeeded")?,
    };
    Ok((list, balance))
  }

  // --- payouts --------------------------------------------------------------------------------------

  /// The description of a proposal and, per input, its key image (empty for an input whose key image
  /// this signer does not know, which is possible when checking a past payout).
  fn description(v: &Value) -> Result<(TransferDescription, Vec<String>)> {
    let d = as_object(v, "description")?;
    let mut source_objects = Vec::new();
    for s in as_array(field(d, "sources"), "sources")? {
      source_objects.push(as_object(s, "source")?);
    }
    let amount_in = dec_to_u64(field(d, "amountIn"), "amountIn")?;
    let amount_out = dec_to_u64(field(d, "amountOut"), "amountOut")?;
    let change_address = as_string(field(d, "changeAddress"), "changeAddress")?.to_string();
    let change_amount = dec_to_u64(field(d, "changeAmount"), "changeAmount")?;
    let extra = as_hex(field(d, "extra"), "extra", None)?;
    let fee = dec_to_u64(field(d, "fee"), "fee")?;
    let mut recipients = Vec::new();
    for r in as_array(field(d, "recipients"), "recipients")? {
      let o = as_object(r, "recipient")?;
      recipients.push(Recipient {
        address: as_string(field(o, "address"), "recipient.address")?.to_string(),
        amount: dec_to_u64(field(o, "amount"), "recipient.amount")?,
      });
    }
    let ring_size = as_int(field(d, "ringSize"), "ringSize")?;
    let mut sources = Vec::new();
    for s in &source_objects {
      sources.push(Source {
        pubkey: as_hex(field(s, "pubkey"), "source.pubkey", Some(32))?,
        amount: dec_to_u64(field(s, "amount"), "source.amount")?,
        global_index: 0,
      });
    }
    let unlock_time = dec_to_u64(field(d, "unlockTime"), "unlockTime")?;
    let mut key_images = Vec::new();
    for s in &source_objects {
      key_images.push(as_string(field(s, "keyImage"), "source.keyImage")?.to_string());
    }
    let description = TransferDescription {
      amount_in,
      amount_out,
      change_address,
      change_amount,
      // The daemon builds the transaction itself: it has no outputs other than the listed payments and the change.
      dummy_outputs: 0,
      extra,
      fee,
      // A payment id exists only inside an integrated address, which is listed as the recipient itself.
      payment_id: ZERO_PAYMENT_ID.to_string(),
      recipients,
      ring_size,
      sources,
      unlock_time,
    };
    Ok((description, key_images))
  }
}

impl VaultBackend for OxideVault {
  /// FROST: every signer of an attempt commits to its nonces before any signature share is made.
  fn commit_round(&self) -> bool {
    true
  }

  fn lock(&self) -> &FifoLock {
    &self.mutex
  }

  fn open(&self, create: bool) -> Result<Opened> {
    let info = self.daemon.get_info()?;
    if !nettypes(self.options.network).contains(&info.nettype.as_str()) {
      return Err(Error::fail_closed(format!(
        "the node is on network \"{}\", configured is {}",
        info.nettype,
        self.options.network.as_str()
      )));
    }
    let status = self.call("/v1/status", &json!({}))?;
    if as_string(field(&status, "network"), "network")? != self.options.network.as_str() {
      return Err(Error::fail_closed("the vault daemon is configured for another network"));
    }
    if as_string(field(&status, "state"), "state")? == "ready" {
      return Ok(Opened::Opened);
    }
    if !create {
      return Err(Error::fail_closed(
        "the vault daemon has no key, but this signer has finished a key ceremony: the daemon lost its data directory",
      ));
    }
    Ok(Opened::Created)
  }

  fn key_state(&self) -> Result<KeyState> {
    let status = self.call("/v1/status", &json!({}))?;
    let state = as_string(field(&status, "state"), "state")?;
    if state != "ready" {
      return Ok(KeyState {
        started: state != "empty",
        ready: false,
        threshold: self.options.threshold,
        total: self.total(),
      });
    }
    Ok(KeyState {
      started: true,
      ready: true,
      threshold: as_int(field(&status, "threshold"), "threshold")?,
      total: as_int(field(&status, "total"), "total")?,
    })
  }

  /// One signer: stage 0 generates the key in the daemon and is the whole ceremony.
  /// More signers (PedPoP): stage 0 commitments; stage 1 one encrypted secret share per peer (a JSON map
  /// by participant index, each entry readable only by its recipient); stage 2 the digest of the finished
  /// key; stage 3 confirmation, which writes the key share once every peer reported the same digest.
  fn ceremony_step(&self, stage: i64, peer_messages: &[String]) -> Result<String> {
    if to_i64(self.options.peers.len()) != self.total().saturating_sub(1) {
      return Err(Error::fail_closed(
        "key ceremony: every other signer of the set must be a configured peer",
      ));
    }
    let mut peer_index = Vec::new();
    for p in &self.options.peers {
      peer_index.push(self.participant(p)?);
    }
    match self.ceremony_stage(stage, peer_messages, &peer_index) {
      Err(Error::VaultDaemon { code, .. }) if code == "ceremony-state" => Err(Error::fail_closed(LOST)),
      Err(Error::VaultDaemon { code, daemon_message, .. }) if code == "ceremony" || code == "ceremony-digest" => Err(Error::fail_closed(format!(
        "key ceremony failed: {daemon_message}. Remove the data directories of signer and vault daemon on EVERY signer and run setup again"
      ))),
      other => other,
    }
  }

  fn get_keys(&self) -> Result<VaultKeys> {
    let r = self.call("/v1/keys", &json!({}))?;
    let address = as_string(field(&r, "address"), "address")?.to_string();
    let spend_pub = as_hex(field(&r, "spendPub"), "spendPub", Some(32))?;
    let view_priv = as_hex(field(&r, "viewPriv"), "viewPriv", Some(32))?;
    if as_int(field(&r, "threshold"), "threshold")? != self.options.threshold
      || as_int(field(&r, "total"), "total")? != self.total()
      || as_int(field(&r, "index"), "index")? != self.me()?
    {
      return Err(Error::fail_closed(
        "the vault daemon holds a key share for another signer set, threshold or position",
      ));
    }
    // The address the daemon reports must be the address everybody else derives from the two public values.
    let decoded = decode_address(&address)?;
    if decoded.network != self.options.network || decoded.kind != AddressType::Standard {
      return Err(Error::fail_closed("vault address has an unexpected network or type"));
    }
    if to_hex(&decoded.spend_pub) != spend_pub || view_pub_from_priv(&view_priv)? != decoded.view_pub {
      return Err(Error::fail_closed(
        "the vault address does not belong to the vault keys",
      ));
    }
    Ok(VaultKeys {
      address,
      spend_pub,
      view_priv,
    })
  }

  /// The daemon writes every change before it answers.
  fn persist(&self) -> Result<()> {
    Ok(())
  }

  fn get_address(&self) -> Result<String> {
    Ok(self.get_keys()?.address)
  }

  fn get_height(&self) -> Result<Heights> {
    Self::heights(field(&self.call("/v1/height", &json!({}))?, "heights"))
  }

  /// Every output carries its details; `detail_from` is not needed.
  fn list_incoming_outputs(&self, _detail_from: Option<i64>) -> Result<OutputList> {
    Ok(self.books()?.0)
  }

  fn get_balance(&self) -> Result<Balance> {
    Ok(self.books()?.1)
  }

  fn export_sync_data(&self) -> Result<String> {
    as_hex(
      field(&self.call("/v1/keyimages/export", &json!({}))?, "info"),
      "info",
      None,
    )
  }

  /// Hands each signer's key-image shares to the daemon, which verifies every share against that signer's
  /// public verification share. Shares the daemon refuses (a failed proof, a wrong sender) are left out:
  /// one faulty signer must not keep the others from learning the key images. The call fails only when
  /// fewer than threshold-1 signers' shares were accepted, with the daemon's first refusal.
  fn import_sync_data(&self, blobs: &BySigner) -> Result<i64> {
    let mut completed: i64 = 0;
    let mut accepted: i64 = 0;
    let mut refusal: Option<Error> = None;
    for (address, info) in blobs {
      let from = self.participant(address)?;
      let answer = self
        .call("/v1/keyimages/import", &json!({ "from": from, "info": info }))
        .and_then(|r| as_int(field(&r, "completed"), "completed"));
      match answer {
        Ok(n) => {
          completed = completed
            .checked_add(n)
            .ok_or_else(|| Error::fail_closed("completed: count out of range"))?;
          accepted = accepted.saturating_add(1);
        }
        Err(e) => {
          if !matches!(e, Error::VaultDaemon { status: 422, .. }) {
            return Err(e);
          }
          refusal.get_or_insert(e);
        }
      }
    }
    match refusal {
      Some(e) if accepted < self.options.threshold.saturating_sub(1) => Err(e),
      _ => Ok(completed),
    }
  }

  fn propose_transfer(&self, destinations: &[Destination], fee_payers: &[i64]) -> Result<ProposedTransfer> {
    let list: Vec<Value> = destinations
      .iter()
      .map(|d| json!({ "address": d.address, "amount": d.amount.to_string() }))
      .collect();
    let r = self.call(
      "/v1/transfer/propose",
      &json!({ "destinations": list, "feePayers": fee_payers }),
    )?;
    let (d, key_images) = Self::description(field(&r, "description"))?;
    let mut amounts_by_dest = Vec::new();
    for a in as_array(field(&r, "amountsByDest"), "amountsByDest")? {
      amounts_by_dest.push(dec_to_u64(a, "amountsByDest[]")?);
    }
    if amounts_by_dest.len() != destinations.len()
      || key_images.is_empty()
      || key_images.iter().any(|k| !is_lower_hex_of(k, 32))
    {
      return Err(Error::fail_closed(
        "the vault daemon answered a proposal of an unexpected shape",
      ));
    }
    Ok(ProposedTransfer {
      tx_set: as_hex(field(&r, "proposal"), "proposal", None)?,
      fee: d.fee,
      amounts_by_dest,
      key_images,
    })
  }

  fn describe_transfer(&self, tx_set: &str) -> Result<Vec<TransferDescription>> {
    let r = self.call("/v1/transfer/describe", &json!({ "proposal": tx_set }))?;
    Ok(vec![Self::description(field(&r, "description"))?.0])
  }

  fn sign_commit(&self, tx_set: &str) -> Result<String> {
    as_hex(
      field(
        &self.call("/v1/transfer/commit", &json!({ "proposal": tx_set }))?,
        "commitment",
      ),
      "commitment",
      None,
    )
  }

  fn sign_abort(&self, commitment: &str) -> Result<()> {
    if !commitment.is_empty() {
      self.call("/v1/transfer/abort", &json!({ "commitment": commitment }))?;
    }
    Ok(())
  }

  fn release_transfer(&self, tx_set: &str) -> Result<bool> {
    Ok(
      self
        .call("/v1/transfer/release", &json!({ "proposal": tx_set }))?
        .get("released")
        == Some(&Value::Bool(true)),
    )
  }

  fn sign_transfer(&self, tx_set: &str, commitments: &BySigner) -> Result<SignedTransfer> {
    let r = self.call(
      "/v1/transfer/share",
      &json!({ "proposal": tx_set, "commitments": self.by_index(commitments)? }),
    )?;
    Ok(SignedTransfer {
      tx_set: tx_set.to_string(),
      share: Some(as_hex(field(&r, "share"), "share", None)?),
      txids: Vec::new(),
    })
  }

  fn submit_transfer(&self, tx_set: &str, commitments: &BySigner, shares: &BySigner) -> Result<Vec<String>> {
    if commitments.is_empty() {
      let r = self.call("/v1/transfer/publish", &json!({ "proposal": tx_set }))?;
      return Ok(vec![as_hex(field(&r, "txid"), "txid", Some(32))?]);
    }
    let commitments = self.by_index(commitments)?;
    let shares = self.by_index(shares)?;
    let r = self.call(
      "/v1/transfer/complete",
      &json!({ "proposal": tx_set, "commitments": commitments, "shares": shares }),
    )?;
    let txid = as_hex(field(&r, "txid"), "txid", Some(32))?;
    if r.get("published") != Some(&Value::Bool(true)) {
      let reason = r
        .get("publishError")
        .and_then(Value::as_str)
        .unwrap_or("unknown reason")
        .to_string();
      return Err(Error::NotBroadcast { txid, reason });
    }
    Ok(vec![txid])
  }

  fn ensure_subaddresses(&self, up_to: i64) -> Result<i64> {
    if !(0..=0xffff_ffff).contains(&up_to) {
      return Err(Error::fail_closed("subaddress index out of range"));
    }
    as_int(
      field(&self.call("/v1/subaddresses", &json!({ "upTo": up_to }))?, "highest"),
      "highest",
    )
  }

  /// Scans the block of the transaction again (for a deposit to a subaddress that was registered late).
  fn rescan_tx(&self, txid: &str) -> Result<()> {
    let txs = self.daemon.get_transactions(&[txid.to_string()])?;
    if let Some(height) = txs.iter().find(|t| t.txid == txid).and_then(|t| t.block_height) {
      self.call("/v1/rescan", &json!({ "from": height, "to": height }))?;
    }
    Ok(())
  }

  /// The daemon reads blocks only: a deposit is first seen with one confirmation.
  fn list_pool_incoming(&self) -> Result<Vec<PoolEntry>> {
    Ok(Vec::new())
  }

  fn list_outgoing(&self, above_height: i64) -> Result<Vec<OutgoingTransfer>> {
    let r = self.call("/v1/outgoing", &json!({ "aboveHeight": above_height }))?;
    let mut out = Vec::new();
    for v in as_array(field(&r, "transfers"), "transfers")? {
      let t = as_object(v, "transfer")?;
      out.push(OutgoingTransfer {
        txid: as_hex(field(t, "txid"), "txid", Some(32))?,
        height: Some(as_int(field(t, "height"), "height")?),
        amount: dec_to_u64(field(t, "amount"), "amount")?,
        fee: dec_to_u64(field(t, "fee"), "fee")?,
      });
    }
    Ok(out)
  }

  fn get_txs(&self, txids: &[String]) -> Result<Vec<TxInfo>> {
    if txids.is_empty() {
      return Ok(Vec::new());
    }
    let txs = self.daemon.get_transactions(txids)?;
    let info = self.daemon.get_info()?;
    let mut out = Vec::new();
    for t in txs {
      let block_hash = match t.block_height {
        None => None,
        Some(height) => Some(self.daemon.get_block_hash(height)?),
      };
      let confirmations = t
        .block_height
        .map_or(0, |height| info.height.saturating_sub(height).max(0));
      out.push(TxInfo {
        txid: t.txid,
        in_pool: t.in_pool,
        block_height: t.block_height,
        block_hash,
        confirmations,
        key_images: t.key_images,
        extra: t.extra,
        fee: t.fee,
        unlock_time: t.unlock_time,
        double_spend_seen: t.double_spend_seen,
      });
    }
    Ok(out)
  }

  fn block_hash(&self, height: i64) -> Result<String> {
    self.daemon.get_block_hash(height)
  }

  fn key_images_spent(&self, key_images: &[String]) -> Result<Vec<i64>> {
    self.daemon.is_key_image_spent(key_images)
  }

  /// The proof is the proposal: any signer can rebuild its transaction and compare it with the one on chain.
  fn get_tx_key(&self, txid: &str, tx_set: Option<&str>) -> Result<String> {
    if let Some(set) = tx_set.filter(|s| !s.is_empty()) {
      return Ok(set.to_string());
    }
    let r = self.call("/v1/transfer/stored", &json!({ "txid": txid }))?;
    r.get("proposal")
      .and_then(Value::as_str)
      .map(str::to_string)
      .ok_or_else(|| Error::fail_closed("no proposal is on record for this transaction"))
  }

  fn check_tx_key(&self, txid: &str, tx_key: &str, address: &str) -> Result<TxKeyCheck> {
    let tx = self
      .get_txs(&[txid.to_string()])?
      .into_iter()
      .find(|t| t.txid == txid)
      .ok_or_else(|| Error::fail_closed("the node does not know the transaction"))?;
    let r = self.call("/v1/payment/check", &json!({ "proposal": tx_key, "txid": txid }))?;
    let mut received: u64 = 0;
    if r.get("matches") == Some(&Value::Bool(true)) {
      let want = decode_address(address)?;
      for rec in Self::description(field(&r, "description"))?.0.recipients {
        // Same network, type, keys and payment id.
        if decode_address(&rec.address)? == want {
          received = received
            .checked_add(rec.amount)
            .ok_or_else(|| Error::fail_closed("amount sum out of the unsigned 64-bit range"))?;
        }
      }
    }
    Ok(TxKeyCheck {
      received,
      in_pool: tx.in_pool,
      confirmations: tx.confirmations,
    })
  }
}
