// SPDX-License-Identifier: GPL-3.0-or-later
//! `VaultBackend` on Monero's own M-of-N multisig through `monero-wallet-rpc`: a port of
//! `signer/src/vault/walletRpc.ts`. This is the only module that talks to the wallet RPC. Call
//! sequences follow infra/docs/monero-multisig-rpc.md.

use crate::error::{Error, Result};
use crate::http::Http;
use crate::monero::daemon::DaemonRpc;
use crate::monero::rpc::JsonRpc;
use crate::monero::wallet::{TransferKind, WalletRpc};
use crate::rt::FifoLock;
use crate::util::MAX_SAFE_INTEGER;
use crate::vault::backend::{
  Balance, BySigner, Destination, Heights, KeyState, Opened, OutgoingTransfer, OutputList, PoolEntry, ProposedTransfer,
  SignedTransfer, TransferDescription, TxInfo, TxKeyCheck, VaultBackend, VaultKeys, VaultOutput,
};
use crate::xmr::{decode_address, to_hex, view_pub_from_priv, AddressType, Network};
use indexmap::IndexMap;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};

pub struct WalletRpcVaultOptions {
  pub wallet_rpc_url: String,
  pub daemon_rpc_url: String,
  pub wallet_name: String,
  /// Password of the wallet file. Secret.
  pub password: String,
  pub network: Network,
  /// Signatures a payout needs; used by the second ceremony stage.
  pub threshold: i64,
  pub timeout_ms: u64,
  pub http: Arc<dyn Http>,
}

const NO_WALLET_OPEN: i64 = -13;
const ADDRESS_INDEX_OUT_OF_BOUND: i64 = -15;
const CREATE_CHUNK: i64 = 500;

/// nettype reported by the node for each configured network (regtest reports "fakechain" and uses mainnet addresses).
fn nettypes(network: Network) -> &'static [&'static str] {
  match network {
    Network::Mainnet => &["mainnet", "fakechain"],
    Network::Testnet => &["testnet"],
    Network::Stagenet => &["stagenet"],
  }
}

const LOST: &str =
  "the wallet and the ceremony record disagree (a step was lost in a crash). The ceremony cannot continue: \
remove the wallet files and the data directory on EVERY signer and run setup again";

pub struct WalletRpcVault {
  options: WalletRpcVaultOptions,
  wallet: WalletRpc,
  daemon: DaemonRpc,
  mutex: FifoLock,
  /// Highest subaddress index known to exist in the wallet's table.
  highest: Mutex<i64>,
}

impl WalletRpcVault {
  pub fn new(options: WalletRpcVaultOptions) -> WalletRpcVault {
    let wallet = WalletRpc::new(JsonRpc::new(
      "wallet-rpc",
      &options.wallet_rpc_url,
      options.timeout_ms,
      options.http.clone(),
    ));
    let daemon = DaemonRpc::new(JsonRpc::new(
      "monerod",
      &options.daemon_rpc_url,
      options.timeout_ms,
      options.http.clone(),
    ));
    WalletRpcVault {
      options,
      wallet,
      daemon,
      mutex: FifoLock::new(),
      highest: Mutex::new(0),
    }
  }

  /// A wallet RPC that was restarted has no wallet open and answers -13 to everything. That answer
  /// means the call did nothing, so the wallet is opened and the call repeated once.
  fn w<T>(&self, f: impl Fn(&WalletRpc) -> Result<T>) -> Result<T> {
    match f(&self.wallet) {
      Err(Error::MoneroRpc {
        code: NO_WALLET_OPEN, ..
      }) => {
        self
          .wallet
          .open_wallet(&self.options.wallet_name, &self.options.password)?;
        f(&self.wallet)
      }
      other => other,
    }
  }

  fn highest(&self) -> i64 {
    *self.highest.lock().unwrap_or_else(PoisonError::into_inner)
  }
  fn set_highest(&self, value: i64) {
    *self.highest.lock().unwrap_or_else(PoisonError::into_inner) = value;
  }

  fn exists(&self, index: i64) -> Result<bool> {
    match self.w(|w| w.get_subaddress(index)) {
      Ok(_) => Ok(true),
      Err(Error::MoneroRpc {
        code: ADDRESS_INDEX_OUT_OF_BOUND,
        ..
      }) => Ok(false),
      Err(e) => Err(e),
    }
  }
}

