// SPDX-License-Identifier: GPL-3.0-or-later
//! Typed client for the `monero-wallet-rpc` calls the signer uses (port of `signer/src/monero/wallet.ts`).
//! Only `vault/` may use this. Every response field that is used is validated; a missing or mistyped
//! field is `Error::FailClosed`. Behaviour of each call: infra/docs/monero-multisig-rpc.md.
//!
//! Fields are read in the order wallet.ts reads them, so that an answer with several faults gives the
//! same error text.

use crate::error::{Error, Result};
use crate::monero::rpc::JsonRpc;
use crate::util::{
  as_amount, as_array, as_bool, as_hex, as_int, as_object, as_string, field, opt_array, Obj, MAX_SAFE_INTEGER,
};
use crate::vault::backend::{Balance, Destination, Recipient, Source, TransferDescription, TxKeyCheck};
use serde_json::{json, Value};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WalletOutput {
  pub amount: u64,
  pub block_height: i64,
  pub frozen: bool,
  pub global_index: i64,
  /// Empty until a multisig info exchange has covered the output.
  pub key_image: String,
  pub pubkey: String,
  pub spent: bool,
  pub major: i64,
  pub minor: i64,
  pub txid: String,
  pub unlocked: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WalletTransfer {
  pub txid: String,
  /// `type` in TypeScript.
  pub kind: String,
  pub height: i64,
  pub amount: u64,
  pub fee: u64,
  pub major: i64,
  pub minor: i64,
  pub unlock_time: u64,
  pub double_spend_seen: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MultisigStatus {
  pub multisig: bool,
  pub ready: bool,
  pub threshold: i64,
  pub total: i64,
}

/// One entry of `describe_transfer`. The field set is the one of `TransferDescription`.
pub type RawDescription = TransferDescription;

/// The kind of transfers `get_transfers` is asked for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransferKind {
  In,
  Out,
  Pool,
  Pending,
}

impl TransferKind {
  pub fn as_str(self) -> &'static str {
    match self {
      TransferKind::In => "in",
      TransferKind::Out => "out",
      TransferKind::Pool => "pool",
      TransferKind::Pending => "pending",
    }
  }
}

/// The answer of `transfer` on a multisig wallet.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BuiltTransfer {
  pub tx_set: String,
  pub fee: u64,
  pub amounts_by_dest: Vec<u64>,
  pub key_images: Vec<String>,
  pub tx_hash: String,
}

/// The answer of `sign_multisig`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignedSet {
  pub tx_set: String,
  pub txids: Vec<String>,
}

/// `checkRanges` of rpc.ts for a JavaScript `number`: a count or index must be a non-negative integer a
/// double holds exactly. `rpc::check_ranges` sees only JSON and would take a larger integer for an amount.
fn safe_int(n: i64, path: &str) -> Result<()> {
  if !(0..=MAX_SAFE_INTEGER).contains(&n) {
    return Err(Error::Range(format!("{path}: not a non-negative safe integer")));
  }
  Ok(())
}

/// `{major, minor}` of a `subaddr_index` field.
fn subaddr(v: &Value, what: &str) -> Result<(i64, i64)> {
  let o = as_object(v, what)?;
  Ok((
    as_int(field(o, "major"), &format!("{what}.major"))?,
    as_int(field(o, "minor"), &format!("{what}.minor"))?,
  ))
}

