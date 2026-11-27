// SPDX-License-Identifier: GPL-3.0-or-later
//! Recovery with the offline key (README.md, "Offline recovery key"; RUNBOOK.md, section 9). A port of
//! `signer/src/cli/recover.ts`.
//!
//! ```text
//!   recover address                      the bridge (EVM) address of the recovery key; the phrase is read from stdin
//!   recover sign <kind> <json>           an admin message signed with the recovery key (phrase on stdin)
//!   recover propose <kind> <json>        signs an admin message with this signer's key, with the recovery key
//!                                        (--phrase-stdin) and/or signatures given with --sig, and submits the proposal
//!   recover sweep --to <address> --daemon <index>@<url> --daemon <index>@<url>
//!                                        moves the whole vault to another vault with `threshold` vault daemons
//! ```
//!
//! The phrase is the 24-word BIP-39 phrase of the vault daemon's `recovery-export` (vault/README.md). Here
//! it is only ever read from stdin, never taken from an argument or the environment, never printed and
//! never logged. Its bridge key is the standard one of that phrase: BIP-39 seed with an empty passphrase,
//! BIP-32, path m/44'/60'/0'/0/0, as any Ethereum wallet derives it.

use crate::audit::admin_watcher::{admin_message, APPROVED_ID};
use crate::cli::admin::{
  bridge_of_with, exit_code, is_js_space, iso, js_bigint, js_number, js_string, js_trim, not_uint, store_path,
  stringify, u64_of, CliDeps,
};
use crate::config::{load_config, Env};
use crate::error::{Error, Result};
use crate::eth::{self, get_address, is_address};
use crate::evm::client::EvmClientOptions;
use crate::evm::eip712::{sign_message, signers_hash};
use crate::evm::{sort_signatures, AbiValue, Admin, BridgeDomain, BridgeMessage, ChainState, Evm, SignerSignature};
use crate::http::{Http, HttpRequest};
use crate::log::iso_time;
use crate::rt::{self, Clock};
use crate::store::{LedgerKind, Store};
use crate::u256::U256;
use crate::util::{
  as_array, as_bool, as_hex, as_int, as_object, as_string, dec_to_big, field, js_num, parse_json, sha256_hex, to_i64,
  to_json, JsNum, Obj, MAX_SAFE_INTEGER,
};
use crate::xmr::{validate_address, AddressType, Network, ValidationResult};
use bip39::{Language, Mnemonic};
use hmac::{Hmac, Mac};
use indexmap::IndexMap;
use k256::ecdsa::SigningKey;
use k256::elliptic_curve::PrimeField;
use k256::{FieldBytes, Scalar};
use serde_json::{json, Map, Value};
use sha2::Sha512;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::ops::Add;
use std::sync::Arc;
use zeroize::{Zeroize, Zeroizing};

// =====================================================================================================
// The recovery key on the bridge
// =====================================================================================================

/// The bridge account of a recovery phrase.
#[derive(Clone)]
pub struct RecoveryAccount {
  /// EIP-55 checksum form.
  pub address: String,
  /// Secret. `0x` and 64 lower-case hex digits; wiped when dropped.
  pub key: Zeroizing<String>,
}

impl std::fmt::Debug for RecoveryAccount {
  /// Never shows the key.
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    write!(f, "RecoveryAccount {{ address: {}, key: <secret> }}", self.address)
  }
}

/// First index of a hardened child (BIP-32).
const HARDENED: u32 = 0x8000_0000;

/// HMAC-SHA512 as two halves of 32 bytes.
fn hmac_halves(key: &[u8], parts: &[&[u8]]) -> Result<(Zeroizing<[u8; 32]>, [u8; 32])> {
  let mut mac = Hmac::<Sha512>::new_from_slice(key)
    .map_err(|_| Error::other("no key could be derived from the recovery phrase"))?;
  for part in parts {
    mac.update(part);
  }
  let mut out = mac.finalize().into_bytes();
  let (left, right) = out.split_at(32);
  let halves = match (<[u8; 32]>::try_from(left), <[u8; 32]>::try_from(right)) {
    (Ok(left), Ok(right)) => Ok((Zeroizing::new(left), right)),
    _ => Err(Error::other("no key could be derived from the recovery phrase")),
  };
  out.as_mut_slice().zeroize();
  halves
}

/// A private key of the curve: 1 .. n-1.
fn scalar_of(bytes: &[u8; 32]) -> Option<Scalar> {
  let scalar: Option<Scalar> = Scalar::from_repr(FieldBytes::from(*bytes)).into();
  scalar.filter(|s| !bool::from(s.is_zero()))
}

/// The compressed public key of a private key (33 bytes).
fn compressed_public_key(key: &[u8; 32]) -> Result<Vec<u8>> {
  let signing =
    SigningKey::from_slice(key).map_err(|_| Error::other("no key could be derived from the recovery phrase"))?;
  Ok(signing.verifying_key().to_encoded_point(true).as_bytes().to_vec())
}

/// One BIP-32 step: the child `index` of a private key and its chain code.
fn derive_child(
  key: &Zeroizing<[u8; 32]>,
  chain_code: &[u8; 32],
  index: u32,
) -> Result<(Zeroizing<[u8; 32]>, [u8; 32])> {
  let mut index = index;
  loop {
    let number = index.to_be_bytes();
    let (tweak, child_chain) = if index >= HARDENED {
      hmac_halves(chain_code, &[[0u8].as_slice(), key.as_slice(), number.as_slice()])?
    } else {
      let public_key = compressed_public_key(key)?;
      hmac_halves(chain_code, &[public_key.as_slice(), number.as_slice()])?
    };
    let mut tweak_scalar = scalar_of(&tweak).ok_or_else(|| Error::other("Tweak bigger than curve order"))?;
    let mut parent = scalar_of(key).ok_or_else(|| Error::other("no key could be derived from the recovery phrase"))?;
    let mut sum = parent.add(tweak_scalar);
    tweak_scalar.zeroize();
    parent.zeroize();
    if !bool::from(sum.is_zero()) {
      let child = Zeroizing::new(<[u8; 32]>::from(sum.to_bytes()));
      sum.zeroize();
      return Ok((child, child_chain));
    }
    // The sum is zero for about one key in 2^256: the next index is used (as the TypeScript library does).
    index = index
      .checked_add(1)
      .ok_or_else(|| Error::other("no key could be derived from the recovery phrase"))?;
  }
}

