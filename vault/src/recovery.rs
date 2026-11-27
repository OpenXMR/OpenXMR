// SPDX-License-Identifier: GPL-3.0-or-later
//! An offline recovery key on paper.
//!
//! One signer of a t-of-n vault can exist only as 24 words written down by the owner. The words are a
//! BIP-39 English mnemonic whose 256 bits of entropy ARE the 32-byte canonical little-endian encoding
//! of that signer's secret share (a scalar of the ed25519 group). BIP-39 is used as an encoding with a
//! checksum only (entropy <-> words, the `bip39` crate); its PBKDF2 "seed" derivation is not used.
//!
//! Besides the words a restore needs public data, the "public package": threshold, signer count, the
//! group key (the vault's public spend key), the verification share of every participant, the network
//! and the block the vault's scan started at. Nothing in it is secret. It is not authenticated either:
//! a restore checks that it is consistent in itself and that the words fit it, and the operator
//! compares the restored address with the vault's known address.
//!
//! Own cryptographic glue in this file (everything else is a library call):
//! - `share_from_entropy` and the first lines of `export_phrase`: scalar bytes <-> BIP-39 entropy;
//! - `interpolate` and its use in `check_package`: Lagrange interpolation over points, which checks that
//!   all verification shares lie on one polynomial of degree threshold-1 and that it gives the group key;
//! - `restore_keys`: the rebuild of `ThresholdKeys` from (parameters, share, verification shares).

use std::{
  collections::{BTreeMap, HashMap},
  fmt::Write as _,
  io::{BufRead, Read as _, Write},
  path::{Path, PathBuf},
};

use bip39::{Language, Mnemonic};
use ciphersuite::{
  group::{
    ff::{Field as _, PrimeField as _},
    Group as _, GroupEncoding as _,
  },
  Ciphersuite,
};
use dkg::Interpolation;
use frost::{curve::Ed25519, ThresholdKeys, ThresholdParams};
use monero_wallet::address::Network;
use serde::{Deserialize, Serialize};
use subtle::ConstantTimeEq as _;
use zeroize::{Zeroize as _, Zeroizing};

use crate::{
  config::{self, network_name, OfflineConfig},
  error::{bad, internal, not_ready, refused, Result},
  keys::{self, participant, Keys, MAX_SIGNERS},
  store::{State, Store, STATE_FILE},
};

type F = <Ed25519 as Ciphersuite>::F;
type G = <Ed25519 as Ciphersuite>::G;

pub const COMMANDS: [&str; 3] = ["recovery-export", "recovery-verify", "recovery-restore"];
const WORDS: usize = 24;
/// 24 words of at most 8 letters with single spaces are 215 bytes; the rest is room for extra spaces.
const MAX_PHRASE_BYTES: usize = 512;
const MAX_PACKAGE_BYTES: u64 = 1024 * 1024;

// --- the words -----------------------------------------------------------------------------------

/// 32 bytes as 24 BIP-39 English words.
pub fn encode_phrase(entropy: &[u8; 32]) -> Result<Zeroizing<String>> {
  let mnemonic =
    Mnemonic::from_entropy_in(Language::English, entropy).map_err(|_| internal("cannot encode the recovery phrase"))?;
  let mut phrase = Zeroizing::new(String::with_capacity(MAX_PHRASE_BYTES));
  write!(phrase, "{mnemonic}").map_err(|_| internal("cannot encode the recovery phrase"))?;
  Ok(phrase)
}

/// 24 BIP-39 English words as 32 bytes. Refuses another word count, a word that is not in the list and
/// a wrong checksum. The messages name positions, never words.
pub fn decode_phrase(phrase: &str) -> Result<Zeroizing<[u8; 32]>> {
  let count = phrase.split_ascii_whitespace().count();
  if count != WORDS {
    return Err(refused(
      "recovery-phrase",
      format!("a recovery phrase has {WORDS} words, {count} were given"),
    ));
  }
  // Single spaces and lower case, so that the library gets the form it expects.
  let mut clean = Zeroizing::new(String::with_capacity(phrase.len().saturating_add(1)));
  for word in phrase.split_ascii_whitespace() {
    if !clean.is_empty() {
      clean.push(' ');
    }
    for c in word.chars() {
      clean.push(c.to_ascii_lowercase());
    }
  }
  let mnemonic = Mnemonic::parse_in_normalized(Language::English, clean.as_str()).map_err(|e| {
    let message = match e {
      bip39::Error::UnknownWord(position) => format!(
        "word {} of the recovery phrase is not in the BIP-39 English word list",
        position.saturating_add(1)
      ),
      bip39::Error::InvalidChecksum => {
        "the checksum of the recovery phrase is wrong: a word is wrong or the order is".to_owned()
      }
      _ => "this is not a BIP-39 English recovery phrase".to_owned(),
    };
    refused("recovery-phrase", message)
  })?;
  let (mut bytes, len) = mnemonic.to_entropy_array();
  let entropy = bytes
    .get(..32)
    .filter(|_| len == 32)
    .and_then(|b| <[u8; 32]>::try_from(b).ok())
    .map(Zeroizing::new);
  bytes.zeroize();
  entropy.ok_or_else(|| internal("the recovery phrase did not decode to 32 bytes"))
}

/// GLUE: the 32 bytes of a phrase as a secret share. Only the canonical encoding of a non-zero scalar
/// is accepted, so every share has exactly one phrase.
fn share_from_entropy(entropy: &[u8; 32]) -> Result<Zeroizing<F>> {
  let share = Option::<F>::from(F::from_repr(*entropy))
    .map(Zeroizing::new)
    .ok_or_else(|| {
      refused(
        "recovery-phrase",
        "the recovery phrase is valid BIP-39 but does not encode a key share (the number is out of range)",
      )
    })?;
  if bool::from(share.is_zero()) {
    return Err(refused(
      "recovery-phrase",
      "the recovery phrase encodes the number zero, which is not a key share",
    ));
  }
  Ok(share)
}

/// The public key of a share: share * G.
// Arithmetic on a curve point and a scalar of a prime field: it cannot overflow.
#[allow(clippy::arithmetic_side_effects)]
fn public_of(share: &F) -> G {
  Ed25519::generator() * *share
}

fn own_verification_share(keys: &Keys) -> Result<G> {
  let own = keys.participant()?;
  Ok(keys.threshold_keys.original_verification_share(own))
}

/// The phrase of this daemon's share. It is returned only after it was decoded again and gave the same
/// bytes and the share that belongs to this participant's verification share.
pub fn export_phrase(keys: &Keys) -> Result<Zeroizing<String>> {
  // GLUE: the canonical 32 bytes of the share are the BIP-39 entropy.
  let entropy = Zeroizing::new(keys.threshold_keys.original_secret_share().to_repr());
  let phrase = encode_phrase(&entropy)?;
  let failed = || internal("the recovery phrase failed its own check and was not shown");
  let back = decode_phrase(&phrase).map_err(|_| failed())?;
  if !bool::from(back.as_slice().ct_eq(entropy.as_slice())) {
    return Err(failed());
  }
  let share = share_from_entropy(&back).map_err(|_| failed())?;
  if public_of(&share) != own_verification_share(keys)? {
    return Err(failed());
  }
  Ok(phrase)
}

