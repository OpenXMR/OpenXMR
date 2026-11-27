// SPDX-License-Identifier: GPL-3.0-or-later
//! Operator commands: `oxmr-signer admin <command>`, run next to the daemon with the same environment.
//! A port of `signer/src/cli/admin.ts`.
//!
//! Bridge v2: an admin action is proposed with threshold signatures, waits `adminDelay`, and is then
//! executed by anyone; any single signer can cancel it in between (a recovery rotation only with
//! threshold signatures). Admin messages are signed here and by the daemon's `admin/sign` handler, never
//! on their own.
//!
//! ```text
//!   status                       bridge state, pending proposals, approvals, open payout sets
//!   list                         pending admin actions with their execute times
//!   pause                        pause the bridge with this signer's key alone
//!   propose-unpause [--wait s]   sign Unpause, collect the other signers' signatures, submit the proposal
//!   execute <id>                 execute a proposal whose delay has passed
//!   cancel <id>                  cancel a pending proposal (one signer)
//!   cancel-recovery <id> [--wait s]   cancel a pending recovery rotation (threshold signatures)
//!   approve <id | 0xdigest>      id: keep this signer's watcher from cancelling that proposal;
//!                                digest: let this signer's daemon sign that message for a peer
//!   sign <kind> <json> [--deadline unix]   sign rotate-signers | recovery-rotation | set-vault-keys |
//!                                set-limits and print the signature (submitting them is done by hand)
//!   release-payout <id> [--force]   free the withdrawals of a payout set that can no longer be mined
//!   ledger                       the conservation ledger: totals and the newest entries
//!   ledger-fund <txid>           count a transfer to the vault's primary address, verified on this signer's node
//!   ledger-rebuild               a new store on a vault in use: rebuild the ledger from this signer's own chain data
//! ```
//!
//! `Unpause` is signed only while `paused()` is true: both `propose-unpause` and the approval of an
//! Unpause digest refuse otherwise.
//!
//! `admin` is the command as the process runs it. `admin_with` is the same with everything outside the
//! process given by the caller (`CliDeps`): the HTTP client, the clock, and how the bridge client and
//! the vault backend are made. Unit tests put their doubles there.

use crate::audit::admin_watcher::{
  admin_message, signed_unpause_key, PeerAdminKind, APPROVED_DIGEST, APPROVED_ID, REQUESTED_DIGEST,
};
use crate::audit::ledger::{fund_from_tx, rebuild_ledger, LedgerDeps};
use crate::config::{load_config, online_peers, Config, Env};
use crate::error::{Error, Result};
use crate::eth::{get_address, is_address};
use crate::evm::client::{EvmClient, EvmClientOptions};
use crate::evm::eip712::{limits_hash, signers_hash};
use crate::evm::{
  sort_signatures, Admin, AdminAction, BridgeMessage, BridgeStatic, ChainState, Evm, Limits, SignerSignature,
};
use crate::http::{default_http, Http};
use crate::log::iso_time;
use crate::peer::transport::{PeerClient, PeerClientOptions};
use crate::rt::{self, Clock};
use crate::store::{SetRole, SetState, Store};
use crate::u256::U256;
use crate::util::{js_num, to_i64, to_json, to_json_pretty, JsNum};
use crate::vault::backend::{get_tx, VaultBackend};
use crate::vault::create::create_vault;
use indexmap::IndexMap;
use serde_json::{json, Map, Value};
use std::sync::Arc;

/// Makes the bridge client of a command.
pub type EvmFactory = Arc<dyn Fn(EvmClientOptions) -> Result<Arc<dyn Evm>> + Send + Sync>;
/// Makes the vault backend of a command.
pub type VaultFactory = Arc<dyn Fn(&Config) -> Result<Arc<dyn VaultBackend>> + Send + Sync>;
/// Reads a text file.
pub type FileReader = Arc<dyn Fn(&str) -> std::io::Result<String> + Send + Sync>;

/// Everything outside the process that the `admin` and `recover` commands use.
#[derive(Clone)]
pub struct CliDeps {
  /// Every outside call goes through it: EVM node, peers, vault daemon, Monero node.
  pub http: Arc<dyn Http>,
  /// Wall clock, milliseconds (`Date.now()`).
  pub clock: Clock,
  /// Waits this many milliseconds.
  pub sleep: Arc<dyn Fn(u64) + Send + Sync>,
  pub evm: EvmFactory,
  pub vault: VaultFactory,
  /// Reads a text file (secrets named by `*_FILE`, the deployments file, token files).
  pub read_file: FileReader,
  /// Progress lines that are not the result of a command (standard error).
  pub progress: Arc<dyn Fn(&str) + Send + Sync>,
}

impl CliDeps {
  /// The real world, with `http` as the HTTP client.
  pub fn with_http(http: Arc<dyn Http>) -> CliDeps {
    let vault_http = Arc::clone(&http);
    CliDeps {
      http,
      clock: rt::system_clock(),
      sleep: Arc::new(rt::sleep_ms),
      evm: Arc::new(|options| Ok(Arc::new(EvmClient::new(options)?) as Arc<dyn Evm>)),
      vault: Arc::new(move |cfg| create_vault(cfg, Arc::clone(&vault_http))),
      // Node decodes a file as UTF-8 and puts U+FFFD where the bytes are not UTF-8.
      read_file: Arc::new(|path| Ok(String::from_utf8_lossy(&std::fs::read(path)?).into_owned())),
      progress: Arc::new(|line| eprintln!("{line}")),
    }
  }

  pub fn real() -> CliDeps {
    CliDeps::with_http(default_http())
  }
}

/// What the process writes to standard error for a failed command (cli/main.ts): a configuration error
/// lists variable names only; anything else is `error: <message>`.
pub fn failure_line(e: &Error) -> String {
  match e {
    Error::Config(_) => e.to_string(),
    _ => format!("error: {e}"),
  }
}

/// The exit code of a command; a failure is written to standard error and gives 1 (cli/main.ts).
pub fn exit_code(result: Result<i32>) -> i32 {
  match result {
    Ok(code) => code,
    Err(e) => {
      eprintln!("{}", failure_line(&e));
      1
    }
  }
}

