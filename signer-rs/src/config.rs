// SPDX-License-Identifier: GPL-3.0-or-later
//! Configuration from environment variables only. A port of `signer/src/config.ts`. `load_config`
//! collects every problem and returns one `Error::Config`; the process does not start on a missing or
//! malformed value. README.md has the table.

use crate::error::{Error, Result};
use crate::eth::{address_cmp, address_of_key, get_address, is_address, ZERO_ADDRESS};
use crate::log::{Level, LEVELS};
use crate::util::{sha256_hex, MAX_SAFE_INTEGER};
use crate::xmr::Network;
use serde_json::{json, Number, Value};
use std::collections::HashMap;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PeerConfig {
  /// EIP-55 checksum form.
  pub address: String,
  pub url: String,
}

/// Which `VaultBackend` holds the Monero key share: the oxide vault daemon or monero-wallet-rpc.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VaultBackendName {
  Oxide,
  WalletRpc,
}

impl VaultBackendName {
  pub fn as_str(self) -> &'static str {
    match self {
      VaultBackendName::Oxide => "oxide",
      VaultBackendName::WalletRpc => "wallet-rpc",
    }
  }
}

const BACKENDS: [&str; 2] = ["oxide", "wallet-rpc"];

#[derive(Debug, Clone, PartialEq)]
pub struct Config {
  /// Secret. Never logged, never returned by the API. "0x" and 64 lower-case hex digits.
  pub signer_key: String,
  pub vault_backend: VaultBackendName,
  /// Oxide backend: URL of this signer's vault daemon.
  pub vault_url: String,
  /// Secret. Oxide backend: the token the vault daemon expects.
  pub vault_api_token: String,
  /// Secret. Wallet-RPC backend: password of the wallet file that holds the multisig key share.
  pub wallet_password: String,
  /// EIP-55 checksum form.
  pub signer_address: String,
  /// The other signers that have a machine and a URL. A peer that is also listed in `offline_signers`
  /// is contacted during the key ceremony only (the temporary machine that produces the recovery key).
  pub peers: Vec<PeerConfig>,
  /// Signers of the set that run no machine: a recovery key that exists only on paper (README.md,
  /// "Offline recovery key"). They count for the signer set and the threshold, hold a key share of the
  /// vault, are never contacted in the run phase and never lead a slot. May contain this signer itself
  /// (the temporary machine of the ceremony).
  pub offline_signers: Vec<String>,
  pub threshold: i64,
  pub network: Network,
  pub wallet_rpc_url: String,
  pub daemon_rpc_url: String,
  pub wallet_name: String,
  pub evm_rpc_url: String,
  pub chain_id: u64,
  pub bridge_address: Option<String>,
  pub deployments_file: Option<String>,
  pub bridge_deploy_block: u64,
  pub evm_confirmations: i64,
  /// Confirmations of the fast lane: a deposit whose block window holds less than `deposit_large_amount`.
  pub deposit_confirmations: i64,
  /// Confirmations of the slow lane.
  pub deposit_confirmations_large: i64,
  /// Piconero of vault deposits inside one window from which every deposit in it takes the slow lane.
  pub deposit_large_amount: u64,
  /// Length of the window in blocks. Never longer than `deposit_confirmations` (see deposits/rules).
  pub deposit_window_blocks: i64,
  pub payout_confirmations: i64,
  pub data_dir: String,
  pub api_host: String,
  pub api_port: i64,
  pub log_level: Level,
  pub poll_seconds: i64,
  pub audit_seconds: i64,
  pub audit_grace_seconds: i64,
  pub slot_seconds: i64,
  pub leader_skew_seconds: i64,
  pub route_margin: i64,
  pub max_fee_per_payout: u64,
  pub min_unlocked_outputs: i64,
  pub min_split_amount: u64,
  pub relayer: bool,
  pub route_rate_limit_per_hour: i64,
  pub rescan_rate_limit_per_hour: i64,
  pub signing_failure_threshold: i64,
  pub pause_on_bad_proposal: bool,
  pub require_all_peers_clear: bool,
  /// Devnet only: sign admin messages requested by a peer's operator without a local `admin approve`.
  pub auto_approve_admin: bool,
  /// After this many vetoes of one deposit the signer stops signing for it.
  pub max_mint_attempts: i64,
  /// Share of the admin delay after which a proposal the operator has not approved is cancelled (0..1).
  pub admin_veto_after: f64,
  /// Lifetime of an admin signature made or accepted by this signer, seconds.
  pub admin_signature_seconds: i64,
  pub rpc_timeout_ms: u64,
  pub peer_timeout_ms: u64,
}