impl VaultBackend for WalletRpcVault {
  /// Wallet multisig passes one transaction set from signer to signer; there is no commitment round.
  fn commit_round(&self) -> bool {
    false
  }

  fn lock(&self) -> &FifoLock {
    &self.mutex
  }

  fn open(&self, create: bool) -> Result<Opened> {
    let info = self.daemon.get_info()?;
    if !nettypes(self.options.network).contains(&info.nettype.as_str()) {
      return Err(Error::fail_closed(format!(
        "the node is on network \"{}\", configured is {}",
        info.nettype, self.options.network
      )));
    }
    match self
      .wallet
      .open_wallet(&self.options.wallet_name, &self.options.password)
    {
      Ok(()) => Ok(Opened::Opened),
      Err(e) => {
        if !create || !matches!(e, Error::MoneroRpc { .. }) {
          return Err(e);
        }
        // create_wallet refuses to overwrite an existing file, so a wallet that merely failed to open is never replaced.
        self
          .wallet
          .create_wallet(&self.options.wallet_name, &self.options.password)?;
        Ok(Opened::Created)
      }
    }
  }

  fn key_state(&self) -> Result<KeyState> {
    let s = self.w(|w| w.is_multisig())?;
    Ok(KeyState {
      started: s.multisig,
      ready: s.ready,
      threshold: s.threshold,
      total: s.total,
    })
  }

  /// Stage 0: prepare_multisig. Stage 1: make_multisig. Later stages: exchange_multisig_keys.
  fn ceremony_step(&self, stage: i64, peer_messages: &[String]) -> Result<String> {
    let state = self.key_state()?;
    // The wallet becomes a multisig wallet in stage 1: any other combination means a step was lost.
    if (stage <= 1 && state.started) || (stage >= 2 && !state.started) {
      return Err(Error::fail_closed(LOST));
    }
    if stage == 0 {
      return self.w(|w| w.prepare_multisig());
    }
    if stage == 1 {
      return self.w(|w| w.make_multisig(peer_messages, self.options.threshold, &self.options.password));
    }
    self.w(|w| w.exchange_multisig_keys(peer_messages, &self.options.password))
  }

  fn get_keys(&self) -> Result<VaultKeys> {
    let state = self.key_state()?;
    if !state.started || !state.ready {
      return Err(Error::fail_closed("the wallet is not a finished multisig wallet"));
    }
    let address = self.w(|w| w.get_primary_address())?;
    let view_priv = self.w(|w| w.query_view_key())?;
    let decoded = decode_address(&address)?;
    if decoded.network != self.options.network || decoded.kind != AddressType::Standard {
      return Err(Error::fail_closed("vault address has an unexpected network or type"));
    }
    if view_pub_from_priv(&view_priv)? != decoded.view_pub {
      return Err(Error::fail_closed("view key does not belong to the vault address"));
    }
    Ok(VaultKeys {
      address,
      spend_pub: to_hex(&decoded.spend_pub),
      view_priv,
    })
  }

  fn persist(&self) -> Result<()> {
    self.w(|w| w.store())
  }

  fn get_address(&self) -> Result<String> {
    Ok(self.get_keys()?.address)
  }

  fn get_height(&self) -> Result<Heights> {
    self.w(|w| w.refresh())?;
    let wallet = self.w(|w| w.get_height())?;
    let info = self.daemon.get_info()?;
    Ok(Heights {
      wallet,
      daemon: info.height,
      synced: wallet == info.height && info.synchronized,
    })
  }

