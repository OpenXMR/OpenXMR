// SPDX-License-Identifier: GPL-3.0-or-later
//! SG-01: configuration, logging, secrets. A port of `signer/test/unit/config.test.ts`, then one test per
//! refusal text of `config.ts`, then the cross-check with values made by the TypeScript signer.

use crate::config::{
  ceremony_id_of, configured_signers, describe_config, load_config, load_config_from, online_peers, online_signers,
  sort_addresses, vault_participants, Config, Env, PeerConfig, VaultBackendName, DEVNET_CHAIN_ID,
};
use crate::error::Error;
use crate::log::{Level, Logger, Sink};
use crate::util::{sha256_hex, to_json};
use crate::xmr::Network;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

// A private copy of what this file needs from signer/test/unit/helpers.ts.

/// PUBLIC TEST KEYS: the well-known Anvil / Hardhat development keys. Never use them outside tests.
const TEST_KEYS: [&str; 4] = [
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
];
const TEST_ADDRESSES: [&str; 4] = [
  "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
  "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
  "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
  "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
];
const TEST_PASSWORD: &str = "unit-test-wallet-password";
const BRIDGE: &str = "0x13c03FfD55853d8B68EF5dB130FA457F35950a4b";

/// `testEnv(i, extra)`: `Some` sets a variable, `None` removes it.
fn test_env(i: usize, extra: &[(&str, Option<&str>)]) -> Env {
  let peers: Vec<String> = (0..3)
    .filter(|j| *j != i)
    .map(|j| format!("{}@http://signer{}.test:7100", TEST_ADDRESSES[j], j + 1))
    .collect();
  let peers = peers.join(",");
  let mut env = Env::new();
  for (name, value) in [
    ("SIGNER_EVM_KEY", TEST_KEYS[i]),
    ("WALLET_PASSWORD", TEST_PASSWORD),
    ("PEERS", peers.as_str()),
    ("THRESHOLD", "2"),
    ("MONERO_NETWORK", "mainnet"),
    ("MONERO_WALLET_RPC_URL", "http://wallet.test:18082"),
    ("MONERO_DAEMON_RPC_URL", "http://monerod.test:18081"),
    ("EVM_RPC_URL", "http://evm.test:8545"),
    ("EVM_CHAIN_ID", "31337"),
    ("BRIDGE_ADDRESS", BRIDGE),
    ("EVM_CONFIRMATIONS", "3"),
    ("DEPOSIT_CONFIRMATIONS", "10"),
    // The unit tests run on the devnet chain id, where a payout may count after one confirmation.
    ("PAYOUT_CONFIRMATIONS", "1"),
    ("DATA_DIR", "./data-test"),
    ("SLOT_SECONDS", "60"),
    ("AUDIT_GRACE_SECONDS", "30"),
  ] {
    env.insert(name.to_string(), value.to_string());
  }
  apply(&mut env, extra);
  env
}

fn apply(env: &mut Env, extra: &[(&str, Option<&str>)]) {
  for (name, value) in extra {
    match value {
      Some(value) => env.insert(name.to_string(), value.to_string()),
      None => env.remove(*name),
    };
  }
}

fn no_files(_path: &str) -> std::io::Result<String> {
  Err(std::io::Error::other("ENOENT"))
}

fn load(env: &Env) -> Config {
  load_config(env, &no_files).unwrap()
}

/// The problem list of an environment; empty when it loads.
fn problems_of(env: &Env, read_file: &dyn Fn(&str) -> std::io::Result<String>) -> Vec<String> {
  match load_config(env, read_file) {
    Ok(_) => Vec::new(),
    Err(Error::Config(problems)) => problems,
    Err(other) => panic!("not a configuration error: {other}"),
  }
}

/// The problems of the test environment of signer 0 with `extra` applied.
fn problems(extra: &[(&str, Option<&str>)]) -> Vec<String> {
  problems_of(&test_env(0, extra), &no_files)
}

/// The oxide backend in place of the wallet-RPC one.
const OXIDE: [(&str, Option<&str>); 5] = [
  ("VAULT_BACKEND", Some("oxide")),
  ("VAULT_URL", Some("http://vault.test:7200/")),
  ("VAULT_API_TOKEN", Some("kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk")),
  ("WALLET_PASSWORD", None),
  ("MONERO_WALLET_RPC_URL", None),
];

fn oxide(extra: &[(&str, Option<&str>)]) -> Env {
  let mut env = test_env(0, &OXIDE);
  apply(&mut env, extra);
  env
}

fn peer(j: usize) -> String {
  format!("{}@http://s{j}.test", TEST_ADDRESSES[j])
}

fn capture(level: Level) -> (Logger, Arc<Mutex<Vec<String>>>) {
  let lines = Arc::new(Mutex::new(Vec::new()));
  let sink_lines = Arc::clone(&lines);
  let sink: Sink = Arc::new(move |line: &str| sink_lines.lock().unwrap().push(line.to_string()));
  (Logger::new(level, Some(sink)), lines)
}

// ---- config.test.ts: 'configuration' ----

#[test]
fn loads_a_complete_environment_and_applies_the_documented_defaults() {
  let c = load(&test_env(
    0,
    &[
      ("EVM_CONFIRMATIONS", None),
      ("DEPOSIT_CONFIRMATIONS", None),
      ("PAYOUT_CONFIRMATIONS", None),
      ("SLOT_SECONDS", None),
    ],
  ));
  assert_eq!(c.signer_address, TEST_ADDRESSES[0]);
  assert_eq!(
    c.peers.iter().map(|p| p.address.as_str()).collect::<Vec<_>>(),
    vec![TEST_ADDRESSES[1], TEST_ADDRESSES[2]]
  );
  assert_eq!(c.threshold, 2);
  assert_eq!(c.network, Network::Mainnet);
  assert_eq!(c.deposit_confirmations, 10);
  assert_eq!(c.deposit_confirmations_large, 30);
  assert_eq!(c.evm_confirmations, 12);
  assert_eq!(c.payout_confirmations, 10);
  assert_eq!(c.slot_seconds, 120);
  assert!(!c.relayer);
  assert!(!c.auto_approve_admin);
  assert_eq!(c.wallet_name, "vault");
  assert_eq!(c.api_port, 7100);
  assert!(c.require_all_peers_clear);
  assert_eq!(c.max_mint_attempts, 3);
  assert_eq!(c.admin_veto_after, 0.5);
  assert_eq!(c.admin_signature_seconds, 3600);
  assert_eq!(c.max_fee_per_payout, 5_000_000_000);
  assert_eq!(
    configured_signers(&c),
    vec![TEST_ADDRESSES[2], TEST_ADDRESSES[1], TEST_ADDRESSES[0]]
  );
}

// it.each: 'refuses to start without %s'
#[test]
fn refuses_to_start_without_a_required_variable() {
  for name in [
    "SIGNER_EVM_KEY",
    "WALLET_PASSWORD",
    "PEERS",
    "THRESHOLD",
    "MONERO_NETWORK",
    "MONERO_WALLET_RPC_URL",
    "MONERO_DAEMON_RPC_URL",
    "EVM_RPC_URL",
    "EVM_CHAIN_ID",
  ] {
    assert!(problems(&[(name, None)]).iter().any(|p| p.contains(name)), "{name}");
    assert!(
      problems(&[(name, Some("   "))]).iter().any(|p| p.contains(name)),
      "{name}"
    );
  }
}