// ----------------------------------------------------------------------------------------------------
// JavaScript conversions the commands rely on
// ----------------------------------------------------------------------------------------------------

/// What JavaScript treats as white space in `trim` and in `Number(text)` / `BigInt(text)`.
pub(crate) fn is_js_space(c: char) -> bool {
  matches!(
    c,
    '\u{9}'..='\u{d}' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'
  )
}

pub(crate) fn js_trim(text: &str) -> &str {
  text.trim_matches(is_js_space)
}

fn digits_in(text: &str, radix: u32) -> bool {
  !text.is_empty() && text.chars().all(|c| c.is_digit(radix))
}

/// `[digits][.digits][e[+-]digits]` with at least one digit before the exponent.
fn is_decimal_literal(text: &str) -> bool {
  let (mantissa, exponent) = match text.find(['e', 'E']) {
    Some(at) => (text.get(..at).unwrap_or(""), text.get(at.saturating_add(1)..)),
    None => (text, None),
  };
  if let Some(exponent) = exponent {
    let bare = exponent.strip_prefix(['+', '-']).unwrap_or(exponent);
    if !digits_in(bare, 10) {
      return false;
    }
  }
  let (whole, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
  let all_digits = |s: &str| s.bytes().all(|b| b.is_ascii_digit());
  all_digits(whole) && all_digits(fraction) && !(whole.is_empty() && fraction.is_empty())
}

/// JavaScript `Number(text)`.
pub(crate) fn js_number(text: &str) -> f64 {
  let t = js_trim(text);
  if t.is_empty() {
    return 0.0;
  }
  for (prefix, radix) in [("0x", 16u32), ("0X", 16), ("0o", 8), ("0O", 8), ("0b", 2), ("0B", 2)] {
    if let Some(bare) = t.strip_prefix(prefix) {
      if !digits_in(bare, radix) {
        return f64::NAN;
      }
      return bare.chars().fold(0.0, |value, c| {
        value * f64::from(radix) + f64::from(c.to_digit(radix).unwrap_or(0))
      });
    }
  }
  let (negative, bare) = match t.strip_prefix('-') {
    Some(bare) => (true, bare),
    None => (false, t.strip_prefix('+').unwrap_or(t)),
  };
  let value = if bare == "Infinity" {
    f64::INFINITY
  } else if is_decimal_literal(bare) {
    bare.parse::<f64>().unwrap_or(f64::NAN)
  } else {
    return f64::NAN;
  };
  if negative {
    -value
  } else {
    value
  }
}

/// JavaScript `Number(value)` for a value that came out of `JSON.parse` (absent: `undefined`).
pub(crate) fn js_number_of(v: Option<&Value>) -> f64 {
  match v {
    None => f64::NAN,
    Some(Value::Null) | Some(Value::Bool(false)) => 0.0,
    Some(Value::Bool(true)) => 1.0,
    Some(Value::Number(n)) => n.as_str().parse::<f64>().unwrap_or(f64::NAN),
    Some(Value::String(s)) => js_number(s),
    // An array or an object: only the simple cases a person could type by mistake.
    Some(Value::Array(list)) if list.is_empty() => 0.0,
    Some(_) => f64::NAN,
  }
}

/// JavaScript `String(value)` for a value that came out of `JSON.parse` (absent: `undefined`).
pub(crate) fn js_string(v: Option<&Value>) -> String {
  match v {
    None => "undefined".to_string(),
    Some(Value::Null) => "null".to_string(),
    Some(Value::Bool(b)) => b.to_string(),
    Some(Value::Number(n)) => match js_num(n) {
      JsNum::Safe(i) => i.to_string(),
      JsNum::Big(text) => text,
      JsNum::Float(f) => f.to_string(),
    },
    Some(Value::String(s)) => s.clone(),
    Some(Value::Array(list)) => list
      .iter()
      .map(|x| if x.is_null() { String::new() } else { js_string(Some(x)) })
      .collect::<Vec<_>>()
      .join(","),
    Some(Value::Object(_)) => "[object Object]".to_string(),
  }
}

/// A JavaScript `bigint`: sign and size.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct JsBig {
  pub negative: bool,
  pub magnitude: U256,
}

impl JsBig {
  /// The value when it is not negative.
  pub(crate) fn unsigned(&self) -> Option<U256> {
    (!self.negative || self.magnitude.is_zero()).then_some(self.magnitude)
  }
}

impl std::fmt::Display for JsBig {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    if self.negative && !self.magnitude.is_zero() {
      write!(f, "-")?;
    }
    write!(f, "{}", self.magnitude)
  }
}

fn magnitude_of(digits: &str, radix: u32) -> Option<U256> {
  if !digits_in(digits, radix) {
    return None;
  }
  let mut out = U256::ZERO;
  for c in digits.chars() {
    out = out
      .checked_mul_u64(u64::from(radix))?
      .checked_add(&U256::from_u64(u64::from(c.to_digit(radix)?)))?;
  }
  Some(out)
}

/// JavaScript `BigInt(text)`. A value that JavaScript accepts and that does not fit 256 bits is refused
/// here with the text of the range error the bridge client would give for it.
pub(crate) fn js_bigint(text: &str) -> Result<JsBig> {
  let syntax = || Error::other(format!("Cannot convert {text} to a BigInt"));
  let t = js_trim(text);
  if t.is_empty() {
    return Ok(JsBig {
      negative: false,
      magnitude: U256::ZERO,
    });
  }
  let too_large = || not_uint(&t, 256);
  for (prefix, radix) in [("0x", 16u32), ("0X", 16), ("0o", 8), ("0O", 8), ("0b", 2), ("0B", 2)] {
    if let Some(bare) = t.strip_prefix(prefix) {
      if !digits_in(bare, radix) {
        return Err(syntax());
      }
      return Ok(JsBig {
        negative: false,
        magnitude: magnitude_of(bare, radix).ok_or_else(too_large)?,
      });
    }
  }
  let (negative, bare) = match t.strip_prefix('-') {
    Some(bare) => (true, bare),
    None => (false, t.strip_prefix('+').unwrap_or(t)),
  };
  if !digits_in(bare, 10) || !bare.is_ascii() {
    return Err(syntax());
  }
  Ok(JsBig {
    negative,
    magnitude: magnitude_of(bare, 10).ok_or_else(too_large)?,
  })
}

