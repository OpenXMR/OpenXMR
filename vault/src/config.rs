// SPDX-License-Identifier: GPL-3.0-or-later
//! Configuration from environment variables only. The daemon refuses to start on a missing or
//! malformed value.

use std::{collections::HashMap, net::SocketAddr, path::PathBuf};

use monero_wallet::{address::Network, interface::FeePriority};
use zeroize::Zeroizing;

#[derive(Clone)]
pub struct Config {
  pub data_dir: PathBuf,
  pub listen: SocketAddr,
  pub monerod_url: String,
  pub network: Network,
  /// Shared secret between this daemon and its signer process. Never logged.
  pub api_token: Zeroizing<String>,
  /// First block to scan when a key is created; `None` means the chain tip at that moment.
  pub scan_from: Option<u64>,
  pub rpc_timeout_secs: u64,
  pub debug: bool,
  /// Fee tier of the node's estimate that a proposal built here uses.
  pub fee_priority: FeePriority,
}

pub const MIN_TOKEN_LEN: usize = 32;

pub fn network_name(network: Network) -> &'static str {
  match network {
    Network::Mainnet => "mainnet",
    Network::Stagenet => "stagenet",
    Network::Testnet => "testnet",
  }
}

fn parse_network(text: Option<&str>, problems: &mut Vec<String>) -> Option<Network> {
  match text {
    None | Some("mainnet") => Some(Network::Mainnet),
    Some("stagenet") => Some(Network::Stagenet),
    Some("testnet") => Some(Network::Testnet),
    Some(_) => {
      problems.push("VAULT_NETWORK must be one of mainnet, stagenet, testnet (regtest uses mainnet)".to_owned());
      None
    }
  }
}

fn parse_scan_from(text: Option<&str>, problems: &mut Vec<String>) -> Option<u64> {
  let n = text?.parse::<u64>();
  if n.is_err() {
    problems.push("VAULT_SCAN_FROM must be a block number".to_owned());
  }
  n.ok()
}

/// What the offline `recovery-*` commands need: no node, no API token, no listener.
pub struct OfflineConfig {
  pub data_dir: PathBuf,
  pub network: Network,
  pub scan_from: Option<u64>,
}

/// Parses the part of the environment the offline commands use, with the daemon's own rules.
pub fn load_offline(env: &HashMap<String, String>) -> std::result::Result<OfflineConfig, Vec<String>> {
  let mut problems = Vec::new();
  let raw = |name: &str| env.get(name).map(|v| v.trim().to_owned()).filter(|v| !v.is_empty());
  let data_dir = raw("VAULT_DATA_DIR");
  if data_dir.is_none() {
    problems.push("VAULT_DATA_DIR is required (directory for the key share and the scan state)".to_owned());
  }
  let network = parse_network(raw("VAULT_NETWORK").as_deref(), &mut problems);
  let scan_from = parse_scan_from(raw("VAULT_SCAN_FROM").as_deref(), &mut problems);
  match (data_dir, network) {
    (Some(data_dir), Some(network)) if problems.is_empty() => Ok(OfflineConfig {
      data_dir: PathBuf::from(data_dir),
      network,
      scan_from,
    }),
    _ => Err(problems),
  }
}

/// Parses the configuration. `read_file` is injected so that tests need no file system.
pub fn load(
  env: &HashMap<String, String>,
  read_file: &dyn Fn(&str) -> std::result::Result<String, String>,
) -> std::result::Result<Config, Vec<String>> {
  let mut problems = Vec::new();
  let raw = |name: &str| env.get(name).map(|v| v.trim().to_owned()).filter(|v| !v.is_empty());

  let data_dir = raw("VAULT_DATA_DIR");
  if data_dir.is_none() {
    problems.push("VAULT_DATA_DIR is required (directory for the key share and the scan state)".to_owned());
  }

  let listen_text = raw("VAULT_LISTEN").unwrap_or_else(|| "127.0.0.1:7400".to_owned());
  let listen = listen_text.parse::<SocketAddr>();
  if listen.is_err() {
    problems.push("VAULT_LISTEN must be an IP address and port, for example 127.0.0.1:7400".to_owned());
  }

  let monerod_url = raw("VAULT_MONEROD_URL");
  match &monerod_url {
    None => problems.push("VAULT_MONEROD_URL is required (the signer's own monerod RPC)".to_owned()),
    Some(url) if !(url.starts_with("http://") || url.starts_with("https://")) => {
      problems.push("VAULT_MONEROD_URL must start with http:// or https://".to_owned());
    }
    Some(_) => {}
  }

  let network = parse_network(raw("VAULT_NETWORK").as_deref(), &mut problems);

  let token = match (raw("VAULT_API_TOKEN"), raw("VAULT_API_TOKEN_FILE")) {
    (Some(_), Some(_)) => {
      problems.push("set only one of VAULT_API_TOKEN and VAULT_API_TOKEN_FILE".to_owned());
      None
    }
    (Some(token), None) => Some(token),
    (None, Some(path)) => match read_file(&path) {
      Ok(text) => Some(text.trim().to_owned()),
      Err(_) => {
        problems.push("VAULT_API_TOKEN_FILE cannot be read".to_owned());
        None
      }
    },
    (None, None) => {
      problems.push("VAULT_API_TOKEN or VAULT_API_TOKEN_FILE is required".to_owned());
      None
    }
  };
  if let Some(token) = &token {
    if token.len() < MIN_TOKEN_LEN || !token.bytes().all(|b| b.is_ascii_graphic()) {
      problems.push(format!(
        "the API token must be at least {MIN_TOKEN_LEN} printable ASCII characters without spaces"
      ));
    }
  }

  let scan_from = parse_scan_from(raw("VAULT_SCAN_FROM").as_deref(), &mut problems);

  let rpc_timeout_secs = match raw("VAULT_RPC_TIMEOUT_SECONDS") {
    None => 60,
    Some(text) => match text.parse::<u64>() {
      Ok(n) if (1..=3600).contains(&n) => n,
      _ => {
        problems.push("VAULT_RPC_TIMEOUT_SECONDS must be between 1 and 3600".to_owned());
        60
      }
    },
  };

  let fee_priority = match raw("VAULT_FEE_PRIORITY").as_deref() {
    None | Some("unimportant") => FeePriority::Unimportant,
    Some("normal") => FeePriority::Normal,
    Some("elevated") => FeePriority::Elevated,
    Some(_) => {
      problems.push("VAULT_FEE_PRIORITY must be unimportant, normal or elevated".to_owned());
      FeePriority::Unimportant
    }
  };

  let debug = match raw("VAULT_LOG_LEVEL").as_deref() {
    None | Some("info") => false,
    Some("debug") => true,
    Some(_) => {
      problems.push("VAULT_LOG_LEVEL must be info or debug".to_owned());
      false
    }
  };

  match (data_dir, listen, monerod_url, network, token) {
    (Some(data_dir), Ok(listen), Some(monerod_url), Some(network), Some(token)) if problems.is_empty() => Ok(Config {
      data_dir: PathBuf::from(data_dir),
      listen,
      monerod_url,
      network,
      api_token: Zeroizing::new(token),
      scan_from,
      rpc_timeout_secs,
      debug,
      fee_priority,
    }),
    _ => Err(problems),
  }
}

