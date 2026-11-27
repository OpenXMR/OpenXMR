// SPDX-License-Identifier: GPL-3.0-or-later
//! The deployments file (`deployments/<chainId>.json`, SPEC 4.6). Port of `keeper/src/deployments.ts`.

use crate::address::Address;
use crate::config::Config;
use crate::time::now_ms;
use crate::types::{fail, Error, Res};
use serde_json::Value;
use std::path::Path;

#[derive(Debug, Clone)]
pub struct LendMarket {
  /// 32 bytes of hex, as written in the file.
  pub id: String,
  pub oracle: Address,
}

/// The entries of the file. An entry nobody needs may be missing (a phase that was not deployed).
#[derive(Debug, Clone, Default)]
pub struct Deployments {
  pub chain_id: f64,
  pub bridge: Option<Address>,
  pub oxmr: Option<Address>,
  pub factory: Option<Address>,
  pub router: Option<Address>,
  pub weth: Option<Address>,
  pub limit_orders: Option<Address>,
  pub deposit_swapper: Option<Address>,
  pub ousd: Option<Address>,
  pub cdp_engine: Option<Address>,
  pub oracle: Option<Address>,
  /// Lending market (present when that phase was deployed; needed only with LEND_LIQUIDATE=1).
  pub morpho: Option<Address>,
  pub lend_lens: Option<Address>,
  /// Loan token symbol -> market id and its oracle adapter, in file order.
  pub lend_markets: Vec<(String, LendMarket)>,
}

macro_rules! getters {
  ($($field:ident => $name:literal),* $(,)?) => {
    impl Deployments {
      $(
        /// The address; an error when the entry is missing (only possible when no enabled feature needs it).
        pub fn $field(&self) -> Res<&Address> {
          self.$field.as_ref().ok_or_else(|| Error(format!("deployments file: {} is missing", $name)))
        }
      )*
    }
  };
}

getters! {
  bridge => "bridge", oxmr => "oxmr", router => "router", weth => "weth", limit_orders => "limitOrders",
  deposit_swapper => "depositSwapper", ousd => "ousd", cdp_engine => "cdpEngine", oracle => "oracle",
  morpho => "morpho", lend_lens => "lendLens",
}

const FIELDS: [&str; 12] = [
  "bridge",
  "oxmr",
  "factory",
  "router",
  "weth",
  "limitOrders",
  "depositSwapper",
  "ousd",
  "cdpEngine",
  "oracle",
  "morpho",
  "lendLens",
];

/// Which deployment entries the enabled features need. Entries nobody needs may be missing.
pub fn needed_fields(c: &Config) -> Vec<&'static str> {
  let mut need: Vec<&'static str> = Vec::new();
  let mut add = |fields: &[&'static str]| {
    for f in fields {
      if !need.contains(f) {
        need.push(f);
      }
    }
  };
  if c.orders {
    add(&["limitOrders", "router", "weth", "oxmr"]);
  }
  if c.intents {
    add(&["depositSwapper", "bridge"]);
  }
  if c.oracle {
    add(&["oracle"]);
  }
  if c.liquidate {
    add(&["cdpEngine", "ousd"]);
  }
  if c.lend_liquidate {
    add(&["morpho", "lendLens", "lendMarkets"]);
  }
  need
}

fn is_hex32(s: &str) -> bool {
  s.len() == 66 && s.starts_with("0x") && s.bytes().skip(2).all(|c| c.is_ascii_hexdigit())
}