fn to_transfer(v: &Value) -> Result<WalletTransfer> {
  let o = as_object(v, "transfer")?;
  let (major, minor) = subaddr(field(o, "subaddr_index"), "transfer.subaddr_index")?;
  let txid = as_hex(field(o, "txid"), "transfer.txid", Some(32))?;
  let kind = as_string(field(o, "type"), "transfer.type")?.to_string();
  let height = as_int(field(o, "height"), "transfer.height")?;
  let amount = as_amount(field(o, "amount"), "transfer.amount")?;
  // `o.fee ?? 0`: an absent or null fee counts as 0.
  let fee = match field(o, "fee") {
    Value::Null => 0,
    v => as_amount(v, "transfer.fee")?,
  };
  let unlock_time = as_amount(field(o, "unlock_time"), "transfer.unlock_time")?;
  let double_spend_seen = as_bool(field(o, "double_spend_seen"), "transfer.double_spend_seen")?;
  Ok(WalletTransfer {
    txid,
    kind,
    height,
    amount,
    fee,
    major,
    minor,
    unlock_time,
    double_spend_seen,
  })
}

pub struct WalletRpc {
  rpc: JsonRpc,
}

impl WalletRpc {
  pub fn new(rpc: JsonRpc) -> WalletRpc {
    WalletRpc { rpc }
  }

  pub fn open_wallet(&self, filename: &str, password: &str) -> Result<()> {
    self
      .rpc
      .call("open_wallet", &json!({ "filename": filename, "password": password }))?;
    Ok(())
  }
  pub fn create_wallet(&self, filename: &str, password: &str) -> Result<()> {
    self.rpc.call(
      "create_wallet",
      &json!({ "filename": filename, "password": password, "language": "English" }),
    )?;
    Ok(())
  }
  pub fn store(&self) -> Result<()> {
    self.rpc.call("store", &json!({}))?;
    Ok(())
  }
  pub fn refresh(&self) -> Result<()> {
    self.rpc.call("refresh", &json!({}))?;
    Ok(())
  }
  pub fn get_height(&self) -> Result<i64> {
    as_int(field(&self.rpc.call("get_height", &json!({}))?, "height"), "height")
  }

  /// Primary address of account 0.
  pub fn get_primary_address(&self) -> Result<String> {
    let r = self
      .rpc
      .call("get_address", &json!({ "account_index": 0, "address_index": [0] }))?;
    Ok(as_string(field(&r, "address"), "address")?.to_string())
  }
  /// Address of subaddress (0, index); RPC error -15 when the wallet has not created it.
  pub fn get_subaddress(&self, index: i64) -> Result<String> {
    safe_int(index, "get_address.params.address_index[0]")?;
    let r = self
      .rpc
      .call("get_address", &json!({ "account_index": 0, "address_index": [index] }))?;
    let list = as_array(field(&r, "addresses"), "addresses")?;
    let first = as_object(list.first().unwrap_or(&Value::Null), "addresses[0]")?;
    if list.len() != 1 || as_int(field(first, "address_index"), "address_index")? != index {
      return Err(Error::other("get_address: unexpected answer"));
    }
    Ok(as_string(field(first, "address"), "address")?.to_string())
  }
  /// Creates `count` subaddresses in account 0; returns the indices created (consecutive).
  pub fn create_addresses(&self, count: i64) -> Result<Vec<i64>> {
    safe_int(count, "create_address.params.count")?;
    let r = self.rpc.call(
      "create_address",
      &json!({ "account_index": 0, "count": count, "label": "" }),
    )?;
    let first = as_int(field(&r, "address_index"), "address_index")?;
    match r.get("address_indices") {
      None => Ok(vec![first]),
      Some(v) => as_array(v, "address_indices")?
        .iter()
        .map(|v| as_int(v, "address_indices[]"))
        .collect(),
    }
  }