/// Succeeds only if the phrase decodes to exactly this daemon's share.
pub fn verify_phrase(keys: &Keys, phrase: &str) -> Result<()> {
  let entropy = decode_phrase(phrase)?;
  let share = share_from_entropy(&entropy)?;
  let own = Zeroizing::new(keys.threshold_keys.original_secret_share().to_repr());
  let same_bytes = bool::from(entropy.as_slice().ct_eq(own.as_slice()));
  if !same_bytes || public_of(&share) != own_verification_share(keys)? {
    return Err(refused(
      "recovery-mismatch",
      "the recovery phrase is well formed but it is not the key share of this daemon",
    ));
  }
  Ok(())
}

// --- the public package --------------------------------------------------------------------------

/// Everything a restore needs besides the words. Nothing in it is secret.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PublicPackage {
  pub version: u32,
  pub network: String,
  pub threshold: u16,
  pub total: u16,
  /// The participant whose daemon made this package. A restore of another participant names its own
  /// index with `--index`.
  pub index: u16,
  /// The vault's public spend key, hex.
  pub group_key: String,
  /// Participant index (decimal) to its verification share, hex.
  pub verification_shares: BTreeMap<u16, String>,
  /// The block the vault's scan started at; `null` if the daemon did not record it.
  pub scan_from: Option<u64>,
}

pub fn public_package(keys: &Keys, network: Network, scan_from: Option<u64>) -> Result<PublicPackage> {
  let mut verification_shares = BTreeMap::new();
  for i in 1..=keys.total {
    let share = keys.threshold_keys.original_verification_share(participant(i)?);
    verification_shares.insert(i, hex::encode(share.to_bytes()));
  }
  Ok(PublicPackage {
    version: 1,
    network: network_name(network).to_owned(),
    threshold: keys.threshold,
    total: keys.total,
    index: keys.index,
    group_key: hex::encode(keys.spend_pub),
    verification_shares,
    scan_from,
  })
}

fn package_refused(message: impl Into<String>) -> crate::error::Error {
  refused("recovery-package", message)
}

/// A public key of the package: 32 bytes of hex, canonical, in the prime-order group, not the identity.
fn point(text: &str, what: &str) -> Result<G> {
  let fail = || package_refused(format!("{what} in the public package is not a valid public key"));
  let bytes = hex::decode(text).map_err(|_| fail())?;
  if bytes.len() != 32 {
    return Err(fail());
  }
  let point = Ed25519::read_G(&mut bytes.as_slice()).map_err(|_| fail())?;
  if bool::from(point.is_identity()) {
    return Err(fail());
  }
  Ok(point)
}

/// GLUE: Lagrange interpolation "in the exponent". `first` holds the verification shares of
/// participants 1..=first.len(); the result is the value at `x` of the polynomial through them:
/// sum over i of V_i * prod over l != i of (x - l) / (i - l).
// Arithmetic on curve points and scalars of a prime field: it cannot overflow.
#[allow(clippy::arithmetic_side_effects)]
fn interpolate(first: &[G], x: u16) -> Result<G> {
  let node = |position: usize| -> Result<F> {
    let number = u64::try_from(position)
      .ok()
      .and_then(|p| p.checked_add(1))
      .ok_or_else(|| internal("participant number out of range"))?;
    Ok(F::from(number))
  };
  let x = F::from(u64::from(x));
  let mut sum = G::identity();
  for (i, share) in first.iter().enumerate() {
    let i_f = node(i)?;
    let mut numerator = F::ONE;
    let mut denominator = F::ONE;
    for l in (0..first.len()).filter(|l| *l != i) {
      let l_f = node(l)?;
      numerator *= x - l_f;
      denominator *= i_f - l_f;
    }
    // The participant numbers are distinct and far below the group order: the denominator is not zero.
    let inverse = Option::<F>::from(denominator.invert()).ok_or_else(|| internal("interpolation failed"))?;
    sum += *share * (numerator * inverse);
  }
  Ok(sum)
}

struct CheckedPackage {
  threshold: u16,
  total: u16,
  group_key: G,
  /// Verification shares of participants 1..=total, in that order.
  shares: Vec<G>,
}

/// Parses the package and checks that it is consistent in itself.
fn check_package(package: &PublicPackage, network: Network) -> Result<CheckedPackage> {
  if package.version != 1 {
    return Err(package_refused("the public package has an unknown version"));
  }
  if package.network != network_name(network) {
    return Err(package_refused(format!(
      "the public package is for network {}, this command is configured for {}",
      package.network,
      network_name(network)
    )));
  }
  let (threshold, total) = (package.threshold, package.total);
  if !(1..=MAX_SIGNERS).contains(&total) {
    return Err(package_refused(format!(
      "the public package must name between 1 and {MAX_SIGNERS} signers"
    )));
  }
  if threshold == 0 || threshold > total {
    return Err(package_refused(
      "the threshold of the public package must be between 1 and its number of signers",
    ));
  }
  if total > 1 && threshold < 2 {
    // As in a ceremony: a 1-of-n key would let any single signer spend alone.
    return Err(package_refused(
      "the threshold of a key with several signers must be at least 2",
    ));
  }
  if package.verification_shares.len() != usize::from(total) {
    return Err(package_refused(
      "the public package must hold exactly one verification share per signer",
    ));
  }
  let mut shares = Vec::with_capacity(usize::from(total));
  for i in 1..=total {
    let text = package
      .verification_shares
      .get(&i)
      .ok_or_else(|| package_refused(format!("the verification share of participant {i} is missing")))?;
    shares.push(point(text, &format!("the verification share of participant {i}"))?);
  }
  let group_key = point(&package.group_key, "the group key")?;

  // GLUE: every share must lie on the polynomial through the first `threshold` shares, and that
  // polynomial must give the group key at 0.
  let first = shares
    .get(..usize::from(threshold))
    .ok_or_else(|| internal("too few verification shares"))?;
  if interpolate(first, 0)? != group_key {
    return Err(package_refused(
      "the public package is inconsistent: its verification shares do not give its group key",
    ));
  }
  // The degree is exactly threshold-1: one share less must not already determine the polynomial
  // (otherwise the package states a higher threshold than the key has).
  if let Some((last, fewer)) = first.split_last().filter(|(_, fewer)| !fewer.is_empty()) {
    if interpolate(fewer, threshold)? == *last {
      return Err(package_refused(
        "the public package is inconsistent: its threshold is higher than the one its verification shares have",
      ));
    }
  }
  for (position, share) in shares.iter().enumerate().skip(usize::from(threshold)) {
    let x = u16::try_from(position)
      .ok()
      .and_then(|p| p.checked_add(1))
      .ok_or_else(|| internal("participant number out of range"))?;
    if interpolate(first, x)? != *share {
      return Err(package_refused(format!(
        "the public package is inconsistent: the verification share of participant {x} does not fit the others"
      )));
    }
  }
  Ok(CheckedPackage {
    threshold,
    total,
    group_key,
    shares,
  })
}

