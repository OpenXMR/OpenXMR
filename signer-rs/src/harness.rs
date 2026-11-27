// SPDX-License-Identifier: GPL-3.0-or-later
//! TEST TOOLING ONLY (cargo feature `harness`; the shipped binary is built without it).
//!
//! `oxmr-signer harness-vault` lets the black-box suites of `signer/test/oxide` drive the real Rust
//! `OxideVault` (with the real HTTP client) and a few pure functions from a TypeScript test process.
//!
//! Protocol, one JSON text per line:
//! - first line of standard input: the fields of `OxideVaultOptions` as the TypeScript class takes them
//!   (`vaultUrl`, `apiToken`, `daemonRpcUrl`, `network`, `threshold`, `signers`, `self`, `peers`,
//!   `offline`, `ceremonyId`, `timeoutMs`), or `null` when only pure functions are called;
//! - every further line: `{"id":1,"method":"listIncomingOutputs","args":[...]}`;
//! - every answer on standard output: `{"id":1,"ok":true,"result":...}` or
//!   `{"id":1,"ok":false,"error":{"name":"FailClosed","message":"...",...}}`.
//!
//! Method names and argument order are those of the TypeScript `VaultBackend`. An amount (a `bigint`
//! in TypeScript) travels as a decimal string in both directions. Each request runs on its own thread
//! under the logic lock, so two calls that are open at the same time overlap only at their HTTP calls,
//! as two pending promises do in the TypeScript class. The process ends when standard input ends.

use crate::error::{Error, Result};
use crate::http::UreqHttp;
use crate::rt;
use crate::store::SetPlan;
use crate::util::{as_array, as_bool, as_int, as_object, as_string, dec_to_u64, field, parse_json, to_json, Obj};
use crate::vault::backend::{
  get_tx, BySigner, Destination, Heights, Opened, Recipient, Source, TransferDescription, TxInfo, VaultBackend,
  VaultOutput,
};
use crate::vault::oxide::{OxideVault, OxideVaultOptions};
use crate::withdrawals::plan::{fee_shares, outputs_digest, verify_transfer, VerifyInput, VerifyResult};
use crate::xmr::Network;
use serde_json::{json, Value};
use std::io::{BufRead, Write};
use std::sync::{Arc, Mutex, PoisonError};

// ----------------------------------------------------------------------------------------------------
// Reading arguments
// ----------------------------------------------------------------------------------------------------

static NULL: Value = Value::Null;

fn arg(args: &[Value], i: usize) -> &Value {
  args.get(i).unwrap_or(&NULL)
}

fn text(v: &Value, what: &str) -> Result<String> {
  Ok(as_string(v, what)?.to_string())
}

fn texts(v: &Value, what: &str) -> Result<Vec<String>> {
  as_array(v, what)?.iter().map(|x| text(x, what)).collect()
}

/// A list of addresses that may be left out (`offline?` of the options).
fn opt_texts(v: &Value, what: &str) -> Result<Vec<String>> {
  if v.is_null() {
    return Ok(Vec::new());
  }
  texts(v, what)
}

fn opt_int(v: &Value, what: &str) -> Result<Option<i64>> {
  if v.is_null() {
    return Ok(None);
  }
  as_int(v, what).map(Some)
}

fn opt_bool(v: &Value, what: &str) -> Result<Option<bool>> {
  if v.is_null() {
    return Ok(None);
  }
  as_bool(v, what).map(Some)
}

fn opt_text(v: &Value, what: &str) -> Result<Option<String>> {
  if v.is_null() {
    return Ok(None);
  }
  text(v, what).map(Some)
}

fn opt_amount(v: &Value, what: &str) -> Result<Option<u64>> {
  if v.is_null() {
    return Ok(None);
  }
  dec_to_u64(v, what).map(Some)
}

fn by_signer(v: &Value, what: &str) -> Result<BySigner> {
  let mut out = BySigner::new();
  for (signer, hex) in as_object(v, what)? {
    out.insert(signer.clone(), text(hex, what)?);
  }
  Ok(out)
}

