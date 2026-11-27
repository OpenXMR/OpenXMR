// SPDX-License-Identifier: GPL-3.0-or-later
//! Golden vectors: everything below is compared with what viem 2.58.8 and the code of the TypeScript keeper produce
//! for the same input (`tests/golden.json`, made by `test/gen-golden.mjs`). Byte equality for call data, signed
//! transactions and log lines; equality of decoded values for return data, reverts and event topics.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing, clippy::panic)]

use oxmr_keeper::abi::{encode_call, keccak_topic, Token};
use oxmr_keeper::address::{checksum, keccak256, Address};
use oxmr_keeper::chain::{Call, CallError};
use oxmr_keeper::errors_gen;
use oxmr_keeper::log::line;
use oxmr_keeper::sigs;
use oxmr_keeper::tasks::intents::decode_intent;
use oxmr_keeper::tasks::lend_liquidate::{decode_market, decode_position};
use oxmr_keeper::tasks::orders::decode_order;
use oxmr_keeper::tasks::{address_topic, topic0, topic_address, topic_uint};
use oxmr_keeper::time::iso;
use oxmr_keeper::tx::{Account, Tx1559};
use oxmr_keeper::types::Big;
use serde_json::{json, Value};

fn golden() -> Value {
  serde_json::from_str(include_str!("golden.json")).unwrap()
}

fn big(s: &str) -> Big {
  s.parse().unwrap()
}

fn unhex(s: &str) -> Vec<u8> {
  hex::decode(s.strip_prefix("0x").unwrap()).unwrap()
}

fn s(v: &Value) -> &str {
  v.as_str().unwrap()
}

fn addr(v: &Value) -> Address {
  Address::parse_raw(s(v)).unwrap()
}

fn token(spec: &Value) -> Token {
  let v = &spec["v"];
  match s(&spec["t"]) {
    "uint" => Token::Uint(big(s(v))),
    "address" => Token::Addr(addr(v)),
    "bytes32" => {
      let b = unhex(s(v));
      Token::B32(<[u8; 32]>::try_from(b.as_slice()).unwrap())
    }
    "bool" => Token::Bool(v.as_bool().unwrap()),
    "bytes" => Token::Bytes(unhex(s(v))),
    "address[]" => Token::AddrArray(v.as_array().unwrap().iter().map(addr).collect()),
    "tuple" => Token::Tuple(v.as_array().unwrap().iter().map(token).collect()),
    other => panic!("unknown token type {other}"),
  }
}

/// The signature the keeper's code uses for an id of the golden file.
fn our_signature(id: &str) -> &'static str {
  match id {
    "LO_ORDERS" => sigs::LO_ORDERS,
    "LO_IS_EXECUTABLE" => sigs::LO_IS_EXECUTABLE,
    "LO_EXECUTE_AGAINST_POOL" => sigs::LO_EXECUTE_AGAINST_POOL,
    "ROUTER_GET_AMOUNTS_OUT" => sigs::ROUTER_GET_AMOUNTS_OUT,
    "DS_PENDING" => sigs::DS_PENDING,
    "DS_INTENTS" => sigs::DS_INTENTS,
    "DS_CAN_EXECUTE" => sigs::DS_CAN_EXECUTE,
    "DS_NOTICED_MINTED" => sigs::DS_NOTICED_MINTED,
    "DS_PUBLIC_EXECUTION_TIME" => sigs::DS_PUBLIC_EXECUTION_TIME,
    "DS_NOTICE" => sigs::DS_NOTICE,
    "DS_EXECUTE" => sigs::DS_EXECUTE,
    "BRIDGE_MINTED_BY_ROUTE" => sigs::BRIDGE_MINTED_BY_ROUTE,
    "TWAP_PERIOD" => sigs::TWAP_PERIOD,
    "TWAP_PAIR" => sigs::TWAP_PAIR,
    "TWAP_MAX_AGE" => sigs::TWAP_MAX_AGE,
    "TWAP_LAST_UPDATE" => sigs::TWAP_LAST_UPDATE,
    "TWAP_PRICE" => sigs::TWAP_PRICE,
    "TWAP_UPDATE" => sigs::TWAP_UPDATE,
    "ORACLE_ROUTER_PRIMARY" => sigs::ORACLE_ROUTER_PRIMARY,
    "ORACLE_ROUTER_FALLBACK" => sigs::ORACLE_ROUTER_FALLBACK,
    "PAIR_GET_RESERVES" => sigs::PAIR_GET_RESERVES,
    "PAIR_SYNC" => sigs::PAIR_SYNC,
    "CDP_ORACLE" => sigs::CDP_ORACLE,
    "CDP_LIQUIDATION_BONUS_BPS" => sigs::CDP_LIQUIDATION_BONUS_BPS,
    "CDP_POSITION" => sigs::CDP_POSITION,
    "CDP_IS_LIQUIDATABLE" => sigs::CDP_IS_LIQUIDATABLE,
    "CDP_MAX_REPAY" => sigs::CDP_MAX_REPAY,
    "CDP_LIQUIDATE" => sigs::CDP_LIQUIDATE,
    "ERC20_BALANCE_OF" => sigs::ERC20_BALANCE_OF,
    "ERC20_ALLOWANCE" => sigs::ERC20_ALLOWANCE,
    "ERC20_APPROVE" => sigs::ERC20_APPROVE,
    "MORPHO_LIQUIDATE" => sigs::MORPHO_LIQUIDATE,
    "LENS_GET_MARKET" => sigs::LENS_GET_MARKET,
    "LENS_GET_POSITION" => sigs::LENS_GET_POSITION,
    "EV_ORDER_PLACED" => sigs::EV_ORDER_PLACED,
    "EV_MINTED" => sigs::EV_MINTED,
    "EV_BORROWED" => sigs::EV_BORROWED,
    "EV_BORROW" => sigs::EV_BORROW,
    other => panic!("no signature for {other}"),
  }
}