  pub fn is_multisig(&self) -> Result<MultisigStatus> {
    let r = self.rpc.call("is_multisig", &json!({}))?;
    Ok(MultisigStatus {
      multisig: as_bool(field(&r, "multisig"), "multisig")?,
      ready: as_bool(field(&r, "ready"), "ready")?,
      threshold: as_int(field(&r, "threshold"), "threshold")?,
      total: as_int(field(&r, "total"), "total")?,
    })
  }
  /// Step 1 of the ceremony. The experimental switch exists only on this call and must be set.
  pub fn prepare_multisig(&self) -> Result<String> {
    let r = self
      .rpc
      .call("prepare_multisig", &json!({ "enable_multisig_experimental": true }))?;
    Ok(as_string(field(&r, "multisig_info"), "multisig_info")?.to_string())
  }
  pub fn make_multisig(&self, infos: &[String], threshold: i64, password: &str) -> Result<String> {
    safe_int(threshold, "make_multisig.params.threshold")?;
    let r = self.rpc.call(
      "make_multisig",
      &json!({ "multisig_info": infos, "threshold": threshold, "password": password }),
    )?;
    Ok(as_string(field(&r, "multisig_info"), "multisig_info")?.to_string())
  }
  pub fn exchange_multisig_keys(&self, infos: &[String], password: &str) -> Result<String> {
    let r = self.rpc.call(
      "exchange_multisig_keys",
      &json!({ "multisig_info": infos, "password": password }),
    )?;
    Ok(as_string(field(&r, "multisig_info"), "multisig_info")?.to_string())
  }
  /// The private view key. Public by design in this system. Never ask for any other key type.
  pub fn query_view_key(&self) -> Result<String> {
    as_hex(
      field(&self.rpc.call("query_key", &json!({ "key_type": "view_key" }))?, "key"),
      "view key",
      Some(32),
    )
  }

  /// Every confirmed output of account 0, in the wallet's own order.
  pub fn incoming_transfers(&self) -> Result<Vec<WalletOutput>> {
    let r = self.rpc.call(
      "incoming_transfers",
      &json!({ "transfer_type": "all", "account_index": 0 }),
    )?;
    let mut out = Vec::new();
    for v in opt_array(r.get("transfers"), "transfers")? {
      let o = as_object(v, "output")?;
      let (major, minor) = subaddr(field(o, "subaddr_index"), "output.subaddr_index")?;
      let amount = as_amount(field(o, "amount"), "output.amount")?;
      let block_height = as_int(field(o, "block_height"), "output.block_height")?;
      let frozen = as_bool(field(o, "frozen"), "output.frozen")?;
      let global_index = as_int(field(o, "global_index"), "output.global_index")?;
      let key_image = as_hex(field(o, "key_image"), "output.key_image", None)?;
      let pubkey = as_hex(field(o, "pubkey"), "output.pubkey", Some(32))?;
      let spent = as_bool(field(o, "spent"), "output.spent")?;
      let txid = as_hex(field(o, "tx_hash"), "output.tx_hash", Some(32))?;
      let unlocked = as_bool(field(o, "unlocked"), "output.unlocked")?;
      out.push(WalletOutput {
        amount,
        block_height,
        frozen,
        global_index,
        key_image,
        pubkey,
        spent,
        major,
        minor,
        txid,
        unlocked,
      });
    }
    Ok(out)
  }

  /// `get_transfers` of account 0 for one kind: "in" and "out" are confirmed transfers (optionally only
  /// above a height), "pending" are outgoing transactions not yet in a block (never filtered by height),
  /// "pool" are incoming transfers in the transaction pool.
  pub fn get_transfers(&self, kind: TransferKind, min_height: Option<i64>) -> Result<Vec<WalletTransfer>> {
    let mut params = json!({
      "in": kind == TransferKind::In,
      "out": kind == TransferKind::Out,
      "pool": kind == TransferKind::Pool,
      "pending": kind == TransferKind::Pending,
      "failed": false,
      "account_index": 0,
    });
    if let (Some(min_height), TransferKind::In | TransferKind::Out, Some(map)) =
      (min_height, kind, params.as_object_mut())
    {
      safe_int(min_height, "get_transfers.params.min_height")?;
      map.insert("filter_by_height".to_string(), Value::Bool(true));
      map.insert("min_height".to_string(), Value::from(min_height));
    }
    let r = self.rpc.call("get_transfers", &params)?;
    opt_array(r.get(kind.as_str()), kind.as_str())?
      .iter()
      .map(to_transfer)
      .collect()
  }