// it.each: 'refuses a malformed %s (%s)'
#[test]
fn refuses_a_malformed_value() {
  let zero_key = format!("0x{}", "0".repeat(64));
  let ftp = format!("{}@ftp://x", TEST_ADDRESSES[1]);
  let twice = format!("{}@http://a,{}@http://b", TEST_ADDRESSES[1], TEST_ADDRESSES[1]);
  let own = format!("{}@http://a,{}@http://b", TEST_ADDRESSES[0], TEST_ADDRESSES[1]);
  let cases: [(&str, &str); 26] = [
    ("SIGNER_EVM_KEY", "0x1234"),
    ("SIGNER_EVM_KEY", &zero_key),
    ("PEERS", "not-a-peer-list"),
    ("PEERS", &ftp),
    ("PEERS", &twice),
    ("PEERS", &own),
    ("THRESHOLD", "1"),
    ("THRESHOLD", "4"),
    ("THRESHOLD", "two"),
    ("MONERO_NETWORK", "regtest"),
    ("MONERO_WALLET_RPC_URL", "wallet:18082"),
    ("EVM_RPC_URL", "http://user:secret@evm:8545"),
    ("EVM_CHAIN_ID", "0"),
    ("BRIDGE_ADDRESS", "0x1234"),
    ("DEPOSIT_CONFIRMATIONS", "9"),
    ("EVM_CONFIRMATIONS", "-1"),
    ("API_PORT", "70000"),
    ("LOG_LEVEL", "verbose"),
    ("RELAYER_ENABLED", "yes"),
    ("MAX_FEE_PER_PAYOUT", "1.5"),
    ("LEADER_SKEW_SECONDS", "30"),
    ("WALLET_NAME", "../vault"),
    ("ADMIN_VETO_AFTER", "1.5"),
    ("ADMIN_VETO_AFTER", "half"),
    ("MAX_MINT_ATTEMPTS", "0"),
    ("PAYOUT_CONFIRMATIONS", "0"),
  ];
  for (name, value) in cases {
    assert!(
      problems(&[(name, Some(value))]).iter().any(|p| p.contains(name)),
      "{name} ({value})"
    );
  }
}

fn five_peers() -> String {
  let three: Vec<String> = [1usize, 2, 3]
    .iter()
    .map(|j| format!("{}@http://s{j}", TEST_ADDRESSES[*j]))
    .collect();
  format!(
    "{},0x00000000000000000000000000000000000000aa@http://s4",
    three.join(",")
  )
}

#[test]
fn a_threshold_that_is_not_a_majority_of_the_signers_is_refused() {
  let five = five_peers();
  assert!(problems(&[("PEERS", Some(&five)), ("THRESHOLD", Some("2"))])
    .join(",")
    .contains("majority"));
  assert_eq!(
    problems(&[("PEERS", Some(&five)), ("THRESHOLD", Some("3"))]),
    Vec::<String>::new()
  );
}

#[test]
fn reads_a_secret_from_a_file_and_refuses_both_forms_at_once() {
  let asked = Mutex::new(Vec::new());
  let read = |path: &str| {
    asked.lock().unwrap().push(path.to_string());
    Ok(format!("{}\n", TEST_KEYS[0]))
  };
  let c = load_config(
    &test_env(
      0,
      &[
        ("SIGNER_EVM_KEY", None),
        ("SIGNER_EVM_KEY_FILE", Some("/run/secrets/key")),
      ],
    ),
    &read,
  )
  .unwrap();
  assert_eq!(*asked.lock().unwrap(), vec!["/run/secrets/key".to_string()]);
  assert_eq!(c.signer_address, TEST_ADDRESSES[0]);
  assert!(problems(&[("SIGNER_EVM_KEY_FILE", Some("/run/secrets/key"))])
    .join(",")
    .contains("not both"));
  let unreadable = load_config(
    &test_env(
      0,
      &[("SIGNER_EVM_KEY", None), ("SIGNER_EVM_KEY_FILE", Some("/missing"))],
    ),
    &no_files,
  );
  assert!(matches!(unreadable, Err(Error::Config(_))));
}

// 'accepts 1/0 for switches (AUTO_APPROVE_ADMIN=1 on the devnet)'
#[test]
fn accepts_1_0_for_switches() {
  let c = load(&test_env(
    0,
    &[("AUTO_APPROVE_ADMIN", Some("1")), ("RELAYER_ENABLED", Some("true"))],
  ));
  assert!(c.auto_approve_admin);
  assert!(c.relayer);
}

// 'never shows a secret: not in the config description, not in an error, not in a log line'
#[test]
fn never_shows_a_secret() {
  let c = load(&test_env(0, &[]));
  let bare = &TEST_KEYS[0][2..];
  assert!(!to_json(&describe_config(&c)).contains(bare));
  assert!(!to_json(&describe_config(&c)).contains(TEST_PASSWORD));
  let message = load_config(
    &test_env(0, &[("SIGNER_EVM_KEY", Some(&format!("{}zz", TEST_KEYS[0])))]),
    &no_files,
  )
  .unwrap_err()
  .to_string();
  assert!(message.contains("SIGNER_EVM_KEY"));
  assert!(!message.contains(bare));

  let (log, lines) = capture(Level::Debug);
  log.add_secret(&c.signer_key);
  log.add_secret(&c.wallet_password);
  let err = Error::other(format!("rpc said {} and {}", c.signer_key, bare.to_uppercase()));
  log.error(
    "failure",
    json!({ "err": err.to_log_value(), "nested": { "password": c.wallet_password, "amount": u64::MAX } }),
  );
  let lines = lines.lock().unwrap().clone();
  assert_eq!(lines.len(), 1);
  assert!(!lines[0].to_lowercase().contains(bare));
  assert!(!lines[0].contains(TEST_PASSWORD));
  assert!(lines[0].contains("[redacted]"));
  let v: Value = serde_json::from_str(&lines[0]).unwrap();
  assert_eq!(v["level"], "error");
  assert_eq!(v["msg"], "failure");
  assert!(lines[0].contains("\"amount\":18446744073709551615"));
}

#[test]
fn log_levels_filter_and_every_line_is_one_json_object() {
  let (log, lines) = capture(Level::Warn);
  let log = log.child(json!({ "signer": "a" }));
  log.info("hidden", Value::Null);
  log.warn("shown", json!({ "n": 1 }));
  let lines = lines.lock().unwrap().clone();
  assert_eq!(lines.len(), 1);
  let v: Value = serde_json::from_str(&lines[0]).unwrap();
  assert_eq!(v["level"], "warn");
  assert_eq!(v["msg"], "shown");
  assert_eq!(v["signer"], "a");
  assert_eq!(v["n"], 1);
}

// ---- every refusal text of config.ts, with the whole problem list ----
// The lists are the ones the TypeScript signer gives for the same environment (they are also in
// vectors/config-typescript.json).

fn files(path: &str) -> std::io::Result<String> {
  match path {
    "/s/key" => Ok(format!("{}\n", TEST_KEYS[0])),
    "/s/empty" => Ok(" \n\t".to_string()),
    "/s/password" => Ok("file-password\n".to_string()),
    "/s/token" => Ok(format!("{}\n", "t".repeat(40))),
    "/s/short" => Ok("short-token".to_string()),
    _ => Err(std::io::Error::other("ENOENT")),
  }
}

#[test]
fn an_empty_environment_names_every_required_variable() {
  assert_eq!(
    problems_of(&Env::new(), &no_files),
    vec![
      "SIGNER_EVM_KEY (or SIGNER_EVM_KEY_FILE) is required",
      "WALLET_PASSWORD (or WALLET_PASSWORD_FILE) is required",
      "PEERS is required",
      "THRESHOLD is required",
      "MONERO_NETWORK is required",
      "EVM_CHAIN_ID is required",
      "MONERO_WALLET_RPC_URL is required",
      "MONERO_DAEMON_RPC_URL is required",
      "EVM_RPC_URL is required",
    ]
  );
  let message = load_config(&Env::new(), &no_files).unwrap_err().to_string();
  assert!(message
    .starts_with("invalid configuration:\n- SIGNER_EVM_KEY (or SIGNER_EVM_KEY_FILE) is required\n- WALLET_PASSWORD"));
}