#[test]
fn call_data_is_byte_for_byte_what_viem_encodes() {
  let g = golden();
  let calls = g["calls"].as_array().unwrap();
  assert!(calls.len() >= 40);
  for c in calls {
    let id = s(&c["id"]);
    // the signature of the keeper's code is the one of the ABI
    assert_eq!(our_signature(id), s(&c["signature"]), "signature of {id}");
    let args: Vec<Token> = c["args"].as_array().unwrap().iter().map(token).collect();
    let data = encode_call(our_signature(id), &args).unwrap();
    assert_eq!(
      format!("0x{}", hex::encode(data)),
      s(&c["data"]),
      "call data of {id} {}",
      c["args"]
    );
  }
}

#[test]
fn every_signature_the_code_uses_has_a_vector() {
  let g = golden();
  let used: Vec<&str> = g["signatures"].as_array().unwrap().iter().map(s).collect();
  for id in [
    "LO_ORDERS",
    "LO_IS_EXECUTABLE",
    "LO_EXECUTE_AGAINST_POOL",
    "ROUTER_GET_AMOUNTS_OUT",
    "DS_PENDING",
    "DS_INTENTS",
    "DS_CAN_EXECUTE",
    "DS_NOTICED_MINTED",
    "DS_PUBLIC_EXECUTION_TIME",
    "DS_NOTICE",
    "DS_EXECUTE",
    "BRIDGE_MINTED_BY_ROUTE",
    "TWAP_PERIOD",
    "TWAP_PAIR",
    "TWAP_MAX_AGE",
    "TWAP_LAST_UPDATE",
    "TWAP_PRICE",
    "TWAP_UPDATE",
    "ORACLE_ROUTER_PRIMARY",
    "ORACLE_ROUTER_FALLBACK",
    "PAIR_GET_RESERVES",
    "PAIR_SYNC",
    "CDP_ORACLE",
    "CDP_LIQUIDATION_BONUS_BPS",
    "CDP_POSITION",
    "CDP_IS_LIQUIDATABLE",
    "CDP_MAX_REPAY",
    "CDP_LIQUIDATE",
    "ERC20_BALANCE_OF",
    "ERC20_ALLOWANCE",
    "ERC20_APPROVE",
    "MORPHO_LIQUIDATE",
    "LENS_GET_MARKET",
    "LENS_GET_POSITION",
  ] {
    assert!(used.contains(&id), "no golden call for {id}");
  }
}

