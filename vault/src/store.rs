// SPDX-License-Identifier: GPL-3.0-or-later
//! What the daemon keeps on disk, all under the configured data directory and nowhere else:
//!
//! - `keys.json`: this signer's key share (secret) and the public vault keys. Written once, when a
//!   key ceremony is confirmed; never rewritten.
//! - `state.json`: scan position, the vault's outputs, verified key-image shares, the record of
//!   proposals a signature share was given for, and signed transactions. Nothing in it is secret.
//!
//! No nonce or preprocess is ever written to disk: see `sign.rs`.
//!
//! Files are replaced atomically (temporary file, fsync, rename), so a crash leaves either the old or
//! the new content.

use std::{
  collections::BTreeMap,
  fs,
  io::Write as _,
  path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};
use zeroize::Zeroize;

use crate::error::{internal, Error, Result};

pub const KEYS_FILE: &str = "keys.json";
pub const STATE_FILE: &str = "state.json";
/// How many recent block hashes are kept to find the fork point after a reorganisation.
pub const RECENT_BLOCKS: usize = 300;

/// The key file. `threshold_keys` is the secret; the other fields are public.
#[derive(Serialize, Deserialize)]
pub struct KeyFile {
  pub version: u32,
  pub network: String,
  pub threshold: u16,
  pub total: u16,
  pub index: u16,
  pub spend_pub: String,
  pub view_priv: String,
  /// SECRET: hex of the serialised threshold key share.
  pub threshold_keys: String,
  /// True for the share of a signer without a machine: the only kind `recovery-export` shows as a
  /// phrase. Set by the ceremony (the signer process says so) and by `recovery-restore`. Left out of the
  /// file when false.
  #[serde(default, skip_serializing_if = "std::ops::Not::not")]
  pub paper: bool,
}

impl Drop for KeyFile {
  fn drop(&mut self) {
    self.threshold_keys.zeroize();
  }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct OutputRec {
  /// One-time output public key, hex.
  pub pubkey: String,
  pub txid: String,
  pub index_in_tx: u64,
  pub global_index: u64,
  pub amount: u64,
  /// Number of the block that contains the output (genesis is 0).
  pub height: u64,
  pub block_hash: String,
  /// Subaddress index inside account 0; 0 is the primary address.
  pub minor: u32,
  /// Raw unlock time of the transaction; 0 means none.
  pub unlock_time: u64,
  pub coinbase: bool,
  /// An earlier output has the same one-time key (burning bug): never spendable, never credited.
  pub duplicate: bool,
  /// Hex of the scanner's own record of the output, needed to spend it.
  pub wallet_output: String,
  /// Known once shares of `threshold` signers were verified and combined.
  pub key_image: Option<String>,
  /// Verified key-image shares by participant index (hex points).
  pub ki_shares: BTreeMap<u16, String>,
  /// The transaction that spent the output, once it is in a block this daemon scanned.
  pub spend: Option<SpendRec>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct SpendRec {
  pub txid: String,
  pub height: u64,
  pub fee: u64,
}

/// A proposal this signer gave a signature share for. Its inputs stay reserved for that proposal.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct SignedRec {
  pub proposal_id: String,
  pub inputs: Vec<String>,
}

/// A transaction this daemon completed. Kept so that it can be broadcast again after a restart.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct TxRec {
  pub proposal_id: String,
  pub txid: String,
  pub tx: String,
  pub proposal: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct State {
  pub version: u32,
  /// Number of the next block to scan.
  pub scan_next: u64,
  /// The block scanning started at when the key was stored. It never changes, so that a share restored
  /// from paper can scan from the same block. `None` in a state file written before this field existed.
  #[serde(default)]
  pub scan_start: Option<u64>,
  /// (block number, block hash) of the most recently scanned blocks, oldest first.
  pub recent: Vec<(u64, String)>,
  /// Subaddresses 1..=this are scanned for.
  pub subaddresses: u32,
  pub outputs: Vec<OutputRec>,
  pub signed: Vec<SignedRec>,
  pub txs: Vec<TxRec>,
}

impl State {
  pub fn new(scan_next: u64) -> State {
    State {
      version: 1,
      scan_next,
      scan_start: Some(scan_next),
      recent: vec![],
      subaddresses: 0,
      outputs: vec![],
      signed: vec![],
      txs: vec![],
    }
  }
}

pub struct Store {
  dir: PathBuf,
}

impl Store {
  pub fn open(dir: &Path) -> Result<Store> {
    fs::create_dir_all(dir).map_err(|e| internal(format!("cannot create the data directory: {e}")))?;
    restrict_dir(dir)?;
    Ok(Store { dir: dir.to_path_buf() })
  }