/// GLUE: rebuilds the key share of participant `index` (the package's own index if `None`) from the
/// words and the public package, exactly as the key ceremony left it.
pub fn restore_keys(phrase: &str, package: &PublicPackage, index: Option<u16>, network: Network) -> Result<Keys> {
  let checked = check_package(package, network)?;
  let index = index.unwrap_or(package.index);
  if index == 0 || index > checked.total {
    return Err(refused(
      "recovery-index",
      format!(
        "participant {index} does not exist in a vault of {} signers",
        checked.total
      ),
    ));
  }
  let entropy = decode_phrase(phrase)?;
  let share = share_from_entropy(&entropy)?;
  let expected = checked
    .shares
    .get(usize::from(index).saturating_sub(1))
    .ok_or_else(|| internal("verification share missing"))?;
  if public_of(&share) != *expected {
    return Err(refused(
      "recovery-mismatch",
      format!(
        "the recovery phrase is not the key share of participant {index} of this public package \
         (name the participant with --index if another signer's daemon made the package)"
      ),
    ));
  }
  let params = ThresholdParams::new(checked.threshold, checked.total, participant(index)?)
    .map_err(|e| package_refused(format!("invalid parameters: {e}")))?;
  let mut verification_shares = HashMap::new();
  for (i, point) in (1..=checked.total).zip(checked.shares.iter()) {
    verification_shares.insert(participant(i)?, *point);
  }
  // PedPoP and the 1-of-1 dealer both make keys with Lagrange interpolation; so does this.
  let threshold_keys = ThresholdKeys::<Ed25519>::new(params, Interpolation::Lagrange, share, verification_shares)
    .map_err(|e| package_refused(format!("the key share cannot be rebuilt: {e}")))?;
  // The library computes the group key from the shares on its own; it must agree with the package.
  if threshold_keys.group_key() != checked.group_key {
    return Err(package_refused(
      "the public package is inconsistent: its verification shares do not give its group key",
    ));
  }
  keys::build(threshold_keys, network)
}

// --- the commands --------------------------------------------------------------------------------

pub struct Streams<'a> {
  pub stdin: &'a mut dyn BufRead,
  pub stdout: &'a mut dyn Write,
  pub stderr: &'a mut dyn Write,
  pub stdout_is_terminal: bool,
}

#[derive(Debug, PartialEq, Eq)]
enum Command {
  Export { allow_non_terminal: bool },
  Verify,
  Restore { package: PathBuf, index: Option<u16> },
}

const USAGE: &str = "usage:
  oxmr-vault recovery-export [--allow-non-terminal]
  oxmr-vault recovery-verify                               (the phrase on standard input)
  oxmr-vault recovery-restore --package <file> [--index <participant>]   (the phrase on standard input)
environment: VAULT_DATA_DIR (required), VAULT_NETWORK, VAULT_SCAN_FROM (restore only)";

fn parse_args(command: &str, args: &[String]) -> std::result::Result<Command, String> {
  let mut rest = args.iter();
  match command {
    "recovery-export" => {
      let mut allow_non_terminal = false;
      for arg in rest {
        if arg != "--allow-non-terminal" {
          return Err(format!("unknown argument {arg:?}"));
        }
        allow_non_terminal = true;
      }
      Ok(Command::Export { allow_non_terminal })
    }
    "recovery-verify" => match rest.next() {
      None => Ok(Command::Verify),
      Some(arg) => Err(format!("unknown argument {arg:?}")),
    },
    "recovery-restore" => {
      let mut package = None;
      let mut index = None;
      while let Some(arg) = rest.next() {
        match arg.as_str() {
          "--package" => {
            let path = rest.next().ok_or("--package needs a file")?;
            package = Some(PathBuf::from(path));
          }
          "--index" => {
            let text = rest.next().ok_or("--index needs a participant number")?;
            let number = text.parse::<u16>();
            index = Some(number.map_err(|_| "--index needs a participant number")?);
          }
          _ => return Err(format!("unknown argument {arg:?}")),
        }
      }
      let package = package.ok_or("--package <file> is required")?;
      Ok(Command::Restore { package, index })
    }
    _ => Err(format!("unknown command {command:?}")),
  }
}

/// The phrase is shown on a terminal only, unless the caller explicitly accepts another destination.
pub fn export_allowed(stdout_is_terminal: bool, allow_non_terminal: bool) -> Result<()> {
  if stdout_is_terminal || allow_non_terminal {
    return Ok(());
  }
  Err(refused(
    "not-a-terminal",
    "standard output is not a terminal; the recovery phrase is only shown on a terminal \
     (--allow-non-terminal sends it wherever standard output goes)",
  ))
}

fn out_error(_: std::io::Error) -> crate::error::Error {
  internal("cannot write to the output")
}

/// One line from standard input, in a buffer that is wiped when dropped and never reallocated.
fn read_phrase(stdin: &mut dyn BufRead) -> Result<Zeroizing<String>> {
  let limit = u64::try_from(MAX_PHRASE_BYTES)
    .ok()
    .and_then(|n| n.checked_add(1))
    .ok_or_else(|| internal("limit"))?;
  let mut line = Zeroizing::new(String::with_capacity(MAX_PHRASE_BYTES.saturating_add(8)));
  stdin
    .take(limit)
    .read_line(&mut line)
    .map_err(|_| bad("cannot read the recovery phrase from standard input"))?;
  if line.len() > MAX_PHRASE_BYTES {
    return Err(bad("the line on standard input is too long for a recovery phrase"));
  }
  if line.trim().is_empty() {
    return Err(bad("no recovery phrase on standard input"));
  }
  Ok(line)
}

fn load_keys(cfg: &OfflineConfig) -> Result<(Store, Keys)> {
  let store = Store::open(&cfg.data_dir)?;
  let file = store
    .load_keys()?
    .ok_or_else(|| not_ready("no-key", "the data directory holds no key"))?;
  let keys = keys::from_file(&file, cfg.network)?;
  Ok((store, keys))
}

fn describe(keys: &Keys) -> String {
  format!(
    "participant {} of a {}-of-{} vault, address {}",
    keys.index, keys.threshold, keys.total, keys.address
  )
}

fn export(cfg: &OfflineConfig, allow_non_terminal: bool, io: &mut Streams<'_>) -> Result<()> {
  // Decided before the key is read.
  export_allowed(io.stdout_is_terminal, allow_non_terminal)?;
  let (_, keys) = load_keys(cfg)?;
  // Only the share of a signer without a machine is ever written down. The shares of the machines have
  // no paper copy: a lost machine is replaced through the recovery key, not from a backup.
  if !keys.paper {
    return Err(refused(
      "not-a-recovery-key",
      "this daemon holds the share of a signer with a machine; only the share of an offline recovery key \
       (made by a ceremony that named it so) is shown as a phrase",
    ));
  }
  let phrase = export_phrase(&keys)?;
  if !io.stdout_is_terminal {
    writeln!(
      io.stderr,
      "warning: standard output is not a terminal; the recovery phrase goes wherever it goes"
    )
    .map_err(out_error)?;
  }
  writeln!(io.stdout, "{}", phrase.as_str()).map_err(out_error)?;
  io.stdout.flush().map_err(out_error)?;
  writeln!(
    io.stderr,
    "these 24 words are the key share of {}; they were checked against the stored share",
    describe(&keys)
  )
  .map_err(out_error)
}

fn verify(cfg: &OfflineConfig, io: &mut Streams<'_>) -> Result<()> {
  let (store, keys) = load_keys(cfg)?;
  let phrase = read_phrase(io.stdin)?;
  verify_phrase(&keys, &phrase)?;
  let scan_from = store.load_state()?.and_then(|state| state.scan_start);
  let package = public_package(&keys, cfg.network, scan_from)?;
  let json = serde_json::to_string_pretty(&package).map_err(|_| internal("cannot encode the public package"))?;
  writeln!(io.stdout, "{json}").map_err(out_error)?;
  io.stdout.flush().map_err(out_error)?;
  writeln!(
    io.stderr,
    "recovery phrase verified: it restores the key share of {}",
    describe(&keys)
  )
  .map_err(out_error)
}