/// The private key at m/44'/60'/0'/0/0 of a BIP-39 seed.
fn ethereum_key_of_seed(seed: &[u8; 64]) -> Result<Zeroizing<[u8; 32]>> {
  let (mut key, mut chain_code) = hmac_halves(b"Bitcoin seed", &[seed.as_slice()])?;
  if scalar_of(&key).is_none() {
    return Err(Error::other("no key could be derived from the recovery phrase"));
  }
  for index in [44 | HARDENED, 60 | HARDENED, HARDENED, 0, 0] {
    let (child, child_chain) = derive_child(&key, &chain_code, index)?;
    key = child;
    chain_code.zeroize();
    chain_code = child_chain;
  }
  chain_code.zeroize();
  Ok(key)
}

/// The words of a phrase as typed: lower case, single spaces. Nothing else is changed.
fn normalise(phrase: &str) -> Zeroizing<String> {
  let lowered = Zeroizing::new(js_trim(phrase).to_lowercase());
  Zeroizing::new(
    lowered
      .split(is_js_space)
      .filter(|word| !word.is_empty())
      .collect::<Vec<&str>>()
      .join(" "),
  )
}

/// The bridge key of the recovery phrase. Refuses anything that is not 24 words of the BIP-39 English
/// list with a correct checksum. Errors never contain the phrase.
pub fn recovery_account(phrase: &str) -> Result<RecoveryAccount> {
  let words = normalise(phrase);
  if words.is_empty() || words.split(' ').count() != 24 {
    return Err(Error::other("the recovery phrase has 24 words"));
  }
  let mnemonic = Mnemonic::parse_in_normalized(Language::English, &words)
    .map(Zeroizing::new)
    .map_err(|_| {
      Error::other("the recovery phrase is not valid: a word is not in the list or the checksum does not match")
    })?;
  let seed = Zeroizing::new(mnemonic.to_seed_normalized(""));
  let key = ethereum_key_of_seed(&seed)?;
  let hex = Zeroizing::new(eth::hex0x(key.as_slice()));
  Ok(RecoveryAccount {
    address: eth::address_of_key(&hex)?,
    key: hex,
  })
}

// =====================================================================================================
// Admin messages
// =====================================================================================================

pub const RECOVER_KINDS: [&str; 5] = [
  "set-vault-keys",
  "rotate-signers",
  "recovery-rotation",
  "unpause",
  "cancel-recovery",
];

/// The bridge function that proposes an admin message, with its arguments before the deadline and the
/// signatures.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecoveryCall {
  pub function: String,
  pub args: Vec<AbiValue>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecoveryMessage {
  pub message: BridgeMessage,
  pub call: RecoveryCall,
}

fn hex32(v: &Value, what: &str) -> Result<String> {
  match v.as_str() {
    Some(text)
      if text
        .strip_prefix("0x")
        .is_some_and(|bare| bare.len() == 64 && bare.bytes().all(|b| b.is_ascii_hexdigit())) =>
    {
      Ok(text.to_lowercase())
    }
    _ => Err(Error::other(format!("{what} must be 0x and 64 hex characters"))),
  }
}

/// The admin message of `kind` for the bridge as it is now, and the call that proposes it.
pub fn recovery_message(kind: &str, input: &Obj, state: &ChainState, deadline: u64) -> Result<RecoveryMessage> {
  let admin = Admin {
    nonce: state.admin_nonce,
    deadline,
    epoch: state.epoch,
  };
  let call = |function: &str, args: Vec<AbiValue>| RecoveryCall {
    function: function.to_string(),
    args,
  };
  if kind == "set-vault-keys" {
    let spend_pub = hex32(field(input, "spendPub"), "spendPub")?;
    let view_priv = hex32(field(input, "viewPriv"), "viewPriv")?;
    return Ok(RecoveryMessage {
      call: call(
        "proposeSetVaultKeys",
        vec![
          AbiValue::Bytes32(spend_pub.clone()),
          AbiValue::Bytes32(view_priv.clone()),
        ],
      ),
      message: BridgeMessage::SetVaultKeys {
        spend_pub,
        view_priv,
        admin,
      },
    });
  }
  if kind == "rotate-signers" || kind == "recovery-rotation" {
    let bad_list = || Error::other("signers must be a list of EVM addresses");
    let list: &[Value] = field(input, "signers").as_array().map_or(&[], Vec::as_slice);
    if list.is_empty() {
      return Err(bad_list());
    }
    let mut signers: Vec<String> = Vec::new();
    for a in list {
      match a.as_str() {
        Some(text) if is_address(text) => signers.push(get_address(text)?),
        _ => return Err(bad_list()),
      }
    }
    if signers.iter().collect::<HashSet<&String>>().len() != signers.len() {
      return Err(Error::other("signers contains an address twice"));
    }
    let bad_threshold = || Error::other("threshold must be between 1 and the number of signers");
    let threshold = match field(input, "threshold") {
      Value::Number(n) => match js_num(n) {
        JsNum::Safe(i) if i >= 1 && i <= to_i64(signers.len()) => i,
        _ => return Err(bad_threshold()),
      },
      _ => return Err(bad_threshold()),
    };
    // The bridge takes the threshold as `uint8`.
    let threshold = u8::try_from(threshold).map_err(|_| not_uint(&threshold, 8))?;
    let recovery = kind == "recovery-rotation";
    let hash = signers_hash(&signers);
    let args = vec![
      AbiValue::Array(signers.into_iter().map(AbiValue::Address).collect()),
      AbiValue::Uint(U256::from_u64(u64::from(threshold))),
    ];
    return Ok(if recovery {
      RecoveryMessage {
        message: BridgeMessage::RecoveryRotation {
          signers_hash: hash,
          threshold,
          admin,
        },
        call: call("proposeRecoveryRotation", args),
      }
    } else {
      RecoveryMessage {
        message: BridgeMessage::RotateSigners {
          signers_hash: hash,
          threshold,
          admin,
        },
        call: call("proposeRotateSigners", args),
      }
    });
  }
  if kind == "unpause" {
    return Ok(RecoveryMessage {
      message: admin_message("unpause", state, deadline)?,
      call: call("proposeUnpause", Vec::new()),
    });
  }
  if kind == "cancel-recovery" {
    return Ok(RecoveryMessage {
      message: admin_message("cancel-recovery", state, deadline)?,
      call: call("cancelRecovery", vec![AbiValue::Uint(state.pending_recovery_id)]),
    });
  }
  Err(Error::other(format!(
    "kind must be one of {}",
    RECOVER_KINDS.join(", ")
  )))
}