/// The exact integer value of a double that is a non-negative whole number.
fn whole_f64_to_u256(v: f64) -> Option<U256> {
  if !v.is_finite() || v < 0.0 || v.fract() != 0.0 {
    return None;
  }
  let bits = v.to_bits();
  let exponent = i64::try_from((bits >> 52) & 0x7ff).ok()?;
  let fraction = bits & ((1u64 << 52) - 1);
  if exponent == 0 {
    // Zero or a subnormal; a whole number among them is only zero.
    return (fraction == 0).then_some(U256::ZERO);
  }
  let mantissa = fraction | (1u64 << 52);
  let shift = exponent.checked_sub(1075)?;
  if shift <= 0 {
    return Some(U256::from_u64(
      mantissa.checked_shr(u32::try_from(shift.checked_neg()?).ok()?)?,
    ));
  }
  let mut out = U256::from_u64(mantissa);
  for _ in 0..shift {
    out = out.checked_mul_u64(2)?;
  }
  Some(out)
}

/// JavaScript `BigInt(number)`: a `RangeError` for anything that is not a whole number.
pub(crate) fn js_bigint_of_number(v: f64) -> Result<JsBig> {
  let not_whole = || {
    Error::Range(format!(
      "The number {} cannot be converted to a BigInt because it is not an integer",
      js_f64(v)
    ))
  };
  if !v.is_finite() || v.fract() != 0.0 {
    return Err(not_whole());
  }
  let magnitude = whole_f64_to_u256(v.abs()).ok_or_else(|| not_uint(&js_f64(v), 256))?;
  Ok(JsBig {
    negative: v < 0.0,
    magnitude,
  })
}

/// A double as JavaScript prints the common cases (`NaN`, `Infinity`, whole numbers without `.0`).
fn js_f64(v: f64) -> String {
  if v.is_nan() {
    "NaN".to_string()
  } else if v.is_infinite() {
    if v > 0.0 { "Infinity" } else { "-Infinity" }.to_string()
  } else {
    v.to_string()
  }
}

/// JavaScript `BigInt(value)` for a value that came out of `JSON.parse`.
fn js_bigint_of(v: &Value) -> Result<JsBig> {
  match v {
    Value::String(s) => js_bigint(s),
    Value::Number(n) => js_bigint_of_number(n.as_str().parse::<f64>().unwrap_or(f64::NAN)),
    Value::Bool(b) => Ok(JsBig {
      negative: false,
      magnitude: U256::from_u64(u64::from(*b)),
    }),
    Value::Null => Err(Error::other("Cannot convert null to a BigInt")),
    Value::Array(_) | Value::Object(_) => js_bigint(&js_string(Some(v))),
  }
}

/// `new Date(seconds * 1000).toISOString()`.
pub(crate) fn iso(seconds: i64) -> Result<String> {
  /// The largest time value of a JavaScript `Date`, milliseconds.
  const MAX_TIME: i64 = 8_640_000_000_000_000;
  let ms = seconds
    .checked_mul(1000)
    .filter(|ms| (-MAX_TIME..=MAX_TIME).contains(ms))
    .ok_or_else(|| Error::Range("Invalid time value".to_string()))?;
  let text = iso_time(ms);
  // From the year 10000 on JavaScript writes a sign and six digits.
  if ms >= 253_402_300_800_000 {
    if let Some((year, tail)) = text.split_once('-') {
      return Ok(format!("+{year:0>6}-{tail}"));
    }
  }
  Ok(text)
}

/// `JSON.stringify(value, null, 2)`; a `bigint` is given to it as a decimal string.
pub(crate) fn stringify(value: &Value) -> String {
  to_json_pretty(value)
}

/// The store file of the daemon: `signer.sqlite` in the data directory.
pub(crate) fn store_path(data_dir: &str) -> String {
  std::path::Path::new(data_dir)
    .join("signer.sqlite")
    .to_string_lossy()
    .into_owned()
}

/// A `--name value` argument as a JavaScript number, or `fallback` when the name is not given.
fn flag(rest: &[String], name: &str, fallback: f64) -> Result<f64> {
  let v = match rest.iter().position(|a| a == name) {
    Some(i) => rest.get(i.saturating_add(1)).map_or(f64::NAN, |text| js_number(text)),
    None => fallback,
  };
  if !v.is_finite() || v < 0.0 {
    return Err(Error::other(format!("{name} needs a number")));
  }
  Ok(v)
}

// ----------------------------------------------------------------------------------------------------
// The bridge address
// ----------------------------------------------------------------------------------------------------

/// The bridge address of the configuration: `BRIDGE_ADDRESS`, or the one in `DEPLOYMENTS_FILE`.
pub fn bridge_of(cfg: &Config) -> Result<String> {
  bridge_of_with(cfg, &|path| {
    Ok(String::from_utf8_lossy(&std::fs::read(path)?).into_owned())
  })
}

/// `bridge_of` with the file read by the caller's function.
pub fn bridge_of_with(cfg: &Config, read_file: &dyn Fn(&str) -> std::io::Result<String>) -> Result<String> {
  if let Some(address) = &cfg.bridge_address {
    return Ok(address.clone());
  }
  let unknown = || Error::other("the bridge address is not known yet (BRIDGE_ADDRESS or DEPLOYMENTS_FILE)");
  let file = cfg
    .deployments_file
    .as_deref()
    .filter(|f| !f.is_empty())
    .ok_or_else(unknown)?;
  let text = match read_file(file) {
    Ok(text) => text,
    Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Err(unknown()),
    Err(e) => return Err(Error::other(e.to_string())),
  };
  let json: Value = serde_json::from_str(&text).map_err(|e| Error::other(e.to_string()))?;
  match json.get("bridge") {
    Some(Value::String(bridge)) if is_address(bridge) => get_address(bridge),
    _ => Err(Error::other("deployments file has no valid \"bridge\" address")),
  }
}

// ----------------------------------------------------------------------------------------------------
// The command
// ----------------------------------------------------------------------------------------------------