pub fn parse_deployments(raw: &str, need: &[&str]) -> Res<Deployments> {
  let json: Value = serde_json::from_str(raw).map_err(|_| Error("deployments file is not valid JSON".into()))?;
  let o = match &json {
    Value::Object(o) => o,
    Value::Array(_) => return fail("deployments file: chainId missing"), // an array is an object in JavaScript
    _ => return fail("deployments file must be a JSON object"),
  };
  let chain_id = match o.get("chainId") {
    Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
    _ => return fail("deployments file: chainId missing"),
  };
  let mut dep = Deployments {
    chain_id,
    ..Deployments::default()
  };
  for f in FIELDS {
    let v = o.get(f);
    if matches!(v, None | Some(Value::Null)) && !need.contains(&f) {
      continue; // phase 1 files carry null for the stablecoin contracts
    }
    let addr = match v {
      Some(Value::String(s)) => Address::parse_raw(s),
      _ => None,
    };
    let Some(addr) = addr else {
      return fail(format!("deployments file: {f} is missing or not an address"));
    };
    let slot = match f {
      "bridge" => &mut dep.bridge,
      "oxmr" => &mut dep.oxmr,
      "factory" => &mut dep.factory,
      "router" => &mut dep.router,
      "weth" => &mut dep.weth,
      "limitOrders" => &mut dep.limit_orders,
      "depositSwapper" => &mut dep.deposit_swapper,
      "ousd" => &mut dep.ousd,
      "cdpEngine" => &mut dep.cdp_engine,
      "oracle" => &mut dep.oracle,
      "morpho" => &mut dep.morpho,
      _ => &mut dep.lend_lens,
    };
    *slot = Some(addr);
  }
  // The lending markets: read only when the feature needs them; otherwise the key may be null, absent or anything.
  if need.contains(&"lendMarkets") {
    let m = match o.get("lendMarkets") {
      Some(Value::Object(m)) if !m.is_empty() => m,
      _ => return fail("deployments file: lendMarkets is missing or empty (the lending market is not deployed)"),
    };
    for (symbol, raw) in m {
      let e = raw.as_object();
      let id = e
        .and_then(|e| e.get("id"))
        .and_then(Value::as_str)
        .filter(|s| is_hex32(s));
      let Some(id) = id else {
        return fail(format!(
          "deployments file: lendMarkets.{symbol}.id is not 32 bytes of hex"
        ));
      };
      let oracle = e
        .and_then(|e| e.get("oracle"))
        .and_then(Value::as_str)
        .and_then(Address::parse_raw);
      let Some(oracle) = oracle else {
        return fail(format!(
          "deployments file: lendMarkets.{symbol}.oracle is not an address"
        ));
      };
      dep.lend_markets.push((
        symbol.clone(),
        LendMarket {
          id: id.to_string(),
          oracle,
        },
      ));
    }
  }
  Ok(dep)
}