// =====================================================================================================
// The sweep
// =====================================================================================================

#[derive(Clone)]
pub struct SweepDaemon {
  /// Participant number of the key share this daemon holds.
  pub index: i64,
  pub url: String,
  /// Secret. The daemon's API token.
  pub token: String,
}

#[derive(Clone)]
pub struct SweepOptions {
  /// `threshold` daemons of the old vault; the first one proposes (use the machine that survived: it has the history).
  pub daemons: Vec<SweepDaemon>,
  /// The primary address of the vault that receives everything.
  pub to: String,
  pub network: Network,
  /// The largest network fee the sweep may pay, piconero.
  pub max_fee: U256,
  /// How long to wait for the daemons to catch up with the chain, milliseconds. A JavaScript number in
  /// the TypeScript signer: with `NaN` the wait never ends.
  pub wait_ms: f64,
  pub log: Arc<dyn Fn(&str) + Send + Sync>,
  /// Every call to a vault daemon goes through it.
  pub http: Arc<dyn Http>,
  /// Pause between two looks at the daemons; `None`: one second.
  pub poll_ms: Option<u64>,
  pub clock: Clock,
}

/// An unspent output the old vault keeps.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LeftBehind {
  pub pubkey: String,
  pub amount: U256,
  pub why: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SweepReport {
  /// `None` when there was nothing to sweep.
  pub txid: Option<String>,
  /// What the inputs of the sweep held.
  pub swept: U256,
  /// What the new vault receives: `swept - fee`.
  pub received: U256,
  pub fee: U256,
  pub inputs: i64,
  /// Unspent outputs the old vault keeps: they can never be spent (time lock, block reward, repeated one-time key).
  pub left_behind: Vec<LeftBehind>,
  /// Unspent outputs that are only locked for now (change of a recent payment). Zero after a complete sweep.
  pub locked_now: U256,
  /// False when the sweep had to leave spendable XMR for another run (too many inputs for one transaction).
  pub complete: bool,
  pub proposal_id: String,
}

impl SweepReport {
  /// The report as the command prints it (every amount a decimal string).
  pub fn to_value(&self) -> Value {
    let left: Vec<Value> = self
      .left_behind
      .iter()
      .map(|l| json!({ "pubkey": l.pubkey, "amount": l.amount.to_string(), "why": l.why }))
      .collect();
    json!({
      "txid": self.txid,
      "swept": self.swept.to_string(),
      "received": self.received.to_string(),
      "fee": self.fee.to_string(),
      "inputs": self.inputs,
      "leftBehind": left,
      "lockedNow": self.locked_now.to_string(),
      "complete": self.complete,
      "proposalId": self.proposal_id,
    })
  }
}

struct BookHeights {
  wallet: i64,
  synced: bool,
}

struct BookOutput {
  pubkey: String,
  amount: U256,
  txid: String,
  block_height: i64,
  spent: bool,
  unlocked: bool,
  duplicate: bool,
  coinbase: bool,
  unlock_time: U256,
}

struct Books {
  heights: BookHeights,
  outputs: Vec<BookOutput>,
  balance: U256,
  unlocked: U256,
  import_needed: bool,
}

struct DaemonKeys {
  address: String,
  spend_pub: String,
  threshold: i64,
  total: i64,
}

/// A sum of amounts that JavaScript kept in a `bigint`.
fn overflow() -> Error {
  Error::fail_closed("amount sum out of range")
}

/// Why an unspent output can never be spent, or `None`.
fn never(x: &BookOutput) -> Option<&'static str> {
  if x.duplicate {
    Some("repeated one-time key")
  } else if !x.unlock_time.is_zero() {
    Some("time-locked output")
  } else if x.coinbase {
    Some("block reward")
  } else {
    None
  }
}

fn halve(v: &U256) -> U256 {
  let mut bytes = v.to_be_bytes();
  let mut carry = 0u8;
  for byte in bytes.iter_mut() {
    let next = *byte & 1;
    *byte = (*byte >> 1) | (carry << 7);
    carry = next;
  }
  U256::from_be_bytes(bytes)
}

/// One number of different outputs lists, as the TypeScript `Set` counts them.
fn distinct<T: std::hash::Hash + Eq>(items: impl Iterator<Item = T>) -> usize {
  items.collect::<HashSet<T>>().len()
}

struct Sweep<'a> {
  o: &'a SweepOptions,
}