#[test]
fn secret_given_twice() {
  assert_eq!(
    problems_of(&test_env(0, &[("SIGNER_EVM_KEY_FILE", Some("/s/key"))]), &files),
    vec!["set either SIGNER_EVM_KEY or SIGNER_EVM_KEY_FILE, not both"]
  );
  assert_eq!(
    problems_of(&test_env(0, &[("WALLET_PASSWORD_FILE", Some("/s/password"))]), &files),
    vec!["set either WALLET_PASSWORD or WALLET_PASSWORD_FILE, not both"]
  );
  assert_eq!(
    problems_of(&oxide(&[("VAULT_API_TOKEN_FILE", Some("/s/token"))]), &files),
    vec!["set either VAULT_API_TOKEN or VAULT_API_TOKEN_FILE, not both"]
  );
}

#[test]
fn secret_missing() {
  assert_eq!(
    problems(&[("WALLET_PASSWORD", None)]),
    vec!["WALLET_PASSWORD (or WALLET_PASSWORD_FILE) is required"]
  );
  assert_eq!(
    problems(&[("SIGNER_EVM_KEY", None)]),
    vec!["SIGNER_EVM_KEY (or SIGNER_EVM_KEY_FILE) is required"]
  );
}

#[test]
fn secret_file_empty() {
  assert_eq!(
    problems_of(
      &test_env(
        0,
        &[("SIGNER_EVM_KEY", None), ("SIGNER_EVM_KEY_FILE", Some("/s/empty"))]
      ),
      &files
    ),
    vec!["SIGNER_EVM_KEY_FILE points to an empty file"]
  );
}

#[test]
fn secret_file_unreadable() {
  assert_eq!(
    problems_of(
      &test_env(
        0,
        &[("SIGNER_EVM_KEY", None), ("SIGNER_EVM_KEY_FILE", Some("/s/missing"))]
      ),
      &files
    ),
    vec!["SIGNER_EVM_KEY_FILE cannot be read"]
  );
}

#[test]
fn secrets_from_files() {
  let c = load_config(
    &test_env(
      0,
      &[("WALLET_PASSWORD", None), ("WALLET_PASSWORD_FILE", Some("/s/password"))],
    ),
    &files,
  )
  .unwrap();
  assert_eq!(c.wallet_password, "file-password");
  let c = load_config(
    &oxide(&[("VAULT_API_TOKEN", None), ("VAULT_API_TOKEN_FILE", Some("/s/token"))]),
    &files,
  )
  .unwrap();
  assert_eq!(c.vault_api_token, "t".repeat(40));
  assert_eq!(c.wallet_password, "");
  // A byte order mark and line ends around the key are trimmed, as JavaScript `trim` does.
  let read = |_: &str| Ok(format!(" \u{feff}{}\r\n", TEST_KEYS[0]));
  let c = load_config(
    &test_env(0, &[("SIGNER_EVM_KEY", None), ("SIGNER_EVM_KEY_FILE", Some("/k"))]),
    &read,
  )
  .unwrap();
  assert_eq!(c.signer_key, TEST_KEYS[0]);
}

#[test]
fn signer_key_not_32_bytes_of_hex() {
  for bad in [
    "0x1234",
    &format!("0X{}", &TEST_KEYS[0][2..]),
    &format!("{}zz", TEST_KEYS[0]),
    &format!("0x0x{}", &TEST_KEYS[0][4..]),
  ] {
    assert_eq!(
      problems(&[("SIGNER_EVM_KEY", Some(bad))]),
      vec!["SIGNER_EVM_KEY must be 32 bytes of hex"],
      "{bad}"
    );
  }
  // Without 0x and in upper case it is the same key.
  let c = load(&test_env(
    0,
    &[("SIGNER_EVM_KEY", Some(&TEST_KEYS[0][2..].to_uppercase()))],
  ));
  assert_eq!(c.signer_key, TEST_KEYS[0]);
  assert_eq!(c.signer_address, TEST_ADDRESSES[0]);
}

#[test]
fn signer_key_not_a_valid_private_key() {
  let zero = format!("0x{}", "0".repeat(64));
  let order = "0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141";
  let below = "0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364140";
  assert_eq!(
    problems(&[("SIGNER_EVM_KEY", Some(&zero))]),
    vec!["SIGNER_EVM_KEY is not a valid secp256k1 private key"]
  );
  assert_eq!(
    problems(&[("SIGNER_EVM_KEY", Some(order))]),
    vec!["SIGNER_EVM_KEY is not a valid secp256k1 private key"]
  );
  assert_eq!(problems(&[("SIGNER_EVM_KEY", Some(below))]), Vec::<String>::new());
  // Without a valid key the signer address is still the zero address when PEERS is checked.
  let peers = format!("0x{}@http://a,{}", "0".repeat(40), peer(1));
  assert_eq!(
    problems(&[("SIGNER_EVM_KEY", Some(&zero)), ("PEERS", Some(&peers))]),
    vec![
      "SIGNER_EVM_KEY is not a valid secp256k1 private key",
      "PEERS must not contain this signer itself"
    ]
  );
}

#[test]
fn vault_backend_unknown() {
  assert_eq!(
    problems(&[("VAULT_BACKEND", Some("Oxide"))]),
    vec!["VAULT_BACKEND must be one of oxide, wallet-rpc"]
  );
  assert_eq!(load(&test_env(0, &[])).vault_backend, VaultBackendName::WalletRpc);
  let c = load(&oxide(&[]));
  assert_eq!(c.vault_backend, VaultBackendName::Oxide);
  assert_eq!(c.vault_url, "http://vault.test:7200");
  assert_eq!(c.wallet_rpc_url, "");
  assert_eq!(VaultBackendName::Oxide.as_str(), "oxide");
  assert_eq!(VaultBackendName::WalletRpc.as_str(), "wallet-rpc");
}

#[test]
fn vault_api_token_missing_or_short() {
  assert_eq!(
    problems_of(&oxide(&[("VAULT_URL", None), ("VAULT_API_TOKEN", None)]), &no_files),
    vec![
      "VAULT_API_TOKEN (or VAULT_API_TOKEN_FILE) is required",
      "VAULT_URL is required"
    ]
  );
  assert_eq!(
    problems_of(&oxide(&[("VAULT_API_TOKEN", Some(&"k".repeat(31)))]), &no_files),
    vec!["VAULT_API_TOKEN must be at least 32 characters"]
  );
  assert_eq!(
    problems_of(
      &oxide(&[("VAULT_API_TOKEN", None), ("VAULT_API_TOKEN_FILE", Some("/s/short"))]),
      &files
    ),
    vec!["VAULT_API_TOKEN must be at least 32 characters"]
  );
}

#[test]
fn single_signer_vault() {
  let c = load(&oxide(&[("THRESHOLD", Some("1")), ("PEERS", None)]));
  assert_eq!(c.threshold, 1);
  assert!(c.peers.is_empty());
  assert_eq!(configured_signers(&c), vec![TEST_ADDRESSES[0]]);
  // Value produced by the TypeScript signer.
  assert_eq!(
    ceremony_id_of(&c),
    "de62927950f1af38fe99feeb8077a372491e2256c11227c03e23691f33a8fbc2"
  );
  assert_eq!(
    problems_of(
      &oxide(&[("THRESHOLD", Some("1")), ("OFFLINE_SIGNERS", Some(TEST_ADDRESSES[3]))]),
      &no_files
    ),
    vec![
      "THRESHOLD=1 is a vault with a single signer: PEERS must be empty",
      "THRESHOLD=1 is a vault with a single signer: OFFLINE_SIGNERS must be empty"
    ]
  );
  // On the wallet-RPC backend a threshold of 1 is only a number out of range.
  assert_eq!(
    problems(&[("THRESHOLD", Some("1"))]),
    vec!["THRESHOLD must be an integer between 2 and 16"]
  );
}

