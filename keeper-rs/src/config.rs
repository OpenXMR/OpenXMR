// SPDX-License-Identifier: GPL-3.0-or-later
//! Configuration from environment variables only; the process refuses to start on a missing or malformed value.
//! Port of `keeper/src/config.ts`: same variables, defaults, limits and problem texts, in the same order.

use crate::big::{big, parse_decimal};
use crate::types::Big;
use std::collections::HashMap;
use std::fmt;

/// All problems found, in the order the TypeScript keeper reports them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfigError {
  pub problems: Vec<String>,
}

impl fmt::Display for ConfigError {
  fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
    write!(f, "invalid configuration: {}", self.problems.join("; "))
  }
}

impl std::error::Error for ConfigError {}

#[derive(Debug, Clone)]
pub struct Config {
  pub rpc_url: String,
  pub keeper_key: String,
  pub deployments_file: String,
  pub deployments_wait_ms: u64,
  pub poll_interval_ms: u64,
  pub orders: bool,
  pub intents: bool,
  /// Intents: announce a mint (`notice`) when this keeper is not the one named in the intent.
  pub intents_notice: bool,
  pub oracle: bool,
  pub liquidate: bool,
  /// Optional: liquidate unhealthy positions of the lending market (contracts/lend). Off by default.
  pub lend_liquidate: bool,
  /// Upper bound for maxFeePerGas (wei). Nothing is sent when the network asks for more.
  pub max_fee_per_gas: Big,
  pub max_gas_limit: Big,
  /// Orders: the keeper fee must cover gas by this margin (10000 = exactly, 12000 = 1.2x).
  pub gas_margin_bps: Big,
  /// Orders: required profit (fee value minus gas cost) in wei.
  pub min_profit_wei: Big,
  /// Liquidations: required profit in OUSD base units (18 decimals).
  pub liq_min_profit_ousd: Big,
  /// Lending liquidations: required profit in 1/10000 of the repaid loan tokens (the profit must also be above 0).
  pub lend_liq_min_profit_bps: Big,
  pub start_block: Big,
  pub log_chunk: Big,
  pub retry_base_ms: u64,
  pub retry_max_ms: u64,
  pub rpc_backoff_base_ms: u64,
  pub rpc_backoff_max_ms: u64,
  pub receipt_timeout_ms: u64,
  pub status_port: u16,
  pub status_host: String,
}

/// JavaScript's `Number.MAX_SAFE_INTEGER`, the default upper bound of an integer setting.
const MAX_SAFE: u128 = 9_007_199_254_740_991;

fn is_js_space(c: char) -> bool {
  c.is_whitespace() || c == '\u{feff}'
}

/// `^(https?|wss?):\/\/\S+$`
fn rpc_url_ok(s: &str) -> bool {
  for p in ["https://", "http://", "wss://", "ws://"] {
    if let Some(rest) = s.strip_prefix(p) {
      return !rest.is_empty() && !rest.chars().any(is_js_space);
    }
  }
  false
}

/// `isHex(key, { strict: true }) && key.length === 66`
fn key_ok(k: &str) -> bool {
  match k.strip_prefix("0x") {
    Some(rest) => rest.len() == 64 && rest.bytes().all(|c| c.is_ascii_hexdigit()),
    None => false,
  }
}