impl Sweep<'_> {
  fn log(&self, line: &str) {
    (self.o.log)(line);
  }

  /// One call to a vault daemon. `Error::VaultDaemon` when the daemon answers with a refusal.
  fn call(&self, d: &SweepDaemon, path: &str, body: &Value) -> Result<Obj> {
    let url = format!("{}{path}", d.url.trim_end_matches('/'));
    let request =
      HttpRequest::post_json(&url, to_json(body), 180_000).header("authorization", &format!("Bearer {}", d.token));
    let res = self
      .o
      .http
      .send(&request)
      .map_err(|why| Error::other(format!("vault daemon {} {path}: {why}", d.index)))?;
    let parsed = match parse_json(&res.body) {
      Ok(Value::Object(map)) => map,
      _ => {
        return Err(Error::other(format!(
          "vault daemon {} {path}: HTTP {}, not a JSON object",
          d.index, res.status
        )))
      }
    };
    if res.status != 200 || parsed.contains_key("error") {
      let err = parsed.get("error");
      let text = |name: &str| {
        err
          .and_then(|e| e.get(name))
          .and_then(Value::as_str)
          .map(str::to_string)
      };
      return Err(Error::VaultDaemon {
        path: path.to_string(),
        status: res.status,
        code: text("code").unwrap_or_else(|| "unknown".to_string()),
        daemon_message: text("message").unwrap_or_else(|| format!("HTTP {}", res.status)),
      });
    }
    Ok(parsed)
  }

  fn books(&self, d: &SweepDaemon) -> Result<Books> {
    let r = self.call(d, "/v1/outputs", &json!({}))?;
    let h = as_object(field(&r, "heights"), "heights")?;
    let wallet = as_int(field(h, "wallet"), "wallet")?;
    as_int(field(h, "daemon"), "daemon")?;
    let heights = BookHeights {
      wallet,
      synced: as_bool(field(h, "synced"), "synced")?,
    };
    let mut outputs = Vec::new();
    for v in as_array(field(&r, "outputs"), "outputs")? {
      let x = as_object(v, "output")?;
      let output = BookOutput {
        pubkey: as_hex(field(x, "pubkey"), "pubkey", Some(32))?,
        amount: dec_to_big(field(x, "amount"), "amount")?,
        txid: as_hex(field(x, "txid"), "txid", Some(32))?,
        block_height: as_int(field(x, "blockHeight"), "blockHeight")?,
        spent: as_bool(field(x, "spent"), "spent")?,
        unlocked: as_bool(field(x, "unlocked"), "unlocked")?,
        duplicate: as_bool(field(x, "duplicate"), "duplicate")?,
        coinbase: as_bool(field(x, "coinbase"), "coinbase")?,
        unlock_time: dec_to_big(field(x, "unlockTime"), "unlockTime")?,
      };
      as_string(field(x, "keyImage"), "keyImage")?;
      outputs.push(output);
    }
    Ok(Books {
      heights,
      outputs,
      balance: dec_to_big(field(&r, "balance"), "balance")?,
      unlocked: dec_to_big(field(&r, "unlocked"), "unlocked")?,
      import_needed: as_bool(field(&r, "importNeeded"), "importNeeded")?,
    })
  }

  /// Calls `f` until it gives a value; an error once `wait_ms` has passed.
  fn until<T>(&self, what: &str, mut f: impl FnMut() -> Result<Option<T>>) -> Result<T> {
    let now = || (self.o.clock)() as f64;
    let deadline = now() + self.o.wait_ms;
    loop {
      if let Some(v) = f()? {
        return Ok(v);
      }
      if now() >= deadline {
        return Err(Error::other(format!("timed out waiting for: {what}")));
      }
      rt::sleep_ms(self.o.poll_ms.unwrap_or(1_000));
    }
  }

  /// The books of every signing daemon once all of them are at the height of their node, the same one.
  fn synced(&self, signing: &[SweepDaemon]) -> Result<Vec<Books>> {
    self.until("every vault daemon at the height of its node", || {
      let mut all = Vec::new();
      for d in signing {
        all.push(self.books(d)?);
      }
      let wallet = all.first().map(|b| b.heights.wallet);
      Ok(
        if all.iter().all(|b| b.heights.synced && Some(b.heights.wallet) == wallet) {
          Some(all)
        } else {
          None
        },
      )
    })
  }

  fn run(&self) -> Result<SweepReport> {
    let o = self.o;
    let digest = |b: &Books| {
      let mut lines: Vec<String> = b
        .outputs
        .iter()
        .map(|x| format!("{}:{}:{}:{}", x.pubkey, x.amount, x.txid, x.block_height))
        .collect();
      lines.sort();
      sha256_hex(lines.join("\n").as_bytes())
    };

    // --- the daemons hold the same vault, and enough of them are here -------------------------------
    if distinct(o.daemons.iter().map(|d| d.index)) != o.daemons.len() {
      return Err(Error::other("two daemons are named with the same participant number"));
    }
    let mut keys = Vec::new();
    for d in &o.daemons {
      let status = self.call(d, "/v1/status", &json!({}))?;
      if as_string(field(&status, "state"), "state")? != "ready" {
        return Err(Error::other(format!(
          "vault daemon {} holds no key (state \"{}\")",
          d.index,
          js_string(status.get("state"))
        )));
      }
      let k = self.call(d, "/v1/keys", &json!({}))?;
      if as_int(field(&k, "index"), "index")? != d.index {
        return Err(Error::other(format!(
          "the daemon named as participant {} holds the share of participant {}",
          d.index,
          js_string(k.get("index"))
        )));
      }
      keys.push(DaemonKeys {
        address: as_string(field(&k, "address"), "address")?.to_string(),
        spend_pub: as_hex(field(&k, "spendPub"), "spendPub", Some(32))?,
        threshold: as_int(field(&k, "threshold"), "threshold")?,
        total: as_int(field(&k, "total"), "total")?,
      });
    }
    let first = keys.first().ok_or_else(|| Error::other("no vault daemon was named"))?;
    if keys.iter().any(|k| {
      k.address != first.address
        || k.spend_pub != first.spend_pub
        || k.threshold != first.threshold
        || k.total != first.total
    }) {
      return Err(Error::other("the daemons do not hold shares of the same vault"));
    }
    if to_i64(o.daemons.len()) < first.threshold {
      return Err(Error::other(format!(
        "this vault needs {} daemons to sign; {} were named",
        first.threshold,
        o.daemons.len()
      )));
    }
    let signing: &[SweepDaemon] = o
      .daemons
      .get(..usize::try_from(first.threshold).unwrap_or(usize::MAX))
      .unwrap_or(&o.daemons);

    match validate_address(&o.to, o.network) {
      ValidationResult::Refused { reason } => {
        return Err(Error::other(format!(
          "the destination is not a valid address: {reason}"
        )))
      }
      ValidationResult::Ok { kind } if kind != AddressType::Standard => {
        return Err(Error::other(
          "the destination must be the primary address of the new vault (a standard address)",
        ));
      }
      ValidationResult::Ok { .. } => {}
    }
    if o.to == first.address {
      return Err(Error::other("the destination is the old vault itself"));
    }
    let participants: Vec<String> = signing.iter().map(|d| d.index.to_string()).collect();
    self.log(&format!(
      "old vault {} ({} of {}); signing with participants {}; destination {}",
      first.address,
      first.threshold,
      first.total,
      participants.join(", "),
      o.to
    ));

    // --- the same books on every signing daemon -----------------------------------------------------
    // A daemon restored from the phrase starts without the route addresses; it gets the survivor's count
    // before its outputs are compared, and scans the vault's blocks again when it had scanned without them.
    let mut highest = 0i64;
    for d in signing {
      highest = highest.max(as_int(
        field(&self.call(d, "/v1/subaddresses", &json!({ "upTo": 0 }))?, "highest"),
        "highest",
      )?);
    }
    for d in signing {
      self.call(d, "/v1/subaddresses", &json!({ "upTo": highest }))?;
    }
    let mut all = self.synced(signing)?;
    if distinct(all.iter().map(digest)) != 1 {
      // Without a signing daemon there are no books to read a height from (a TypeError in the TypeScript tool).
      let tip = all
        .first()
        .map(|b| b.heights.wallet)
        .ok_or_else(|| Error::other("Cannot read properties of undefined (reading 'heights')"))?;
      let from = all.iter().flat_map(|b| b.outputs.iter().map(|x| x.block_height)).min();
      // JavaScript `Math.min()` of nothing is `Infinity`, which JSON writes as `null`.
      let from_text = from.map_or("Infinity".to_string(), |h| h.to_string());
      self.log(&format!(
        "the daemons list different outputs; scanning blocks {from_text} to {tip} again on each"
      ));
      for d in signing {
        self.call(d, "/v1/rescan", &json!({ "from": from, "to": tip }))?;
      }
      all = self.synced(signing)?;
      if distinct(all.iter().map(digest)) != 1 {
        let counts: Vec<String> = all.iter().map(|b| b.outputs.len().to_string()).collect();
        return Err(Error::other(format!(
          "the daemons list different vault outputs ({} outputs); nothing was signed",
          counts.join(" / ")
        )));
      }
    }
    // Key images: each daemon gets the shares of the others until none misses one.
    for _round in 0..3 {
      if !all.iter().any(|b| b.import_needed) {
        break;
      }
      let mut exported: Vec<(i64, String)> = Vec::new();
      for d in signing {
        exported.push((
          d.index,
          as_hex(
            field(&self.call(d, "/v1/keyimages/export", &json!({}))?, "info"),
            "info",
            None,
          )?,
        ));
      }
      for d in signing {
        for (from, info) in &exported {
          if *from != d.index {
            self.call(d, "/v1/keyimages/import", &json!({ "from": from, "info": info }))?;
          }
        }
      }
      all = self.synced(signing)?;
    }
    if all.iter().any(|b| b.import_needed) {
      return Err(Error::other(
        "a daemon still misses key images after the exchange; nothing was signed",
      ));
    }
    if distinct(all.iter().map(|b| (b.balance, b.unlocked))) != 1 {
      return Err(Error::other(
        "the daemons report different balances; nothing was signed",
      ));
    }
    let mine = all
      .first()
      .ok_or_else(|| Error::other("the daemons report different balances; nothing was signed"))?;

    let unspent: Vec<&BookOutput> = mine.outputs.iter().filter(|x| !x.spent).collect();
    let left_behind: Vec<LeftBehind> = unspent
      .iter()
      .filter_map(|x| {
        never(x).map(|why| LeftBehind {
          pubkey: x.pubkey.clone(),
          amount: x.amount,
          why: why.to_string(),
        })
      })
      .collect();
    let mut locked_now = U256::ZERO;
    for x in unspent.iter().filter(|x| never(x).is_none() && !x.unlocked) {
      locked_now = locked_now.checked_add(&x.amount).ok_or_else(overflow)?;
    }
    if !locked_now.is_zero() {
      return Err(Error::other(format!(
        "{locked_now} piconero of the vault are locked for now (change of a recent payment). Wait ten blocks and run the sweep again; nothing was signed"
      )));
    }
    if mine.unlocked.is_zero() {
      self.log("the old vault holds nothing that can be spent");
      return Ok(SweepReport {
        txid: None,
        swept: U256::ZERO,
        received: U256::ZERO,
        fee: U256::ZERO,
        inputs: 0,
        left_behind,
        locked_now,
        complete: true,
        proposal_id: String::new(),
      });
    }

    // --- the proposal: everything to the new vault, the fee out of it, no change ---------------------
    let proposer = signing
      .first()
      .ok_or_else(|| Error::other("no vault daemon was named"))?;
    let mut amount = mine.unlocked;
    let mut proposed: Option<Obj> = None;
    for _attempt in 0..8 {
      if proposed.is_some() {
        break;
      }
      let body = json!({ "destinations": [{ "address": o.to, "amount": amount.to_string() }], "feePayers": [0] });
      match self.call(proposer, "/v1/transfer/propose", &body) {
        Ok(answer) => proposed = Some(answer),
        Err(e) => {
          let code = match &e {
            Error::VaultDaemon { status: 422, code, .. } if code != "reserved-input" => code.clone(),
            _ => return Err(e),
          };
          self.log(&format!(
            "a sweep of {amount} could not be built ({code}: {e}); trying half of it"
          ));
          amount = halve(&amount);
          if amount.is_zero() {
            return Err(e);
          }
        }
      }
    }
    let proposed = proposed.ok_or_else(|| Error::other("no sweep transaction could be built"))?;
    let complete = amount == mine.unlocked;
    let proposal = as_hex(field(&proposed, "proposal"), "proposal", None)?;
    let proposal_id = sha256_hex(proposal.as_bytes());

    let known: HashMap<&str, U256> = unspent.iter().map(|x| (x.pubkey.as_str(), x.amount)).collect();
    let mut described: Vec<String> = Vec::new();
    let mut fee = U256::ZERO;
    let mut swept = U256::ZERO;
    let mut received = U256::ZERO;
    let mut inputs = 0i64;
    for d in signing {
      let answer = self.call(d, "/v1/transfer/describe", &json!({ "proposal": proposal }))?;
      let x = as_object(field(&answer, "description"), "description")?;
      let recipients: Vec<&Obj> = as_array(field(x, "recipients"), "recipients")?
        .iter()
        .map(|r| as_object(r, "recipient"))
        .collect::<Result<_>>()?;
      let sources: Vec<&Obj> = as_array(field(x, "sources"), "sources")?
        .iter()
        .map(|s| as_object(s, "source"))
        .collect::<Result<_>>()?;
      let amount_in = dec_to_big(field(x, "amountIn"), "amountIn")?;
      let amount_out = dec_to_big(field(x, "amountOut"), "amountOut")?;
      let change = dec_to_big(field(x, "changeAmount"), "changeAmount")?;
      fee = dec_to_big(field(x, "fee"), "fee")?;
      let refuse = |why: &str| {
        Error::other(format!(
          "vault daemon {} describes the proposal differently than a sweep ({why}); nothing was signed",
          d.index
        ))
      };
      static NULL: Value = Value::Null;
      let recipient = |name: &str| recipients.first().map_or(&NULL, |r| field(r, name));
      if recipients.len() != 1 || as_string(recipient("address"), "recipient.address")? != o.to {
        return Err(refuse("it does not pay the destination alone"));
      }
      received = dec_to_big(recipient("amount"), "recipient.amount")?;
      if fee.is_zero() || amount_in.checked_sub(&amount_out) != Some(fee) {
        return Err(refuse("the fee is not inputs minus outputs"));
      }
      if fee > o.max_fee {
        return Err(refuse(&format!("the fee {fee} is above the limit {}", o.max_fee)));
      }
      if amount.checked_sub(&fee) != Some(received) || received.checked_add(&change).ok_or_else(overflow)? != amount_out
      {
        return Err(refuse("the amounts do not add up"));
      }
      if complete {
        if !change.is_zero() {
          return Err(refuse("it leaves change"));
        }
      } else if as_string(field(x, "changeAddress"), "changeAddress")? != first.address {
        return Err(refuse("its change does not return to the old vault"));
      }
      if !dec_to_big(field(x, "unlockTime"), "unlockTime")?.is_zero() {
        return Err(refuse("it has an unlock time"));
      }
      let mut sum = U256::ZERO;
      for s in &sources {
        let pubkey = as_hex(field(s, "pubkey"), "source.pubkey", Some(32))?;
        match known.get(pubkey.as_str()) {
          Some(have) if *have == dec_to_big(field(s, "amount"), "source.amount")? => {
            sum = sum.checked_add(have).ok_or_else(overflow)?
          }
          _ => return Err(refuse(&format!("input {pubkey} is not an unspent output of the vault"))),
        }
      }
      let source_keys: Vec<&Value> = sources.iter().map(|s| field(s, "pubkey")).collect();
      if sum != amount_in || distinct(source_keys.iter().map(|k| k.as_str())) != sources.len() {
        return Err(refuse("the inputs do not add up"));
      }
      swept = amount_in;
      inputs = to_i64(sources.len());
      described.push(to_json(&json!({ "recipients": recipients, "sources": source_keys, "fee": fee.to_string(), "change": change.to_string() })));
    }
    if distinct(described.iter()) != 1 {
      return Err(Error::other(
        "the daemons describe the proposal differently; nothing was signed",
      ));
    }
    self.log(&format!(
      "sweep of {swept} piconero from {inputs} inputs: {received} to the new vault, fee {fee}{}",
      if complete {
        ""
      } else {
        " (PARTIAL: run the sweep again after ten blocks)"
      }
    ));

    // --- the two signing rounds ---------------------------------------------------------------------
    // A JavaScript object lists keys that are whole numbers in rising order: so do these two.
    let by_index = |entries: BTreeMap<i64, String>| {
      Value::Object(
        entries
          .into_iter()
          .map(|(index, text)| (index.to_string(), Value::from(text)))
          .collect::<Map<String, Value>>(),
      )
    };
    let mut commitments = BTreeMap::new();
    for d in signing {
      let answer = self.call(d, "/v1/transfer/commit", &json!({ "proposal": proposal }))?;
      commitments.insert(d.index, as_hex(field(&answer, "commitment"), "commitment", None)?);
    }
    let commitments = by_index(commitments);
    let mut shares = BTreeMap::new();
    for d in signing.iter().skip(1) {
      let answer = self.call(
        d,
        "/v1/transfer/share",
        &json!({ "proposal": proposal, "commitments": commitments }),
      )?;
      shares.insert(d.index, as_hex(field(&answer, "share"), "share", None)?);
    }
    let done = self.call(
      proposer,
      "/v1/transfer/complete",
      &json!({ "proposal": proposal, "commitments": commitments, "shares": by_index(shares) }),
    )?;
    let txid = as_hex(field(&done, "txid"), "txid", Some(32))?;
    if done.get("published") != Some(&Value::Bool(true)) {
      self.log(&format!(
        "the sweep {txid} is signed but the node did not take it ({}); trying again",
        js_string(done.get("publishError"))
      ));
      self.until("the node accepting the signed sweep", || {
        match self.call(proposer, "/v1/transfer/publish", &json!({ "proposal": proposal })) {
          Ok(_) => Ok(Some(())),
          Err(e) => {
            self.log(&format!("not yet: {e}"));
            Ok(None)
          }
        }
      })?;
    }
    self.log(&format!("sweep broadcast: {txid}"));
    Ok(SweepReport {
      txid: Some(txid),
      swept,
      received,
      fee,
      inputs,
      left_behind,
      locked_now: U256::ZERO,
      complete,
      proposal_id,
    })
  }
}

