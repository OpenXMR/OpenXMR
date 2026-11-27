// SPDX-License-Identifier: GPL-3.0-or-later
//! Typed client for the `monerod` calls the signer uses: the signer's own, trusted node
//! (port of `signer/src/monero/daemon.ts`).

use crate::error::{Error, Result};
use crate::monero::rpc::JsonRpc;
use crate::util::{as_amount, as_array, as_bool, as_hex, as_int, as_object, as_string, field, opt_array, parse_json};
use serde_json::json;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DaemonInfo {
  /// Number of blocks in the chain (top block height + 1).
  pub height: i64,
  pub nettype: String,
  pub synchronized: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DaemonTx {
  pub txid: String,
  pub in_pool: bool,
  /// Height of the block that contains the transaction; `None` while it is in the pool.
  pub block_height: Option<i64>,
  pub double_spend_seen: bool,
  /// Key images of the inputs, in input order.
  pub key_images: Vec<String>,
  /// `tx_extra` as hex (holds the transaction public key).
  pub extra: String,
  pub fee: u64,
  pub unlock_time: u64,
}

pub struct DaemonRpc {
  rpc: JsonRpc,
}

impl DaemonRpc {
  pub fn new(rpc: JsonRpc) -> DaemonRpc {
    DaemonRpc { rpc }
  }

  pub fn get_info(&self) -> Result<DaemonInfo> {
    let r = self.rpc.call("get_info", &json!({}))?;
    Ok(DaemonInfo {
      height: as_int(field(&r, "height"), "height")?,
      nettype: as_string(field(&r, "nettype"), "nettype")?.to_string(),
      synchronized: as_bool(field(&r, "synchronized"), "synchronized")?,
    })
  }

  pub fn get_block_hash(&self, height: i64) -> Result<String> {
    let r = self
      .rpc
      .call("get_block_header_by_height", &json!({ "height": height }))?;
    let header = as_object(field(&r, "block_header"), "block_header")?;
    if as_int(field(header, "height"), "block_header.height")? != height {
      return Err(Error::other("get_block_header_by_height: wrong height in answer"));
    }
    as_hex(field(header, "hash"), "block_header.hash", Some(32))
  }

  /// Looks transactions up by id. Ids the node does not know are simply absent from the result.
  pub fn get_transactions(&self, txids: &[String]) -> Result<Vec<DaemonTx>> {
    if txids.is_empty() {
      return Ok(Vec::new());
    }
    let r = self.rpc.post(
      "/get_transactions",
      &json!({ "txs_hashes": txids, "decode_as_json": true }),
    )?;
    let mut out = Vec::new();
    for v in opt_array(r.get("txs"), "txs")? {
      let t = as_object(v, "tx")?;
      let in_pool = as_bool(field(t, "in_pool"), "tx.in_pool")?;
      let parsed = parse_json(as_string(field(t, "as_json"), "tx.as_json")?)?;
      let json = as_object(&parsed, "tx.as_json")?;
      let mut key_images = Vec::new();
      for input in as_array(field(json, "vin"), "vin")? {
        let key = as_object(field(as_object(input, "vin[]")?, "key"), "vin[].key")?;
        key_images.push(as_hex(field(key, "k_image"), "k_image", Some(32))?);
      }
      let mut extra = String::new();
      for b in as_array(field(json, "extra"), "extra")? {
        let n = as_int(b, "extra[]")?;
        if n > 255 {
          return Err(Error::other("extra: byte out of range"));
        }
        extra.push_str(&format!("{n:02x}"));
      }
      let txid = as_hex(field(t, "tx_hash"), "tx.tx_hash", Some(32))?;
      let block_height = if in_pool {
        None
      } else {
        Some(as_int(field(t, "block_height"), "tx.block_height")?)
      };
      let double_spend_seen = as_bool(field(t, "double_spend_seen"), "tx.double_spend_seen")?;
      let fee = as_amount(
        field(as_object(field(json, "rct_signatures"), "rct_signatures")?, "txnFee"),
        "txnFee",
      )?;
      let unlock_time = as_amount(field(json, "unlock_time"), "unlock_time")?;
      out.push(DaemonTx {
        txid,
        in_pool,
        block_height,
        double_spend_seen,
        key_images,
        extra,
        fee,
        unlock_time,
      });
    }
    Ok(out)
  }

  /// Per key image: 0 unspent, 1 spent in the chain, 2 spent by a transaction in the pool.
  pub fn is_key_image_spent(&self, key_images: &[String]) -> Result<Vec<i64>> {
    if key_images.is_empty() {
      return Ok(Vec::new());
    }
    let r = self
      .rpc
      .post("/is_key_image_spent", &json!({ "key_images": key_images }))?;
    let mut status = Vec::new();
    for v in as_array(field(&r, "spent_status"), "spent_status")? {
      status.push(as_int(v, "spent_status[]")?);
    }
    if status.len() != key_images.len() || status.iter().any(|s| *s > 2) {
      return Err(Error::other("is_key_image_spent: unexpected answer"));
    }
    Ok(status)
  }
}