/// Reads the settings. `read_file` reads `KEEPER_KEY_FILE`.
pub fn parse_config(
  env: &HashMap<String, String>,
  read_file: &dyn Fn(&str) -> std::io::Result<String>,
) -> Result<Config, ConfigError> {
  let mut problems: Vec<String> = Vec::new();
  let text = |name: &str| -> Option<String> {
    let v = env.get(name)?.trim_matches(is_js_space);
    if v.is_empty() {
      None
    } else {
      Some(v.to_string())
    }
  };
  let required = |name: &str, problems: &mut Vec<String>| -> String {
    match text(name) {
      Some(v) => v,
      None => {
        problems.push(format!("{name} is required"));
        String::new()
      }
    }
  };
  let flag = |name: &str, def: bool, problems: &mut Vec<String>| -> bool {
    match text(name) {
      None => def,
      Some(v) if v != "0" && v != "1" => {
        problems.push(format!("{name} must be 0 or 1"));
        def
      }
      Some(v) => v == "1",
    }
  };
  let int = |name: &str, def: u64, min: u64, max: u128, problems: &mut Vec<String>| -> u64 {
    let Some(v) = text(name) else { return def };
    let parsed = if v.bytes().all(|c| c.is_ascii_digit()) {
      v.parse::<u128>().ok()
    } else {
      None
    };
    match parsed {
      Some(n) if n >= u128::from(min) && n <= max => u64::try_from(n).unwrap_or(def),
      _ => {
        problems.push(format!("{name} must be an integer between {min} and {max}"));
        def
      }
    }
  };
  let bigint = |name: &str, def: u64, min: u64, problems: &mut Vec<String>| -> Big {
    let Some(v) = text(name) else { return big(def) };
    match parse_decimal(&v) {
      Some(n) if n >= big(min) => n,
      _ => {
        problems.push(format!("{name} must be an integer >= {min}"));
        big(def)
      }
    }
  };

  let rpc_url = required("RPC_URL", &mut problems);
  if !rpc_url.is_empty() && !rpc_url_ok(&rpc_url) {
    problems.push("RPC_URL must be an http(s) or ws(s) URL".to_string());
  }

  let mut key = text("KEEPER_KEY");
  let key_file = text("KEEPER_KEY_FILE");
  if key.is_some() && key_file.is_some() {
    problems.push("set only one of KEEPER_KEY and KEEPER_KEY_FILE".to_string());
  } else if key.is_none() && key_file.is_some() {
    if let Some(f) = &key_file {
      match read_file(f) {
        Ok(t) => key = Some(t.trim_matches(is_js_space).to_string()),
        Err(_) => problems.push("KEEPER_KEY_FILE cannot be read".to_string()),
      }
    }
  } else if key.is_none() {
    problems.push("KEEPER_KEY or KEEPER_KEY_FILE is required".to_string());
  }
  if let Some(k) = &key {
    if !key_ok(k) {
      problems.push("the keeper key must be 0x followed by 64 hex characters".to_string());
    }
  }

  let p = &mut problems;
  let cfg = Config {
    rpc_url,
    keeper_key: key.unwrap_or_else(|| "0x".to_string()),
    deployments_file: required("DEPLOYMENTS_FILE", p),
    deployments_wait_ms: int("DEPLOYMENTS_WAIT_MS", 300_000, 0, MAX_SAFE, p),
    poll_interval_ms: int("POLL_INTERVAL_MS", 5_000, 100, MAX_SAFE, p),
    orders: flag("ORDERS", true, p),
    intents: flag("INTENTS", true, p),
    intents_notice: flag("INTENTS_NOTICE", true, p),
    oracle: flag("ORACLE", true, p),
    liquidate: flag("LIQUIDATE", false, p),
    lend_liquidate: flag("LEND_LIQUIDATE", false, p),
    max_fee_per_gas: bigint("MAX_FEE_PER_GAS", 100_000_000_000, 1, p),
    max_gas_limit: bigint("MAX_GAS_LIMIT", 1_500_000, 21_000, p),
    gas_margin_bps: bigint("GAS_MARGIN_BPS", 12_000, 10_000, p),
    min_profit_wei: bigint("MIN_PROFIT_WEI", 0, 0, p),
    liq_min_profit_ousd: bigint("LIQ_MIN_PROFIT_OUSD", 0, 0, p),
    lend_liq_min_profit_bps: bigint("LEND_LIQ_MIN_PROFIT_BPS", 0, 0, p),
    start_block: bigint("START_BLOCK", 0, 0, p),
    log_chunk: bigint("LOG_CHUNK", 5_000, 1, p),
    retry_base_ms: int("RETRY_BASE_MS", 10_000, 1, MAX_SAFE, p),
    retry_max_ms: int("RETRY_MAX_MS", 600_000, 1, MAX_SAFE, p),
    rpc_backoff_base_ms: int("RPC_BACKOFF_BASE_MS", 1_000, 1, MAX_SAFE, p),
    rpc_backoff_max_ms: int("RPC_BACKOFF_MAX_MS", 60_000, 1, MAX_SAFE, p),
    receipt_timeout_ms: int("RECEIPT_TIMEOUT_MS", 120_000, 1_000, MAX_SAFE, p),
    status_port: u16::try_from(int("STATUS_PORT", 7300, 1, 65_535, p)).unwrap_or(7300),
    status_host: text("STATUS_HOST").unwrap_or_else(|| "0.0.0.0".to_string()),
  };
  if !cfg.orders && !cfg.intents && !cfg.oracle && !cfg.liquidate && !cfg.lend_liquidate {
    problems.push("every feature is switched off".to_string());
  }
  if cfg.retry_max_ms < cfg.retry_base_ms {
    problems.push("RETRY_MAX_MS must be >= RETRY_BASE_MS".to_string());
  }
  if cfg.rpc_backoff_max_ms < cfg.rpc_backoff_base_ms {
    problems.push("RPC_BACKOFF_MAX_MS must be >= RPC_BACKOFF_BASE_MS".to_string());
  }
  if !problems.is_empty() {
    return Err(ConfigError { problems });
  }
  Ok(cfg)
}