/// Sweeps the old vault into `to` in one transaction signed by `threshold` vault daemons.
///
/// The tool takes nothing on trust from one daemon: every signing daemon must hold the same vault, list
/// the same outputs at the same height, know every key image, and describe the proposal, from its own
/// rebuild, as exactly one payment to `to` with no change and a fee under the limit. Only then are the
/// two signing rounds run (commitments, shares, completion by the proposer). The fee is taken from the
/// swept amount, so the old vault is left with nothing but outputs that can never be spent.
pub fn sweep_vault(o: &SweepOptions) -> Result<SweepReport> {
  Sweep { o }.run()
}

// =====================================================================================================
// Command line
// =====================================================================================================

fn usage() -> String {
  [
    "usage: recover address                                     (phrase on stdin)".to_string(),
    "       recover sign <kind> <json> [--deadline unix]         (phrase on stdin; needs EVM_RPC_URL, EVM_CHAIN_ID, BRIDGE_ADDRESS)".to_string(),
    "       recover propose <kind> <json> [--phrase-stdin] [--sig 0x..]... [--deadline unix]   (the signer's environment)".to_string(),
    "       recover sweep --to <address> --daemon <index>@<url> --daemon <index>@<url> [--max-fee piconero] [--wait-seconds n] [--record]".to_string(),
    format!("       kinds: {}", RECOVER_KINDS.join(", ")),
    "       sweep: the API token of daemon <index> is read from RECOVER_VAULT_TOKEN_<index> or the file in RECOVER_VAULT_TOKEN_FILE_<index>".to_string(),
  ]
  .join("\n")
}