#[test]
fn peers_malformed() {
  let list = "PEERS must be a comma-separated list of <address>@<http(s) url>";
  let one = "THRESHOLD must be a majority of the 1 signers and at most 1";
  assert_eq!(problems(&[("PEERS", Some("not-a-peer-list"))]), vec![list, one]);
  assert_eq!(
    problems(&[("PEERS", Some(&format!("{}@ftp://x", TEST_ADDRESSES[1])))]),
    vec![list, one]
  );
  assert_eq!(problems(&[("PEERS", Some("@http://a"))]), vec![list, one]);
  assert_eq!(
    problems(&[("PEERS", Some(&format!("{}@http://u:p@a", TEST_ADDRESSES[1])))]),
    vec![list, one]
  );
  assert_eq!(
    problems(&[("PEERS", Some(&format!("{},{}", peer(1), TEST_ADDRESSES[2])))]),
    vec![list]
  );
  assert_eq!(
    problems(&[("PEERS", Some(&format!("{},,{}", peer(1), peer(2))))]),
    vec![list]
  );
  // Spaces around an item, any case of the address and slashes at the end of the URL are accepted.
  let c = load(&test_env(
    0,
    &[(
      "PEERS",
      Some(&format!(
        " {}@http://a/// , 0x{}@https://b:1/x/ ",
        TEST_ADDRESSES[1].to_lowercase(),
        TEST_ADDRESSES[2][2..].to_uppercase()
      )),
    )],
  ));
  assert_eq!(
    c.peers,
    vec![
      PeerConfig {
        address: TEST_ADDRESSES[1].to_string(),
        url: "http://a".to_string()
      },
      PeerConfig {
        address: TEST_ADDRESSES[2].to_string(),
        url: "https://b:1/x".to_string()
      }
    ]
  );
}

#[test]
fn peers_twice_or_self() {
  let twice = format!(
    "{}@http://a,{}@http://b",
    TEST_ADDRESSES[1],
    TEST_ADDRESSES[1].to_lowercase()
  );
  assert_eq!(
    problems(&[("PEERS", Some(&twice))]),
    vec!["PEERS contains an address twice"]
  );
  let own = format!("{}@http://a,{}@http://b", TEST_ADDRESSES[0], TEST_ADDRESSES[1]);
  assert_eq!(
    problems(&[("PEERS", Some(&own))]),
    vec!["PEERS must not contain this signer itself"]
  );
  let all = format!("{}@http://a,{}@http://b,x", TEST_ADDRESSES[0], TEST_ADDRESSES[0]);
  assert_eq!(
    problems(&[("PEERS", Some(&all))]),
    vec![
      "PEERS must be a comma-separated list of <address>@<http(s) url>",
      "PEERS contains an address twice",
      "PEERS must not contain this signer itself",
      "THRESHOLD must be a majority of the 1 signers and at most 1",
    ]
  );
}

#[test]
fn offline_signers_refusals() {
  let two = format!("{}, {}", TEST_ADDRESSES[1], TEST_ADDRESSES[2]);
  let twice = format!("{},{}", TEST_ADDRESSES[2], TEST_ADDRESSES[2].to_lowercase());
  let malformed = format!("{},,0x12", TEST_ADDRESSES[2]);
  assert_eq!(
    problems_of(&oxide(&[("OFFLINE_SIGNERS", Some(&malformed))]), &no_files),
    vec!["OFFLINE_SIGNERS must be a comma-separated list of EVM addresses"]
  );
  assert_eq!(
    problems_of(&oxide(&[("OFFLINE_SIGNERS", Some(&twice))]), &no_files),
    vec![
      "OFFLINE_SIGNERS contains an address twice",
      "OFFLINE_SIGNERS leaves fewer signers online than THRESHOLD"
    ]
  );
  assert_eq!(
    problems(&[("OFFLINE_SIGNERS", Some(TEST_ADDRESSES[2]))]),
    vec!["OFFLINE_SIGNERS needs VAULT_BACKEND=oxide"]
  );
  assert_eq!(
    problems_of(&oxide(&[("OFFLINE_SIGNERS", Some(&two))]), &no_files),
    vec!["OFFLINE_SIGNERS leaves fewer signers online than THRESHOLD"]
  );
}

#[test]
fn offline_signers_and_the_views_of_the_signer_set() {
  // 2-of-3 with the third signer offline (a recovery key on paper).
  let c = load(&oxide(&[("OFFLINE_SIGNERS", Some(&TEST_ADDRESSES[2].to_lowercase()))]));
  assert_eq!(c.offline_signers, vec![TEST_ADDRESSES[2]]);
  assert_eq!(
    configured_signers(&c),
    vec![TEST_ADDRESSES[2], TEST_ADDRESSES[1], TEST_ADDRESSES[0]]
  );
  assert_eq!(online_signers(&c), vec![TEST_ADDRESSES[1], TEST_ADDRESSES[0]]);
  assert_eq!(
    online_peers(&c),
    vec![PeerConfig {
      address: TEST_ADDRESSES[1].to_string(),
      url: "http://signer2.test:7100".to_string()
    }]
  );
  // Values produced by the TypeScript signer.
  assert_eq!(
    vault_participants(&c),
    vec![TEST_ADDRESSES[1], TEST_ADDRESSES[0], TEST_ADDRESSES[2]]
  );
  assert_eq!(
    ceremony_id_of(&c),
    "ba368c34477264c458fa1eb3f4323fd338e92b8ff7e54c01504db36c8f0dfd46"
  );

  // The offline signer may be this signer itself (the temporary machine of the ceremony).
  let c = load(&oxide(&[("OFFLINE_SIGNERS", Some(&TEST_ADDRESSES[0].to_lowercase()))]));
  assert_eq!(online_signers(&c), vec![TEST_ADDRESSES[2], TEST_ADDRESSES[1]]);
  assert_eq!(online_peers(&c).len(), 2);
  assert_eq!(
    vault_participants(&c),
    vec![TEST_ADDRESSES[2], TEST_ADDRESSES[1], TEST_ADDRESSES[0]]
  );
  // Value produced by the TypeScript signer.
  assert_eq!(
    ceremony_id_of(&c),
    "2777c260248ff8234cda58168cf7d633a3d353b35962998018a0bbefc0ed7f5a"
  );
}

#[test]
fn at_most_16_signers() {
  let many = |n: usize| {
    (0..n)
      .map(|i| format!("0x{:040x}@http://p{i}", i + 1))
      .collect::<Vec<_>>()
      .join(",")
  };
  assert_eq!(
    problems(&[("PEERS", Some(&many(15))), ("THRESHOLD", Some("9"))]),
    Vec::<String>::new()
  );
  assert_eq!(
    problems(&[("PEERS", Some(&many(16))), ("THRESHOLD", Some("9"))]),
    vec!["at most 16 signers are supported"]
  );
}