/// The environment: a variable that is not in the map is not set.
pub type Env = HashMap<String, String>;

/// Chain id of the local devnet (Anvil). The only chain on which devnet-only settings are accepted.
pub const DEVNET_CHAIN_ID: u64 = 31337;

const NETWORKS: [&str; 3] = ["mainnet", "testnet", "stagenet"];

/// What JavaScript `String.prototype.trim` removes: its white space and its line terminators. (Rust's
/// `trim` differs on two characters: it removes U+0085 and keeps U+FEFF.)
fn is_js_space(c: char) -> bool {
  matches!(
    c,
    '\u{9}'..='\u{d}' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'
  )
}

fn js_trim(text: &str) -> &str {
  text.trim_matches(is_js_space)
}

/// `/^\d+$/`: one or more ASCII digits.
fn is_digits(text: &str) -> bool {
  !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit())
}

/// The value of a digit string, `None` when it does not fit in 128 bits.
fn digits_value(text: &str) -> Option<u128> {
  text.bytes().try_fold(0u128, |n, b| {
    n.checked_mul(10)?.checked_add(u128::from(b.wrapping_sub(b'0')))
  })
}

/// `/^(0(\.\d+)?|1(\.0+)?)$/`
fn is_fraction(text: &str) -> bool {
  let (head, tail) = match text.split_once('.') {
    Some((head, tail)) => (head, Some(tail)),
    None => (text, None),
  };
  match (head, tail) {
    ("0" | "1", None) => true,
    ("0", Some(tail)) => is_digits(tail),
    ("1", Some(tail)) => !tail.is_empty() && tail.bytes().all(|b| b == b'0'),
    _ => false,
  }
}

/// `new URL(text)` succeeds, the protocol is http or https, and there is no user name and no password.
fn is_http_url(text: &str) -> bool {
  match url::Url::parse(text) {
    Ok(u) => {
      (u.scheme() == "http" || u.scheme() == "https")
        && u.username().is_empty()
        && u.password().unwrap_or("").is_empty()
    }
    Err(_) => false,
  }
}

/// `text.replace(/\/+$/, '')`
fn without_trailing_slashes(text: &str) -> String {
  text.trim_end_matches('/').to_string()
}

/// JavaScript `Set` of strings: the number of different values.
fn distinct(list: &[String]) -> usize {
  let mut seen: Vec<&String> = Vec::new();
  for item in list {
    if !seen.contains(&item) {
      seen.push(item);
    }
  }
  seen.len()
}

fn to_i64(n: usize) -> i64 {
  i64::try_from(n).unwrap_or(i64::MAX)
}

/// The helpers of `loadConfig` that read one variable and note a problem.
struct Loader<'a> {
  env: &'a Env,
  read_file: &'a dyn Fn(&str) -> std::io::Result<String>,
  problems: Vec<String>,
}