/// Every value that follows the argument `name`.
fn values<'a>(rest: &'a [String], name: &str) -> Vec<&'a str> {
  rest
    .iter()
    .zip(rest.iter().skip(1))
    .filter(|(a, _)| a.as_str() == name)
    .map(|(_, value)| value.as_str())
    .collect()
}

/// A `bigint` argument that the bridge takes as `uint64`.
fn u64_arg(text: &str) -> Result<u64> {
  u64_of(&js_bigint(text)?)
}

fn seconds_from(block_time: i64, seconds: i64) -> Result<u64> {
  block_time
    .checked_add(seconds)
    .and_then(|t| u64::try_from(t).ok())
    .ok_or_else(|| Error::Range("the deadline is out of range".to_string()))
}

/// `--daemon <participant number>@<http url>`: `/^(\d{1,2})@(https?:\/\/.+)$/`.
fn daemon_spec(spec: &str) -> Option<(i64, &str)> {
  let (number, url) = spec.split_once('@')?;
  if number.is_empty() || number.len() > 2 || !number.bytes().all(|b| b.is_ascii_digit()) {
    return None;
  }
  let tail = url.strip_prefix("https://").or_else(|| url.strip_prefix("http://"))?;
  if tail.is_empty() || url.chars().any(|c| matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')) {
    return None;
  }
  Some((number.parse().ok()?, url))
}