const USAGE: &str = "usage: admin <status | list | pause | propose-unpause [--wait s] | execute <id> | cancel <id> | cancel-recovery <id> [--wait s] | approve <id|0xdigest> | sign <kind> <json> [--deadline unix] | release-payout <setId> [--force] | ledger | ledger-fund <txid> | ledger-rebuild>";

/// The operator command as the process runs it: prints to `print`, writes a failure to standard error,
/// and returns the exit code.
pub fn admin(args: &[String], env: &Env, print: &dyn Fn(&str)) -> i32 {
  exit_code(admin_with(args, env, print, &CliDeps::real()))
}

/// `admin` of admin.ts: the exit code, or the error the TypeScript function throws.
pub fn admin_with(args: &[String], env: &Env, print: &dyn Fn(&str), deps: &CliDeps) -> Result<i32> {
  let command = args.first().map(String::as_str);
  let rest = args.get(1..).unwrap_or(&[]);
  let cfg = load_config(env, &*deps.read_file)?;
  let store = Store::new(&store_path(&cfg.data_dir), Arc::clone(&deps.clock))?;
  let result = run(command, rest, &cfg, &store, print, deps);
  // `finally { store.close() }`: an error of the close replaces the outcome.
  store.close()?;
  result
}

fn run(
  command: Option<&str>,
  rest: &[String],
  cfg: &Config,
  store: &Store,
  print: &dyn Fn(&str),
  deps: &CliDeps,
) -> Result<i32> {
  let evm = (deps.evm)(EvmClientOptions {
    rpc_url: cfg.evm_rpc_url.clone(),
    chain_id: cfg.chain_id,
    bridge: bridge_of_with(cfg, &*deps.read_file)?,
    signer_key: cfg.signer_key.clone(),
    timeout_ms: cfg.rpc_timeout_ms,
    clock: Arc::clone(&deps.clock),
    http: Arc::clone(&deps.http),
  })?;
  let info = evm.init()?;
  let state = evm.state()?;
  Session {
    cfg,
    store,
    evm: &*evm,
    info,
    state,
    print,
    deps,
  }
  .command(command, rest)
}

/// One run of the command: the configuration, the open store, the bridge as it is now.
struct Session<'a> {
  cfg: &'a Config,
  store: &'a Store,
  evm: &'a dyn Evm,
  info: BridgeStatic,
  state: ChainState,
  print: &'a dyn Fn(&str),
  deps: &'a CliDeps,
}

fn first<'a>(rest: &'a [String], fallback: &'a str) -> &'a str {
  rest.first().map_or(fallback, String::as_str)
}

/// The refusal of the bridge client for a number that does not fit `uintN` (its first line).
pub(crate) fn not_uint(v: &dyn std::fmt::Display, bits: u32) -> Error {
  let max = match bits {
    8 => U256::from_u64(u64::from(u8::MAX)),
    64 => U256::from_u64(u64::MAX),
    _ => U256::MAX,
  };
  Error::Range(format!(
    "Number \"{v}\" is not in safe {bits}-bit unsigned integer range (0 to {max})"
  ))
}

pub(crate) fn u64_of(v: &JsBig) -> Result<u64> {
  v.unsigned().and_then(|u| u.to_u64()).ok_or_else(|| not_uint(v, 64))
}

fn uint_of(v: &JsBig) -> Result<U256> {
  v.unsigned().ok_or_else(|| not_uint(v, 256))
}