#[test]
fn threshold_refusals() {
  assert_eq!(problems(&[("THRESHOLD", None)]), vec!["THRESHOLD is required"]);
  assert_eq!(
    problems(&[("THRESHOLD", None), ("PEERS", None)]),
    vec!["PEERS is required", "THRESHOLD is required"]
  );
  assert_eq!(
    problems(&[("THRESHOLD", Some("two"))]),
    vec!["THRESHOLD must be an integer between 2 and 16"]
  );
  assert_eq!(
    problems(&[("THRESHOLD", Some("17"))]),
    vec!["THRESHOLD must be an integer between 2 and 16"]
  );
  assert_eq!(
    problems(&[("THRESHOLD", Some("4"))]),
    vec!["THRESHOLD must be a majority of the 3 signers and at most 3"]
  );
  assert_eq!(problems(&[("THRESHOLD", Some("3"))]), Vec::<String>::new());
  assert_eq!(
    problems(&[("PEERS", Some(&five_peers())), ("THRESHOLD", Some("2"))]),
    vec!["THRESHOLD must be a majority of the 5 signers and at most 5"]
  );
}

#[test]
fn monero_network_refusals() {
  let text = "MONERO_NETWORK must be one of mainnet, testnet, stagenet (regtest uses mainnet)";
  assert_eq!(problems(&[("MONERO_NETWORK", Some("regtest"))]), vec![text]);
  assert_eq!(problems(&[("MONERO_NETWORK", Some("Mainnet"))]), vec![text]);
  assert_eq!(
    problems(&[("MONERO_NETWORK", None)]),
    vec!["MONERO_NETWORK is required"]
  );
  assert_eq!(
    load(&test_env(0, &[("MONERO_NETWORK", Some(" stagenet "))])).network,
    Network::Stagenet
  );
  assert_eq!(
    load(&test_env(0, &[("MONERO_NETWORK", Some("testnet"))])).network,
    Network::Testnet
  );
}

#[test]
fn log_level_refusal() {
  assert_eq!(
    problems(&[("LOG_LEVEL", Some("verbose"))]),
    vec!["LOG_LEVEL must be one of debug, info, warn, error"]
  );
  assert_eq!(
    load(&test_env(0, &[("LOG_LEVEL", Some("debug"))])).log_level,
    Level::Debug
  );
  assert_eq!(load(&test_env(0, &[])).log_level, Level::Info);
}

#[test]
fn leader_skew_below_half_of_the_slot() {
  assert_eq!(
    problems(&[("LEADER_SKEW_SECONDS", Some("30"))]),
    vec!["LEADER_SKEW_SECONDS must be below half of SLOT_SECONDS"]
  );
  assert_eq!(
    load(&test_env(0, &[("LEADER_SKEW_SECONDS", Some("29"))])).leader_skew_seconds,
    29
  );
}

#[test]
fn wallet_name_refusal() {
  let text = "WALLET_NAME may only contain letters, digits, \".\", \"_\" and \"-\"";
  assert_eq!(problems(&[("WALLET_NAME", Some("../vault"))]), vec![text]);
  assert_eq!(problems(&[("WALLET_NAME", Some(&"a".repeat(65)))]), vec![text]);
  assert_eq!(problems(&[("WALLET_NAME", Some("v\u{e4}ult"))]), vec![text]);
  assert_eq!(
    load(&test_env(0, &[("WALLET_NAME", Some(&"a".repeat(64)))])).wallet_name,
    "a".repeat(64)
  );
  assert_eq!(
    load(&test_env(0, &[("WALLET_NAME", Some("Va.u_l-t9"))])).wallet_name,
    "Va.u_l-t9"
  );
}

#[test]
fn integer_refusals() {
  // (variable, a value below the range, a value above the range, the text)
  let cases = [
    (
      "SLOT_SECONDS",
      "4",
      "86401",
      "SLOT_SECONDS must be an integer between 5 and 86400",
    ),
    (
      "DEPOSIT_CONFIRMATIONS",
      "9",
      "10001",
      "DEPOSIT_CONFIRMATIONS must be an integer between 10 and 10000",
    ),
    (
      "DEPOSIT_CONFIRMATIONS_LARGE",
      "9",
      "10001",
      "DEPOSIT_CONFIRMATIONS_LARGE must be an integer between 10 and 10000",
    ),
    (
      "DEPOSIT_WINDOW_BLOCKS",
      "0",
      "10001",
      "DEPOSIT_WINDOW_BLOCKS must be an integer between 1 and 10000",
    ),
    (
      "PAYOUT_CONFIRMATIONS",
      "0",
      "10001",
      "PAYOUT_CONFIRMATIONS must be an integer between 1 and 10000",
    ),
    (
      "EVM_CONFIRMATIONS",
      "-1",
      "10001",
      "EVM_CONFIRMATIONS must be an integer between 0 and 10000",
    ),
    (
      "API_PORT",
      "0",
      "65536",
      "API_PORT must be an integer between 1 and 65535",
    ),
    (
      "POLL_INTERVAL_SECONDS",
      "0",
      "3601",
      "POLL_INTERVAL_SECONDS must be an integer between 1 and 3600",
    ),
    (
      "AUDIT_INTERVAL_SECONDS",
      "0",
      "86401",
      "AUDIT_INTERVAL_SECONDS must be an integer between 1 and 86400",
    ),
    (
      "AUDIT_GRACE_SECONDS",
      "-0",
      "86401",
      "AUDIT_GRACE_SECONDS must be an integer between 0 and 86400",
    ),
    (
      "ROUTE_MARGIN",
      "0",
      "100001",
      "ROUTE_MARGIN must be an integer between 1 and 100000",
    ),
    (
      "MIN_UNLOCKED_OUTPUTS",
      "0",
      "9",
      "MIN_UNLOCKED_OUTPUTS must be an integer between 1 and 8",
    ),
    (
      "ROUTE_RATE_LIMIT_PER_HOUR",
      "0",
      "100001",
      "ROUTE_RATE_LIMIT_PER_HOUR must be an integer between 1 and 100000",
    ),
    (
      "RESCAN_RATE_LIMIT_PER_HOUR",
      "0",
      "100001",
      "RESCAN_RATE_LIMIT_PER_HOUR must be an integer between 1 and 100000",
    ),
    (
      "SIGNING_FAILURE_THRESHOLD",
      "0",
      "1000001",
      "SIGNING_FAILURE_THRESHOLD must be an integer between 1 and 1000000",
    ),
    (
      "MAX_MINT_ATTEMPTS",
      "0",
      "101",
      "MAX_MINT_ATTEMPTS must be an integer between 1 and 100",
    ),
    (
      "ADMIN_SIGNATURE_SECONDS",
      "59",
      "604801",
      "ADMIN_SIGNATURE_SECONDS must be an integer between 60 and 604800",
    ),
    (
      "RPC_TIMEOUT_MS",
      "999",
      "3600001",
      "RPC_TIMEOUT_MS must be an integer between 1000 and 3600000",
    ),
    (
      "PEER_TIMEOUT_MS",
      "999",
      "3600001",
      "PEER_TIMEOUT_MS must be an integer between 1000 and 3600000",
    ),
  ];
  for (name, low, high, text) in cases {
    for bad in [low, high, "1.0", "1e3", "0x10", "+5", "\u{ff15}", "ten"] {
      assert!(problems(&[(name, Some(bad))]).iter().any(|p| p == text), "{name}={bad}");
    }
  }
  assert_eq!(
    problems(&[("LEADER_SKEW_SECONDS", Some("3601"))]),
    vec!["LEADER_SKEW_SECONDS must be an integer between 0 and 3600"]
  );
  // Off the devnet a payout waits at least 10 confirmations.
  assert_eq!(
    problems(&[("EVM_CHAIN_ID", Some("1"))]),
    vec!["PAYOUT_CONFIRMATIONS must be an integer between 10 and 10000"]
  );
  assert_eq!(
    load(&test_env(
      0,
      &[("EVM_CHAIN_ID", Some("1")), ("PAYOUT_CONFIRMATIONS", None)]
    ))
    .payout_confirmations,
    10
  );
}