impl Loader<'_> {
  fn problem(&mut self, text: impl Into<String>) {
    self.problems.push(text.into());
  }

  /// The trimmed value; an empty value counts as not set.
  fn raw(&self, name: &str) -> Option<String> {
    let v = js_trim(self.env.get(name)?);
    if v.is_empty() {
      None
    } else {
      Some(v.to_string())
    }
  }

  fn required(&mut self, name: &str) -> Option<String> {
    let v = self.raw(name);
    if v.is_none() {
      self.problem(format!("{name} is required"));
    }
    v
  }

  /// A secret given directly or as a path in NAME_FILE (exactly one of the two).
  fn secret(&mut self, name: &str) -> Option<String> {
    let direct = self.raw(name);
    let file = self.raw(&format!("{name}_FILE"));
    if direct.is_some() && file.is_some() {
      self.problem(format!("set either {name} or {name}_FILE, not both"));
      return None;
    }
    if direct.is_some() {
      return direct;
    }
    let Some(file) = file else {
      self.problem(format!("{name} (or {name}_FILE) is required"));
      return None;
    };
    match (self.read_file)(&file) {
      Ok(content) => {
        let text = js_trim(&content);
        if text.is_empty() {
          self.problem(format!("{name}_FILE points to an empty file"));
          None
        } else {
          Some(text.to_string())
        }
      }
      Err(_) => {
        self.problem(format!("{name}_FILE cannot be read"));
        None
      }
    }
  }

  /// An integer of `min..=max`. Without a fallback the variable is required.
  fn int(&mut self, name: &str, fallback: Option<i64>, min: i64, max: i64) -> i64 {
    let v = if fallback.is_none() {
      self.required(name)
    } else {
      self.raw(name)
    };
    let Some(v) = v else { return fallback.unwrap_or(min) };
    // `Number(v)` is a safe integer exactly when the digits give a value of at most 2^53 - 1.
    let n = if is_digits(&v) {
      digits_value(&v)
        .and_then(|n| i64::try_from(n).ok())
        .filter(|n| *n <= MAX_SAFE_INTEGER)
    } else {
      None
    };
    match n {
      Some(n) if n >= min && n <= max => n,
      _ => {
        self.problem(format!("{name} must be an integer between {min} and {max}"));
        fallback.unwrap_or(min)
      }
    }
  }

  fn big(&mut self, name: &str, fallback: u64, max: u64) -> u64 {
    let Some(v) = self.raw(name) else { return fallback };
    let n = if is_digits(&v) {
      digits_value(&v)
        .and_then(|n| u64::try_from(n).ok())
        .filter(|n| *n <= max)
    } else {
      None
    };
    match n {
      Some(n) => n,
      None => {
        self.problem(format!("{name} must be a non-negative integer of at most {max}"));
        fallback
      }
    }
  }

  fn fraction(&mut self, name: &str, fallback: f64) -> f64 {
    let Some(v) = self.raw(name) else { return fallback };
    match v.parse::<f64>() {
      Ok(n) if is_fraction(&v) => n,
      _ => {
        self.problem(format!("{name} must be a number between 0 and 1"));
        fallback
      }
    }
  }

  fn bool(&mut self, name: &str, fallback: bool) -> bool {
    let Some(v) = self.raw(name) else { return fallback };
    match v.as_str() {
      "true" | "1" => true,
      "false" | "0" => false,
      _ => {
        self.problem(format!("{name} must be \"true\"/\"1\" or \"false\"/\"0\""));
        fallback
      }
    }
  }

  fn url(&mut self, name: &str) -> String {
    let Some(v) = self.required(name) else {
      return String::new();
    };
    if is_http_url(&v) {
      without_trailing_slashes(&v)
    } else {
      self.problem(format!("{name} must be an http(s) URL without credentials"));
      String::new()
    }
  }

  fn address(&mut self, name: &str, value: Option<String>) -> Option<String> {
    let value = value?;
    match get_address(&value) {
      Ok(address) if is_address(&value) => Some(address),
      _ => {
        self.problem(format!("{name} must be an EVM address"));
        None
      }
    }
  }
}

/// Reads the configuration, with files (the `NAME_FILE` secrets) read from disk.
pub fn load_config_from(env: &Env) -> Result<Config> {
  // Node decodes the file as UTF-8 and puts U+FFFD where the bytes are not UTF-8.
  load_config(env, &|path| {
    Ok(String::from_utf8_lossy(&std::fs::read(path)?).into_owned())
  })
}

