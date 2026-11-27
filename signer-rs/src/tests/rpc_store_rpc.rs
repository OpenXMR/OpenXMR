// SPDX-License-Identifier: GPL-3.0-or-later
//! The Monero RPC part of `signer/test/unit/rpc-store.test.ts` (the offline part of SG-03: integers as
//! numbers, amounts without loss), for `monero/rpc.rs` and `monero/daemon.rs`. The store cases of that
//! file are in `rpc_store.rs`; its wallet RPC cases belong to the tests of `monero/wallet.rs` and
//! `vault/wallet_rpc.rs`. The tests after the line "daemon calls" have no TypeScript counterpart.

use crate::error::Error;
use crate::http::{Http, HttpRequest, HttpResponse};
use crate::monero::daemon::{DaemonInfo, DaemonRpc, DaemonTx};
use crate::monero::rpc::{check_ranges, JsonRpc};
use crate::util::{as_amount, as_int, as_object, field, js_num, parse_json, to_json, u128_num, JsNum, U64_MAX};
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

/// An HTTP double that records requests and answers from a queue of (status, raw response text).
/// With an empty queue the request fails with "connection refused".
struct FakeHttp {
  answers: Mutex<VecDeque<(u16, String)>>,
  sent: Mutex<Vec<(String, String)>>,
}

impl Http for FakeHttp {
  fn send(&self, request: &HttpRequest) -> Result<HttpResponse, String> {
    assert_eq!(request.method, "POST");
    assert_eq!(
      request.headers,
      vec![("content-type".to_string(), "application/json".to_string())]
    );
    self
      .sent
      .lock()
      .unwrap()
      .push((request.url.clone(), request.body.clone().unwrap_or_default()));
    match self.answers.lock().unwrap().pop_front() {
      None => Err("connection refused".to_string()),
      Some((status, body)) => Ok(HttpResponse { status, body }),
    }
  }
}

fn fake_http(answers: &[(u16, &str)]) -> Arc<FakeHttp> {
  Arc::new(FakeHttp {
    answers: Mutex::new(answers.iter().map(|(s, b)| (*s, b.to_string())).collect()),
    sent: Mutex::new(Vec::new()),
  })
}

fn rpc(f: &Arc<FakeHttp>) -> JsonRpc {
  JsonRpc::new("w", "http://w", 1000, f.clone())
}