fn network(v: &Value) -> Result<Network> {
  Network::parse(as_string(v, "network")?).ok_or_else(|| Error::other("network: expected mainnet, testnet or stagenet"))
}

fn options(o: &Obj) -> Result<OxideVaultOptions> {
  Ok(OxideVaultOptions {
    vault_url: text(field(o, "vaultUrl"), "vaultUrl")?,
    api_token: text(field(o, "apiToken"), "apiToken")?,
    daemon_rpc_url: text(field(o, "daemonRpcUrl"), "daemonRpcUrl")?,
    network: network(field(o, "network"))?,
    threshold: as_int(field(o, "threshold"), "threshold")?,
    signers: texts(field(o, "signers"), "signers")?,
    self_address: text(field(o, "self"), "self")?,
    peers: texts(field(o, "peers"), "peers")?,
    offline: opt_texts(field(o, "offline"), "offline")?,
    ceremony_id: text(field(o, "ceremonyId"), "ceremonyId")?,
    timeout_ms: u64::try_from(as_int(field(o, "timeoutMs"), "timeoutMs")?).unwrap_or(0),
    http: Arc::new(UreqHttp),
  })
}

fn output_from(v: &Value) -> Result<VaultOutput> {
  let o = as_object(v, "output")?;
  Ok(VaultOutput {
    pubkey: text(field(o, "pubkey"), "pubkey")?,
    amount: dec_to_u64(field(o, "amount"), "amount")?,
    txid: text(field(o, "txid"), "txid")?,
    major: as_int(field(o, "major"), "major")?,
    minor: as_int(field(o, "minor"), "minor")?,
    block_height: as_int(field(o, "blockHeight"), "blockHeight")?,
    global_index: as_int(field(o, "globalIndex"), "globalIndex")?,
    key_image: text(field(o, "keyImage"), "keyImage")?,
    spent: as_bool(field(o, "spent"), "spent")?,
    unlocked: as_bool(field(o, "unlocked"), "unlocked")?,
    frozen: as_bool(field(o, "frozen"), "frozen")?,
    unlock_time: opt_amount(field(o, "unlockTime"), "unlockTime")?,
    transfer_type: opt_text(field(o, "transferType"), "transferType")?,
    double_spend_seen: opt_bool(field(o, "doubleSpendSeen"), "doubleSpendSeen")?,
  })
}

fn outputs_from(v: &Value) -> Result<Vec<VaultOutput>> {
  as_array(v, "outputs")?.iter().map(output_from).collect()
}

fn description_from(v: &Value) -> Result<TransferDescription> {
  let o = as_object(v, "description")?;
  let mut recipients = Vec::new();
  for r in as_array(field(o, "recipients"), "recipients")? {
    let r = as_object(r, "recipient")?;
    recipients.push(Recipient {
      address: text(field(r, "address"), "address")?,
      amount: dec_to_u64(field(r, "amount"), "amount")?,
    });
  }
  let mut sources = Vec::new();
  for s in as_array(field(o, "sources"), "sources")? {
    let s = as_object(s, "source")?;
    sources.push(Source {
      pubkey: text(field(s, "pubkey"), "pubkey")?,
      amount: dec_to_u64(field(s, "amount"), "amount")?,
      global_index: as_int(field(s, "globalIndex"), "globalIndex")?,
    });
  }
  Ok(TransferDescription {
    amount_in: dec_to_u64(field(o, "amountIn"), "amountIn")?,
    amount_out: dec_to_u64(field(o, "amountOut"), "amountOut")?,
    change_address: text(field(o, "changeAddress"), "changeAddress")?,
    change_amount: dec_to_u64(field(o, "changeAmount"), "changeAmount")?,
    dummy_outputs: as_int(field(o, "dummyOutputs"), "dummyOutputs")?,
    extra: text(field(o, "extra"), "extra")?,
    fee: dec_to_u64(field(o, "fee"), "fee")?,
    payment_id: text(field(o, "paymentId"), "paymentId")?,
    recipients,
    ring_size: as_int(field(o, "ringSize"), "ringSize")?,
    sources,
    unlock_time: dec_to_u64(field(o, "unlockTime"), "unlockTime")?,
  })
}