/// The recovery command as the process runs it: prints to `print`, writes a failure to standard error,
/// and returns the exit code.
pub fn recover(args: &[String], env: &Env, print: &dyn Fn(&str), read_stdin: &dyn Fn() -> String) -> i32 {
  exit_code(recover_with(args, env, print, read_stdin, &CliDeps::real()))
}

/// `recover` of recover.ts: the exit code, or the error the TypeScript function throws. Everything
/// outside the process comes from `deps`.
pub fn recover_with(
  args: &[String],
  env: &Env,
  print: &dyn Fn(&str),
  read_stdin: &dyn Fn() -> String,
  deps: &CliDeps,
) -> Result<i32> {
  let command = args.first().map(String::as_str);
  let rest = args.get(1..).unwrap_or(&[]);
  match command {
    Some("address") => {
      let phrase = Zeroizing::new(read_stdin());
      print(&recovery_account(&phrase)?.address);
      Ok(0)
    }
    Some(command @ ("sign" | "propose")) => sign_or_propose(command == "sign", rest, env, print, read_stdin, deps),
    Some("sweep") => sweep_command(rest, env, print, deps),
    _ => {
      print(&usage());
      Ok(if matches!(command, None | Some("help") | Some("--help")) {
        0
      } else {
        1
      })
    }
  }
}

fn sign_or_propose(
  sign: bool,
  rest: &[String],
  env: &Env,
  print: &dyn Fn(&str),
  read_stdin: &dyn Fn() -> String,
  deps: &CliDeps,
) -> Result<i32> {
  let kind = rest.first().map_or("", String::as_str);
  let parsed: Value =
    serde_json::from_str(rest.get(1).map_or("{}", String::as_str)).map_err(|e| Error::other(e.to_string()))?;
  let input = as_object(&parsed, "the json argument")?;
  let from_phrase = sign || rest.iter().any(|a| a == "--phrase-stdin");
  let recovery = if from_phrase {
    Some(recovery_account(&Zeroizing::new(read_stdin()))?)
  } else {
    None
  };
  let deadline_arg = values(rest, "--deadline").first().copied();

  if sign {
    let rpc_url = env.get("EVM_RPC_URL").map_or("", String::as_str);
    let chain_number = js_number(env.get("EVM_CHAIN_ID").map_or("", String::as_str));
    let bridge = env.get("BRIDGE_ADDRESS").map_or("", String::as_str);
    #[allow(clippy::cast_precision_loss)]
    let safe = chain_number.fract() == 0.0 && (0.0..=MAX_SAFE_INTEGER as f64).contains(&chain_number);
    let needs = || Error::other("recover sign needs EVM_RPC_URL, EVM_CHAIN_ID and BRIDGE_ADDRESS");
    let Some(recovery) = recovery.filter(|_| !rpc_url.is_empty() && safe && is_address(bridge)) else {
      return Err(needs());
    };
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let chain_id = chain_number as u64;
    let evm = (deps.evm)(EvmClientOptions {
      rpc_url: rpc_url.to_string(),
      chain_id,
      bridge: get_address(bridge)?,
      signer_key: recovery.key.to_string(),
      timeout_ms: 120_000,
      clock: Arc::clone(&deps.clock),
      http: Arc::clone(&deps.http),
    })?;
    evm.init()?;
    let state = evm.state()?;
    let deadline = match deadline_arg {
      Some(text) => u64_arg(text)?,
      None => seconds_from(state.block_time, 3_600)?,
    };
    let message = recovery_message(kind, input, &state, deadline)?.message;
    let digest = evm.digest(&message);
    let signature = evm.sign(&message)?;
    print(&stringify(
      &json!({ "kind": kind, "digest": digest, "deadline": deadline.to_string(), "signer": recovery.address, "signature": signature }),
    ));
    return Ok(0);
  }

  let cfg = load_config(env, &*deps.read_file)?;
  // As the other operator commands: BRIDGE_ADDRESS, or the address in DEPLOYMENTS_FILE.
  let bridge = bridge_of_with(&cfg, &*deps.read_file)?;
  let evm = (deps.evm)(EvmClientOptions {
    rpc_url: cfg.evm_rpc_url.clone(),
    chain_id: cfg.chain_id,
    bridge: bridge.clone(),
    signer_key: cfg.signer_key.clone(),
    timeout_ms: cfg.rpc_timeout_ms,
    clock: Arc::clone(&deps.clock),
    http: Arc::clone(&deps.http),
  })?;
  let info = evm.init()?;
  let state = evm.state()?;
  let deadline = match deadline_arg {
    Some(text) => u64_arg(text)?,
    None => seconds_from(state.block_time, cfg.admin_signature_seconds)?,
  };
  let RecoveryMessage { message, call } = recovery_message(kind, input, &state, deadline)?;
  let on_chain: HashSet<String> = state.signers.iter().map(|a| a.to_lowercase()).collect();
  let mut sigs: IndexMap<String, SignerSignature> = IndexMap::new();
  let mut add = |evm: &dyn Evm, signature: String, what: &str| -> Result<()> {
    let signer = evm.recover(&message, &signature)?;
    if !on_chain.contains(&signer.to_lowercase()) {
      return Err(Error::other(format!(
        "{what} is not by a signer of the bridge (it recovers to {signer}); was it made for this nonce, epoch and deadline?"
      )));
    }
    sigs.insert(signer.to_lowercase(), SignerSignature { signer, signature });
    Ok(())
  };
  if on_chain.contains(&cfg.signer_address.to_lowercase()) {
    add(&*evm, evm.sign(&message)?, "this signer's own signature")?;
  }
  if let Some(recovery) = &recovery {
    let domain = BridgeDomain {
      chain_id: cfg.chain_id,
      verifying_contract: bridge.clone(),
    };
    add(
      &*evm,
      sign_message(&recovery.key, &domain, &message)?,
      "the signature of the recovery key",
    )?;
  }
  for s in values(rest, "--sig") {
    if !s
      .strip_prefix("0x")
      .is_some_and(|bare| bare.len() == 130 && bare.bytes().all(|b| b.is_ascii_hexdigit()))
    {
      return Err(Error::other("--sig needs a 65-byte signature in hex"));
    }
    add(&*evm, s.to_string(), "a signature given with --sig")?;
  }
  let signed_by: Vec<&str> = sigs.values().map(|s| s.signer.as_str()).collect();
  print(&format!(
    "{}: digest {}, deadline {deadline}, signed by {}",
    message.primary_type(),
    evm.digest(&message),
    if signed_by.is_empty() {
      "nobody".to_string()
    } else {
      signed_by.join(", ")
    }
  ));
  if to_i64(sigs.len()) < state.threshold {
    print(&format!(
      "only {} of {} signatures; nothing was submitted",
      sigs.len(),
      state.threshold
    ));
    return Ok(2);
  }
  let sorted = sort_signatures(&sigs.values().cloned().collect::<Vec<SignerSignature>>());
  if kind == "cancel-recovery" {
    print(&format!(
      "recovery rotation cancelled; transaction {}",
      evm.cancel_recovery(&state.pending_recovery_id, deadline, &sorted)?
    ));
    return Ok(0);
  }
  let mut call_args = call.args;
  call_args.push(AbiValue::Uint(U256::from_u64(deadline)));
  call_args.push(AbiValue::Array(
    sorted
      .iter()
      .map(|sig| eth::unhex(sig).map(AbiValue::Bytes))
      .collect::<Result<Vec<AbiValue>>>()?,
  ));
  let proposed = evm.propose_admin(&call.function, &call_args)?;
  let id = proposed.id;
  // The operator who proposes it has approved it: this signer's own watcher must not cancel it.
  let store = Store::new(&store_path(&cfg.data_dir), Arc::clone(&deps.clock))?;
  let noted = store.set_meta(&format!("{APPROVED_ID}{id}"), &iso_time((deps.clock)()));
  store.close()?;
  noted?;
  let action = evm.admin_action(&id)?;
  print(&format!(
    "proposed as admin action {id}; transaction {}",
    proposed.tx_hash
  ));
  let delay = if kind == "recovery-rotation" {
    format!("recoveryDelay {}", info.recovery_delay)
  } else {
    format!("adminDelay {}", info.admin_delay)
  };
  print(&format!(
    "executable from {} ({delay} s) with: admin execute {id}",
    iso(action.executable_at)?
  ));
  Ok(0)
}