impl Session<'_> {
  fn out(&self, line: &str) {
    (self.print)(line);
  }

  fn now_iso(&self) -> String {
    iso_time((self.deps.clock)())
  }

  /// `BigInt(state.blockTime + cfg.adminSignatureSeconds)`.
  fn deadline_from_now(&self) -> Result<u64> {
    self
      .state
      .block_time
      .checked_add(self.cfg.admin_signature_seconds)
      .and_then(|t| u64::try_from(t).ok())
      .ok_or_else(|| Error::Range("the deadline is out of range".to_string()))
  }

  fn pending_actions(&self) -> Result<Vec<AdminAction>> {
    let mut list = Vec::new();
    let mut id = U256::ONE;
    while id < self.state.next_admin_action_id {
      let action = self.evm.admin_action(&id)?;
      if action.kind != "none" {
        list.push(action);
      }
      id = id
        .checked_add(&U256::ONE)
        .ok_or_else(|| Error::fail_closed("admin action id out of range"))?;
    }
    Ok(list)
  }

  fn describe(&self, a: &AdminAction) -> Result<Value> {
    let approved_here = self.cfg.auto_approve_admin
      || self.store.get_meta(&format!("{APPROVED_ID}{}", a.id))?.is_some()
      || (a.kind == "unpause"
        && self
          .store
          .get_meta(&signed_unpause_key(a.pause_count, a.epoch))?
          .is_some());
    let mut out = Map::new();
    out.insert("id".to_string(), json!(a.id.to_string()));
    out.insert("kind".to_string(), json!(a.kind));
    out.insert("executableAt".to_string(), json!(iso(a.executable_at)?));
    out.insert(
      "executable".to_string(),
      json!(a.epoch == self.state.epoch && self.state.block_time >= a.executable_at),
    );
    out.insert("stale".to_string(), json!(a.epoch != self.state.epoch));
    out.insert("approvedHere".to_string(), json!(approved_here));
    if a.kind == "unpause" {
      out.insert("pauseCount".to_string(), json!(a.pause_count.to_string()));
    }
    if a.kind == "rotate-signers" || a.kind == "recovery-rotation" {
      out.insert("signers".to_string(), json!(a.signers));
      out.insert("threshold".to_string(), json!(a.threshold));
    }
    if a.kind == "set-vault-keys" {
      out.insert("spendPub".to_string(), json!(a.spend_pub));
      out.insert("viewPriv".to_string(), json!(a.view_priv));
    }
    Ok(Value::Object(out))
  }

  fn describe_all(&self) -> Result<Value> {
    Ok(Value::Array(
      self
        .pending_actions()?
        .iter()
        .map(|a| self.describe(a))
        .collect::<Result<Vec<Value>>>()?,
    ))
  }

  /// This signer's signature plus the peers' (each signs only after its own operator approved the digest).
  fn collect(
    &self,
    kind: PeerAdminKind,
    message: &BridgeMessage,
    deadline: u64,
    wait_seconds: f64,
  ) -> Result<Option<Vec<String>>> {
    let cfg = self.cfg;
    let digest = self.evm.digest(message).to_lowercase();
    let until_iso = iso(i64::try_from(deadline).map_err(|_| Error::Range("Invalid time value".to_string()))?)?;
    self.out(&format!(
      "{}: digest {digest}, valid until {until_iso}",
      message.primary_type()
    ));
    self
      .store
      .set_meta(&format!("{APPROVED_DIGEST}{digest}"), &self.now_iso())?;
    let mut sigs = vec![SignerSignature {
      signer: cfg.signer_address.clone(),
      signature: self.evm.sign(message)?,
    }];
    let peers = PeerClient::new(PeerClientOptions {
      key: cfg.signer_key.clone(),
      address: cfg.signer_address.clone(),
      peers: cfg.peers.clone(),
      run_peers: None,
      timeout_ms: cfg.peer_timeout_ms,
      now: Arc::clone(&self.deps.clock),
      http: Arc::clone(&self.deps.http),
    });
    let now = || (self.deps.clock)() as f64;
    let until = now() + wait_seconds * 1000.0;
    let enough = |sigs: &Vec<SignerSignature>| to_i64(sigs.len()) >= self.state.threshold;
    let mut waiting: IndexMap<String, String> = IndexMap::new();
    loop {
      for peer in online_peers(cfg) {
        if enough(&sigs) {
          break;
        }
        if sigs.iter().any(|s| s.signer == peer.address) {
          continue;
        }
        let body = json!({ "kind": kind.as_str(), "deadline": deadline.to_string(), "digest": digest });
        let answer = peers.call(&peer.address, "admin/sign", &body, None).and_then(|res| {
          if res.is_null() {
            return Err(Error::other("Cannot read properties of null (reading 'signature')"));
          }
          match res.get("signature").and_then(Value::as_str) {
            Some(signature)
              if self
                .evm
                .recover(message, signature)?
                .eq_ignore_ascii_case(&peer.address) =>
            {
              Ok(Some(signature.to_string()))
            }
            _ => Ok(None),
          }
        });
        match answer {
          Ok(Some(signature)) => {
            sigs.push(SignerSignature {
              signer: peer.address.clone(),
              signature,
            });
            waiting.shift_remove(&peer.address);
          }
          Ok(None) => {
            waiting.insert(peer.address.clone(), "returned an invalid signature".to_string());
          }
          Err(e) => {
            waiting.insert(peer.address.clone(), e.to_string());
          }
        }
      }
      if enough(&sigs) || now() >= until {
        break;
      }
      (self.deps.sleep)(3_000);
    }
    if enough(&sigs) {
      return Ok(Some(sort_signatures(&sigs)));
    }
    self.out(&format!(
      "only {} of {} signatures. On each of these signers run: admin approve {digest}",
      sigs.len(),
      self.state.threshold
    ));
    for (peer, why) in &waiting {
      self.out(&format!("  {peer}: {why}"));
    }
    Ok(None)
  }

  fn command(&self, command: Option<&str>, rest: &[String]) -> Result<i32> {
    match command {
      Some("status") => self.status(),
      Some("list") => {
        self.out(&stringify(&self.describe_all()?));
        Ok(0)
      }
      Some("pause") => {
        if self.state.paused {
          self.out("the bridge is already paused");
          return Ok(0);
        }
        self.out(&format!("paused; transaction {}", self.evm.pause()?));
        Ok(0)
      }
      Some("propose-unpause") => self.propose_unpause(rest),
      Some("cancel-recovery") => self.cancel_recovery(rest),
      Some(command @ ("execute" | "cancel")) => {
        let id = uint_of(&js_bigint(first(rest, "0"))?)?;
        let action = self.evm.admin_action(&id)?;
        if action.kind == "none" {
          return Err(Error::other(format!("no pending admin action {id}")));
        }
        self.out(&stringify(&self.describe(&action)?));
        let execute = command == "execute";
        let tx = if execute {
          self.evm.execute_admin(&id)?
        } else {
          self.evm.cancel_admin(&id)?
        };
        self.out(&format!(
          "{}; transaction {tx}",
          if execute { "executed" } else { "cancelled" }
        ));
        Ok(0)
      }
      Some("approve") => self.approve(rest),
      Some("sign") => self.sign(rest),
      Some("release-payout") => self.release_payout(rest),
      Some("ledger") => self.ledger(),
      Some("ledger-fund") => {
        let typed = first(rest, "");
        let txid = typed.strip_prefix("0x").unwrap_or(typed).to_lowercase();
        let vault = (self.deps.vault)(self.cfg)?;
        let counted = fund_from_tx(
          &LedgerDeps {
            cfg: self.cfg,
            store: self.store,
            vault: &*vault,
          },
          &txid,
        )?;
        let list: Vec<Value> = counted
          .iter()
          .map(|c| json!({ "ref": c.r#ref, "amount": c.amount.to_string(), "counted": c.counted }))
          .collect();
        self.out(&stringify(&Value::Array(list)));
        self.out(if counted.iter().any(|c| c.counted) {
          "counted as verified in"
        } else {
          "nothing new: these outputs are counted already"
        });
        Ok(0)
      }
      Some("ledger-rebuild") => {
        let vault = (self.deps.vault)(self.cfg)?;
        let result = rebuild_ledger(
          &LedgerDeps {
            cfg: self.cfg,
            store: self.store,
            vault: &*vault,
          },
          &|key| self.evm.deposit_state(key),
        )?;
        let skipped: Vec<Value> = result
          .skipped
          .iter()
          .map(|s| json!({ "outPubKey": s.out_pub_key, "why": s.why }))
          .collect();
        self.out(&stringify(&json!({
          "height": result.height,
          "deposits": result.deposits,
          "verifiedIn": result.verified_in.to_string(),
          "leftVault": result.left_vault.to_string(),
          "skipped": skipped,
        })));
        self.out("rebuilt. Transfers to the primary address are not part of it: run \"admin ledger-fund <txid>\" for each (RUNBOOK.md, \"Lost or damaged state\")");
        Ok(0)
      }
      _ => {
        self.out(USAGE);
        Ok(1)
      }
    }
  }

  fn status(&self) -> Result<i32> {
    let (cfg, state) = (self.cfg, &self.state);
    let pending = self.describe_all()?;
    let approved: Vec<Value> = self
      .store
      .meta_with_prefix(APPROVED_DIGEST)?
      .iter()
      .map(|m| json!(m.key.strip_prefix(APPROVED_DIGEST).unwrap_or(&m.key)))
      .collect();
    let requested: Vec<Value> = self
      .store
      .meta_with_prefix(REQUESTED_DIGEST)?
      .iter()
      .map(|m| json!({ "digest": m.key.strip_prefix(REQUESTED_DIGEST).unwrap_or(&m.key), "what": m.value }))
      .collect();
    let open: Vec<Value> = self
      .store
      .sets_in_state(&[
        SetState::Signing,
        SetState::Signed,
        SetState::Confirmed,
        SetState::Conflicted,
      ])?
      .iter()
      .map(|s| {
        json!({
          "setId": s.set_id,
          "state": s.state.as_str(),
          "role": s.role.as_str(),
          "withdrawals": s.plan.withdrawals.iter().map(|w| w.id.clone()).collect::<Vec<String>>(),
          "txid": s.txid,
          "conflictTxid": s.conflict_txid,
          "note": s.note,
        })
      })
      .collect();
    self.out(&stringify(&json!({
      "signer": cfg.signer_address,
      "bridge": self.evm.bridge(),
      "paused": state.paused,
      "pauseCount": state.pause_count.to_string(),
      "epoch": state.epoch.to_string(),
      "adminNonce": state.admin_nonce.to_string(),
      "adminDelaySeconds": self.info.admin_delay,
      "recoveryDelaySeconds": self.info.recovery_delay,
      "threshold": state.threshold,
      "signers": state.signers,
      "pendingRecoveryId": state.pending_recovery_id.to_string(),
      "pendingAdminActions": pending,
      "approvedDigests": approved,
      "requestedByPeers": requested,
      "autoApprove": cfg.auto_approve_admin,
      "openPayoutSets": open,
    })));
    Ok(0)
  }

  fn propose_unpause(&self, rest: &[String]) -> Result<i32> {
    let deadline = self.deadline_from_now()?;
    let message = admin_message("unpause", &self.state, deadline)?;
    let pause_count = match &message {
      BridgeMessage::Unpause { pause_count, .. } => *pause_count,
      _ => self.state.pause_count,
    };
    self
      .store
      .set_meta(&signed_unpause_key(pause_count, self.state.epoch), "proposed here")?;
    let Some(sigs) = self.collect(PeerAdminKind::Unpause, &message, deadline, flag(rest, "--wait", 120.0)?)? else {
      return Ok(2);
    };
    let proposed = self.evm.propose_unpause(deadline, &sigs)?;
    let id = proposed.id;
    self.store.set_meta(&format!("{APPROVED_ID}{id}"), &self.now_iso())?;
    self.out(&format!(
      "proposed as admin action {id}; transaction {}",
      proposed.tx_hash
    ));
    let executable_at = iso(self.evm.admin_action(&id)?.executable_at)?;
    self.out(&format!(
      "executable from {executable_at} (adminDelay {} s) with: admin execute {id}",
      self.info.admin_delay
    ));
    self.out(&format!(
      "every other signer cancels it at half the delay unless its operator runs: admin approve {id}"
    ));
    Ok(0)
  }

  fn cancel_recovery(&self, rest: &[String]) -> Result<i32> {
    let id = js_bigint(first(rest, "0"))?;
    let pending = self.state.pending_recovery_id;
    if id.magnitude.is_zero() || id.unsigned() != Some(pending) {
      return Err(Error::other(format!(
        "the pending recovery rotation has id {pending} (0 = none)"
      )));
    }
    let deadline = self.deadline_from_now()?;
    let message = admin_message("cancel-recovery", &self.state, deadline)?;
    let Some(sigs) = self.collect(
      PeerAdminKind::CancelRecovery,
      &message,
      deadline,
      flag(rest, "--wait", 120.0)?,
    )?
    else {
      return Ok(2);
    };
    self.out(&format!(
      "recovery rotation {pending} cancelled; transaction {}",
      self.evm.cancel_recovery(&pending, deadline, &sigs)?
    ));
    Ok(0)
  }

  fn approve(&self, rest: &[String]) -> Result<i32> {
    let what = first(rest, "");
    if !what.is_empty() && what.bytes().all(|b| b.is_ascii_digit()) {
      let id = U256::from_dec_str(what).ok_or_else(|| not_uint(&what, 256))?;
      let action = self.evm.admin_action(&id)?;
      if action.kind == "none" {
        return Err(Error::other(format!("no pending admin action {what}")));
      }
      self.out(&stringify(&self.describe(&action)?));
      self.store.set_meta(&format!("{APPROVED_ID}{what}"), &self.now_iso())?;
      self.out(&format!("approved: this signer will not cancel admin action {what}"));
      return Ok(0);
    }
    let is_digest = what
      .strip_prefix("0x")
      .is_some_and(|bare| bare.len() == 64 && bare.bytes().all(|b| b.is_ascii_hexdigit()));
    if !is_digest {
      return Err(Error::other(
        "approve needs the id of a pending admin action or the 0x digest of a message",
      ));
    }
    self
      .store
      .set_meta(&format!("{APPROVED_DIGEST}{}", what.to_lowercase()), &self.now_iso())?;
    self.out("approved: this signer signs that message when a peer asks, if it is the Unpause (only while paused) or CancelRecovery message for the current nonce and epoch");
    Ok(0)
  }

  fn sign(&self, rest: &[String]) -> Result<i32> {
    let kind = rest.first().map(String::as_str);
    let input: Value =
      serde_json::from_str(rest.get(1).map_or("{}", String::as_str)).map_err(|e| Error::other(e.to_string()))?;
    let deadline_number = flag(rest, "--deadline", self.deadline_from_now()? as f64)?;
    let deadline = js_bigint_of_number(deadline_number)?;
    // The bridge client checks the fields of a message in their order: the deadline comes after the
    // fields of the kind, so its range is checked after them (`admin_fields`).
    let admin_fields = || -> Result<Admin> {
      Ok(Admin {
        nonce: self.state.admin_nonce,
        deadline: u64_of(&deadline)?,
        epoch: self.state.epoch,
      })
    };
    // A property of `null` cannot be read in JavaScript.
    let property = |name: &str| -> Result<Option<&Value>> {
      if input.is_null() {
        return Err(Error::other(format!(
          "Cannot read properties of null (reading '{name}')"
        )));
      }
      Ok(input.get(name))
    };
    // The fields of the message as they are printed, before the three admin fields.
    let mut fields = Map::new();
    let message = match kind {
      Some(kind @ ("rotate-signers" | "recovery-rotation")) => {
        let signers = match property("signers")? {
          Some(Value::Array(list)) => list
            .iter()
            .map(|a| get_address(&js_string(Some(a))))
            .collect::<Result<Vec<String>>>()?,
          None => return Err(Error::other("Cannot read properties of undefined (reading 'map')")),
          Some(Value::Null) => return Err(Error::other("Cannot read properties of null (reading 'map')")),
          Some(_) => return Err(Error::other("input.signers.map is not a function")),
        };
        let number = js_number_of(input.get("threshold"));
        let whole = js_bigint_of_number(number)?;
        let threshold = whole
          .unsigned()
          .and_then(|u| u.to_u64())
          .and_then(|u| u8::try_from(u).ok())
          .ok_or_else(|| not_uint(&whole, 8))?;
        let admin = admin_fields()?;
        let hash = signers_hash(&signers);
        fields.insert("signersHash".to_string(), json!(hash));
        fields.insert("threshold".to_string(), json!(threshold));
        if kind == "rotate-signers" {
          BridgeMessage::RotateSigners {
            signers_hash: hash,
            threshold,
            admin,
          }
        } else {
          BridgeMessage::RecoveryRotation {
            signers_hash: hash,
            threshold,
            admin,
          }
        }
      }
      Some("set-vault-keys") => {
        let key = |name: &str| -> Result<String> {
          let text = match property(name)? {
            Some(Value::String(text)) => text,
            None => return Err(Error::other("Cannot read properties of undefined (reading 'length')")),
            Some(Value::Null) => return Err(Error::other("Cannot read properties of null (reading 'length')")),
            Some(_) => return Err(Error::other(format!("{name} must be 0x and 64 hex characters"))),
          };
          // The size the bridge client sees: bytes after `0x`, or the characters of any other text.
          let size = match text.strip_prefix("0x") {
            Some(bare) if bare.bytes().all(|b| b.is_ascii_hexdigit()) => bare.len().div_ceil(2),
            _ => text.encode_utf16().count(),
          };
          if size != 32 {
            return Err(Error::other(format!("Expected bytes32, got bytes{size}.")));
          }
          if !text.strip_prefix("0x").is_some_and(|bare| bare.len() == 64) {
            return Err(Error::other(format!("{name} must be 0x and 64 hex characters")));
          }
          Ok(text.clone())
        };
        let (spend_pub, view_priv) = (key("spendPub")?, key("viewPriv")?);
        let admin = admin_fields()?;
        fields.insert("spendPub".to_string(), json!(spend_pub));
        fields.insert("viewPriv".to_string(), json!(view_priv));
        BridgeMessage::SetVaultKeys {
          spend_pub: spend_pub.to_lowercase(),
          view_priv: view_priv.to_lowercase(),
          admin,
        }
      }
      Some("set-limits") => {
        let hash = limits_hash(&limits_of(&input)?);
        let admin = admin_fields()?;
        fields.insert("limitsHash".to_string(), json!(hash));
        BridgeMessage::SetLimits {
          limits_hash: hash,
          admin,
        }
      }
      _ => {
        return Err(Error::other(
          "sign: kind must be rotate-signers, recovery-rotation, set-vault-keys or set-limits",
        ))
      }
    };
    fields.insert("nonce".to_string(), json!(self.state.admin_nonce.to_string()));
    fields.insert("deadline".to_string(), json!(deadline.to_string()));
    fields.insert("epoch".to_string(), json!(self.state.epoch.to_string()));
    let digest = self.evm.digest(&message);
    let signature = self.evm.sign(&message)?;
    self.out(&stringify(&json!({
      "primaryType": message.primary_type(),
      "message": fields,
      "digest": digest,
      "signer": self.cfg.signer_address,
      "signature": signature,
    })));
    Ok(0)
  }

  fn release_payout(&self, rest: &[String]) -> Result<i32> {
    let cfg = self.cfg;
    let set_id = first(rest, "");
    let set = self
      .store
      .get_set(set_id)?
      .ok_or_else(|| Error::other("no such payout set"))?;
    let force = rest.iter().any(|a| a == "--force");
    match (&set.state, &set.conflict_txid) {
      (SetState::Conflicted, Some(conflict_txid)) => {
        let vault = (self.deps.vault)(cfg)?;
        let tx = get_tx(&*vault, conflict_txid)?;
        let need = cfg.deposit_confirmations_large;
        if !tx.as_ref().is_some_and(|tx| !tx.in_pool && tx.confirmations >= need) {
          let have = tx.map_or(0, |tx| tx.confirmations);
          return Err(Error::other(format!(
            "the conflicting transaction has {have} confirmations; {need} are needed before the set is certainly dead"
          )));
        }
      }
      _ => {
        if !force || !matches!(set.state, SetState::Signing | SetState::Signed | SetState::Conflicted) {
          return Err(Error::other(format!(
            "the set is \"{}\". Only a conflicted set is released without --force; read RUNBOOK.md, \"A stuck payout\", first",
            set.state
          )));
        }
      }
    }
    let note = format!(
      "released by the operator at {}{}",
      self.now_iso(),
      if force { " (--force)" } else { "" }
    );
    self.store.release_set(set_id, SetState::Released, &note)?;
    let ids: Vec<&str> = set.plan.withdrawals.iter().map(|w| w.id.as_str()).collect();
    self.out(&format!(
      "released: withdrawals {} can be paid by a new payout set",
      to_json(&json!(ids))
    ));
    // The oxide vault daemon keeps the inputs of a proposal it gave a signature share for reserved.
    if let Some(txset) = &set.txset {
      if set.role != SetRole::Observer {
        match (self.deps.vault)(cfg).and_then(|vault| vault.release_transfer(txset)) {
          Ok(true) => self.out("the vault backend no longer reserves the inputs of this set"),
          Ok(false) => {}
          Err(e) => self.out(&format!(
            "warning: the vault backend did not lift its reservation ({e}); run the command again when it is reachable"
          )),
        }
      }
    }
    Ok(0)
  }

  fn ledger(&self) -> Result<i32> {
    let totals = self.store.ledger_totals()?;
    let out_of_range = || Error::fail_closed("conservation ledger: amount out of range");
    let available = i128::try_from(totals.verified_in)
      .ok()
      .zip(i128::try_from(totals.signed_out).ok())
      .and_then(|(verified_in, signed_out)| verified_in.checked_sub(signed_out))
      .ok_or_else(out_of_range)?;
    let entries = self.store.ledger_entries(None)?;
    let newest: Vec<Value> = entries
      .iter()
      .skip(entries.len().saturating_sub(20))
      .map(|e| json!({ "seq": e.seq, "kind": e.kind.as_str(), "ref": e.r#ref, "amount": e.amount.to_string(), "note": e.note, "created": e.created }))
      .collect();
    self.out(&stringify(&json!({
      "verifiedIn": totals.verified_in.to_string(),
      "signedOut": totals.signed_out.to_string(),
      "available": available.to_string(),
      "newest": newest,
    })));
    Ok(0)
  }
}

/// The limits of `sign set-limits`: every value of the JSON object is read with `BigInt(value)`.
fn limits_of(input: &Value) -> Result<Limits> {
  let mut entries: IndexMap<String, JsBig> = IndexMap::new();
  match input {
    Value::Null => return Err(Error::other("Cannot convert undefined or null to object")),
    Value::Object(map) => {
      for (key, value) in map {
        entries.insert(key.clone(), js_bigint_of(value)?);
      }
    }
    Value::Array(list) => {
      for (i, value) in list.iter().enumerate() {
        entries.insert(i.to_string(), js_bigint_of(value)?);
      }
    }
    Value::String(text) => {
      for (i, c) in text.encode_utf16().enumerate() {
        entries.insert(i.to_string(), js_bigint(&String::from_utf16_lossy(&[c]))?);
      }
    }
    Value::Bool(_) | Value::Number(_) => {}
  }
  // A limit that is not given is `undefined` for the bridge client.
  let missing = || Error::other("Cannot convert undefined to a BigInt");
  let big = |name: &str| -> Result<U256> { uint_of(entries.get(name).ok_or_else(missing)?) };
  let small = |name: &str| -> Result<u64> { u64_of(entries.get(name).ok_or_else(missing)?) };
  Ok(Limits {
    supply_cap: big("supplyCap")?,
    mint_window_cap: big("mintWindowCap")?,
    mint_window: small("mintWindow")?,
    instant_mint_max: big("instantMintMax")?,
    large_mint_delay: small("largeMintDelay")?,
    min_deposit: big("minDeposit")?,
    min_withdrawal: big("minWithdrawal")?,
  })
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

  #[test]
  fn numbers_as_javascript_reads_them() {
    assert_eq!(js_number(""), 0.0);
    assert_eq!(js_number("  12 \n"), 12.0);
    assert_eq!(js_number("1e3"), 1000.0);
    assert_eq!(js_number(".5"), 0.5);
    assert_eq!(js_number("5."), 5.0);
    assert_eq!(js_number("-7"), -7.0);
    assert_eq!(js_number("+7"), 7.0);
    assert_eq!(js_number("0x10"), 16.0);
    assert_eq!(js_number("0b101"), 5.0);
    assert_eq!(js_number("Infinity"), f64::INFINITY);
    for bad in [
      "abc", "1 2", "inf", "nan", "infinity", "-0x10", "1e", ".", "1_000", "12px", "e5", "--1",
    ] {
      assert!(js_number(bad).is_nan(), "{bad}");
    }
  }

  #[test]
  fn big_integers_as_javascript_reads_them() {
    let big = |t: &str| js_bigint(t).unwrap().to_string();
    assert_eq!(big(""), "0");
    assert_eq!(big(" 42 "), "42");
    assert_eq!(big("-5"), "-5");
    assert_eq!(big("+5"), "5");
    assert_eq!(big("0x1f"), "31");
    assert_eq!(big("0o17"), "15");
    assert_eq!(big("0b11"), "3");
    assert_eq!(big("007"), "7");
    for bad in ["abc", "1.5", "1e3", "-0x1", "0x", "1n", "٣"] {
      assert_eq!(
        js_bigint(bad).unwrap_err().to_string(),
        format!("Cannot convert {bad} to a BigInt")
      );
    }
    assert_eq!(
      js_bigint_of_number(1.5).unwrap_err().to_string(),
      "The number 1.5 cannot be converted to a BigInt because it is not an integer"
    );
    assert_eq!(
      js_bigint_of_number(f64::NAN).unwrap_err().to_string(),
      "The number NaN cannot be converted to a BigInt because it is not an integer"
    );
    assert_eq!(js_bigint_of_number(1e21).unwrap().to_string(), "1000000000000000000000");
    assert_eq!(
      js_bigint_of_number(9_007_199_254_740_993.0).unwrap().to_string(),
      "9007199254740992"
    );
    assert_eq!(js_bigint_of_number(-3.0).unwrap().to_string(), "-3");
  }

  #[test]
  fn dates_as_javascript_prints_them() {
    assert_eq!(iso(0).unwrap(), "1970-01-01T00:00:00.000Z");
    assert_eq!(iso(1_700_000_600).unwrap(), "2023-11-14T22:23:20.000Z");
    assert_eq!(iso(253_402_300_800).unwrap(), "+010000-01-01T00:00:00.000Z");
    assert_eq!(iso(8_640_000_000_001).unwrap_err().to_string(), "Invalid time value");
    assert_eq!(iso(i64::MAX).unwrap_err().to_string(), "Invalid time value");
  }
}