#[cfg(test)]
mod tests {
  use super::*;

  // Anvil's well-known public test key (account 1). Never use it with real funds.
  const KEY: &str = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";

  fn env(pairs: &[(&str, &str)]) -> HashMap<String, String> {
    pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
  }
  fn base() -> Vec<(&'static str, &'static str)> {
    vec![
      ("RPC_URL", "http://127.0.0.1:8575"),
      ("KEEPER_KEY", KEY),
      ("DEPLOYMENTS_FILE", "deployments/31337.json"),
    ]
  }
  fn with(patch: &[(&'static str, &'static str)]) -> HashMap<String, String> {
    let mut m = env(&base());
    for (k, v) in patch {
      m.insert(k.to_string(), v.to_string());
    }
    m
  }
  fn no_file(_: &str) -> std::io::Result<String> {
    Err(std::io::Error::other("no files in this test"))
  }

  #[test]
  fn accepts_a_minimal_environment_and_applies_defaults() {
    let c = parse_config(&env(&base()), &no_file).unwrap();
    assert!(c.orders && c.intents && c.oracle);
    assert!(!c.liquidate);
    assert!(c.intents_notice);
    assert!(
      !parse_config(&with(&[("INTENTS_NOTICE", "0")]), &no_file)
        .unwrap()
        .intents_notice
    );
    assert_eq!(c.status_port, 7300);
    assert_eq!(c.max_fee_per_gas, big(100_000_000_000));
    assert_eq!(c.status_host, "0.0.0.0");
    assert_eq!(c.poll_interval_ms, 5_000);
    assert_eq!(c.gas_margin_bps, big(12_000));
  }

  #[test]
  fn refuses_to_start_on_missing_values_and_lists_every_problem() {
    let err = parse_config(&HashMap::new(), &no_file).unwrap_err();
    let problems = err.problems.join("|");
    assert!(problems.contains("RPC_URL"));
    assert!(problems.contains("KEEPER_KEY"));
    assert!(problems.contains("DEPLOYMENTS_FILE"));
    assert_eq!(
      err.problems,
      vec![
        "RPC_URL is required",
        "KEEPER_KEY or KEEPER_KEY_FILE is required",
        "DEPLOYMENTS_FILE is required"
      ]
    );
  }