fn read_package(path: &Path) -> Result<PublicPackage> {
  let file = std::fs::File::open(path).map_err(|e| bad(format!("cannot open the public package: {e}")))?;
  let mut bytes = Vec::new();
  file
    .take(MAX_PACKAGE_BYTES.saturating_add(1))
    .read_to_end(&mut bytes)
    .map_err(|e| bad(format!("cannot read the public package: {e}")))?;
  if !u64::try_from(bytes.len()).is_ok_and(|n| n <= MAX_PACKAGE_BYTES) {
    return Err(bad("the public package file is too large"));
  }
  serde_json::from_slice(&bytes).map_err(|_| package_refused("the file is not a public package"))
}

fn restore(cfg: &OfflineConfig, package: &Path, index: Option<u16>, io: &mut Streams<'_>) -> Result<()> {
  let store = Store::open(&cfg.data_dir)?;
  if store.has_keys() || store.load_state()?.is_some() {
    return Err(refused(
      "key-exists",
      "the data directory already holds a key or a scan state; a key share is never replaced",
    ));
  }
  let package = read_package(package)?;
  let phrase = read_phrase(io.stdin)?;
  let mut keys = restore_keys(&phrase, &package, index, cfg.network)?;
  drop(phrase);
  // What comes from paper is a recovery key.
  keys.paper = true;
  // The vault's original start, so that outputs received before the restore are found. If the
  // environment names a block too, the earlier of the two is used: scanning too much costs time,
  // scanning too little loses outputs.
  let scan_from = match (package.scan_from, cfg.scan_from) {
    (Some(a), Some(b)) => a.min(b),
    (Some(n), None) | (None, Some(n)) => n,
    (None, None) => {
      return Err(refused(
        "recovery-scan-start",
        "the public package does not say where the vault's scan started; set VAULT_SCAN_FROM to a block \
         at or before the vault's first deposit",
      ));
    }
  };
  // As after a ceremony: the state first, then the key file, which is never overwritten.
  store.save_state(&State::new(scan_from))?;
  if let Err(e) = store.save_keys(&keys::to_file(&keys, cfg.network)) {
    let _ = std::fs::remove_file(cfg.data_dir.join(STATE_FILE));
    return Err(e);
  }
  let summary = serde_json::json!({
    "restored": true,
    "threshold": keys.threshold,
    "total": keys.total,
    "index": keys.index,
    "address": keys.address,
    "spendPub": hex::encode(keys.spend_pub),
    "scanFrom": scan_from,
  });
  writeln!(io.stdout, "{summary}").map_err(out_error)?;
  io.stdout.flush().map_err(out_error)?;
  writeln!(
    io.stderr,
    "key share restored: {}, scanning from block {scan_from}. Compare the address with the vault's known address.",
    describe(&keys)
  )
  .map_err(out_error)
}

/// Runs one `recovery-*` command. Exit code: 0 done, 1 refused or failed, 2 wrong usage or environment.
pub fn run(command: &str, args: &[String], env: &HashMap<String, String>, io: &mut Streams<'_>) -> u8 {
  let parsed = match parse_args(command, args) {
    Ok(parsed) => parsed,
    Err(problem) => {
      let _ = writeln!(io.stderr, "oxmr-vault {command}: {problem}\n{USAGE}");
      return 2;
    }
  };
  let cfg = match config::load_offline(env) {
    Ok(cfg) => cfg,
    Err(problems) => {
      for problem in problems {
        let _ = writeln!(io.stderr, "oxmr-vault {command}: {problem}");
      }
      return 2;
    }
  };
  let result = match &parsed {
    Command::Export { allow_non_terminal } => export(&cfg, *allow_non_terminal, io),
    Command::Verify => verify(&cfg, io),
    Command::Restore { package, index } => restore(&cfg, package, *index, io),
  };
  match result {
    Ok(()) => 0,
    Err(e) => {
      // Error messages are built from public values only.
      let _ = writeln!(io.stderr, "oxmr-vault {command}: {e}");
      1
    }
  }
}

#[cfg(test)]
#[allow(
  clippy::panic,
  clippy::unwrap_used,
  clippy::indexing_slicing,
  clippy::arithmetic_side_effects
)]
mod tests {
  use super::*;
  use crate::{error::Error, keys::tests_support::run_ceremony, store::KEYS_FILE};

  const NET: Network = Network::Mainnet;

  fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("oxmr-vault-test-recovery-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    dir
  }

  fn env_for(dir: &Path) -> HashMap<String, String> {
    [("VAULT_DATA_DIR".to_owned(), dir.to_str().unwrap().to_owned())]
      .into_iter()
      .collect()
  }

  /// Runs a command with the given standard input; returns (exit code, stdout, stderr).
  fn cli(
    command: &str,
    args: &[&str],
    env: &HashMap<String, String>,
    input: &str,
    terminal: bool,
  ) -> (u8, String, String) {
    let args: Vec<String> = args.iter().map(|a| (*a).to_owned()).collect();
    let mut stdin = input.as_bytes();
    let (mut out, mut err) = (Vec::new(), Vec::new());
    let code = run(
      command,
      &args,
      env,
      &mut Streams {
        stdin: &mut stdin,
        stdout: &mut out,
        stderr: &mut err,
        stdout_is_terminal: terminal,
      },
    );
    (code, String::from_utf8(out).unwrap(), String::from_utf8(err).unwrap())
  }

  fn share_hex(keys: &Keys) -> String {
    hex::encode(keys.threshold_keys.original_secret_share().to_repr())
  }

  fn refusal<T>(result: Result<T>) -> Error {
    match result {
      Ok(_) => panic!("this must be refused"),
      Err(e) => e,
    }
  }

  /// An error may be shown and logged: it must not hold any of the secrets.
  fn assert_silent(e: &Error, secrets: &[&str]) {
    let text = format!("{e} | {e:?} | {}", e.message());
    for secret in secrets {
      assert!(!text.contains(secret), "an error message leaks a secret");
    }
  }

  fn code_of(result: Result<Keys>, code: &str, secrets: &[&str]) {
    let e = refusal(result);
    assert_eq!(e.code(), code, "{e}");
    assert_silent(&e, secrets);
  }

  /// Stores a participant's key as a finished ceremony would for a signer without a machine.
  fn daemon_dir(name: &str, keys: &Keys, scan_from: u64) -> PathBuf {
    machine_or_paper_dir(name, keys, scan_from, true)
  }

  fn machine_or_paper_dir(name: &str, keys: &Keys, scan_from: u64, paper: bool) -> PathBuf {
    let dir = temp_dir(name);
    let store = Store::open(&dir).unwrap();
    store.save_state(&State::new(scan_from)).unwrap();
    let mut file = keys::to_file(keys, NET);
    file.paper = paper;
    store.save_keys(&file).unwrap();
    dir
  }