pub fn load_config(env: &Env, read_file: &dyn Fn(&str) -> std::io::Result<String>) -> Result<Config> {
  let mut l = Loader {
    env,
    read_file,
    problems: Vec::new(),
  };

  // --- secrets -------------------------------------------------------------------------------
  let mut signer_key = "0x".to_string();
  let mut signer_address = ZERO_ADDRESS.to_string();
  if let Some(key_text) = l.secret("SIGNER_EVM_KEY") {
    let bare = key_text.strip_prefix("0x").unwrap_or(&key_text);
    if bare.len() != 64 || !bare.bytes().all(|b| b.is_ascii_hexdigit()) {
      l.problem("SIGNER_EVM_KEY must be 32 bytes of hex");
    } else {
      signer_key = format!("0x{}", bare.to_ascii_lowercase());
      match address_of_key(&signer_key) {
        Ok(address) => signer_address = address,
        Err(_) => l.problem("SIGNER_EVM_KEY is not a valid secp256k1 private key"),
      }
    }
  }
  // --- vault backend -------------------------------------------------------------------------
  let backend_text = l.raw("VAULT_BACKEND").unwrap_or_else(|| "wallet-rpc".to_string());
  if !BACKENDS.contains(&backend_text.as_str()) {
    l.problem(format!("VAULT_BACKEND must be one of {}", BACKENDS.join(", ")));
  }
  let vault_backend = if backend_text == "oxide" {
    VaultBackendName::Oxide
  } else {
    VaultBackendName::WalletRpc
  };
  let oxide = vault_backend == VaultBackendName::Oxide;
  let wallet_password = if oxide {
    String::new()
  } else {
    l.secret("WALLET_PASSWORD").unwrap_or_default()
  };
  let vault_api_token = if oxide {
    l.secret("VAULT_API_TOKEN").unwrap_or_default()
  } else {
    String::new()
  };
  // JavaScript counts UTF-16 code units.
  if oxide && !vault_api_token.is_empty() && vault_api_token.encode_utf16().count() < 32 {
    l.problem("VAULT_API_TOKEN must be at least 32 characters");
  }

  // --- signer set ----------------------------------------------------------------------------
  // A vault with ONE signer (THRESHOLD=1, no PEERS) exists only on the oxide backend. Every other set
  // names its peers and needs a majority threshold.
  let single = oxide && l.raw("THRESHOLD").as_deref() == Some("1");
  let mut peers: Vec<PeerConfig> = Vec::new();
  let peers_text = if single { l.raw("PEERS") } else { l.required("PEERS") };
  if single && peers_text.is_some() {
    l.problem("THRESHOLD=1 is a vault with a single signer: PEERS must be empty");
  }
  if let (Some(peers_text), false) = (&peers_text, single) {
    for item in peers_text.split(',').map(js_trim) {
      let (addr, peer_url) = match item.split_once('@') {
        Some((addr, peer_url)) if !addr.is_empty() => (addr, peer_url),
        _ => ("", ""),
      };
      match get_address(addr) {
        Ok(address) if is_address(addr) && is_http_url(peer_url) => peers.push(PeerConfig {
          address,
          url: without_trailing_slashes(peer_url),
        }),
        _ => {
          l.problem("PEERS must be a comma-separated list of <address>@<http(s) url>");
          break;
        }
      }
    }
    let addresses: Vec<String> = peers.iter().map(|p| p.address.clone()).collect();
    if distinct(&addresses) != peers.len() {
      l.problem("PEERS contains an address twice");
    }
    if addresses.contains(&signer_address) {
      l.problem("PEERS must not contain this signer itself");
    }
  }
  let mut offline_signers: Vec<String> = Vec::new();
  if let Some(offline_text) = l.raw("OFFLINE_SIGNERS") {
    for item in offline_text.split(',').map(js_trim) {
      match get_address(item) {
        Ok(address) if is_address(item) => offline_signers.push(address),
        _ => {
          l.problem("OFFLINE_SIGNERS must be a comma-separated list of EVM addresses");
          break;
        }
      }
    }
    if distinct(&offline_signers) != offline_signers.len() {
      l.problem("OFFLINE_SIGNERS contains an address twice");
    }
    if single {
      l.problem("THRESHOLD=1 is a vault with a single signer: OFFLINE_SIGNERS must be empty");
    }
    if !oxide {
      l.problem("OFFLINE_SIGNERS needs VAULT_BACKEND=oxide");
    }
  }
  let mut everyone = vec![signer_address.clone()];
  everyone.extend(peers.iter().map(|p| p.address.clone()));
  everyone.extend(offline_signers.iter().cloned());
  let n = to_i64(distinct(&everyone));
  let threshold = l.int("THRESHOLD", None, if single { 1 } else { 2 }, 16);
  if n > 16 {
    l.problem("at most 16 signers are supported");
  }
  let threshold_set = l.raw("THRESHOLD").is_some();
  if !single && peers_text.is_some() && threshold_set && (threshold > n || threshold.saturating_mul(2) <= n) {
    l.problem(format!(
      "THRESHOLD must be a majority of the {n} signers and at most {n}"
    ));
  }
  // The signers with a machine must be able to sign by themselves: the offline keys are for recovery only.
  if !offline_signers.is_empty() && threshold_set && n.saturating_sub(to_i64(offline_signers.len())) < threshold {
    l.problem("OFFLINE_SIGNERS leaves fewer signers online than THRESHOLD");
  }

  let network_text = l.required("MONERO_NETWORK");
  let network = match &network_text {
    None => Network::Mainnet,
    Some(text) => Network::parse(text).unwrap_or_else(|| {
      l.problem(format!(
        "MONERO_NETWORK must be one of {} (regtest uses mainnet)",
        NETWORKS.join(", ")
      ));
      Network::Mainnet
    }),
  };
  let level_text = l.raw("LOG_LEVEL").unwrap_or_else(|| "info".to_string());
  let log_level = Level::parse(&level_text).unwrap_or_else(|| {
    l.problem(format!("LOG_LEVEL must be one of {}", LEVELS.join(", ")));
    Level::Info
  });

  let slot_seconds = l.int("SLOT_SECONDS", Some(120), 5, 86_400);
  let leader_skew_seconds = l.int("LEADER_SKEW_SECONDS", Some(2), 0, 3_600);
  if leader_skew_seconds.saturating_mul(2) >= slot_seconds {
    l.problem("LEADER_SKEW_SECONDS must be below half of SLOT_SECONDS");
  }

  let wallet_name = l.raw("WALLET_NAME").unwrap_or_else(|| "vault".to_string());
  if wallet_name.is_empty()
    || wallet_name.len() > 64
    || !wallet_name
      .bytes()
      .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
  {
    l.problem("WALLET_NAME may only contain letters, digits, \".\", \"_\" and \"-\"");
  }

  // S-1: `Pending -> Paid` on the bridge is final, so a payout waits as long as a deposit before it counts
  // as paid. Only the local devnet (chain id 31337) may use less than 10.
  let chain_id = u64::try_from(l.int("EVM_CHAIN_ID", None, 1, MAX_SAFE_INTEGER)).unwrap_or(1);
  let deposit_confirmations = l.int("DEPOSIT_CONFIRMATIONS", Some(10), 10, 10_000);
  // The slow lane is never shorter than the fast one. The window is never longer than the fast lane: then
  // every block of every window around a deposit exists before the deposit can be attested, and the lane
  // is decided from the chain alone (deposits/rules).
  let deposit_confirmations_large = l.int(
    "DEPOSIT_CONFIRMATIONS_LARGE",
    Some(deposit_confirmations.max(30)),
    10,
    10_000,
  );
  if deposit_confirmations_large < deposit_confirmations {
    l.problem("DEPOSIT_CONFIRMATIONS_LARGE must not be below DEPOSIT_CONFIRMATIONS");
  }
  let deposit_window_blocks = l.int("DEPOSIT_WINDOW_BLOCKS", Some(10), 1, 10_000);
  if deposit_window_blocks > deposit_confirmations {
    l.problem("DEPOSIT_WINDOW_BLOCKS must not exceed DEPOSIT_CONFIRMATIONS");
  }
  let payout_confirmations = l.int(
    "PAYOUT_CONFIRMATIONS",
    Some(deposit_confirmations),
    if chain_id == DEVNET_CHAIN_ID { 1 } else { 10 },
    10_000,
  );

  // From here on the variables are read in the order of the TypeScript object literal: the order of the
  // problems depends on it.
  let vault_url = if oxide { l.url("VAULT_URL") } else { String::new() };
  let wallet_rpc_url = if oxide {
    String::new()
  } else {
    l.url("MONERO_WALLET_RPC_URL")
  };
  let daemon_rpc_url = l.url("MONERO_DAEMON_RPC_URL");
  let evm_rpc_url = l.url("EVM_RPC_URL");
  let bridge_address_text = l.raw("BRIDGE_ADDRESS");
  let bridge_address = l.address("BRIDGE_ADDRESS", bridge_address_text);
  let deployments_file = l.raw("DEPLOYMENTS_FILE");
  let bridge_deploy_block = l.big("BRIDGE_DEPLOY_BLOCK", 0, (1u64 << 62).saturating_sub(1));
  let evm_confirmations = l.int("EVM_CONFIRMATIONS", Some(12), 0, 10_000);
  let deposit_large_amount = l.big("DEPOSIT_LARGE_AMOUNT", 50_000_000_000_000, u64::MAX);
  let data_dir = l.raw("DATA_DIR").unwrap_or_else(|| "./data".to_string());
  let api_host = l.raw("API_HOST").unwrap_or_else(|| "0.0.0.0".to_string());
  let api_port = l.int("API_PORT", Some(7100), 1, 65_535);
  let poll_seconds = l.int("POLL_INTERVAL_SECONDS", Some(10), 1, 3_600);
  let audit_seconds = l.int("AUDIT_INTERVAL_SECONDS", Some(60), 1, 86_400);
  let audit_grace_seconds = l.int("AUDIT_GRACE_SECONDS", Some(300), 0, 86_400);
  let route_margin = l.int("ROUTE_MARGIN", Some(50), 1, 100_000);
  let max_fee_per_payout = l.big("MAX_FEE_PER_PAYOUT", 5_000_000_000, u64::MAX);
  let min_unlocked_outputs = l.int("MIN_UNLOCKED_OUTPUTS", Some(3), 1, 8);
  let min_split_amount = l.big("MIN_SPLIT_AMOUNT", 100_000_000_000, u64::MAX);
  let relayer = l.bool("RELAYER_ENABLED", false);
  let route_rate_limit_per_hour = l.int("ROUTE_RATE_LIMIT_PER_HOUR", Some(10), 1, 100_000);
  let rescan_rate_limit_per_hour = l.int("RESCAN_RATE_LIMIT_PER_HOUR", Some(6), 1, 100_000);
  let signing_failure_threshold = l.int("SIGNING_FAILURE_THRESHOLD", Some(3), 1, 1_000_000);
  let pause_on_bad_proposal = l.bool("PAUSE_ON_BAD_PROPOSAL", true);
  let require_all_peers_clear = l.bool("PAYOUT_REQUIRE_ALL_PEERS", true);
  let auto_approve_admin = l.bool("AUTO_APPROVE_ADMIN", false);
  let max_mint_attempts = l.int("MAX_MINT_ATTEMPTS", Some(3), 1, 100);
  let admin_veto_after = l.fraction("ADMIN_VETO_AFTER", 0.5);
  let admin_signature_seconds = l.int("ADMIN_SIGNATURE_SECONDS", Some(3_600), 60, 604_800);
  let rpc_timeout_ms = u64::try_from(l.int("RPC_TIMEOUT_MS", Some(120_000), 1_000, 3_600_000)).unwrap_or(120_000);
  let peer_timeout_ms = u64::try_from(l.int("PEER_TIMEOUT_MS", Some(30_000), 1_000, 3_600_000)).unwrap_or(30_000);

  // S-6: automatic approval switches the admin watcher's veto off; it must never reach a network with value.
  if deposit_large_amount == 0 {
    l.problem("DEPOSIT_LARGE_AMOUNT must be at least 1");
  }
  if auto_approve_admin && chain_id != DEVNET_CHAIN_ID {
    l.problem(format!(
      "AUTO_APPROVE_ADMIN is only allowed on the local devnet (EVM_CHAIN_ID {DEVNET_CHAIN_ID})"
    ));
  }

  if !l.problems.is_empty() {
    return Err(Error::Config(l.problems));
  }
  Ok(Config {
    signer_key,
    vault_backend,
    vault_url,
    vault_api_token,
    wallet_password,
    signer_address,
    peers,
    offline_signers,
    threshold,
    network,
    wallet_rpc_url,
    daemon_rpc_url,
    wallet_name,
    evm_rpc_url,
    chain_id,
    bridge_address,
    deployments_file,
    bridge_deploy_block,
    evm_confirmations,
    deposit_confirmations,
    deposit_confirmations_large,
    deposit_large_amount,
    deposit_window_blocks,
    payout_confirmations,
    data_dir,
    api_host,
    api_port,
    log_level,
    poll_seconds,
    audit_seconds,
    audit_grace_seconds,
    slot_seconds,
    leader_skew_seconds,
    route_margin,
    max_fee_per_payout,
    min_unlocked_outputs,
    min_split_amount,
    relayer,
    route_rate_limit_per_hour,
    rescan_rate_limit_per_hour,
    signing_failure_threshold,
    pause_on_bad_proposal,
    require_all_peers_clear,
    auto_approve_admin,
    max_mint_attempts,
    admin_veto_after,
    admin_signature_seconds,
    rpc_timeout_ms,
    peer_timeout_ms,
  })
}