/// Waits (up to `wait_ms`) until the file exists and is valid, then returns it.
pub fn wait_for_deployments(path: &str, need: &[&str], wait_ms: u64) -> Res<Deployments> {
  let deadline = now_ms().saturating_add(wait_ms);
  let mut last_error = "file does not exist".to_string();
  loop {
    if Path::new(path).exists() {
      match std::fs::read_to_string(path) {
        Ok(text) => match parse_deployments(&text, need) {
          Ok(d) => return Ok(d),
          Err(e) => last_error = e.0,
        },
        Err(e) => last_error = e.to_string(),
      }
    }
    let now = now_ms();
    if now >= deadline {
      return fail(format!("deployments not available after {wait_ms} ms: {last_error}"));
    }
    let pause = deadline.saturating_sub(now).clamp(50, 1_000);
    std::thread::sleep(std::time::Duration::from_millis(pause));
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use serde_json::json;

  const ADDR: &str = "0x1111111111111111111111111111111111111111";

  fn need_oracle_only() -> Vec<&'static str> {
    vec!["oracle"]
  }

  #[test]
  fn requires_only_what_the_enabled_features_need() {
    let need = need_oracle_only();
    let d = parse_deployments(&json!({ "chainId": 31337, "oracle": ADDR }).to_string(), &need).unwrap();
    assert_eq!(d.oracle.as_ref().map(|a| a.text()), Some(ADDR));
    assert!(parse_deployments(&json!({ "chainId": 31337 }).to_string(), &need)
      .unwrap_err()
      .0
      .contains("oracle"));
    assert!(
      parse_deployments(&json!({ "chainId": 31337, "oracle": "0x12" }).to_string(), &need)
        .unwrap_err()
        .0
        .contains("oracle")
    );
    assert!(parse_deployments("{", &need).unwrap_err().0.contains("JSON"));
  }

  fn lend_cfg_need() -> Vec<&'static str> {
    let mut c = crate::config::parse_config(
      &[
        ("RPC_URL", "http://x"),
        (
          "KEEPER_KEY",
          "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
        ),
        ("DEPLOYMENTS_FILE", "f"),
        ("ORDERS", "0"),
        ("INTENTS", "0"),
        ("ORACLE", "0"),
        ("LEND_LIQUIDATE", "1"),
      ]
      .iter()
      .map(|(k, v)| (k.to_string(), v.to_string()))
      .collect(),
      &|_| Ok(String::new()),
    )
    .unwrap();
    c.lend_liquidate = true;
    needed_fields(&c)
  }

  #[test]
  fn lending_entries_are_needed_only_with_the_flag_and_may_be_null_without_it() {
    let off = need_oracle_only();
    // a file written before the lending phase (nulls), and one where other phases are missing altogether
    let raw = json!({ "chainId": 31337, "oracle": ADDR, "morpho": null, "lendLens": null, "lendMarkets": null, "limitOrders": null, "governor": null });
    let d = parse_deployments(&raw.to_string(), &off).unwrap();
    assert_eq!(d.oracle.as_ref().map(|a| a.text()), Some(ADDR));
    assert!(d.morpho.is_none());

    let mut on = lend_cfg_need();
    on.sort();
    assert_eq!(on, vec!["lendLens", "lendMarkets", "morpho"]);
    let id = format!("0x{}", "ab".repeat(32));
    let full = json!({ "chainId": 31337, "morpho": ADDR, "lendLens": ADDR, "lendRouter": ADDR, "lendIrm": ADDR, "cdpEngine": null,
      "lendMarkets": { "DAI": { "id": id, "oracle": ADDR }, "USDC": { "id": id, "oracle": ADDR } } });
    let parsed = parse_deployments(&full.to_string(), &on).unwrap();
    assert_eq!(parsed.morpho.as_ref().map(|a| a.text()), Some(ADDR));
    assert_eq!(
      parsed.lend_markets.iter().map(|m| m.0.as_str()).collect::<Vec<_>>(),
      vec!["DAI", "USDC"]
    );
    assert_eq!(parsed.lend_markets.first().map(|m| m.1.id.as_str()), Some(id.as_str()));
    let with = |k: &str, v: serde_json::Value| {
      let mut f = full.clone();
      f[k] = v;
      parse_deployments(&f.to_string(), &on).unwrap_err().0
    };
    assert!(with("morpho", json!(null)).contains("morpho"));
    assert!(with("lendMarkets", json!(null)).contains("lendMarkets"));
    assert!(with("lendMarkets", json!({})).contains("lendMarkets"));
    assert!(with("lendMarkets", json!({ "DAI": { "id": "0x12", "oracle": ADDR } })).contains("lendMarkets.DAI.id"));
    assert!(with("lendMarkets", json!({ "DAI": { "id": id, "oracle": "x" } })).contains("lendMarkets.DAI.oracle"));
  }

  #[test]
  fn an_unneeded_entry_that_is_present_must_still_be_an_address() {
    // as in the TypeScript keeper: only a missing or null entry is skipped
    let e = parse_deployments(
      &json!({ "chainId": 1, "oracle": ADDR, "bridge": "garbage" }).to_string(),
      &need_oracle_only(),
    )
    .unwrap_err();
    assert!(e.0.contains("bridge"));
  }

  #[test]
  fn chain_id_and_shape_errors() {
    let need = need_oracle_only();
    assert_eq!(
      parse_deployments("[]", &need).unwrap_err().0,
      "deployments file: chainId missing"
    );
    assert_eq!(
      parse_deployments("7", &need).unwrap_err().0,
      "deployments file must be a JSON object"
    );
    assert_eq!(
      parse_deployments("{\"chainId\":\"1\"}", &need).unwrap_err().0,
      "deployments file: chainId missing"
    );
  }
}