  #[test]
  fn the_share_of_a_signer_with_a_machine_is_never_shown_as_a_phrase() {
    let all = run_ceremony(2, 3);
    let phrase = export_phrase(&all[0]).unwrap();
    let dir = machine_or_paper_dir("machine", &all[0], 5, false);
    // the key file of a machine does not carry the field at all
    let text = std::fs::read_to_string(dir.join(KEYS_FILE)).unwrap();
    assert!(!text.contains("paper"));
    for (args, terminal) in [
      (vec![], true),
      (vec!["--allow-non-terminal"], false),
      (vec!["--allow-non-terminal"], true),
    ] {
      let (code, out, err) = cli("recovery-export", &args, &env_for(&dir), "", terminal);
      assert_eq!((code, out.as_str()), (1, ""));
      assert!(err.contains("not-a-recovery-key"));
      assert!(!err.contains(phrase.as_str()) && !err.contains(&share_hex(&all[0])));
    }
    // a restored key is a recovery key: its file says so and it can be shown again
    let scratch = temp_dir("machine-scratch");
    std::fs::create_dir_all(&scratch).unwrap();
    let package_file = scratch.join("package.json");
    let package = public_package(&all[0], NET, Some(5)).unwrap();
    std::fs::write(&package_file, serde_json::to_vec(&package).unwrap()).unwrap();
    let data = scratch.join("data");
    let (code, _, err) = cli(
      "recovery-restore",
      &["--package", package_file.to_str().unwrap()],
      &env_for(&data),
      &phrase,
      false,
    );
    assert_eq!(code, 0, "{err}");
    let restored = std::fs::read_to_string(data.join(KEYS_FILE)).unwrap();
    assert!(restored.contains("\"paper\":true") || restored.contains("\"paper\": true"));
    let (code, out, _) = cli("recovery-export", &[], &env_for(&data), "", true);
    assert_eq!((code, out.trim()), (0, phrase.as_str()));
    for dir in [dir, scratch] {
      std::fs::remove_dir_all(dir).unwrap();
    }
  }

  const VECTORS: [(&str, &str); 4] = [
    (
      "0000000000000000000000000000000000000000000000000000000000000000",
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon \
       abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art",
    ),
    (
      "7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f",
      "legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth useful legal \
       winner thank year wave sausage worth title",
    ),
    (
      "8080808080808080808080808080808080808080808080808080808080808080",
      "letter advice cage absurd amount doctor acoustic avoid letter advice cage absurd amount doctor acoustic \
       avoid letter advice cage absurd amount doctor acoustic bless",
    ),
    (
      "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
      "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo vote",
    ),
  ];

  #[test]
  fn the_official_bip39_vectors_encode_and_decode() {
    for (entropy_hex, words) in VECTORS {
      let entropy = <[u8; 32]>::try_from(hex::decode(entropy_hex).unwrap()).unwrap();
      assert_eq!(encode_phrase(&entropy).unwrap().as_str(), words);
      assert_eq!(*decode_phrase(words).unwrap(), entropy);
      // extra spaces, a line end and capitals do not change the result
      let untidy = format!("  {}\r\n", words.to_uppercase().replace(' ', "   "));
      assert_eq!(*decode_phrase(&untidy).unwrap(), entropy);
    }
  }

  /// Export every participant's phrase, restore it into an empty directory with the public package of
  /// ANOTHER participant's daemon, and compare everything.
  fn round_trip(t: u16, n: u16) {
    let all = run_ceremony(t, n);
    let dirs: Vec<PathBuf> = all
      .iter()
      .map(|k| daemon_dir(&format!("rt{t}{n}-orig{}", k.index), k, 1234))
      .collect();
    for (position, original) in all.iter().enumerate() {
      let secret = share_hex(original);
      // the words, from the participant's own daemon
      let (code, phrase, note) = cli(
        "recovery-export",
        &["--allow-non-terminal"],
        &env_for(&dirs[position]),
        "",
        false,
      );
      assert_eq!(code, 0, "{note}");
      assert_eq!(phrase.split_whitespace().count(), 24);
      assert!(!note.contains(phrase.trim()) && !note.contains(&secret));
      assert_eq!(phrase.trim(), export_phrase(original).unwrap().as_str());

      // the public package, from the next participant's daemon (which checks ITS phrase first)
      let other = (position + 1) % all.len();
      let other_phrase = export_phrase(&all[other]).unwrap();
      let (code, package_json, note) = cli("recovery-verify", &[], &env_for(&dirs[other]), &other_phrase, false);
      assert_eq!(code, 0, "{note}");
      assert!(!package_json.contains(&secret) && !package_json.contains(&share_hex(&all[other])));
      assert!(!package_json.contains(other_phrase.as_str()) && !note.contains(other_phrase.as_str()));
      let package: PublicPackage = serde_json::from_str(&package_json).unwrap();
      assert_eq!(package.index, all[other].index);
      assert_eq!(package.scan_from, Some(1234));
      // apart from the index it is the package the participant's own daemon would give
      let mut own = public_package(original, NET, Some(1234)).unwrap();
      own.index = all[other].index;
      assert_eq!(package, own);

      // restore into an empty directory
      let fresh = temp_dir(&format!("rt{t}{n}-new{}", original.index));
      std::fs::create_dir_all(&fresh).unwrap();
      let package_file = fresh.join("package.json");
      std::fs::write(&package_file, package_json.as_bytes()).unwrap();
      let data = fresh.join("data");
      let (code, summary, note) = cli(
        "recovery-restore",
        &[
          "--package",
          package_file.to_str().unwrap(),
          "--index",
          &original.index.to_string(),
        ],
        &env_for(&data),
        &phrase,
        false,
      );
      assert_eq!(code, 0, "{note}");
      assert!(summary.contains(&original.address) && note.contains(&original.address));
      for text in [&summary, &note] {
        assert!(!text.contains(&secret) && !text.contains(phrase.trim()));
      }

      // the key file is byte for byte the one the ceremony wrote
      assert_eq!(
        std::fs::read(data.join(KEYS_FILE)).unwrap(),
        std::fs::read(dirs[position].join(KEYS_FILE)).unwrap()
      );
      #[cfg(unix)]
      {
        use std::os::unix::fs::PermissionsExt as _;
        let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!((mode(&data), mode(&data.join(KEYS_FILE))), (0o700, 0o600));
      }
      // and the daemon's own loader accepts it and gives the same key
      let store = Store::open(&data).unwrap();
      let restored = keys::from_file(&store.load_keys().unwrap().unwrap(), NET).unwrap();
      let (a, b) = (&restored.threshold_keys, &original.threshold_keys);
      assert_eq!(a.group_key(), b.group_key());
      assert_eq!(**a.original_secret_share(), **b.original_secret_share());
      for i in 1..=n {
        let p = participant(i).unwrap();
        assert_eq!(a.original_verification_share(p), b.original_verification_share(p));
      }
      assert_eq!(a.params(), b.params());
      assert_eq!(a.serialize().as_slice(), b.serialize().as_slice());
      assert_eq!(restored.address, original.address);
      assert_eq!(restored.view_priv, original.view_priv);
      assert_eq!(restored.ceremony_digest().unwrap(), original.ceremony_digest().unwrap());
      // scanning starts where the vault's scan started
      let state = store.load_state().unwrap().unwrap();
      assert_eq!((state.scan_next, state.scan_start), (1234, Some(1234)));
      // the restored daemon confirms the same words
      let (code, _, _) = cli("recovery-verify", &[], &env_for(&data), &phrase, false);
      assert_eq!(code, 0);
      std::fs::remove_dir_all(&fresh).unwrap();
    }
    for dir in dirs {
      std::fs::remove_dir_all(dir).unwrap();
    }
  }