// ----------------------------------------------------------------------------------------------------
// Writing results
// ----------------------------------------------------------------------------------------------------

fn dec(v: u64) -> Value {
  Value::from(v.to_string())
}

fn decs(list: &[u64]) -> Value {
  Value::from(list.iter().map(|v| dec(*v)).collect::<Vec<Value>>())
}

fn heights_value(h: &Heights) -> Value {
  json!({ "wallet": h.wallet, "daemon": h.daemon, "synced": h.synced })
}

fn output_value(o: &VaultOutput) -> Value {
  json!({
    "pubkey": o.pubkey, "amount": dec(o.amount), "txid": o.txid, "major": o.major, "minor": o.minor,
    "blockHeight": o.block_height, "globalIndex": o.global_index, "keyImage": o.key_image, "spent": o.spent,
    "unlocked": o.unlocked, "frozen": o.frozen, "unlockTime": o.unlock_time.map(dec), "transferType": o.transfer_type,
    "doubleSpendSeen": o.double_spend_seen,
  })
}

fn description_value(d: &TransferDescription) -> Value {
  let recipients: Vec<Value> = d
    .recipients
    .iter()
    .map(|r| json!({ "address": r.address, "amount": dec(r.amount) }))
    .collect();
  let sources: Vec<Value> = d
    .sources
    .iter()
    .map(|s| json!({ "pubkey": s.pubkey, "amount": dec(s.amount), "globalIndex": s.global_index }))
    .collect();
  json!({
    "amountIn": dec(d.amount_in), "amountOut": dec(d.amount_out), "changeAddress": d.change_address,
    "changeAmount": dec(d.change_amount), "dummyOutputs": d.dummy_outputs, "extra": d.extra, "fee": dec(d.fee),
    "paymentId": d.payment_id, "recipients": recipients, "ringSize": d.ring_size, "sources": sources,
    "unlockTime": dec(d.unlock_time),
  })
}

fn tx_value(t: &TxInfo) -> Value {
  json!({
    "txid": t.txid, "inPool": t.in_pool, "blockHeight": t.block_height, "blockHash": t.block_hash,
    "confirmations": t.confirmations, "keyImages": t.key_images, "extra": t.extra, "fee": dec(t.fee),
    "unlockTime": dec(t.unlock_time), "doubleSpendSeen": t.double_spend_seen,
  })
}

/// Every field of the error, so that the test process can build the TypeScript error class again.
fn error_value(e: &Error) -> Value {
  let mut out = json!({ "name": e.name(), "message": e.to_string() });
  let more = match e {
    Error::FailClosed { detail, .. } => json!({ "detail": detail }),
    Error::NotBroadcast { txid, reason } => json!({ "txid": txid, "reason": reason }),
    Error::VaultDaemon {
      path,
      status,
      code,
      daemon_message,
    } => json!({ "path": path, "status": status, "code": code, "daemonMessage": daemon_message }),
    Error::VaultTransport { path, why } => json!({ "path": path, "why": why }),
    Error::MoneroRpc {
      who,
      method,
      code,
      rpc_message,
    } => json!({ "who": who, "method": method, "code": code, "rpcMessage": rpc_message }),
    Error::MoneroTransport { who, method, why } => json!({ "who": who, "method": method, "why": why }),
    _ => Value::Null,
  };
  if let (Some(map), Value::Object(more)) = (out.as_object_mut(), more) {
    map.extend(more);
  }
  out
}

// ----------------------------------------------------------------------------------------------------
// The calls
// ----------------------------------------------------------------------------------------------------