fn sweep_command(rest: &[String], env: &Env, print: &dyn Fn(&str), deps: &CliDeps) -> Result<i32> {
  let to = values(rest, "--to").first().copied().unwrap_or("");
  let mut daemons = Vec::new();
  for spec in values(rest, "--daemon") {
    let (index, url) =
      daemon_spec(spec).ok_or_else(|| Error::other("--daemon needs <participant number>@<http url>"))?;
    let token = match env.get(&format!("RECOVER_VAULT_TOKEN_{index}")) {
      Some(token) => token.clone(),
      None => match env
        .get(&format!("RECOVER_VAULT_TOKEN_FILE_{index}"))
        .filter(|file| !file.is_empty())
      {
        Some(file) => (deps.read_file)(file).map_err(|e| Error::other(e.to_string()))?,
        None => String::new(),
      },
    };
    let token = js_trim(&token).to_string();
    if token.encode_utf16().count() < 32 {
      return Err(Error::other(format!(
        "the API token of daemon {index} is missing (RECOVER_VAULT_TOKEN_{index} or RECOVER_VAULT_TOKEN_FILE_{index})"
      )));
    }
    daemons.push(SweepDaemon {
      index,
      url: url.to_string(),
      token,
    });
  }
  let network = env
    .get("MONERO_NETWORK")
    .and_then(|name| Network::parse(name))
    .ok_or_else(|| Error::other("MONERO_NETWORK must be mainnet, testnet or stagenet (regtest uses mainnet)"))?;
  let max_fee = js_bigint(values(rest, "--max-fee").first().copied().unwrap_or("50000000000"))?;
  let max_fee = max_fee
    .unsigned()
    .ok_or_else(|| Error::other(format!("--max-fee {max_fee} is below zero: no sweep can pay it")))?;
  let wait_ms = js_number(values(rest, "--wait-seconds").first().copied().unwrap_or("600")) * 1000.0;
  let report = sweep_vault(&SweepOptions {
    daemons,
    to: to.to_string(),
    network,
    max_fee,
    wait_ms,
    log: Arc::clone(&deps.progress),
    http: Arc::clone(&deps.http),
    poll_ms: None,
    clock: Arc::clone(&deps.clock),
  })?;
  // With --record the sweep is entered in this signer's conservation ledger (its store is in DATA_DIR).
  if rest.iter().any(|a| a == "--record") {
    if let Some(txid) = &report.txid {
      let store = Store::new(
        &store_path(env.get("DATA_DIR").map_or("./data", String::as_str)),
        Arc::clone(&deps.clock),
      )?;
      let swept = report.swept.to_u128().ok_or_else(overflow);
      let recorded = swept
        .and_then(|swept| store.ledger_fact(LedgerKind::Sweep, txid, swept, Some(&format!("recovery sweep to {to}"))));
      store.close()?;
      recorded?;
    }
  }
  print(&stringify(&report.to_value()));
  Ok(if report.complete { 0 } else { 3 })
}