#[test]
fn chain_id_refusals() {
  let text = "EVM_CHAIN_ID must be an integer between 1 and 9007199254740991";
  let payout = "PAYOUT_CONFIRMATIONS must be an integer between 10 and 10000";
  // 2^53 and 2^53 + 1 are not safe integers in JavaScript.
  for bad in ["0", "9007199254740992", "9007199254740993", &"9".repeat(400)] {
    assert_eq!(problems(&[("EVM_CHAIN_ID", Some(bad))]), vec![text, payout], "{bad}");
  }
  assert_eq!(
    problems(&[("EVM_CHAIN_ID", None)]),
    vec!["EVM_CHAIN_ID is required", payout]
  );
  assert_eq!(
    load(&test_env(
      0,
      &[
        ("EVM_CHAIN_ID", Some("9007199254740991")),
        ("PAYOUT_CONFIRMATIONS", Some("10"))
      ]
    ))
    .chain_id,
    9_007_199_254_740_991
  );
  assert_eq!(
    load(&test_env(
      0,
      &[("EVM_CHAIN_ID", Some("0000000000000000000000000031337"))]
    ))
    .chain_id,
    DEVNET_CHAIN_ID
  );
  assert_eq!(DEVNET_CHAIN_ID, 31337);
}

#[test]
fn deposit_lane_refusals() {
  assert_eq!(
    problems(&[
      ("DEPOSIT_CONFIRMATIONS", Some("40")),
      ("DEPOSIT_CONFIRMATIONS_LARGE", Some("39"))
    ]),
    vec!["DEPOSIT_CONFIRMATIONS_LARGE must not be below DEPOSIT_CONFIRMATIONS"]
  );
  assert_eq!(
    problems(&[("DEPOSIT_WINDOW_BLOCKS", Some("11"))]),
    vec!["DEPOSIT_WINDOW_BLOCKS must not exceed DEPOSIT_CONFIRMATIONS"]
  );
  assert_eq!(
    problems(&[("DEPOSIT_LARGE_AMOUNT", Some("0"))]),
    vec!["DEPOSIT_LARGE_AMOUNT must be at least 1"]
  );
  // The slow lane follows a longer fast lane.
  let c = load(&test_env(0, &[("DEPOSIT_CONFIRMATIONS", Some("40"))]));
  assert_eq!(
    (
      c.deposit_confirmations,
      c.deposit_confirmations_large,
      c.payout_confirmations
    ),
    (40, 40, 1)
  );
  let c = load(&test_env(
    0,
    &[
      ("DEPOSIT_CONFIRMATIONS", Some("12")),
      ("DEPOSIT_WINDOW_BLOCKS", Some("12")),
    ],
  ));
  assert_eq!(c.deposit_window_blocks, 12);
}

#[test]
fn big_integer_refusals() {
  let u64_text = |name: &str| format!("{name} must be a non-negative integer of at most 18446744073709551615");
  assert_eq!(
    problems(&[("DEPOSIT_LARGE_AMOUNT", Some("18446744073709551616"))]),
    vec![u64_text("DEPOSIT_LARGE_AMOUNT")]
  );
  assert_eq!(
    problems(&[("BRIDGE_DEPLOY_BLOCK", Some("4611686018427387904"))]),
    vec!["BRIDGE_DEPLOY_BLOCK must be a non-negative integer of at most 4611686018427387903"]
  );
  assert_eq!(
    problems(&[("MAX_FEE_PER_PAYOUT", Some(&"1".repeat(60)))]),
    vec![u64_text("MAX_FEE_PER_PAYOUT")]
  );
  assert_eq!(
    problems(&[
      ("BRIDGE_DEPLOY_BLOCK", Some("-1")),
      ("MAX_FEE_PER_PAYOUT", Some("1.5")),
      ("MIN_SPLIT_AMOUNT", Some("1e3")),
      ("DEPOSIT_LARGE_AMOUNT", Some("0x10"))
    ]),
    vec![
      "BRIDGE_DEPLOY_BLOCK must be a non-negative integer of at most 4611686018427387903".to_string(),
      u64_text("DEPOSIT_LARGE_AMOUNT"),
      u64_text("MAX_FEE_PER_PAYOUT"),
      u64_text("MIN_SPLIT_AMOUNT"),
    ]
  );
  let c = load(&test_env(
    0,
    &[
      ("BRIDGE_DEPLOY_BLOCK", Some("4611686018427387903")),
      ("MAX_FEE_PER_PAYOUT", Some("007")),
      ("MIN_SPLIT_AMOUNT", Some("0")),
      ("DEPOSIT_LARGE_AMOUNT", Some("18446744073709551615")),
    ],
  ));
  assert_eq!(
    (
      c.bridge_deploy_block,
      c.max_fee_per_payout,
      c.min_split_amount,
      c.deposit_large_amount
    ),
    (4_611_686_018_427_387_903, 7, 0, u64::MAX)
  );
  let c = load(&test_env(0, &[]));
  assert_eq!(
    (
      c.bridge_deploy_block,
      c.max_fee_per_payout,
      c.min_split_amount,
      c.deposit_large_amount
    ),
    (0, 5_000_000_000, 100_000_000_000, 50_000_000_000_000)
  );
}

#[test]
fn fraction_refusals() {
  for bad in [
    "1.5", "half", ".5", "0.", "1.", "1.01", "2", "00.5", "+0.5", "0,5", "0.5e1", "1.0.0", "01",
  ] {
    assert_eq!(
      problems(&[("ADMIN_VETO_AFTER", Some(bad))]),
      vec!["ADMIN_VETO_AFTER must be a number between 0 and 1"],
      "{bad}"
    );
  }
  // (value, the number as the TypeScript signer writes it in the start-up log line)
  for (good, shown) in [
    ("0", "0"),
    ("1", "1"),
    ("1.000", "1"),
    ("0.0", "0"),
    ("0.50", "0.5"),
    ("0.1", "0.1"),
    ("0.000001", "0.000001"),
    ("0.0000001", "1e-7"),
    ("0.000000123", "1.23e-7"),
    ("0.00000123", "0.00000123"),
    ("0.30000000000000004", "0.30000000000000004"),
    ("0.123456789012345678901234567890", "0.12345678901234568"),
    ("0.99999999999999999999", "1"),
  ] {
    let c = load(&test_env(0, &[("ADMIN_VETO_AFTER", Some(good))]));
    assert_eq!(c.admin_veto_after, good.parse::<f64>().unwrap());
    assert!(
      to_json(&describe_config(&c)).contains(&format!("\"adminVetoAfter\":{shown},")),
      "{good}"
    );
  }
}

#[test]
fn switch_refusals() {
  assert_eq!(
    problems(&[
      ("RELAYER_ENABLED", Some("yes")),
      ("PAUSE_ON_BAD_PROPOSAL", Some("TRUE")),
      ("PAYOUT_REQUIRE_ALL_PEERS", Some("on")),
      ("AUTO_APPROVE_ADMIN", Some("2"))
    ]),
    vec![
      "RELAYER_ENABLED must be \"true\"/\"1\" or \"false\"/\"0\"",
      "PAUSE_ON_BAD_PROPOSAL must be \"true\"/\"1\" or \"false\"/\"0\"",
      "PAYOUT_REQUIRE_ALL_PEERS must be \"true\"/\"1\" or \"false\"/\"0\"",
      "AUTO_APPROVE_ADMIN must be \"true\"/\"1\" or \"false\"/\"0\"",
    ]
  );
  let c = load(&test_env(
    0,
    &[
      ("PAUSE_ON_BAD_PROPOSAL", Some("0")),
      ("PAYOUT_REQUIRE_ALL_PEERS", Some("false")),
    ],
  ));
  assert!(!c.pause_on_bad_proposal);
  assert!(!c.require_all_peers_clear);
  let c = load(&test_env(0, &[]));
  assert!(c.pause_on_bad_proposal);
}