  #[test]
  fn two_of_three_every_share_is_restored_from_paper_byte_for_byte() {
    round_trip(2, 3);
  }

  #[test]
  fn three_of_five_every_share_is_restored_from_paper_byte_for_byte() {
    round_trip(3, 5);
  }

  #[test]
  fn a_single_signer_key_is_restored_too() {
    let keys = keys::generate_single(NET).unwrap();
    let phrase = export_phrase(&keys).unwrap();
    let package = public_package(&keys, NET, Some(5)).unwrap();
    let restored = restore_keys(&phrase, &package, None, NET).unwrap();
    assert_eq!(
      restored.threshold_keys.serialize().as_slice(),
      keys.threshold_keys.serialize().as_slice()
    );
  }

  #[test]
  fn a_malformed_phrase_is_refused() {
    let all = run_ceremony(2, 3);
    let keys = &all[2];
    let package = public_package(&all[0], NET, Some(1)).unwrap();
    let phrase = export_phrase(keys).unwrap();
    let secret = share_hex(keys);
    let secrets = [phrase.as_str(), secret.as_str()];
    let words: Vec<&str> = phrase.split(' ').collect();
    let restore = |text: &str| restore_keys(text, &package, Some(3), NET);
    assert!(restore(&phrase).is_ok());

    // wrong checksum: the last word is replaced by the one that differs in a checksum bit only
    let list = Language::English.word_list();
    let last = list.iter().position(|w| *w == words[23]).unwrap();
    let mut swapped = words.clone();
    swapped[23] = list[last ^ 1];
    let swapped = swapped.join(" ");
    code_of(restore(&swapped), "recovery-phrase", &secrets);
    let e = refusal(restore(&swapped));
    assert!(e.message().contains("checksum"));
    assert_silent(&refusal(verify_phrase(keys, &swapped)), &secrets);

    // a word that is not in the list
    let mut unknown = words.clone();
    unknown[4] = "xylophonist";
    let unknown = unknown.join(" ");
    let e = refusal(restore(&unknown));
    assert_eq!(e.code(), "recovery-phrase");
    assert!(e.message().contains("word 5") && !e.message().contains("xylophonist"));
    assert_silent(&e, &secrets);
    assert!(verify_phrase(keys, &unknown).is_err());

    // 12 and 23 words, also a 12-word phrase that is valid BIP-39
    for short in [
      words[..12].join(" "),
      words[..23].join(" "),
      format!("{}about", "abandon ".repeat(11)),
      String::new(),
      format!("{} {}", phrase.as_str(), words[0]),
    ] {
      let e = refusal(restore(&short));
      assert_eq!(e.code(), "recovery-phrase");
      assert!(e.message().contains("24 words"));
      assert_silent(&e, &secrets);
      assert!(verify_phrase(keys, &short).is_err());
      assert!(decode_phrase(&short).is_err());
    }

    // valid BIP-39 that is not a canonical scalar (ff..), and the zero scalar
    for (vector, part) in [(VECTORS[3].1, "out of range"), (VECTORS[0].1, "zero")] {
      assert!(decode_phrase(vector).is_ok());
      let e = refusal(restore(vector));
      assert_eq!(e.code(), "recovery-phrase");
      assert!(e.message().contains(part), "{e}");
      let e = refusal(verify_phrase(keys, vector));
      assert_eq!(e.code(), "recovery-phrase");
    }
    // 7f.. and 80.. are above the group order as well
    assert!(restore(VECTORS[1].1).is_err() && restore(VECTORS[2].1).is_err());
  }

  #[test]
  fn a_phrase_that_does_not_fit_the_package_is_refused() {
    let all = run_ceremony(2, 3);
    let package = public_package(&all[0], NET, Some(1)).unwrap();
    let phrase3 = export_phrase(&all[2]).unwrap();
    let phrase2 = export_phrase(&all[1]).unwrap();
    let (secret2, secret3) = (share_hex(&all[1]), share_hex(&all[2]));
    let secrets = [phrase2.as_str(), phrase3.as_str(), secret2.as_str(), secret3.as_str()];

    // the phrase of another participant
    code_of(
      restore_keys(&phrase2, &package, Some(3), NET),
      "recovery-mismatch",
      &secrets,
    );
    // the package's own index (1) is used when none is named
    code_of(
      restore_keys(&phrase3, &package, None, NET),
      "recovery-mismatch",
      &secrets,
    );
    assert!(restore_keys(&phrase3, &package, Some(3), NET).is_ok());
    // the phrase of another vault
    let foreign = run_ceremony(2, 3);
    let foreign_phrase = export_phrase(&foreign[2]).unwrap();
    code_of(
      restore_keys(&foreign_phrase, &package, Some(3), NET),
      "recovery-mismatch",
      &[foreign_phrase.as_str()],
    );
    let e = refusal(verify_phrase(&all[2], &phrase2));
    assert_eq!(e.code(), "recovery-mismatch");
    assert_silent(&e, &secrets);
    assert!(verify_phrase(&all[2], &phrase3).is_ok());

    // index 0 and an index above the signer count, named or in the package
    code_of(
      restore_keys(&phrase3, &package, Some(0), NET),
      "recovery-index",
      &secrets,
    );
    code_of(
      restore_keys(&phrase3, &package, Some(4), NET),
      "recovery-index",
      &secrets,
    );
    for index in [0, 4] {
      let mut changed = package.clone();
      changed.index = index;
      code_of(restore_keys(&phrase3, &changed, None, NET), "recovery-index", &secrets);
    }
  }