  fn path(&self, name: &str) -> PathBuf {
    self.dir.join(name)
  }

  fn read(&self, name: &str) -> Result<Option<Vec<u8>>> {
    match fs::read(self.path(name)) {
      Ok(bytes) => Ok(Some(bytes)),
      Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
      Err(e) => Err(internal(format!("cannot read {name}: {e}"))),
    }
  }

  fn write_atomic(&self, name: &str, bytes: &[u8]) -> Result<()> {
    let tmp = self.path(&format!("{name}.tmp"));
    let io = |e: std::io::Error| -> Error { internal(format!("cannot write {name}: {e}")) };
    {
      let mut file = open_private(&tmp).map_err(io)?;
      file.write_all(bytes).map_err(io)?;
      file.sync_all().map_err(io)?;
    }
    fs::rename(&tmp, self.path(name)).map_err(io)?;
    sync_dir(&self.dir);
    Ok(())
  }

  pub fn has_keys(&self) -> bool {
    self.path(KEYS_FILE).exists()
  }

  pub fn load_keys(&self) -> Result<Option<KeyFile>> {
    let Some(mut bytes) = self.read(KEYS_FILE)? else {
      return Ok(None);
    };
    let parsed = serde_json::from_slice::<KeyFile>(&bytes);
    bytes.zeroize();
    // The parser's message could quote file content: it is not passed on.
    parsed
      .map(Some)
      .map_err(|_| internal("keys.json is not a valid key file"))
  }

  /// Writes the key file. Refuses to replace an existing one: a key share is never overwritten.
  pub fn save_keys(&self, keys: &KeyFile) -> Result<()> {
    if self.has_keys() {
      return Err(internal("keys.json already exists; a key share is never overwritten"));
    }
    let mut bytes = serde_json::to_vec_pretty(keys).map_err(|_| internal("cannot encode the key file"))?;
    let res = self.write_atomic(KEYS_FILE, &bytes);
    bytes.zeroize();
    res
  }

  pub fn load_state(&self) -> Result<Option<State>> {
    let Some(bytes) = self.read(STATE_FILE)? else {
      return Ok(None);
    };
    let state: State = serde_json::from_slice(&bytes).map_err(|e| internal(format!("state.json is not valid: {e}")))?;
    if state.version != 1 {
      return Err(internal("state.json has an unknown version"));
    }
    Ok(Some(state))
  }

  pub fn save_state(&self, state: &State) -> Result<()> {
    let bytes = serde_json::to_vec(state).map_err(|e| internal(format!("cannot encode the state: {e}")))?;
    self.write_atomic(STATE_FILE, &bytes)
  }
}

#[cfg(unix)]
fn open_private(path: &Path) -> std::io::Result<fs::File> {
  use std::os::unix::fs::OpenOptionsExt as _;
  fs::OpenOptions::new()
    .write(true)
    .create(true)
    .truncate(true)
    .mode(0o600)
    .open(path)
}

#[cfg(not(unix))]
fn open_private(path: &Path) -> std::io::Result<fs::File> {
  fs::OpenOptions::new()
    .write(true)
    .create(true)
    .truncate(true)
    .open(path)
}

#[cfg(unix)]
fn restrict_dir(dir: &Path) -> Result<()> {
  use std::os::unix::fs::PermissionsExt as _;
  fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
    .map_err(|e| internal(format!("cannot restrict the data directory to its owner: {e}")))
}

#[cfg(not(unix))]
fn restrict_dir(_dir: &Path) -> Result<()> {
  Ok(())
}

/// Makes the rename durable. Best effort: not every file system lets a directory be synced.
fn sync_dir(dir: &Path) {
  if let Ok(handle) = fs::File::open(dir) {
    let _ = handle.sync_all();
  }
}

#[cfg(test)]
#[allow(clippy::panic, clippy::unwrap_used)]
mod tests {
  use super::*;

  fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("oxmr-vault-test-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    dir
  }

  fn key_file() -> KeyFile {
    KeyFile {
      version: 1,
      network: "mainnet".to_owned(),
      threshold: 1,
      total: 1,
      index: 1,
      spend_pub: "aa".repeat(32),
      view_priv: "bb".repeat(32),
      threshold_keys: "cc".repeat(40),
      paper: false,
    }
  }

  #[test]
  fn state_round_trips_and_survives_reopening() {
    let dir = temp_dir("state");
    let store = Store::open(&dir).unwrap();
    assert_eq!(store.load_state().unwrap(), None);
    let mut state = State::new(42);
    state.signed.push(SignedRec {
      proposal_id: "p".to_owned(),
      inputs: vec!["k".to_owned()],
    });
    store.save_state(&state).unwrap();
    let again = Store::open(&dir).unwrap();
    assert_eq!(again.load_state().unwrap(), Some(state));
    fs::remove_dir_all(&dir).unwrap();
  }

  #[test]
  fn a_state_file_without_a_scan_start_still_loads() {
    let dir = temp_dir("oldstate");
    let store = Store::open(&dir).unwrap();
    assert_eq!(State::new(42).scan_start, Some(42));
    let old = br#"{"version":1,"scan_next":50,"recent":[],"subaddresses":0,"outputs":[],"signed":[],"txs":[]}"#;
    fs::write(dir.join(STATE_FILE), old).unwrap();
    let state = store.load_state().unwrap().unwrap();
    assert_eq!((state.scan_next, state.scan_start), (50, None));
    fs::remove_dir_all(&dir).unwrap();
  }

  #[test]
  fn a_key_file_is_never_overwritten() {
    let dir = temp_dir("keys");
    let store = Store::open(&dir).unwrap();
    assert!(store.load_keys().unwrap().is_none());
    store.save_keys(&key_file()).unwrap();
    assert!(store.save_keys(&key_file()).is_err());
    assert_eq!(store.load_keys().unwrap().unwrap().threshold_keys, "cc".repeat(40));
    fs::remove_dir_all(&dir).unwrap();
  }

  #[test]
  fn a_broken_key_file_is_an_error_that_does_not_quote_it() {
    let dir = temp_dir("broken");
    let store = Store::open(&dir).unwrap();
    fs::write(dir.join(KEYS_FILE), b"{\"threshold_keys\": \"SECRETSECRET\"").unwrap();
    let Err(e) = store.load_keys() else {
      panic!("a broken key file must be refused")
    };
    assert!(!e.message().contains("SECRET"));
    fs::remove_dir_all(&dir).unwrap();
  }

  #[cfg(unix)]
  #[test]
  fn files_are_private_to_the_owner() {
    use std::os::unix::fs::PermissionsExt as _;
    let dir = temp_dir("mode");
    let store = Store::open(&dir).unwrap();
    store.save_keys(&key_file()).unwrap();
    assert_eq!(
      fs::metadata(dir.join(KEYS_FILE)).unwrap().permissions().mode() & 0o777,
      0o600
    );
    assert_eq!(fs::metadata(&dir).unwrap().permissions().mode() & 0o777, 0o700);
    fs::remove_dir_all(&dir).unwrap();
  }
}