  pub fn get_balance(&self) -> Result<Balance> {
    let r = self.rpc.call("get_balance", &json!({ "account_index": 0 }))?;
    Ok(Balance {
      balance: as_amount(field(&r, "balance"), "balance")?,
      unlocked: as_amount(field(&r, "unlocked_balance"), "unlocked_balance")?,
      import_needed: as_bool(field(&r, "multisig_import_needed"), "multisig_import_needed")?,
    })
  }

  pub fn export_multisig_info(&self) -> Result<String> {
    as_hex(
      field(&self.rpc.call("export_multisig_info", &json!({}))?, "info"),
      "info",
      None,
    )
  }
  pub fn import_multisig_info(&self, infos: &[String]) -> Result<i64> {
    as_int(
      field(
        &self.rpc.call("import_multisig_info", &json!({ "info": infos }))?,
        "n_outputs",
      ),
      "n_outputs",
    )
  }

  /// Builds a payout on a multisig wallet. Nothing is broadcast: the answer is a transaction set that
  /// needs more signatures. `do_not_relay` is set as a second guard for the same property.
  pub fn transfer(&self, destinations: &[Destination], fee_payers: &[i64]) -> Result<BuiltTransfer> {
    for (i, payer) in fee_payers.iter().enumerate() {
      safe_int(*payer, &format!("transfer.params.subtract_fee_from_outputs[{i}]"))?;
    }
    let destinations: Vec<Value> = destinations
      .iter()
      .map(|d| json!({ "address": d.address, "amount": d.amount }))
      .collect();
    let r = self.rpc.call(
      "transfer",
      &json!({
        "destinations": destinations,
        "account_index": 0,
        "subtract_fee_from_outputs": fee_payers,
        "priority": 0,
        "do_not_relay": true,
      }),
    )?;
    let tx_set = as_hex(field(&r, "multisig_txset"), "multisig_txset", None)?;
    let fee = as_amount(field(&r, "fee"), "fee")?;
    let amounts = as_array(
      field(as_object(field(&r, "amounts_by_dest"), "amounts_by_dest")?, "amounts"),
      "amounts",
    )?;
    let amounts_by_dest = amounts
      .iter()
      .map(|v| as_amount(v, "amounts[]"))
      .collect::<Result<Vec<u64>>>()?;
    let images = as_array(
      field(
        as_object(field(&r, "spent_key_images"), "spent_key_images")?,
        "key_images",
      ),
      "key_images",
    )?;
    let key_images = images
      .iter()
      .map(|v| as_hex(v, "key_images[]", Some(32)))
      .collect::<Result<Vec<String>>>()?;
    let tx_hash = as_string(field(&r, "tx_hash"), "tx_hash")?.to_string();
    Ok(BuiltTransfer {
      tx_set,
      fee,
      amounts_by_dest,
      key_images,
      tx_hash,
    })
  }

  pub fn describe_transfer(&self, tx_set: &str) -> Result<Vec<RawDescription>> {
    let r = self
      .rpc
      .call("describe_transfer", &json!({ "multisig_txset": tx_set }))?;
    as_array(field(&r, "desc"), "desc")?
      .iter()
      .map(to_description)
      .collect()
  }

  pub fn sign_multisig(&self, tx_set: &str) -> Result<SignedSet> {
    let r = self.rpc.call("sign_multisig", &json!({ "tx_data_hex": tx_set }))?;
    let tx_set = as_hex(field(&r, "tx_data_hex"), "tx_data_hex", None)?;
    let txids = opt_array(r.get("tx_hash_list"), "tx_hash_list")?
      .iter()
      .map(|v| as_hex(v, "tx_hash_list[]", Some(32)))
      .collect::<Result<_>>()?;
    Ok(SignedSet { tx_set, txids })
  }
  pub fn submit_multisig(&self, tx_set: &str) -> Result<Vec<String>> {
    let r = self.rpc.call("submit_multisig", &json!({ "tx_data_hex": tx_set }))?;
    as_array(field(&r, "tx_hash_list"), "tx_hash_list")?
      .iter()
      .map(|v| as_hex(v, "tx_hash_list[]", Some(32)))
      .collect()
  }