  #[test]
  fn a_wrong_or_tampered_package_is_refused() {
    let all = run_ceremony(2, 3);
    let other_vault = run_ceremony(2, 3);
    let package = public_package(&all[2], NET, Some(1)).unwrap();
    let foreign = public_package(&other_vault[0], NET, Some(1)).unwrap();
    let phrase = export_phrase(&all[2]).unwrap();
    let secret = share_hex(&all[2]);
    let secrets = [phrase.as_str(), secret.as_str()];
    let refused_with = |changed: &PublicPackage, part: &str| {
      let e = refusal(restore_keys(&phrase, changed, None, NET));
      assert_eq!(e.code(), "recovery-package", "{e}");
      assert!(e.message().contains(part), "{e}");
      assert_silent(&e, &secrets);
    };
    assert!(restore_keys(&phrase, &package, None, NET).is_ok());

    // the verification share of another participant replaced: by another signer's, by one of another vault
    for (victim, replacement) in [
      (1u16, package.verification_shares[&2].clone()),
      (2, package.verification_shares[&1].clone()),
      (1, foreign.verification_shares[&1].clone()),
      (2, foreign.verification_shares[&2].clone()),
    ] {
      let mut changed = package.clone();
      changed.verification_shares.insert(victim, replacement);
      refused_with(&changed, "inconsistent");
    }
    // the own verification share replaced (the phrase would no longer fit either)
    let mut changed = package.clone();
    changed
      .verification_shares
      .insert(3, foreign.verification_shares[&3].clone());
    refused_with(&changed, "participant 3 does not fit");

    // a different group key
    let mut changed = package.clone();
    changed.group_key = foreign.group_key.clone();
    refused_with(&changed, "do not give its group key");
    let mut changed = package.clone();
    changed.group_key = package.verification_shares[&1].clone();
    refused_with(&changed, "do not give its group key");

    // threshold above the signer count, zero, and 1 of several
    for (threshold, part) in [(4u16, "between 1 and"), (0, "between 1 and"), (1, "at least 2")] {
      let mut changed = package.clone();
      changed.threshold = threshold;
      refused_with(&changed, part);
    }
    // a 3-of-3 reading of the same shares: they lie on a line and give the same group key, but the key
    // would need three signers
    let mut changed = package.clone();
    changed.threshold = 3;
    refused_with(&changed, "threshold is higher");

    // signer count that does not match the shares; too many signers
    let mut changed = package.clone();
    changed.total = 4;
    refused_with(&changed, "one verification share per signer");
    let mut changed = package.clone();
    changed.total = 2;
    refused_with(&changed, "one verification share per signer");
    let mut changed = package.clone();
    changed.total = MAX_SIGNERS + 1;
    refused_with(&changed, "signers");
    let mut changed = package.clone();
    let third = changed.verification_shares.remove(&3).unwrap();
    changed.verification_shares.insert(7, third);
    refused_with(&changed, "participant 3 is missing");

    // malformed keys: not hex, 31 bytes, 33 bytes, the identity, the point of order 2 (0, -1), and a
    // point of the group with a point of small order added
    let with_torsion = point(&package.group_key, "k").unwrap().0 + curve25519_dalek::constants::EIGHT_TORSION[1];
    for bad_key in [
      "zz".repeat(32),
      "ab".repeat(31),
      format!("{}00", package.group_key),
      format!("01{}", "00".repeat(31)),
      format!("ec{}7f", "ff".repeat(30)),
      hex::encode(with_torsion.compress().to_bytes()),
    ] {
      let mut changed = package.clone();
      changed.verification_shares.insert(1, bad_key.clone());
      refused_with(&changed, "not a valid public key");
      let mut changed = package.clone();
      changed.group_key = bad_key;
      refused_with(&changed, "not a valid public key");
    }

    // another network, another version
    let e = refusal(restore_keys(&phrase, &package, None, Network::Stagenet));
    assert_eq!(e.code(), "recovery-package");
    let mut changed = package.clone();
    changed.version = 2;
    refused_with(&changed, "version");
  }

  #[test]
  fn interpolation_finds_every_share_and_the_group_key() {
    let all = run_ceremony(3, 5);
    let shares: Vec<G> = (1..=5)
      .map(|i| {
        all[0]
          .threshold_keys
          .original_verification_share(participant(i).unwrap())
      })
      .collect();
    assert_eq!(interpolate(&shares[..3], 0).unwrap(), all[0].threshold_keys.group_key());
    for x in 1..=5u16 {
      assert_eq!(interpolate(&shares[..3], x).unwrap(), shares[usize::from(x) - 1]);
    }
    // two points do not determine a polynomial of degree 2
    assert_ne!(interpolate(&shares[..2], 0).unwrap(), all[0].threshold_keys.group_key());
    // a package that claims a lower threshold than the shares have is refused
    let mut package = public_package(&all[0], NET, None).unwrap();
    package.threshold = 2;
    let phrase = export_phrase(&all[0]).unwrap();
    assert_eq!(
      refusal(restore_keys(&phrase, &package, None, NET)).code(),
      "recovery-package"
    );
  }

  #[test]
  fn the_phrase_is_only_shown_on_a_terminal_unless_allowed() {
    assert!(export_allowed(true, false).is_ok());
    assert!(export_allowed(true, true).is_ok());
    assert!(export_allowed(false, true).is_ok());
    let e = refusal(export_allowed(false, false));
    assert_eq!(e.code(), "not-a-terminal");

    let keys = keys::generate_single(NET).unwrap();
    let dir = daemon_dir("terminal", &keys, 9);
    let phrase = export_phrase(&keys).unwrap();
    let (code, out, err) = cli("recovery-export", &[], &env_for(&dir), "", false);
    assert_eq!((code, out.as_str()), (1, ""));
    assert!(err.contains("not-a-terminal") && !err.contains(phrase.as_str()));
    let (code, out, err) = cli("recovery-export", &[], &env_for(&dir), "", true);
    assert_eq!((code, out.trim()), (0, phrase.as_str()));
    assert!(!err.contains(phrase.as_str()) && !err.contains(&share_hex(&keys)));
    std::fs::remove_dir_all(&dir).unwrap();
  }

  #[test]
  fn restore_never_touches_a_directory_that_holds_a_key_or_a_state() {
    let all = run_ceremony(2, 3);
    let phrase = export_phrase(&all[2]).unwrap();
    let scratch = temp_dir("occupied-scratch");
    std::fs::create_dir_all(&scratch).unwrap();
    let package_file = scratch.join("package.json");
    let package = public_package(&all[0], NET, Some(7)).unwrap();
    std::fs::write(&package_file, serde_json::to_vec(&package).unwrap()).unwrap();
    let args = ["--package", package_file.to_str().unwrap(), "--index", "3"];

    // a directory with another participant's key
    let occupied = daemon_dir("occupied", &all[0], 7);
    let before = std::fs::read(occupied.join(KEYS_FILE)).unwrap();
    let (code, out, err) = cli("recovery-restore", &args, &env_for(&occupied), &phrase, false);
    assert_eq!((code, out.as_str()), (1, ""));
    assert!(err.contains("key-exists") && !err.contains(phrase.as_str()));
    assert_eq!(std::fs::read(occupied.join(KEYS_FILE)).unwrap(), before);

    // a directory with a scan state only
    let half = temp_dir("occupied-half");
    Store::open(&half).unwrap().save_state(&State::new(3)).unwrap();
    let (code, _, err) = cli("recovery-restore", &args, &env_for(&half), &phrase, false);
    assert_eq!(code, 1);
    assert!(err.contains("key-exists"));
    assert!(!half.join(KEYS_FILE).exists());

    // a refused restore leaves an empty directory empty
    let empty = temp_dir("occupied-empty");
    let wrong = export_phrase(&all[1]).unwrap();
    let (code, out, err) = cli("recovery-restore", &args, &env_for(&empty), &wrong, false);
    assert_eq!((code, out.as_str()), (1, ""));
    assert!(err.contains("recovery-mismatch") && !err.contains(wrong.as_str()));
    assert!(!empty.join(KEYS_FILE).exists() && !empty.join(STATE_FILE).exists());
    // ... and so does one without the phrase, without a package, with a broken package
    let (code, _, err) = cli("recovery-restore", &args, &env_for(&empty), "\n", false);
    assert_eq!(code, 1);
    assert!(err.contains("no recovery phrase"));
    let missing = scratch.join("missing.json");
    let (code, _, _) = cli(
      "recovery-restore",
      &["--package", missing.to_str().unwrap()],
      &env_for(&empty),
      &phrase,
      false,
    );
    assert_eq!(code, 1);
    let broken = scratch.join("broken.json");
    std::fs::write(&broken, b"{\"version\":1,\"shareOfC\":\"x\"}").unwrap();
    let (code, _, err) = cli(
      "recovery-restore",
      &["--package", broken.to_str().unwrap()],
      &env_for(&empty),
      &phrase,
      false,
    );
    assert_eq!(code, 1);
    assert!(err.contains("recovery-package"));
    assert!(!empty.join(KEYS_FILE).exists() && !empty.join(STATE_FILE).exists());

    for dir in [scratch, occupied, half, empty] {
      std::fs::remove_dir_all(dir).unwrap();
    }
  }