  fn list_incoming_outputs(&self, detail_from: Option<i64>) -> Result<OutputList> {
    let heights = self.get_height()?;
    let outputs = self.w(|w| w.incoming_transfers())?;
    let mut details: HashMap<String, (u64, String, bool)> = HashMap::new();
    if let Some(detail_from) = detail_from {
      // The height filter is exclusive at its lower end; two blocks of margin cost nothing.
      let from = detail_from.saturating_sub(2).max(0);
      for t in self.w(|w| w.get_transfers(TransferKind::In, Some(from)))? {
        details.insert(
          format!("{}:{}:{}", t.txid, t.major, t.minor),
          (t.unlock_time, t.kind, t.double_spend_seen),
        );
      }
    }
    // A block may have arrived between the two calls: the list must belong to the heights returned.
    let after = self.w(|w| w.get_height())?;
    if after != heights.wallet {
      return Err(Error::fail_closed("wallet height changed while listing outputs"));
    }
    let outputs = outputs
      .into_iter()
      .map(|o| {
        let d = details.get(&format!("{}:{}:{}", o.txid, o.major, o.minor));
        VaultOutput {
          pubkey: o.pubkey,
          amount: o.amount,
          txid: o.txid,
          major: o.major,
          minor: o.minor,
          block_height: o.block_height,
          global_index: o.global_index,
          key_image: o.key_image,
          spent: o.spent,
          unlocked: o.unlocked,
          frozen: o.frozen,
          unlock_time: d.map(|d| d.0),
          transfer_type: d.map(|d| d.1.clone()),
          double_spend_seen: d.map(|d| d.2),
        }
      })
      .collect();
    Ok(OutputList { heights, outputs })
  }

  fn get_balance(&self) -> Result<Balance> {
    self.w(|w| w.get_balance())
  }

  fn export_sync_data(&self) -> Result<String> {
    self.w(|w| w.export_multisig_info())
  }

  fn import_sync_data(&self, blobs: &BySigner) -> Result<i64> {
    let infos: Vec<String> = blobs.values().cloned().collect();
    let n = self.w(|w| w.import_multisig_info(&infos))?;
    // Not optional: without it a wallet RPC that is killed before its next store cannot co-sign.
    self.persist()?;
    Ok(n)
  }

  fn propose_transfer(&self, destinations: &[Destination], fee_payers: &[i64]) -> Result<ProposedTransfer> {
    // On a wallet that is not a ready multisig wallet `transfer` would send money on its own.
    let state = self.key_state()?;
    if !state.started || !state.ready || state.threshold < 2 {
      return Err(Error::fail_closed(
        "refusing to build a transfer: wallet is not a ready multisig wallet",
      ));
    }
    let r = self.w(|w| w.transfer(destinations, fee_payers))?;
    if !r.tx_hash.is_empty() || r.tx_set.is_empty() {
      return Err(Error::fail_closed(
        "transfer did not answer with an unsigned multisig transaction set",
      ));
    }
    if r.amounts_by_dest.len() != destinations.len() || r.key_images.is_empty() {
      return Err(Error::fail_closed("transfer answered with an unexpected shape"));
    }
    Ok(ProposedTransfer {
      tx_set: r.tx_set,
      fee: r.fee,
      amounts_by_dest: r.amounts_by_dest,
      key_images: r.key_images,
    })
  }

  fn describe_transfer(&self, tx_set: &str) -> Result<Vec<TransferDescription>> {
    self.w(|w| w.describe_transfer(tx_set))
  }
  /// No commitment round: the builder's signature is already in the set it proposes.
  fn sign_commit(&self, _tx_set: &str) -> Result<String> {
    Ok(String::new())
  }
  fn sign_abort(&self, _commitment: &str) -> Result<()> {
    Ok(())
  }
  /// The wallet keeps nothing per proposal.
  fn release_transfer(&self, _tx_set: &str) -> Result<bool> {
    Ok(false)
  }
  fn sign_transfer(&self, tx_set: &str, _commitments: &BySigner) -> Result<SignedTransfer> {
    let signed = self.w(|w| w.sign_multisig(tx_set))?;
    Ok(SignedTransfer {
      tx_set: signed.tx_set,
      share: None,
      txids: signed.txids,
    })
  }
  fn submit_transfer(&self, tx_set: &str, _commitments: &BySigner, _shares: &BySigner) -> Result<Vec<String>> {
    self.w(|w| w.submit_multisig(tx_set))
  }