/// A number as `JSON.stringify` writes it (the shortest text that reads back as the same double;
/// exponent form below 1e-6 and from 1e21).
fn js_number(value: f64) -> Value {
  if !value.is_finite() {
    return Value::Null;
  }
  if value == 0.0 {
    return Value::from(0);
  }
  // Rust's exponent form has the same shortest digits: "d.ddde-n".
  let text = format!("{:e}", value.abs());
  let (mantissa, exponent) = text.split_once('e').unwrap_or((text.as_str(), "0"));
  let digits: String = mantissa.chars().filter(|c| *c != '.').collect();
  let exponent: i64 = exponent.parse().unwrap_or(0);
  let count = to_i64(digits.len());
  // The position of the decimal point, counted from the first digit.
  let point = exponent.saturating_add(1);
  let zeros = |n: i64| "0".repeat(usize::try_from(n).unwrap_or(0));
  let body = if !(-5..=21).contains(&point) {
    let (first, rest) = digits.split_at(1.min(digits.len()));
    let sign = if exponent < 0 { '-' } else { '+' };
    let fraction = if rest.is_empty() {
      String::new()
    } else {
      format!(".{rest}")
    };
    format!("{first}{fraction}e{sign}{}", exponent.unsigned_abs())
  } else if point <= 0 {
    format!("0.{}{digits}", zeros(point.saturating_neg()))
  } else if count <= point {
    format!("{digits}{}", zeros(point.saturating_sub(count)))
  } else {
    let (whole, fraction) = digits.split_at(usize::try_from(point).unwrap_or(0).min(digits.len()));
    format!("{whole}.{fraction}")
  };
  let sign = if value < 0.0 { "-" } else { "" };
  Value::Number(Number::from_string_unchecked(format!("{sign}{body}")))
}