  #[test]
  fn the_scan_start_comes_from_the_package_or_the_environment() {
    let all = run_ceremony(2, 3);
    let phrase = export_phrase(&all[2]).unwrap();
    let scratch = temp_dir("scan");
    std::fs::create_dir_all(&scratch).unwrap();
    let cases: [(Option<u64>, Option<&str>, Option<u64>); 5] = [
      (Some(500), None, Some(500)),
      (None, Some("300"), Some(300)),
      (Some(500), Some("300"), Some(300)),
      (Some(500), Some("900"), Some(500)),
      (None, None, None),
    ];
    for (n, (in_package, in_env, expected)) in cases.into_iter().enumerate() {
      let package_file = scratch.join(format!("package{n}.json"));
      let package = public_package(&all[2], NET, in_package).unwrap();
      std::fs::write(&package_file, serde_json::to_vec(&package).unwrap()).unwrap();
      let data = scratch.join(format!("data{n}"));
      let mut env = env_for(&data);
      if let Some(text) = in_env {
        env.insert("VAULT_SCAN_FROM".to_owned(), text.to_owned());
      }
      let (code, _, err) = cli(
        "recovery-restore",
        &["--package", package_file.to_str().unwrap()],
        &env,
        &phrase,
        false,
      );
      match expected {
        Some(block) => {
          assert_eq!(code, 0, "{err}");
          let state = Store::open(&data).unwrap().load_state().unwrap().unwrap();
          assert_eq!((state.scan_next, state.scan_start), (block, Some(block)));
        }
        None => {
          assert_eq!(code, 1);
          assert!(err.contains("recovery-scan-start"));
          assert!(!data.join(KEYS_FILE).exists() && !data.join(STATE_FILE).exists());
        }
      }
    }
    std::fs::remove_dir_all(&scratch).unwrap();
  }

  #[test]
  fn commands_refuse_wrong_usage_a_missing_environment_and_a_missing_key() {
    let empty = temp_dir("usage");
    let env = env_for(&empty);
    for (command, args) in [
      ("recovery-export", vec!["--force"]),
      ("recovery-verify", vec!["extra"]),
      ("recovery-restore", vec![]),
      ("recovery-restore", vec!["--package"]),
      ("recovery-restore", vec!["--package", "p.json", "--index", "x"]),
      ("recovery-restore", vec!["--package", "p.json", "--overwrite"]),
      ("recovery-erase", vec![]),
    ] {
      let (code, out, err) = cli(command, &args, &env, "", true);
      assert_eq!((code, out.as_str()), (2, ""), "{command} {args:?}");
      assert!(err.contains("usage:"));
    }
    assert!(!empty.exists(), "wrong usage must not touch the data directory");
    let (code, _, err) = cli("recovery-verify", &[], &HashMap::new(), "", true);
    assert_eq!(code, 2);
    assert!(err.contains("VAULT_DATA_DIR"));
    // no key
    let (code, out, err) = cli("recovery-export", &[], &env, "", true);
    assert_eq!((code, out.as_str()), (1, ""));
    assert!(err.contains("no-key"));
    let (code, _, err) = cli("recovery-verify", &[], &env, VECTORS[0].1, true);
    assert_eq!(code, 1);
    assert!(err.contains("no-key"));
    // a wrong phrase for an existing key; an overlong line
    let keys = keys::generate_single(NET).unwrap();
    let dir = daemon_dir("usage-key", &keys, 1);
    let other = export_phrase(&keys::generate_single(NET).unwrap()).unwrap();
    let (code, out, err) = cli("recovery-verify", &[], &env_for(&dir), &other, true);
    assert_eq!((code, out.as_str()), (1, ""));
    assert!(err.contains("recovery-mismatch") && !err.contains(other.as_str()));
    let long = "abandon ".repeat(100);
    let (code, out, err) = cli("recovery-verify", &[], &env_for(&dir), &long, true);
    assert_eq!((code, out.as_str()), (1, ""));
    assert!(err.contains("too long"));
    // the key file of another network
    let mut stagenet = env_for(&dir);
    stagenet.insert("VAULT_NETWORK".to_owned(), "stagenet".to_owned());
    let (code, out, _) = cli("recovery-export", &[], &stagenet, "", true);
    assert_eq!((code, out.as_str()), (1, ""));
    for dir in [empty, dir] {
      let _ = std::fs::remove_dir_all(dir);
    }
  }

  #[test]
  fn the_public_package_and_the_api_answer_hold_no_secret() {
    use crate::{config::Config, vault::Vault};
    let all = run_ceremony(2, 3);
    let keys = &all[1];
    let phrase = export_phrase(keys).unwrap();
    let secret = share_hex(keys);
    let package = public_package(keys, NET, Some(42)).unwrap();
    let json = serde_json::to_string(&package).unwrap();
    assert!(!json.contains(&secret) && !json.contains(phrase.as_str()));
    assert_eq!(package.group_key, hex::encode(keys.spend_pub));
    assert_eq!(package.verification_shares.len(), 3);
    let value: serde_json::Value = serde_json::from_str(&json).unwrap();
    let mut fields: Vec<&str> = value.as_object().unwrap().keys().map(String::as_str).collect();
    fields.sort_unstable();
    assert_eq!(
      fields,
      [
        "groupKey",
        "index",
        "network",
        "scanFrom",
        "threshold",
        "total",
        "verificationShares",
        "version"
      ]
    );
    assert_eq!(
      value["verificationShares"]["2"],
      hex::encode(
        keys
          .threshold_keys
          .original_verification_share(participant(2).unwrap())
          .to_bytes()
      )
    );

    // the API call gives the same package; without a key it is not ready
    let config = |dir: &Path| Config {
      data_dir: dir.to_path_buf(),
      listen: std::net::SocketAddr::from(([127, 0, 0, 1], 7400)),
      monerod_url: "http://127.0.0.1:1".to_owned(),
      network: NET,
      api_token: Zeroizing::new("test-only-token-0123456789abcdef0123".to_owned()),
      scan_from: None,
      rpc_timeout_secs: 1,
      debug: false,
      fee_priority: monero_wallet::interface::FeePriority::Unimportant,
    };
    let runtime = tokio::runtime::Builder::new_current_thread()
      .enable_all()
      .build()
      .unwrap();
    let dir = daemon_dir("api", keys, 42);
    let mut vault = Vault::open(config(&dir)).unwrap();
    let answer = runtime
      .block_on(vault.handle("/v1/keygen/public", &serde_json::json!({})))
      .unwrap();
    assert_eq!(answer, value);
    let text = answer.to_string();
    assert!(!text.contains(&secret) && !text.contains(phrase.as_str()));
    let empty = temp_dir("api-empty");
    let mut vault = Vault::open(config(&empty)).unwrap();
    let e = refusal(runtime.block_on(vault.handle("/v1/keygen/public", &serde_json::json!({}))));
    assert_eq!((e.status(), e.code()), (409, "no-key"));
    for dir in [dir, empty] {
      std::fs::remove_dir_all(dir).unwrap();
    }
  }
}