#[test]
fn auto_approve_admin_only_on_the_devnet() {
  assert_eq!(
    problems(&[
      ("EVM_CHAIN_ID", Some("1")),
      ("PAYOUT_CONFIRMATIONS", Some("10")),
      ("AUTO_APPROVE_ADMIN", Some("true"))
    ]),
    vec!["AUTO_APPROVE_ADMIN is only allowed on the local devnet (EVM_CHAIN_ID 31337)"]
  );
}

#[test]
fn url_refusals() {
  let text = |name: &str| format!("{name} must be an http(s) URL without credentials");
  assert_eq!(
    problems(&[("MONERO_WALLET_RPC_URL", Some("wallet:18082"))]),
    vec![text("MONERO_WALLET_RPC_URL")]
  );
  assert_eq!(
    problems(&[("MONERO_DAEMON_RPC_URL", Some("ftp://monerod"))]),
    vec![text("MONERO_DAEMON_RPC_URL")]
  );
  assert_eq!(
    problems(&[("EVM_RPC_URL", Some("http://user:secret@evm:8545"))]),
    vec![text("EVM_RPC_URL")]
  );
  assert_eq!(
    problems_of(&oxide(&[("VAULT_URL", Some("vault"))]), &no_files),
    vec![text("VAULT_URL")]
  );
  assert_eq!(
    problems(&[
      ("MONERO_WALLET_RPC_URL", None),
      ("MONERO_DAEMON_RPC_URL", Some(" ")),
      ("EVM_RPC_URL", None)
    ]),
    vec![
      "MONERO_WALLET_RPC_URL is required",
      "MONERO_DAEMON_RPC_URL is required",
      "EVM_RPC_URL is required"
    ]
  );
  // The value is kept as written, without the slashes at its end.
  let c = load(&test_env(
    0,
    &[
      ("MONERO_WALLET_RPC_URL", Some("http://wallet.test:18082///")),
      ("MONERO_DAEMON_RPC_URL", Some("https://monerod.test/json_rpc/")),
      ("EVM_RPC_URL", Some("HTTP://EVM.test:8545/?key=a/")),
    ],
  ));
  assert_eq!(
    (
      c.wallet_rpc_url.as_str(),
      c.daemon_rpc_url.as_str(),
      c.evm_rpc_url.as_str()
    ),
    (
      "http://wallet.test:18082",
      "https://monerod.test/json_rpc",
      "HTTP://EVM.test:8545/?key=a"
    )
  );
}

#[test]
fn bridge_address_refusal() {
  assert_eq!(
    problems(&[("BRIDGE_ADDRESS", Some("0x1234"))]),
    vec!["BRIDGE_ADDRESS must be an EVM address"]
  );
  assert_eq!(
    problems(&[("BRIDGE_ADDRESS", Some(&BRIDGE[2..]))]),
    vec!["BRIDGE_ADDRESS must be an EVM address"]
  );
  // Any case is accepted (also a wrong checksum) and stored in checksum form.
  assert_eq!(
    load(&test_env(0, &[("BRIDGE_ADDRESS", Some(&BRIDGE.to_lowercase()))]))
      .bridge_address
      .as_deref(),
    Some(BRIDGE)
  );
  assert_eq!(
    load(&test_env(
      0,
      &[("BRIDGE_ADDRESS", Some("0x13C03FFD55853d8B68EF5dB130FA457F35950a4b"))]
    ))
    .bridge_address
    .as_deref(),
    Some(BRIDGE)
  );
  let c = load(&test_env(
    0,
    &[
      ("BRIDGE_ADDRESS", None),
      ("DEPLOYMENTS_FILE", Some(" ./deployments.json ")),
    ],
  ));
  assert_eq!(c.bridge_address, None);
  assert_eq!(c.deployments_file.as_deref(), Some("./deployments.json"));
}

#[test]
fn white_space_as_javascript_trims_it() {
  let c = load(&test_env(
    0,
    &[
      ("THRESHOLD", Some("\u{a0}2\u{3000}")),
      ("EVM_CHAIN_ID", Some("\u{feff}31337\u{2028}")),
      ("API_PORT", Some("\t7101\r\n")),
      ("DATA_DIR", Some("  ./d  ")),
      ("API_HOST", Some(" 127.0.0.1 ")),
      ("WALLET_NAME", Some(" v ")),
    ],
  ));
  assert_eq!(
    (
      c.threshold,
      c.chain_id,
      c.api_port,
      c.data_dir.as_str(),
      c.api_host.as_str(),
      c.wallet_name.as_str()
    ),
    (2, 31337, 7101, "./d", "127.0.0.1", "v")
  );
  // U+0085 (next line) is not white space in JavaScript.
  assert_eq!(
    problems(&[("API_PORT", Some("7101\u{85}"))]),
    vec!["API_PORT must be an integer between 1 and 65535"]
  );
  // A value of white space only is an unset variable.
  let c = load(&test_env(
    0,
    &[
      ("LOG_LEVEL", Some(" ")),
      ("DATA_DIR", Some("\u{feff}")),
      ("API_HOST", Some("\u{3000}")),
      ("WALLET_NAME", Some("\t")),
      ("BRIDGE_ADDRESS", Some("")),
    ],
  ));
  assert_eq!(
    (
      c.log_level,
      c.data_dir.as_str(),
      c.api_host.as_str(),
      c.wallet_name.as_str(),
      c.bridge_address
    ),
    (Level::Info, "./data", "0.0.0.0", "vault", None)
  );
}

#[test]
fn sort_addresses_orders_by_numeric_value() {
  let list: Vec<String> = [
    "0xFF00000000000000000000000000000000000000",
    "0x00000000000000000000000000000000000000aa",
    "0xab00000000000000000000000000000000000000",
  ]
  .map(String::from)
  .to_vec();
  assert_eq!(
    sort_addresses(&list),
    vec![
      "0x00000000000000000000000000000000000000aa",
      "0xab00000000000000000000000000000000000000",
      "0xFF00000000000000000000000000000000000000"
    ]
  );
}

#[test]
fn load_config_from_reads_secret_files_from_disk() {
  // A path that cannot exist: the file is reported as unreadable, the path is not shown.
  let env = test_env(
    0,
    &[
      ("SIGNER_EVM_KEY", None),
      ("SIGNER_EVM_KEY_FILE", Some("/nonexistent-dir-for-this-test/key")),
    ],
  );
  let err = load_config_from(&env).unwrap_err();
  assert_eq!(
    err,
    Error::Config(vec!["SIGNER_EVM_KEY_FILE cannot be read".to_string()])
  );
  assert_eq!(
    err.to_string(),
    "invalid configuration:\n- SIGNER_EVM_KEY_FILE cannot be read"
  );
  assert_eq!(load_config_from(&test_env(0, &[])).unwrap(), load(&test_env(0, &[])));
}

// ---- cross-check with the TypeScript signer ----