/// The configuration without its secrets, for the start-up log line.
pub fn describe_config(c: &Config) -> Value {
  let peers: Vec<Value> = c
    .peers
    .iter()
    .map(|p| json!({ "address": p.address, "url": p.url }))
    .collect();
  // Keys in the order of the TypeScript object (the configuration without its three secrets).
  let fields = [
    ("vaultBackend", json!(c.vault_backend.as_str())),
    ("vaultUrl", json!(c.vault_url)),
    ("signerAddress", json!(c.signer_address)),
    ("peers", json!(peers)),
    ("offlineSigners", json!(c.offline_signers)),
    ("threshold", json!(c.threshold)),
    ("network", json!(c.network.as_str())),
    ("walletRpcUrl", json!(c.wallet_rpc_url)),
    ("daemonRpcUrl", json!(c.daemon_rpc_url)),
    ("walletName", json!(c.wallet_name)),
    ("evmRpcUrl", json!(c.evm_rpc_url)),
    ("chainId", json!(c.chain_id)),
    ("bridgeAddress", json!(c.bridge_address)),
    ("deploymentsFile", json!(c.deployments_file)),
    ("bridgeDeployBlock", json!(c.bridge_deploy_block.to_string())),
    ("evmConfirmations", json!(c.evm_confirmations)),
    ("depositConfirmations", json!(c.deposit_confirmations)),
    ("depositConfirmationsLarge", json!(c.deposit_confirmations_large)),
    ("depositLargeAmount", json!(c.deposit_large_amount.to_string())),
    ("depositWindowBlocks", json!(c.deposit_window_blocks)),
    ("payoutConfirmations", json!(c.payout_confirmations)),
    ("dataDir", json!(c.data_dir)),
    ("apiHost", json!(c.api_host)),
    ("apiPort", json!(c.api_port)),
    ("logLevel", json!(c.log_level.as_str())),
    ("pollSeconds", json!(c.poll_seconds)),
    ("auditSeconds", json!(c.audit_seconds)),
    ("auditGraceSeconds", json!(c.audit_grace_seconds)),
    ("slotSeconds", json!(c.slot_seconds)),
    ("leaderSkewSeconds", json!(c.leader_skew_seconds)),
    ("routeMargin", json!(c.route_margin)),
    ("maxFeePerPayout", json!(c.max_fee_per_payout.to_string())),
    ("minUnlockedOutputs", json!(c.min_unlocked_outputs)),
    ("minSplitAmount", json!(c.min_split_amount.to_string())),
    ("relayer", json!(c.relayer)),
    ("routeRateLimitPerHour", json!(c.route_rate_limit_per_hour)),
    ("rescanRateLimitPerHour", json!(c.rescan_rate_limit_per_hour)),
    ("signingFailureThreshold", json!(c.signing_failure_threshold)),
    ("pauseOnBadProposal", json!(c.pause_on_bad_proposal)),
    ("requireAllPeersClear", json!(c.require_all_peers_clear)),
    ("autoApproveAdmin", json!(c.auto_approve_admin)),
    ("maxMintAttempts", json!(c.max_mint_attempts)),
    ("adminVetoAfter", js_number(c.admin_veto_after)),
    ("adminSignatureSeconds", json!(c.admin_signature_seconds)),
    ("rpcTimeoutMs", json!(c.rpc_timeout_ms)),
    ("peerTimeoutMs", json!(c.peer_timeout_ms)),
  ];
  Value::Object(
    fields
      .into_iter()
      .map(|(key, value)| (key.to_string(), value))
      .collect(),
  )
}