  #[test]
  fn rejects_malformed_values() {
    let cases: Vec<(Vec<(&'static str, &'static str)>, &str)> = vec![
      (vec![("RPC_URL", "ftp://x")], "RPC_URL"),
      (vec![("KEEPER_KEY", "0x1234")], "keeper key"),
      (vec![("KEEPER_KEY", "not hex")], "keeper key"),
      (vec![("ORDERS", "yes")], "ORDERS"),
      (vec![("LIQUIDATE", "2")], "LIQUIDATE"),
      (vec![("POLL_INTERVAL_MS", "fast")], "POLL_INTERVAL_MS"),
      (vec![("POLL_INTERVAL_MS", "10")], "POLL_INTERVAL_MS"),
      (vec![("MAX_FEE_PER_GAS", "-1")], "MAX_FEE_PER_GAS"),
      (vec![("MAX_FEE_PER_GAS", "0")], "MAX_FEE_PER_GAS"),
      (vec![("GAS_MARGIN_BPS", "5000")], "GAS_MARGIN_BPS"),
      (vec![("STATUS_PORT", "70000")], "STATUS_PORT"),
      (
        vec![("ORDERS", "0"), ("INTENTS", "0"), ("ORACLE", "0"), ("LIQUIDATE", "0")],
        "every feature",
      ),
    ];
    for (patch, needle) in cases {
      let err = parse_config(&with(&patch), &no_file).unwrap_err();
      assert!(
        err.to_string().contains(needle),
        "{patch:?} should mention {needle}: {err}"
      );
    }
  }

  #[test]
  fn reads_the_key_from_a_file_and_refuses_both_sources_at_once() {
    let mut rest = env(&base());
    rest.remove("KEEPER_KEY");
    rest.insert("KEEPER_KEY_FILE".into(), "key.txt".into());
    let c = parse_config(&rest, &|_| Ok(format!("{KEY}\n"))).unwrap();
    assert_eq!(c.keeper_key, KEY);
    let both = with(&[("KEEPER_KEY_FILE", "key.txt")]);
    assert!(parse_config(&both, &|_| Ok(KEY.to_string()))
      .unwrap_err()
      .to_string()
      .contains("only one"));
    let err = parse_config(&rest, &|_| Err(std::io::Error::other("ENOENT"))).unwrap_err();
    assert!(err.to_string().contains("cannot be read"));
  }

  #[test]
  fn limits_and_defaults_of_the_other_settings() {
    let c = parse_config(
      &with(&[("LEND_LIQUIDATE", "1"), ("LEND_LIQ_MIN_PROFIT_BPS", "50")]),
      &no_file,
    )
    .unwrap();
    assert!(c.lend_liquidate);
    assert_eq!(c.lend_liq_min_profit_bps, big(50));
    assert!(!parse_config(&env(&base()), &no_file).unwrap().lend_liquidate);
    assert!(parse_config(&with(&[("LEND_LIQUIDATE", "yes")]), &no_file).is_err());
    // empty and blank values count as unset; a number above 2^53 - 1 is refused for an integer setting
    assert_eq!(
      parse_config(&with(&[("POLL_INTERVAL_MS", "  ")]), &no_file)
        .unwrap()
        .poll_interval_ms,
      5_000
    );
    assert!(parse_config(&with(&[("POLL_INTERVAL_MS", "9007199254740992")]), &no_file).is_err());
    assert!(parse_config(&with(&[("RETRY_BASE_MS", "100"), ("RETRY_MAX_MS", "50")]), &no_file).is_err());
    assert!(parse_config(
      &with(&[("RPC_BACKOFF_BASE_MS", "100"), ("RPC_BACKOFF_MAX_MS", "50")]),
      &no_file
    )
    .is_err());
    // BigInt settings have no upper limit
    let huge = "1".repeat(40);
    let c = parse_config(&with(&[("MAX_FEE_PER_GAS", huge.leak())]), &no_file).unwrap();
    assert_eq!(c.max_fee_per_gas.to_string(), "1".repeat(40));
  }
}