/// Value produced by the TypeScript signer: `JSON.stringify(describeConfig(loadConfig(testEnv())))`.
const TS_DESCRIBE_TEST_ENV: &str = r#"{"vaultBackend":"wallet-rpc","vaultUrl":"","signerAddress":"0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266","peers":[{"address":"0x70997970C51812dc3A010C7d01b50e0d17dc79C8","url":"http://signer2.test:7100"},{"address":"0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC","url":"http://signer3.test:7100"}],"offlineSigners":[],"threshold":2,"network":"mainnet","walletRpcUrl":"http://wallet.test:18082","daemonRpcUrl":"http://monerod.test:18081","walletName":"vault","evmRpcUrl":"http://evm.test:8545","chainId":31337,"bridgeAddress":"0x13c03FfD55853d8B68EF5dB130FA457F35950a4b","deploymentsFile":null,"bridgeDeployBlock":"0","evmConfirmations":3,"depositConfirmations":10,"depositConfirmationsLarge":30,"depositLargeAmount":"50000000000000","depositWindowBlocks":10,"payoutConfirmations":1,"dataDir":"./data-test","apiHost":"0.0.0.0","apiPort":7100,"logLevel":"info","pollSeconds":10,"auditSeconds":60,"auditGraceSeconds":30,"slotSeconds":60,"leaderSkewSeconds":2,"routeMargin":50,"maxFeePerPayout":"5000000000","minUnlockedOutputs":3,"minSplitAmount":"100000000000","relayer":false,"routeRateLimitPerHour":10,"rescanRateLimitPerHour":6,"signingFailureThreshold":3,"pauseOnBadProposal":true,"requireAllPeersClear":true,"autoApproveAdmin":false,"maxMintAttempts":3,"adminVetoAfter":0.5,"adminSignatureSeconds":3600,"rpcTimeoutMs":120000,"peerTimeoutMs":30000}"#;
/// Value produced by the TypeScript signer: `ceremonyIdOf(loadConfig(testEnv()))`.
const TS_CEREMONY_ID_TEST_ENV: &str = "640144a2829b31166b059ba87b96a4d2d52f2d3a9ca9b26cf54123406b807730";

#[test]
fn the_test_environment_gives_the_values_of_the_typescript_signer() {
  let c = load(&test_env(0, &[]));
  assert_eq!(to_json(&describe_config(&c)), TS_DESCRIBE_TEST_ENV);
  assert_eq!(ceremony_id_of(&c), TS_CEREMONY_ID_TEST_ENV);
  // Values produced by the TypeScript signer: vaultParticipants, configuredSigners, onlineSigners.
  let sorted = vec![TEST_ADDRESSES[2], TEST_ADDRESSES[1], TEST_ADDRESSES[0]];
  assert_eq!(vault_participants(&c), sorted);
  assert_eq!(configured_signers(&c), sorted);
  assert_eq!(online_signers(&c), sorted);
  assert_eq!(online_peers(&c), c.peers);
  assert_eq!(
    (
      c.signer_key.as_str(),
      c.wallet_password.as_str(),
      c.vault_api_token.as_str()
    ),
    (TEST_KEYS[0], TEST_PASSWORD, "")
  );
  // Every signer of the set computes the same ceremony id.
  for i in 1..3 {
    assert_eq!(ceremony_id_of(&load(&test_env(i, &[]))), TS_CEREMONY_ID_TEST_ENV);
  }
}

/// Made by the TypeScript signer (see the "note" in the file): 638 environments with the problem list
/// or the loaded configuration, and 174 URL texts with what `new URL()` and the checks say.
const TS_VECTORS: &str = include_str!("vectors/config-typescript.json");

fn vector_env(scenario: &Value) -> Env {
  let mut env = if scenario["base"] == "test" {
    test_env(0, &[])
  } else {
    Env::new()
  };
  for (name, value) in scenario["over"].as_object().unwrap() {
    match value.as_str() {
      Some(value) => env.insert(name.clone(), value.to_string()),
      None => env.remove(name),
    };
  }
  env
}

#[test]
fn every_environment_gives_the_answer_of_the_typescript_signer() {
  let vectors: Value = serde_json::from_str(TS_VECTORS).unwrap();
  let file_map = vectors["files"].as_object().unwrap().clone();
  let read = |path: &str| match file_map.get(path).and_then(Value::as_str) {
    Some(text) => Ok(text.to_string()),
    None => Err(std::io::Error::other("ENOENT")),
  };
  let scenarios = vectors["scenarios"].as_array().unwrap();
  assert_eq!(scenarios.len(), 638);
  let mut differences = Vec::new();
  let mut loaded = 0;
  for (i, scenario) in scenarios.iter().enumerate() {
    let name = scenario["name"]
      .as_str()
      .map(String::from)
      .unwrap_or_else(|| format!("random, line {i}"));
    let (got, want) = match load_config(&vector_env(scenario), &read) {
      Err(Error::Config(problems)) => (json!(problems), scenario["problems"].clone()),
      Err(other) => panic!("{name}: {other}"),
      Ok(c) => {
        loaded += 1;
        let peers: Vec<Value> = online_peers(&c)
          .iter()
          .map(|p| json!({ "address": p.address, "url": p.url }))
          .collect();
        let all = json!({
          "describe": to_json(&describe_config(&c)),
          "secrets": [c.signer_key, c.wallet_password, c.vault_api_token],
          "ceremonyId": ceremony_id_of(&c),
          "configuredSigners": configured_signers(&c),
          "onlineSigners": online_signers(&c),
          "onlinePeers": peers,
          "vaultParticipants": vault_participants(&c),
        });
        if scenario["ok"] == json!(sha256_hex(to_json(&all).as_bytes())) {
          continue;
        }
        (all, scenario["ok"].clone())
      }
    };
    if got != want {
      differences.push(format!(
        "{name}: {}\n  Rust:       {got}\n  TypeScript: {want}",
        scenario["over"]
      ));
    }
  }
  assert!(
    differences.is_empty(),
    "{} differences\n{}",
    differences.len(),
    differences.join("\n")
  );
  assert_eq!(loaded, 101);
}

#[test]
fn urls_are_accepted_and_refused_as_by_the_typescript_signer() {
  let vectors: Value = serde_json::from_str(TS_VECTORS).unwrap();
  let urls = vectors["urls"].as_array().unwrap();
  assert_eq!(urls.len(), 174);
  // THE ONE KNOWN DIFFERENCE. A host name in plain ASCII with a label that starts with "xn--" and is not
  // valid Punycode / IDNA: Node.js (`new URL`) takes it as it is, the `url` crate refuses it, as the URL
  // standard says. So the Rust signer refuses to start with such a URL and the TypeScript signer starts.
  let stricter = ["http://xn--", "https://xn--a", "http://xn--zz", "http://xn--a.b"];
  let mut differences = Vec::new();
  for entry in urls {
    let (text, want) = (entry[0].as_str().unwrap(), entry[1].as_bool().unwrap());
    let want = want && !stricter.contains(&text);
    let as_rpc = problems(&[("EVM_RPC_URL", Some(text))]);
    if as_rpc.is_empty() != want {
      differences.push(format!("EVM_RPC_URL {text:?}: TypeScript accepts: {want}"));
    }
    if !want && as_rpc != vec!["EVM_RPC_URL must be an http(s) URL without credentials"] {
      differences.push(format!("EVM_RPC_URL {text:?}: {as_rpc:?}"));
    }
    // A comma would cut the list of peers in two.
    if text.contains(',') {
      continue;
    }
    let as_peer = problems(&[("PEERS", Some(&format!("{}@{text},{}", TEST_ADDRESSES[1], peer(2))))]);
    if as_peer.is_empty() != want {
      differences.push(format!("PEERS {text:?}: TypeScript accepts: {want}"));
    }
  }
  assert!(
    differences.is_empty(),
    "{} differences\n{}",
    differences.len(),
    differences.join("\n")
  );
}