  pub fn scan_tx(&self, txid: &str) -> Result<()> {
    self.rpc.call("scan_tx", &json!({ "txids": [txid] }))?;
    Ok(())
  }
  /// Transaction secret key (with additional keys appended), known to the wallet that completed or sent it.
  pub fn get_tx_key(&self, txid: &str) -> Result<String> {
    as_hex(
      field(&self.rpc.call("get_tx_key", &json!({ "txid": txid }))?, "tx_key"),
      "tx_key",
      None,
    )
  }
  /// What `txid` paid to `address`, proven with the transaction key. Reads the transaction from the wallet's node.
  pub fn check_tx_key(&self, txid: &str, tx_key: &str, address: &str) -> Result<TxKeyCheck> {
    let r = self.rpc.call(
      "check_tx_key",
      &json!({ "txid": txid, "tx_key": tx_key, "address": address }),
    )?;
    let in_pool = as_bool(field(&r, "in_pool"), "in_pool")?;
    let received = as_amount(field(&r, "received"), "received")?;
    let confirmations = if in_pool {
      0
    } else {
      as_int(field(&r, "confirmations"), "confirmations")?
    };
    Ok(TxKeyCheck {
      received,
      in_pool,
      confirmations,
    })
  }
}

fn to_description(v: &Value) -> Result<RawDescription> {
  let d: &Obj = as_object(v, "desc")?;
  let amount_in = as_amount(field(d, "amount_in"), "desc.amount_in")?;
  let amount_out = as_amount(field(d, "amount_out"), "desc.amount_out")?;
  let change_address = as_string(field(d, "change_address"), "desc.change_address")?.to_string();
  let change_amount = as_amount(field(d, "change_amount"), "desc.change_amount")?;
  let dummy_outputs = as_int(field(d, "dummy_outputs"), "desc.dummy_outputs")?;
  let extra = as_hex(field(d, "extra"), "desc.extra", None)?;
  let fee = as_amount(field(d, "fee"), "desc.fee")?;
  let payment_id = as_string(field(d, "payment_id"), "desc.payment_id")?.to_string();
  let mut recipients = Vec::new();
  for x in opt_array(d.get("recipients"), "desc.recipients")? {
    let rec = as_object(x, "recipient")?;
    let address = as_string(field(rec, "address"), "recipient.address")?.to_string();
    recipients.push(Recipient {
      address,
      amount: as_amount(field(rec, "amount"), "recipient.amount")?,
    });
  }
  let ring_size = as_int(field(d, "ring_size"), "desc.ring_size")?;
  let mut sources = Vec::new();
  for x in as_array(field(d, "sources"), "desc.sources")? {
    let s = as_object(x, "source")?;
    // 128 hex chars: the one-time key of the vault output being spent, then its amount commitment.
    let pubkey = as_hex(field(s, "pubkey"), "source.pubkey", Some(64))?
      .chars()
      .take(64)
      .collect();
    let amount = as_amount(field(s, "amount"), "source.amount")?;
    sources.push(Source {
      pubkey,
      amount,
      global_index: as_int(field(s, "global_index"), "source.global_index")?,
    });
  }
  let unlock_time = as_amount(field(d, "unlock_time"), "desc.unlock_time")?;
  Ok(RawDescription {
    amount_in,
    amount_out,
    change_address,
    change_amount,
    dummy_outputs,
    extra,
    fee,
    payment_id,
    recipients,
    ring_size,
    sources,
    unlock_time,
  })
}