/// The pure functions of the signer that the suites call. `None`: `method` is not one of them.
fn pure(method: &str, args: &[Value]) -> Option<Result<Value>> {
  Some(match method {
    "feeShares" => (|| {
      let n = usize::try_from(as_int(arg(args, 1), "n")?).unwrap_or(0);
      Ok(decs(&fee_shares(dec_to_u64(arg(args, 0), "fee")?, n)?))
    })(),
    "outputsDigest" => outputs_from(arg(args, 0)).map(|outputs| Value::from(outputs_digest(&outputs))),
    "verifyTransfer" => (|| {
      let i = as_object(arg(args, 0), "input")?;
      let descriptions: Vec<TransferDescription> = as_array(field(i, "descriptions"), "descriptions")?
        .iter()
        .map(description_from)
        .collect::<Result<_>>()?;
      let plan = SetPlan::from_value(field(i, "plan"))?;
      let outputs = outputs_from(field(i, "outputs"))?;
      let checked = verify_transfer(&VerifyInput {
        descriptions: &descriptions,
        plan: &plan,
        vault_address: as_string(field(i, "vaultAddress"), "vaultAddress")?,
        network: network(field(i, "network"))?,
        outputs: &outputs,
        max_fee_per_payout: dec_to_u64(field(i, "maxFeePerPayout"), "maxFeePerPayout")?,
        max_self_payments: as_int(field(i, "maxSelfPayments"), "maxSelfPayments")?,
        min_split_amount: dec_to_u64(field(i, "minSplitAmount"), "minSplitAmount")?,
      })?;
      Ok(match checked {
        VerifyResult::Ok(v) => {
          let inputs: Vec<Value> = v
            .inputs
            .iter()
            .map(|x| json!({ "pubkey": x.pubkey, "keyImage": x.key_image }))
            .collect();
          json!({
            "ok": true, "setId": v.set_id, "inputs": inputs, "fee": dec(v.fee), "extra": v.extra, "shares": decs(&v.shares),
            "leftVault": v.left_vault.to_string(),
          })
        }
        VerifyResult::Bad { code, reason, severe } => {
          json!({ "ok": false, "code": code, "reason": reason, "severe": severe })
        }
      })
    })(),
    _ => return None,
  })
}