/// The addresses sorted ascending by numeric value.
pub fn sort_addresses(addresses: &[String]) -> Vec<String> {
  let mut out = addresses.to_vec();
  out.sort_by(|a, b| address_cmp(a, b));
  out
}

fn is_offline(c: &Config, a: &str) -> bool {
  c.offline_signers.iter().any(|o| o.eq_ignore_ascii_case(a))
}

/// The whole signer set (with and without a machine), sorted: what the bridge must hold.
pub fn configured_signers(c: &Config) -> Vec<String> {
  let mut all: Vec<String> = Vec::new();
  for a in std::iter::once(&c.signer_address)
    .chain(c.peers.iter().map(|p| &p.address))
    .chain(c.offline_signers.iter())
  {
    if !all.contains(a) {
      all.push(a.clone());
    }
  }
  sort_addresses(&all)
}

/// The signers that run a machine, sorted: they lead slots and sign day to day.
pub fn online_signers(c: &Config) -> Vec<String> {
  configured_signers(c)
    .into_iter()
    .filter(|a| !is_offline(c, a))
    .collect()
}

/// The peers this signer talks to in the run phase.
pub fn online_peers(c: &Config) -> Vec<PeerConfig> {
  c.peers.iter().filter(|p| !is_offline(c, &p.address)).cloned().collect()
}

/// The order in which the signers are numbered for the vault's threshold scheme (participant 1, 2, ...):
/// the signers with a machine by address, then the offline ones by address. A recovery key therefore
/// keeps its number whatever its address is. That matters because its permanent address is derived from
/// the phrase, which exists only after the ceremony, while the ceremony itself runs under a throwaway
/// address on the temporary machine. Without offline signers this is the sorted signer set.
pub fn vault_participants(c: &Config) -> Vec<String> {
  let mut out = online_signers(c);
  out.extend(configured_signers(c).into_iter().filter(|a| is_offline(c, a)));
  out
}

/// Identifies a key ceremony: signer set, who of it is offline, threshold and network. Every signer of
/// the set computes the same value.
pub fn ceremony_id_of(c: &Config) -> String {
  let offline = sort_addresses(&c.offline_signers).join(",").to_lowercase();
  let tail = if offline.is_empty() {
    String::new()
  } else {
    format!("|offline:{offline}")
  };
  sha256_hex(
    format!(
      "{}|{}|{}{tail}",
      configured_signers(c).join(",").to_lowercase(),
      c.threshold,
      c.network.as_str()
    )
    .as_bytes(),
  )
}