#[test]
fn event_signatures_and_topics() {
  let g = golden();
  for e in g["events"].as_array().unwrap() {
    let id = s(&e["id"]);
    assert_eq!(our_signature(id), s(&e["signature"]), "signature of {id}");
    assert_eq!(
      format!("0x{}", hex::encode(keccak_topic(our_signature(id)))),
      s(&e["topic0"]),
      "topic0 of {id}"
    );
    assert_eq!(topic0(our_signature(id)), e["topic0"]);
  }
  let f = &g["filters"];
  let a = |i: usize| addr(&f["A"][i]);
  // the filter of the intents task: [topic0, null, null, recipient]
  let minted = json!([topic0(sigs::EV_MINTED), Value::Null, Value::Null, address_topic(&a(2))]);
  assert_eq!(minted, f["mintedFilter"]);
  // decoding of indexed values
  let topics = |v: &Value| -> Vec<[u8; 32]> {
    v.as_array()
      .unwrap()
      .iter()
      .map(|t| <[u8; 32]>::try_from(unhex(s(t)).as_slice()).unwrap())
      .collect()
  };
  assert_eq!(topic_uint(&topics(&f["orderPlacedTopics"])[1]), big("9"));
  assert_eq!(topic_uint(&topics(&f["mintedTopics"])[2]), big("4000000000"));
  assert_eq!(
    topic_address(&topics(&f["borrowedTopics"])[1]).unwrap().text(),
    a(3).text()
  );
  let borrow = topics(&f["borrowTopics"]);
  assert_eq!(topic_address(&borrow[2]).unwrap().text(), a(4).text());
  assert_eq!(format!("0x{}", hex::encode(borrow[1])), s(&f["ids"]["ID32"]));
  // the market filter lists the ids as written in the deployments file
  let filter = f["borrowFilter"].as_array().unwrap();
  assert_eq!(filter[0], topic0(sigs::EV_BORROW));
  assert_eq!(filter[1], json!([f["ids"]["ID32"], f["ids"]["ID32b"]]));
}

#[test]
fn return_data_decodes_to_what_viem_decodes() {
  let g = golden();
  for r in g["results"].as_array().unwrap() {
    let data = unhex(s(&r["data"]));
    let e = &r["expect"];
    match s(&r["id"]) {
      "orders" => {
        let o = decode_order(&data).unwrap();
        assert_eq!(o.expiry, big(s(&e["expiry"])));
        assert_eq!(o.keeper_fee_bps, e["keeperFeeBps"].as_u64().unwrap());
        assert_eq!(o.status, e["status"].as_u64().unwrap());
        assert_eq!(o.token_in.text(), s(&e["tokenIn"]));
        assert_eq!(o.token_out.text(), s(&e["tokenOut"]));
        assert_eq!(o.amount_in_remaining, big(s(&e["amountInRemaining"])));
      }
      "intents" => {
        let (keeper, valid_until) = decode_intent(&data).unwrap();
        assert_eq!(keeper.text(), s(&e["keeper"]));
        assert_eq!(valid_until, big(s(&e["validUntil"])));
      }
      "getMarket" => {
        let m = decode_market(&data).unwrap();
        assert_eq!(m.params.loan_token.text(), s(&e["loanToken"]));
        assert_eq!(m.params.collateral_token.text(), s(&e["collateralToken"]));
        assert_eq!(m.params.oracle.text(), s(&e["oracle"]));
        assert_eq!(m.params.irm.text(), s(&e["irm"]));
        assert_eq!(m.params.lltv, big(s(&e["lltv"])));
        assert_eq!(m.oracle_price, big(s(&e["oraclePrice"])));
        assert_eq!(m.oracle_valid, e["oracleValid"].as_bool().unwrap());
        assert_eq!(m.liquidation_incentive_factor, big(s(&e["liquidationIncentiveFactor"])));
      }
      "getPosition" => {
        let (collateral, shares, assets, liquidatable) = decode_position(&data).unwrap();
        assert_eq!(collateral, big(s(&e["collateral"])));
        assert_eq!(shares, big(s(&e["borrowShares"])));
        assert_eq!(assets, big(s(&e["borrowAssets"])));
        assert_eq!(liquidatable, e["liquidatable"].as_bool().unwrap());
      }
      "getAmountsOut" => {
        let out = oxmr_keeper::chain::words(&data).uint_array(0).unwrap();
        let want: Vec<Big> = e["amounts"].as_array().unwrap().iter().map(|x| big(s(x))).collect();
        assert_eq!(out, want);
      }
      "price" => {
        let w = oxmr_keeper::chain::words(&data);
        assert_eq!(w.uint(0).unwrap(), big(s(&e["priceE18"])));
        assert_eq!(w.boolean(1).unwrap(), e["valid"].as_bool().unwrap());
      }
      "position" => {
        let w = oxmr_keeper::chain::words(&data);
        assert_eq!(w.uint(0).unwrap(), big(s(&e["collateral"])));
        assert_eq!(w.uint(1).unwrap(), big(s(&e["debt"])));
      }
      "getReserves" => {
        assert_eq!(
          oxmr_keeper::chain::words(&data).uint(2).unwrap(),
          big(s(&e["blockTimestampLast"]))
        );
      }
      other => panic!("unknown result {other}"),
    }
  }
}