fn vault_call(vault: &OxideVault, method: &str, args: &[Value]) -> Result<Value> {
  let a = |i: usize| arg(args, i);
  Ok(match method {
    "commitRound" => Value::from(vault.commit_round()),
    "open" => Value::from(match vault.open(as_bool(a(0), "create")?)? {
      Opened::Opened => "opened",
      Opened::Created => "created",
    }),
    "keyState" => {
      let k = vault.key_state()?;
      json!({ "started": k.started, "ready": k.ready, "threshold": k.threshold, "total": k.total })
    }
    "ceremonyStep" => Value::from(vault.ceremony_step(as_int(a(0), "stage")?, &texts(a(1), "peerMessages")?)?),
    "getKeys" => {
      let k = vault.get_keys()?;
      json!({ "address": k.address, "spendPub": k.spend_pub, "viewPriv": k.view_priv })
    }
    "persist" => {
      vault.persist()?;
      Value::Null
    }
    "getAddress" => Value::from(vault.get_address()?),
    "getHeight" => heights_value(&vault.get_height()?),
    "listIncomingOutputs" => {
      let list = vault.list_incoming_outputs(opt_int(a(0), "detailFrom")?)?;
      let outputs: Vec<Value> = list.outputs.iter().map(output_value).collect();
      json!({ "heights": heights_value(&list.heights), "outputs": outputs })
    }
    "getBalance" => {
      let b = vault.get_balance()?;
      json!({ "balance": dec(b.balance), "unlocked": dec(b.unlocked), "importNeeded": b.import_needed })
    }
    "exportSyncData" => Value::from(vault.export_sync_data()?),
    "importSyncData" => Value::from(vault.import_sync_data(&by_signer(a(0), "blobs")?)?),
    "proposeTransfer" => {
      let mut destinations = Vec::new();
      for d in as_array(a(0), "destinations")? {
        let d = as_object(d, "destination")?;
        destinations.push(Destination {
          address: text(field(d, "address"), "address")?,
          amount: dec_to_u64(field(d, "amount"), "amount")?,
        });
      }
      let fee_payers: Vec<i64> = as_array(a(1), "feePayers")?
        .iter()
        .map(|x| as_int(x, "feePayers"))
        .collect::<Result<_>>()?;
      let p = vault.propose_transfer(&destinations, &fee_payers)?;
      json!({ "txSet": p.tx_set, "fee": dec(p.fee), "amountsByDest": decs(&p.amounts_by_dest), "keyImages": p.key_images })
    }
    "describeTransfer" => Value::from(
      vault
        .describe_transfer(as_string(a(0), "txSet")?)?
        .iter()
        .map(description_value)
        .collect::<Vec<Value>>(),
    ),
    "signCommit" => Value::from(vault.sign_commit(as_string(a(0), "txSet")?)?),
    "signAbort" => {
      vault.sign_abort(as_string(a(0), "commitment")?)?;
      Value::Null
    }
    "releaseTransfer" => Value::from(vault.release_transfer(as_string(a(0), "txSet")?)?),
    "signTransfer" => {
      let s = vault.sign_transfer(as_string(a(0), "txSet")?, &by_signer(a(1), "commitments")?)?;
      json!({ "txSet": s.tx_set, "share": s.share, "txids": s.txids })
    }
    "submitTransfer" => Value::from(vault.submit_transfer(
      as_string(a(0), "txSet")?,
      &by_signer(a(1), "commitments")?,
      &by_signer(a(2), "shares")?,
    )?),
    "ensureSubaddresses" => Value::from(vault.ensure_subaddresses(as_int(a(0), "upTo")?)?),
    "rescanTx" => {
      vault.rescan_tx(as_string(a(0), "txid")?)?;
      Value::Null
    }
    "listPoolIncoming" => {
      let pool = vault.list_pool_incoming()?;
      Value::from(
        pool
          .iter()
          .map(|p| json!({ "txid": p.txid, "major": p.major, "minor": p.minor, "amount": dec(p.amount) }))
          .collect::<Vec<Value>>(),
      )
    }
    "listOutgoing" => {
      let list = vault.list_outgoing(as_int(a(0), "aboveHeight")?)?;
      Value::from(
        list
          .iter()
          .map(|t| json!({ "txid": t.txid, "height": t.height, "amount": dec(t.amount), "fee": dec(t.fee) }))
          .collect::<Vec<Value>>(),
      )
    }
    "getTxs" => Value::from(
      vault
        .get_txs(&texts(a(0), "txids")?)?
        .iter()
        .map(tx_value)
        .collect::<Vec<Value>>(),
    ),
    "getTx" => get_tx(vault, as_string(a(0), "txid")?)?
      .as_ref()
      .map_or(Value::Null, tx_value),
    "blockHash" => Value::from(vault.block_hash(as_int(a(0), "height")?)?),
    "keyImagesSpent" => Value::from(vault.key_images_spent(&texts(a(0), "keyImages")?)?),
    "getTxKey" => Value::from(vault.get_tx_key(as_string(a(0), "txid")?, opt_text(a(1), "txSet")?.as_deref())?),
    "checkTxKey" => {
      let c = vault.check_tx_key(
        as_string(a(0), "txid")?,
        as_string(a(1), "txKey")?,
        as_string(a(2), "address")?,
      )?;
      json!({ "received": dec(c.received), "inPool": c.in_pool, "confirmations": c.confirmations })
    }
    other => return Err(Error::other(format!("harness: unknown method {other}"))),
  })
}

fn call(vault: Option<&OxideVault>, method: &str, args: &[Value]) -> Result<Value> {
  if let Some(result) = pure(method, args) {
    return result;
  }
  match vault {
    Some(vault) => vault_call(vault, method, args),
    None => Err(Error::other(format!(
      "harness: {method} needs a vault, and the first line gave no options"
    ))),
  }
}