  fn ensure_subaddresses(&self, up_to: i64) -> Result<i64> {
    if !(0..=MAX_SAFE_INTEGER).contains(&up_to) || up_to > 0xffff_ffff {
      return Err(Error::fail_closed("subaddress index out of range"));
    }
    if self.highest() >= up_to {
      return Ok(self.highest());
    }
    if self.exists(up_to)? {
      self.set_highest(up_to);
      return Ok(up_to);
    }
    // Indices are handed out in order: find the highest one that exists by bisection.
    let mut lo = self.highest(); // exists (index 0 always does)
    let mut hi = up_to; // does not exist
    while hi.saturating_sub(lo) > 1 {
      let mid = lo.saturating_add(hi.saturating_sub(lo) / 2);
      if self.exists(mid)? {
        lo = mid;
      } else {
        hi = mid;
      }
    }
    self.set_highest(lo);
    while self.highest() < up_to {
      let highest = self.highest();
      let count = CREATE_CHUNK.min(up_to.saturating_sub(highest));
      let created = self.w(|w| w.create_addresses(count))?;
      let consecutive = created
        .iter()
        .zip(1_i64..)
        .all(|(idx, i)| *idx == highest.saturating_add(i));
      if i64::try_from(created.len()).ok() != Some(count) || !consecutive {
        return Err(Error::fail_closed(
          "create_address did not return the next consecutive indices",
        ));
      }
      self.set_highest(highest.saturating_add(count));
    }
    self.persist()?;
    Ok(self.highest())
  }

  fn rescan_tx(&self, txid: &str) -> Result<()> {
    self.w(|w| w.scan_tx(txid))
  }

  fn list_pool_incoming(&self) -> Result<Vec<PoolEntry>> {
    let pool = self.w(|w| w.get_transfers(TransferKind::Pool, None))?;
    Ok(
      pool
        .into_iter()
        .map(|t| PoolEntry {
          txid: t.txid,
          major: t.major,
          minor: t.minor,
          amount: t.amount,
        })
        .collect(),
    )
  }

  fn list_outgoing(&self, above_height: i64) -> Result<Vec<OutgoingTransfer>> {
    // The height filter is exclusive at its lower end; ask a little lower and filter here.
    let confirmed = self.w(|w| w.get_transfers(TransferKind::Out, Some(above_height.saturating_sub(2).max(0))))?;
    let pending = self.w(|w| w.get_transfers(TransferKind::Pending, None))?;
    let mut by_id: IndexMap<String, OutgoingTransfer> = IndexMap::new();
    for t in confirmed {
      if t.height > above_height {
        by_id.insert(
          t.txid.clone(),
          OutgoingTransfer {
            txid: t.txid,
            height: Some(t.height),
            amount: t.amount,
            fee: t.fee,
          },
        );
      }
    }
    for t in pending {
      if !by_id.contains_key(&t.txid) {
        by_id.insert(
          t.txid.clone(),
          OutgoingTransfer {
            txid: t.txid,
            height: None,
            amount: t.amount,
            fee: t.fee,
          },
        );
      }
    }
    Ok(by_id.into_values().collect())
  }

  fn get_txs(&self, txids: &[String]) -> Result<Vec<TxInfo>> {
    if txids.is_empty() {
      return Ok(Vec::new());
    }
    let txs = self.daemon.get_transactions(txids)?;
    let info = self.daemon.get_info()?;
    let mut out = Vec::new();
    for t in txs {
      let block_hash = match t.block_height {
        None => None,
        Some(height) => Some(self.daemon.get_block_hash(height)?),
      };
      let confirmations = t
        .block_height
        .map_or(0, |height| info.height.saturating_sub(height).max(0));
      out.push(TxInfo {
        txid: t.txid,
        in_pool: t.in_pool,
        block_height: t.block_height,
        block_hash,
        confirmations,
        key_images: t.key_images,
        extra: t.extra,
        fee: t.fee,
        unlock_time: t.unlock_time,
        double_spend_seen: t.double_spend_seen,
      });
    }
    Ok(out)
  }

  fn block_hash(&self, height: i64) -> Result<String> {
    self.daemon.get_block_hash(height)
  }
  fn key_images_spent(&self, key_images: &[String]) -> Result<Vec<i64>> {
    self.daemon.is_key_image_spent(key_images)
  }
  fn get_tx_key(&self, txid: &str, _tx_set: Option<&str>) -> Result<String> {
    self.w(|w| w.get_tx_key(txid))
  }
  fn check_tx_key(&self, txid: &str, tx_key: &str, address: &str) -> Result<TxKeyCheck> {
    self.w(|w| w.check_tx_key(txid, tx_key, address))
  }
}