#[test]
fn reverts_are_described_like_describe_error() {
  let g = golden();
  let reverts = g["reverts"].as_array().unwrap();
  assert!(reverts.len() >= 15);
  for r in reverts {
    let table: &'static [([u8; 4], &'static str)] = match s(&r["table"]) {
      "LIMIT_ORDERS" => errors_gen::LIMIT_ORDERS,
      "DEPOSIT_SWAPPER" => errors_gen::DEPOSIT_SWAPPER,
      "TWAP_ORACLE" => errors_gen::TWAP_ORACLE,
      "CDP_ENGINE" => errors_gen::CDP_ENGINE,
      "NONE" => &[],
      other => panic!("unknown table {other}"),
    };
    let name: &'static str = Box::leak(s(&r["functionName"]).to_string().into_boxed_str());
    let call = Call {
      to: Address::zero(),
      name,
      signature: "x()",
      args: vec![],
      errors: table,
    };
    let err = CallError::Revert {
      data: unhex(s(&r["data"])),
      message: String::new(),
    };
    let info = err.describe(&call);
    assert_eq!(info.name.as_deref(), r["name"].as_str(), "name for {}", r["data"]);
    assert_eq!(info.message, s(&r["message"]), "message for {}", r["data"]);
  }
}

#[test]
fn signed_transactions_are_byte_for_byte_what_viem_signs() {
  let g = golden();
  let txs = g["transactions"].as_array().unwrap();
  assert!(txs.len() >= 30);
  for t in txs {
    let account = Account::from_hex(s(&t["key"])).unwrap();
    assert_eq!(account.address().text(), s(&t["from"]));
    let tx = Tx1559 {
      chain_id: t["chainId"].as_u64().unwrap(),
      nonce: t["nonce"].as_u64().unwrap(),
      max_priority_fee_per_gas: big(s(&t["maxPriorityFeePerGas"])),
      max_fee_per_gas: big(s(&t["maxFeePerGas"])),
      gas: big(s(&t["gas"])),
      to: addr(&t["to"]),
      data: unhex(s(&t["data"])),
    };
    let (raw, hash) = account.sign(&tx).unwrap();
    assert_eq!(
      format!("0x{}", hex::encode(&raw)),
      s(&t["raw"]),
      "raw tx for nonce {}",
      t["nonce"]
    );
    assert_eq!(format!("0x{}", hex::encode(hash)), s(&t["hash"]));
  }
}

#[test]
fn addresses_checksums_hashes_and_time() {
  let g = golden();
  for a in g["addresses"].as_array().unwrap() {
    let parsed = Address::parse_raw(s(&a["lower"])).unwrap();
    assert_eq!(checksum(parsed.bytes()), s(&a["checksum"]));
    assert_eq!(Address::from_bytes(*parsed.bytes()).text(), s(&a["checksum"]));
    assert_eq!(parsed.lower(), s(&a["lower"]));
  }
  for k in g["keccaks"].as_array().unwrap() {
    assert_eq!(
      format!("0x{}", hex::encode(keccak256(s(&k["text"]).as_bytes()))),
      s(&k["hash"])
    );
  }
  for c in g["isoCases"].as_array().unwrap() {
    assert_eq!(iso(c["ms"].as_u64().unwrap()), s(&c["text"]));
  }
}

#[test]
fn log_lines_are_byte_for_byte_what_the_typescript_logger_writes() {
  let g = golden();
  for c in g["logLines"].as_array().unwrap() {
    // `{ "$big": "7" }` stands for a bigint, which the TypeScript logger prints as a string
    fn convert(v: &Value) -> Value {
      match v {
        Value::Object(m) if m.len() == 1 && m.contains_key("$big") => m["$big"].clone(),
        Value::Object(m) => Value::Object(m.iter().map(|(k, v)| (k.clone(), convert(v))).collect()),
        other => other.clone(),
      }
    }
    let got = line(s(&c["time"]), s(&c["level"]), s(&c["msg"]), convert(&c["fields"]));
    assert_eq!(got, s(&c["line"]));
  }
}