/// Runs one request line and returns the answer line.
fn answer(vault: Option<&OxideVault>, line: &str) -> String {
  let request = parse_json(line).unwrap_or(Value::Null);
  let id = request.get("id").cloned().unwrap_or(Value::Null);
  let method = request.get("method").and_then(Value::as_str).unwrap_or("");
  let args = request
    .get("args")
    .and_then(Value::as_array)
    .map_or(&[][..], Vec::as_slice);
  to_json(&match call(vault, method, args) {
    Ok(result) => json!({ "id": id, "ok": true, "result": result }),
    Err(e) => json!({ "id": id, "ok": false, "error": error_value(&e) }),
  })
}

fn write_line(out: &Mutex<std::io::Stdout>, line: &str) {
  let mut out = out.lock().unwrap_or_else(PoisonError::into_inner);
  let _ = out.write_all(line.as_bytes());
  let _ = out.write_all(b"\n");
  let _ = out.flush();
}

/// The command `harness-vault`: serves requests until standard input ends. Returns the exit code.
pub fn harness_vault() -> i32 {
  let mut lines = std::io::stdin().lock().lines();
  let first = lines.next().and_then(std::result::Result::ok).unwrap_or_default();
  let vault = match parse_json(&first) {
    Ok(Value::Null) => None,
    Ok(Value::Object(o)) => match options(&o).and_then(OxideVault::new) {
      Ok(vault) => Some(Arc::new(vault)),
      Err(e) => {
        eprintln!("error: {e}");
        return 1;
      }
    },
    _ => {
      eprintln!("error: harness-vault: the first line must be the options object or null");
      return 1;
    }
  };
  let out = Arc::new(Mutex::new(std::io::stdout()));
  let mut running = Vec::new();
  for line in lines {
    let Ok(line) = line else { break };
    if line.trim().is_empty() {
      continue;
    }
    let (vault, out) = (vault.clone(), Arc::clone(&out));
    running.push(std::thread::spawn(move || {
      let reply = {
        let _logic = rt::enter();
        answer(vault.as_deref(), &line)
      };
      write_line(&out, &reply);
    }));
  }
  for thread in running {
    let _ = thread.join();
  }
  0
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
  fn a_pure_function_is_answered_without_a_vault_and_a_vault_method_is_refused() {
    let shares = answer(None, r#"{"id":7,"method":"feeShares","args":["10","3"]}"#);
    // "3" is a string, not a count: the strict reader refuses it, and the error keeps its class name.
    assert!(
      shares.starts_with(r#"{"id":7,"ok":false,"error":{"name":"FailClosed""#),
      "{shares}"
    );
    assert_eq!(
      answer(None, r#"{"id":8,"method":"feeShares","args":["10",3]}"#),
      r#"{"id":8,"ok":true,"result":["4","3","3"]}"#
    );
    assert_eq!(
      answer(None, r#"{"id":9,"method":"outputsDigest","args":[[]]}"#),
      format!(r#"{{"id":9,"ok":true,"result":"{}"}}"#, outputs_digest(&[]))
    );
    let refused = answer(None, r#"{"id":1,"method":"getBalance","args":[]}"#);
    assert!(
      refused.contains(r#""ok":false"#) && refused.contains("needs a vault"),
      "{refused}"
    );
  }

  #[test]
  fn an_error_carries_the_fields_of_its_typescript_class() {
    let e = Error::VaultDaemon {
      path: "/v1/keys".to_string(),
      status: 409,
      code: "no-key".to_string(),
      daemon_message: "no key".to_string(),
    };
    assert_eq!(
      to_json(&error_value(&e)),
      r#"{"name":"VaultDaemonError","message":"vault daemon /v1/keys: no-key: no key","path":"/v1/keys","status":409,"code":"no-key","daemonMessage":"no key"}"#
    );
    let e = Error::NotBroadcast {
      txid: "ab".to_string(),
      reason: "double spend".to_string(),
    };
    assert_eq!(error_value(&e)["txid"], "ab");
  }
}