fn result(r: &str) -> String {
  format!(r#"{{"id":"0","jsonrpc":"2.0","result":{r}}}"#)
}

fn hex32(n: u64) -> String {
  format!("{n:064x}")
}

// --- lossless JSON for 64-bit amounts ---------------------------------------------------------------

#[test]
fn parses_integers_above_2_53_exactly_and_leaves_small_ones_as_numbers() {
  let v = parse_json(r#"{"balance":18446744073709551615,"height":674,"big":9007199254740993,"f":1.5}"#).unwrap();
  let o = as_object(&v, "v").unwrap();
  // A `bigint` in TypeScript is `JsNum::Big` here; a `number` is `Safe` or `Float`.
  let num = |key: &str| js_num(field(o, key).as_number().unwrap());
  assert_eq!(num("balance"), JsNum::Big("18446744073709551615".to_string()));
  assert_eq!(as_amount(field(o, "balance"), "balance").unwrap(), U64_MAX);
  assert_eq!(num("height"), JsNum::Safe(674));
  assert_eq!(num("big"), JsNum::Big("9007199254740993".to_string()));
  assert_eq!(as_amount(field(o, "big"), "big").unwrap(), 9_007_199_254_740_993);
  assert_eq!(num("f"), JsNum::Float(1.5));
  assert_eq!(o.len(), 4);
}

#[test]
fn writes_a_bigint_as_a_bare_json_number_never_as_a_string() {
  assert_eq!(
    to_json(&json!({ "amount": 18_446_744_073_709_551_615_u64, "n": 3 })),
    r#"{"amount":18446744073709551615,"n":3}"#
  );
}

#[test]
fn amount_and_integer_readers_reject_anything_that_is_not_an_exact_unsigned_integer() {
  assert_eq!(as_amount(&json!(5), "x").unwrap(), 5);
  assert_eq!(as_amount(&json!(U64_MAX), "x").unwrap(), U64_MAX);
  // `undefined` is an absent field, which reads as null here.
  for bad in [
    json!("5"),
    json!(1.5),
    json!(-1),
    u128_num(u128::from(U64_MAX) + 1),
    Value::Null,
    field(&serde_json::Map::new(), "absent").clone(),
  ] {
    assert!(as_amount(&bad, "x").unwrap_err().is_fail_closed(), "{bad}");
  }
  // The TypeScript list also has the bigint `5n`: a JSON number has no such type, 5 is an integer here.
  for bad in [json!("5"), json!(1.5), json!(-1), json!(9_007_199_254_740_992_u64)] {
    assert!(as_int(&bad, "x").unwrap_err().is_fail_closed(), "{bad}");
  }
}

// --- Monero RPC transport ---------------------------------------------------------------------------

#[test]
fn sends_integers_as_json_numbers_and_amounts_above_2_53_without_loss() {
  let f = fake_http(&[(200, &result("{}"))]);
  let params =
    json!({ "account_index": 0, "destinations": [{ "address": "A", "amount": 12_345_678_901_234_567_890_u64 }] });
  assert!(rpc(&f).call("transfer", &params).unwrap().is_empty());
  let sent = f.sent.lock().unwrap();
  assert_eq!(sent[0].0, "http://w/json_rpc");
  assert_eq!(
    sent[0].1,
    r#"{"jsonrpc":"2.0","id":"0","method":"transfer","params":{"account_index":0,"destinations":[{"address":"A","amount":12345678901234567890}]}}"#
  );
}

#[test]
fn checks_the_range_at_the_boundary_before_anything_is_sent() {
  let f = fake_http(&[]);
  let rpc = rpc(&f);
  let too_big = rpc
    .call("transfer", &json!({ "amount": u128_num(u128::from(U64_MAX) + 1) }))
    .unwrap_err();
  assert_eq!(
    too_big,
    Error::Range("transfer.params.amount: integer outside the unsigned 64-bit range".to_string())
  );
  // `-1n` in TypeScript. A negative JSON number is read as a `number` here: same error class, the other text.
  let negative = rpc.call("transfer", &json!({ "amount": -1 })).unwrap_err();
  assert_eq!(
    negative,
    Error::Range("transfer.params.amount: not a non-negative safe integer".to_string())
  );
  let fraction = rpc.call("get_address", &json!({ "account_index": 1.5 })).unwrap_err();
  assert_eq!(
    fraction,
    Error::Range("get_address.params.account_index: not a non-negative safe integer".to_string())
  );
  assert_eq!(fraction.name(), "RangeError");
  assert!(f.sent.lock().unwrap().is_empty());
}

#[test]
fn an_rpc_error_carries_its_code_anything_else_is_a_transport_error_with_unknown_outcome() {
  let f = fake_http(&[
    (
      200,
      r#"{"error":{"code":-37,"message":"not enough unlocked money"},"id":"0"}"#,
    ),
    (500, "oops"),
    (200, "not json"),
    (200, r#"{"id":"0"}"#),
  ]);
  let rpc = rpc(&f);
  let none = json!({});
  let e = rpc.call("transfer", &none).unwrap_err();
  assert_eq!(
    e,
    Error::MoneroRpc {
      who: "w".to_string(),
      method: "transfer".to_string(),
      code: -37,
      rpc_message: "not enough unlocked money".to_string()
    }
  );
  assert_eq!(e.name(), "MoneroRpcError");
  assert_eq!(e.to_string(), "w transfer: RPC error -37: not enough unlocked money");
  let texts: Vec<String> = (0..4)
    .map(|_| {
      let e = rpc.call("transfer", &none).unwrap_err();
      assert!(matches!(e, Error::MoneroTransport { .. }), "{e:?}");
      e.to_string()
    })
    .collect();
  assert_eq!(
    texts,
    [
      "w transfer: HTTP 500",
      "w transfer: response is not a JSON object",
      "w transfer: response has no result object",
      "w transfer: connection refused"
    ]
  );
  assert_eq!(f.sent.lock().unwrap().len(), 5);
  assert_eq!(
    f.sent.lock().unwrap()[0].1,
    r#"{"jsonrpc":"2.0","id":"0","method":"transfer","params":{}}"#
  );
}

// --- daemon calls (no TypeScript counterpart) -------------------------------------------------------

#[test]
fn rpc_error_and_result_shapes() {
  let f = fake_http(&[
    (200, r#"{"error":null}"#),
    (200, r#"{"error":{"code":"x","message":7}}"#),
    (200, r#"{"error":{"code":1.5}}"#),
    (200, r#"{"result":[1]}"#),
    (200, "[1]"),
    (200, r#"{"status":"BUSY"}"#),
    (200, r#"{"status":7}"#),
    (200, r#"{"status":"OK","x":18446744073709551615}"#),
  ]);
  let rpc = rpc(&f);
  let none = json!({});
  for _ in 0..3 {
    assert_eq!(
      rpc.call("m", &none).unwrap_err().to_string(),
      "w m: RPC error 0: unknown error"
    );
  }
  assert_eq!(
    rpc.call("m", &none).unwrap_err().to_string(),
    "w m: response has no result object"
  );
  assert_eq!(
    rpc.call("m", &none).unwrap_err().to_string(),
    "w m: response is not a JSON object"
  );
  assert_eq!(rpc.post("/p", &none).unwrap_err().to_string(), "w /p: status BUSY");
  assert_eq!(rpc.post("/p", &none).unwrap_err().to_string(), "w /p: status missing");
  assert_eq!(
    as_amount(field(&rpc.post("/p", &json!({ "list": [1, 2] })).unwrap(), "x"), "x").unwrap(),
    U64_MAX
  );
  let sent = f.sent.lock().unwrap();
  assert_eq!(sent[7], ("http://w/p".to_string(), r#"{"list":[1,2]}"#.to_string()));
  // The path of a number in the error text.
  assert_eq!(
    check_ranges(&json!({ "a": [0, { "b": -2 }] }), "/p")
      .unwrap_err()
      .to_string(),
    "/p.a[1].b: not a non-negative safe integer"
  );
  assert!(check_ranges(&json!({ "a": [0, "x", null, true, U64_MAX] }), "/p").is_ok());
}

#[test]
fn daemon_get_info_and_get_block_hash() {
  let header = |height: i64| {
    result(&format!(
      r#"{{"block_header":{{"height":{height},"hash":"{}"}}}}"#,
      hex32(0xAB).to_uppercase()
    ))
  };
  let f = fake_http(&[
    (
      200,
      &result(r#"{"height":120,"nettype":"fakechain","synchronized":true}"#),
    ),
    (
      200,
      &result(r#"{"height":"120","nettype":"fakechain","synchronized":true}"#),
    ),
    (200, &header(7)),
    (200, &header(8)),
  ]);
  let daemon = DaemonRpc::new(JsonRpc::new("monerod", "http://d", 1000, f.clone()));
  assert_eq!(
    daemon.get_info().unwrap(),
    DaemonInfo {
      height: 120,
      nettype: "fakechain".to_string(),
      synchronized: true
    }
  );
  let e = daemon.get_info().unwrap_err();
  assert!(e.is_fail_closed());
  assert_eq!(e.to_string(), "height: expected a non-negative integer");
  assert_eq!(daemon.get_block_hash(7).unwrap(), hex32(0xab));
  assert_eq!(
    daemon.get_block_hash(7).unwrap_err(),
    Error::Other("get_block_header_by_height: wrong height in answer".to_string())
  );
  assert_eq!(daemon.get_block_hash(-1).unwrap_err().name(), "RangeError");
  let sent = f.sent.lock().unwrap();
  assert_eq!(sent.len(), 4);
  assert_eq!(
    sent[0],
    (
      "http://d/json_rpc".to_string(),
      r#"{"jsonrpc":"2.0","id":"0","method":"get_info","params":{}}"#.to_string()
    )
  );
  assert_eq!(
    sent[2].1,
    r#"{"jsonrpc":"2.0","id":"0","method":"get_block_header_by_height","params":{"height":7}}"#
  );
}

#[test]
fn daemon_get_transactions_and_is_key_image_spent() {
  let as_json = |fee: &str, extra: &str| {
    format!(
      r#"{{"unlock_time":0,"vin":[{{"key":{{"k_image":"{}"}}}},{{"key":{{"k_image":"{}"}}}}],"extra":{extra},"rct_signatures":{{"txnFee":{fee}}}}}"#,
      hex32(1),
      hex32(2)
    )
  };
  let tx = |n: u64, in_pool: bool, fee: &str, extra: &str| {
    let height = if in_pool {
      String::new()
    } else {
      r#""block_height":55,"#.to_string()
    };
    format!(
      r#"{{"tx_hash":"{}","in_pool":{in_pool},{height}"double_spend_seen":false,"as_json":{}}}"#,
      hex32(n),
      to_json(&json!(as_json(fee, extra)))
    )
  };
  let f = fake_http(&[
    (
      200,
      &format!(
        r#"{{"status":"OK","txs":[{},{}]}}"#,
        tx(10, false, "18446744073709551615", "[1,0,255]"),
        tx(11, true, "30000", "[]")
      ),
    ),
    (200, r#"{"status":"OK","missed_tx":["x"]}"#),
    (
      200,
      &format!(r#"{{"status":"OK","txs":[{}]}}"#, tx(10, false, "1", "[256]")),
    ),
    (200, r#"{"status":"OK","spent_status":[0,1,2]}"#),
    (200, r#"{"status":"OK","spent_status":[0,3]}"#),
    (200, r#"{"status":"OK","spent_status":[0]}"#),
  ]);
  let daemon = DaemonRpc::new(JsonRpc::new("monerod", "http://d", 1000, f.clone()));
  assert!(daemon.get_transactions(&[]).unwrap().is_empty());
  assert!(daemon.is_key_image_spent(&[]).unwrap().is_empty());
  assert!(f.sent.lock().unwrap().is_empty());
  let ids = [hex32(10), hex32(11)];
  let txs = daemon.get_transactions(&ids).unwrap();
  let mined = DaemonTx {
    txid: hex32(10),
    in_pool: false,
    block_height: Some(55),
    double_spend_seen: false,
    key_images: vec![hex32(1), hex32(2)],
    extra: "0100ff".to_string(),
    fee: U64_MAX,
    unlock_time: 0,
  };
  let pooled = DaemonTx {
    txid: hex32(11),
    in_pool: true,
    block_height: None,
    extra: String::new(),
    fee: 30000,
    ..mined.clone()
  };
  assert_eq!(txs, vec![mined, pooled]);
  // Ids the node does not know: monerod leaves `txs` out.
  assert!(daemon.get_transactions(&ids).unwrap().is_empty());
  assert_eq!(
    daemon.get_transactions(&ids).unwrap_err(),
    Error::Other("extra: byte out of range".to_string())
  );
  let images = [hex32(1), hex32(2), hex32(3)];
  assert_eq!(daemon.is_key_image_spent(&images).unwrap(), vec![0, 1, 2]);
  let unexpected = Error::Other("is_key_image_spent: unexpected answer".to_string());
  assert_eq!(daemon.is_key_image_spent(&images[..2]).unwrap_err(), unexpected);
  assert_eq!(daemon.is_key_image_spent(&images[..2]).unwrap_err(), unexpected);
  let sent = f.sent.lock().unwrap();
  assert_eq!(
    sent[0],
    (
      "http://d/get_transactions".to_string(),
      format!(
        r#"{{"txs_hashes":["{}","{}"],"decode_as_json":true}}"#,
        hex32(10),
        hex32(11)
      )
    )
  );
  assert_eq!(
    sent[3],
    (
      "http://d/is_key_image_spent".to_string(),
      format!(r#"{{"key_images":["{}","{}","{}"]}}"#, hex32(1), hex32(2), hex32(3))
    )
  );
}