#[cfg(test)]
#[allow(clippy::panic)]
mod tests {
  use super::*;

  fn env(pairs: &[(&str, &str)]) -> HashMap<String, String> {
    pairs.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect()
  }
  const TOKEN: &str = "test-only-token-0123456789abcdef0123";
  fn no_file(_: &str) -> std::result::Result<String, String> {
    Err("no file".to_owned())
  }

  #[test]
  fn loads_a_complete_environment_with_defaults() {
    let c = load(
      &env(&[
        ("VAULT_DATA_DIR", "/data"),
        ("VAULT_MONEROD_URL", "http://monerod:18081"),
        ("VAULT_API_TOKEN", TOKEN),
      ]),
      &no_file,
    );
    let Ok(c) = c else { panic!("configuration should load") };
    assert_eq!(c.listen.to_string(), "127.0.0.1:7400");
    assert_eq!(c.network, Network::Mainnet);
    assert_eq!(c.scan_from, None);
    assert!(!c.debug);
  }

  #[test]
  fn refuses_missing_and_malformed_values() {
    let Err(problems) = load(&env(&[]), &no_file) else {
      panic!("an empty environment must be refused")
    };
    assert_eq!(problems.len(), 3);
    let bad = [
      ("VAULT_LISTEN", "localhost"),
      ("VAULT_MONEROD_URL", "monerod:18081"),
      ("VAULT_NETWORK", "regtest"),
      ("VAULT_API_TOKEN", "short"),
      ("VAULT_API_TOKEN", "has a space in it 0123456789abcdef0123456789"),
      ("VAULT_SCAN_FROM", "-1"),
      ("VAULT_RPC_TIMEOUT_SECONDS", "0"),
      ("VAULT_LOG_LEVEL", "trace"),
      ("VAULT_FEE_PRIORITY", "free"),
    ];
    for (name, value) in bad {
      let mut e = env(&[
        ("VAULT_DATA_DIR", "/data"),
        ("VAULT_MONEROD_URL", "http://monerod:18081"),
        ("VAULT_API_TOKEN", TOKEN),
      ]);
      e.insert(name.to_owned(), value.to_owned());
      assert!(load(&e, &no_file).is_err(), "{name}={value} must be refused");
    }
  }

  #[test]
  fn the_offline_commands_need_only_the_data_directory() {
    let Ok(c) = load_offline(&env(&[("VAULT_DATA_DIR", "/data")])) else {
      panic!("the data directory alone should be enough")
    };
    assert_eq!(c.network, Network::Mainnet);
    assert_eq!(c.scan_from, None);
    let Ok(c) = load_offline(&env(&[
      ("VAULT_DATA_DIR", "/data"),
      ("VAULT_NETWORK", "stagenet"),
      ("VAULT_SCAN_FROM", "77"),
    ])) else {
      panic!("network and scan start should be accepted")
    };
    assert_eq!((c.network, c.scan_from), (Network::Stagenet, Some(77)));
    assert!(load_offline(&env(&[])).is_err());
    assert!(load_offline(&env(&[("VAULT_DATA_DIR", "/data"), ("VAULT_NETWORK", "regtest")])).is_err());
    assert!(load_offline(&env(&[("VAULT_DATA_DIR", "/data"), ("VAULT_SCAN_FROM", "-1")])).is_err());
  }

  #[test]
  fn token_from_file_and_not_from_both() {
    let file = |_: &str| -> std::result::Result<String, String> { Ok(format!("{TOKEN}\n")) };
    let base = [
      ("VAULT_DATA_DIR", "/data"),
      ("VAULT_MONEROD_URL", "http://monerod:18081"),
    ];
    let mut e = env(&base);
    e.insert("VAULT_API_TOKEN_FILE".to_owned(), "/run/secrets/token".to_owned());
    let Ok(c) = load(&e, &file) else {
      panic!("token file should be accepted")
    };
    assert_eq!(c.api_token.as_str(), TOKEN);
    e.insert("VAULT_API_TOKEN".to_owned(), TOKEN.to_owned());
    assert!(load(&e, &file).is_err());
  }
}
