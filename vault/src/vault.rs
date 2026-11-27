// SPDX-License-Identifier: GPL-3.0-or-later
//! The vault: keys, the Monero node connection, scanning and the books of the vault's outputs.
//!
//! Scanning uses the public view key. Every output of account 0 (the primary address and the registered
//! subaddresses, whose index is the bridge route index) is recorded with what the signer's deposit rules
//! need: block, unlock time, coinbase or not, and whether its one-time key was seen before.
//!
//! What `monero-oxide`'s scanner does and does not do (checked in its source, wallet/src/scan.rs):
//! - time-locked outputs are returned inside a `Timelocked` wrapper. This daemon unwraps all of them and
//!   records the raw unlock time; it never spends an output whose unlock time is not 0, and the signer
//!   refuses to credit one;
//! - outputs that repeat a one-time key (burning bug) are returned like any other; the scanner's
//!   documentation leaves the check to the caller. This daemon marks every later occurrence `duplicate`,
//!   never spends it and never counts it in the balance; the signer credits a key once.
//!
//! Spends are found by key image. A key image needs shares of `threshold` signers (`keyimage.rs`); until
//! an output has one, the books are incomplete and `import_needed` is reported.

use std::{
  collections::{HashMap, HashSet},
  time::{Duration, Instant},
};

use monero_simple_request_rpc::{prelude::MoneroDaemon, SimpleRequestTransport};
use monero_wallet::{
  address::SubaddressIndex,
  interface::prelude::*,
  transaction::{Input, Pruned, Timelock, Transaction},
  Scanner, WalletOutput, COINBASE_LOCK_WINDOW, DEFAULT_LOCK_WINDOW,
};
use serde::Deserialize;

use crate::{
  config::Config,
  error::{internal, node, not_ready, refused, Error, Result},
  keyimage,
  keys::{Ceremony, Keys},
  sign::Sessions,
  store::{OutputRec, SpendRec, State, Store, RECENT_BLOCKS},
};

pub type Rpc = MoneroDaemon<SimpleRequestTransport>;

const SCAN_BATCH: u64 = 40;
const RESPONSE_LIMIT: usize = 4 * 1024 * 1024;
pub const MAX_SUBADDRESSES: u32 = 1_000_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Heights {
  /// Number of blocks scanned (the next block to scan).
  pub wallet: u64,
  /// Number of blocks the node has.
  pub daemon: u64,
  pub synced: bool,
}

/// Key-image state of the node for an output: unspent, spent in a block, or spent by a pool transaction.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Spent {
  No,
  Chain,
  Pool,
}

pub struct Vault {
  pub cfg: Config,
  pub store: Store,
  pub keys: Option<Keys>,
  pub ceremony: Option<Ceremony>,
  /// The running ceremony makes the share of a signer without a machine (`paper` of `/v1/keygen/start`).
  pub ceremony_paper: bool,
  pub state: Option<State>,
  pub sessions: Sessions,
  rpc: Option<Rpc>,
  scanner: Option<(u32, Scanner)>,
}

#[derive(Deserialize)]
struct NodeInfo {
  height: u64,
  #[serde(default)]
  synchronized: bool,
  #[serde(default)]
  nettype: String,
}

#[derive(Deserialize)]
struct SpentResponse {
  status: String,
  #[serde(default)]
  spent_status: Vec<u8>,
}

pub fn to_u64(n: usize) -> Result<u64> {
  u64::try_from(n).map_err(|_| internal("number out of range"))
}

pub fn to_usize(n: u64) -> Result<usize> {
  usize::try_from(n).map_err(|_| internal("number out of range"))
}

impl Vault {
  pub fn open(cfg: Config) -> Result<Vault> {
    let store = Store::open(&cfg.data_dir)?;
    let keys = match store.load_keys()? {
      Some(file) => Some(crate::keys::from_file(&file, cfg.network)?),
      None => None,
    };
    let state = store.load_state()?;
    if keys.is_some() && state.is_none() {
      return Err(internal(
        "keys.json exists without state.json; refusing to guess the scan position",
      ));
    }
    if keys.is_none() && state.is_some() {
      return Err(internal(
        "state.json exists without keys.json; the data directory is damaged",
      ));
    }
    Ok(Vault {
      cfg,
      store,
      keys,
      ceremony: None,
      ceremony_paper: false,
      state,
      sessions: Sessions::default(),
      rpc: None,
      scanner: None,
    })
  }

  pub fn keys(&self) -> Result<&Keys> {
    self
      .keys
      .as_ref()
      .ok_or_else(|| not_ready("no-key", "this vault has no key yet; run the key ceremony"))
  }

  pub fn state(&self) -> Result<&State> {
    self
      .state
      .as_ref()
      .ok_or_else(|| not_ready("no-key", "this vault has no key yet; run the key ceremony"))
  }

  pub fn state_mut(&mut self) -> Result<&mut State> {
    self
      .state
      .as_mut()
      .ok_or_else(|| not_ready("no-key", "this vault has no key yet; run the key ceremony"))
  }

  pub fn save(&self) -> Result<()> {
    self.store.save_state(self.state()?)
  }

  /// The node connection, made on first use. A failed call drops it so that the next call reconnects.
  pub async fn rpc(&mut self) -> Result<Rpc> {
    if let Some(rpc) = &self.rpc {
      return Ok(rpc.clone());
    }
    let rpc = SimpleRequestTransport::with_custom_timeout(
      self.cfg.monerod_url.clone(),
      Duration::from_secs(self.cfg.rpc_timeout_secs),
    )
    .await
    .map_err(|e| Error::Node(format!("cannot connect to the Monero node: {e}")))?;
    let info = Self::info_of(&rpc).await?;
    let expected: &[&str] = match self.cfg.network {
      // A regtest node reports "fakechain" and uses mainnet addresses.
      monero_wallet::address::Network::Mainnet => &["mainnet", "fakechain"],
      monero_wallet::address::Network::Stagenet => &["stagenet"],
      monero_wallet::address::Network::Testnet => &["testnet"],
    };
    if !expected.contains(&info.nettype.as_str()) {
      return Err(internal(format!(
        "the node is on network \"{}\", which is not the configured one",
        info.nettype
      )));
    }
    self.rpc = Some(rpc.clone());
    Ok(rpc)
  }

  pub fn drop_rpc(&mut self) {
    self.rpc = None;
  }

  async fn info_of(rpc: &Rpc) -> Result<NodeInfo> {
    let text = rpc
      .json_rpc_call("get_info", None, RESPONSE_LIMIT)
      .await
      .map_err(node)?;
    serde_json::from_str::<NodeInfo>(&text).map_err(|_| Error::Node("get_info answered an unexpected shape".to_owned()))
  }

  /// Creates the scan state for a freshly generated key: scanning starts at the current tip.
  pub async fn initial_state(&mut self) -> Result<State> {
    let from = match self.cfg.scan_from {
      Some(n) => n,
      None => {
        let rpc = self.rpc().await?;
        Self::info_of(&rpc).await?.height
      }
    };
    Ok(State::new(from))
  }

  fn scanner(&mut self) -> Result<Scanner> {
    let wanted = self.state()?.subaddresses;
    if let Some((count, scanner)) = &self.scanner {
      if *count == wanted {
        return Ok(scanner.clone());
      }
    }
    let keys = self.keys()?;
    let mut scanner = Scanner::new(keys.view_pair.clone());
    for minor in 1..=wanted {
      if let Some(index) = SubaddressIndex::new(0, minor) {
        scanner.register_subaddress(index);
      }
    }
    self.scanner = Some((wanted, scanner.clone()));
    Ok(scanner)
  }

  /// Makes sure subaddresses 1..=`up_to` are scanned for. Returns the highest index covered.
  ///
  /// Blocks scanned before an index was registered are not scanned again by this call; the signer
  /// registers indices ahead of the bridge's route counter, and `rescan` exists for the rest.
  pub fn ensure_subaddresses(&mut self, up_to: u32) -> Result<u32> {
    if up_to > MAX_SUBADDRESSES {
      return Err(refused(
        "subaddress-range",
        format!("at most {MAX_SUBADDRESSES} subaddresses are supported"),
      ));
    }
    let state = self.state_mut()?;
    if state.subaddresses < up_to {
      state.subaddresses = up_to;
      self.save()?;
    }
    Ok(self.state()?.subaddresses)
  }

  /// Follows the chain: handles a reorganisation, scans new blocks until the tip or until `budget` is
  /// used up, records spends of known key images. Every completed batch is written to disk.
  pub async fn refresh(&mut self, budget: Duration) -> Result<Heights> {
    let res = self.refresh_inner(budget).await;
    if matches!(res, Err(Error::Node(_))) {
      self.drop_rpc();
    }
    res
  }

  async fn refresh_inner(&mut self, budget: Duration) -> Result<Heights> {
    let started = Instant::now();
    let rpc = self.rpc().await?;
    self.state()?;
    let info = Self::info_of(&rpc).await?;

    // --- reorganisation: find the newest block we scanned that the node still has -----------------
    let recent = self.state()?.recent.clone();
    let mut keep = recent.len();
    while keep > 0 {
      let Some((number, hash)) = recent.get(keep.saturating_sub(1)) else {
        break;
      };
      let still_there = if *number >= info.height {
        false
      } else {
        hex::encode(rpc.block_hash(to_usize(*number)?).await.map_err(node)?) == *hash
      };
      if still_there {
        break;
      }
      keep = keep.saturating_sub(1);
    }
    if keep < recent.len() {
      if keep == 0 {
        return Err(internal(
          "the chain was reorganised deeper than the block history this daemon keeps; operator action is needed",
        ));
      }
      let fork = recent
        .get(keep)
        .map(|(n, _)| *n)
        .ok_or_else(|| internal("reorg bookkeeping"))?;
      let state = self.state_mut()?;
      state.recent.truncate(keep);
      state.scan_next = fork;
      state.outputs.retain(|o| o.height < fork);
      mark_duplicates(&mut state.outputs);
      for o in &mut state.outputs {
        if o.spend.as_ref().is_some_and(|s| s.height >= fork) {
          o.spend = None;
        }
      }
      self.save()?;
      log(&format!("reorganisation: scanning again from block {fork}"));
    }

    // --- scan --------------------------------------------------------------------------------------
    let mut scanner = self.scanner()?;
    while self.state()?.scan_next < info.height && started.elapsed() < budget {
      let start = self.state()?.scan_next;
      let end = start
        .saturating_add(SCAN_BATCH.saturating_sub(1))
        .min(info.height.saturating_sub(1));
      let blocks = rpc
        .contiguous_scannable_blocks(to_usize(start)?..=to_usize(end)?)
        .await
        .map_err(node)?;
      let mut broke = false;
      for block in blocks {
        let number = to_u64(block.block.number())?;
        if number != self.state()?.scan_next {
          return Err(Error::Node("the node returned blocks out of order".to_owned()));
        }
        if let Some((last_number, last_hash)) = self.state()?.recent.last() {
          if last_number.checked_add(1) == Some(number) && hex::encode(block.block.header.previous) != *last_hash {
            // The chain changed between two calls; the next refresh finds the fork point.
            broke = true;
            break;
          }
        }
        self.scan_block(&mut scanner, block)?;
      }
      self.complete_key_images()?;
      self.save()?;
      if broke {
        break;
      }
    }

    self.resolve_spends(&rpc, info.height, started, budget).await?;

    let wallet = self.state()?.scan_next;
    Ok(Heights {
      wallet,
      daemon: info.height,
      synced: wallet == info.height && info.synchronized,
    })
  }

  fn scan_block(&mut self, scanner: &mut Scanner, block: ScannableBlock) -> Result<()> {
    let number = to_u64(block.block.number())?;
    let hash = hex::encode(block.block.hash());
    let miner_tx = block.block.miner_transaction().hash();

    // Spends: any input whose key image belongs to one of our outputs.
    let known: HashMap<String, usize> = self
      .state()?
      .outputs
      .iter()
      .enumerate()
      .filter_map(|(i, o)| o.key_image.clone().map(|k| (k, i)))
      .collect();
    let mut spends: Vec<(usize, SpendRec)> = Vec::new();
    for (tx_hash, tx) in block.block.transactions.iter().zip(&block.transactions) {
      collect_spends(&known, number, tx_hash, tx, &mut spends);
    }

    let found: Vec<WalletOutput> = scanner
      .scan(block)
      .map_err(|e| internal(format!("block {number} cannot be scanned: {e}")))?
      // Time-locked outputs are recorded too, with their unlock time: the signer must be able to refuse them.
      .ignore_additional_timelock();

    let state = self.state_mut()?;
    for (index, spend) in spends {
      if let Some(o) = state.outputs.get_mut(index) {
        o.spend = Some(spend);
      }
    }
    for output in found {
      let pubkey = hex::encode(output.key().compress().to_bytes());
      let txid = hex::encode(output.transaction());
      if state
        .outputs
        .iter()
        .any(|o| o.txid == txid && o.index_in_tx == output.index_in_transaction())
      {
        continue; // already recorded (a rescan)
      }
      let minor = match output.subaddress() {
        None => 0,
        Some(index) if index.account() == 0 => index.address(),
        Some(_) => continue, // only account 0 is ever registered
      };
      let unlock_time = match output.additional_timelock() {
        Timelock::None => 0,
        // A lock is never recorded as 0: 0 means "no lock" to every reader of this field.
        Timelock::Block(n) => to_u64(n)?.max(1),
        Timelock::Time(t) => t.max(1),
      };
      state.outputs.push(OutputRec {
        pubkey,
        txid,
        index_in_tx: output.index_in_transaction(),
        global_index: output.index_on_blockchain(),
        amount: output.commitment().amount,
        height: number,
        block_hash: hash.clone(),
        minor,
        unlock_time,
        coinbase: output.transaction() == miner_tx,
        duplicate: false,
        wallet_output: hex::encode(output.serialize()),
        key_image: None,
        ki_shares: Default::default(),
        spend: None,
      });
    }
    mark_duplicates(&mut state.outputs);
    state.recent.push((number, hash));
    if state.recent.len() > RECENT_BLOCKS {
      let excess = state.recent.len().saturating_sub(RECENT_BLOCKS);
      state.recent.drain(..excess);
    }
    state.scan_next = number.checked_add(1).ok_or_else(|| internal("block number overflow"))?;
    Ok(())
  }

  /// Computes the key image of every output that has enough verified shares.
  pub fn complete_key_images(&mut self) -> Result<usize> {
    let keys = self.keys.as_ref().ok_or_else(|| not_ready("no-key", "no key"))?;
    let state = self.state.as_mut().ok_or_else(|| not_ready("no-key", "no key"))?;
    let mut done = 0usize;
    for o in &mut state.outputs {
      if o.key_image.is_some() || o.duplicate {
        continue;
      }
      if let Some(image) = keyimage::combine(keys, o)? {
        o.key_image = Some(hex::encode(image));
        done = done.saturating_add(1);
      }
    }
    Ok(done)
  }

  /// Rescans a block range for outputs (for example after subaddresses were registered late).
  pub async fn rescan(&mut self, from: u64, to: u64) -> Result<usize> {
    let rpc = self.rpc().await?;
    let scanned = self.state()?.scan_next;
    if from > to || to >= scanned {
      return Err(refused(
        "rescan-range",
        "the range must lie inside the blocks already scanned",
      ));
    }
    if to.saturating_sub(from) >= 1000 {
      return Err(refused("rescan-range", "at most 1000 blocks per call"));
    }
    let before = self.state()?.outputs.len();
    let mut scanner = self.scanner()?;
    let blocks = rpc
      .contiguous_scannable_blocks(to_usize(from)?..=to_usize(to)?)
      .await
      .map_err(node)?;
    // `scan_block` moves the scan position; it is restored afterwards, as is the block history.
    let (next, recent) = (scanned, self.state()?.recent.clone());
    for block in blocks {
      let number = to_u64(block.block.number())?;
      let hash = hex::encode(block.block.hash());
      // Only blocks that are still the ones we scanned.
      if recent.iter().any(|(n, h)| *n == number && *h != hash) {
        return Err(refused("rescan-range", "the chain changed; refresh first"));
      }
      self.scan_block(&mut scanner, block)?;
    }
    let state = self.state_mut()?;
    state.scan_next = next;
    state.recent = recent;
    state.outputs.sort_by_key(|o| (o.height, o.global_index));
    self.complete_key_images()?;
    self.save()?;
    Ok(self.state()?.outputs.len().saturating_sub(before))
  }

  /// Node state of the key images of the given outputs (by output key). Outputs without a key image are absent.
  pub async fn spent_status(&mut self) -> Result<HashMap<String, Spent>> {
    let rpc = self.rpc().await?;
    let pairs: Vec<(String, String)> = self
      .state()?
      .outputs
      .iter()
      .filter_map(|o| o.key_image.clone().map(|k| (o.pubkey.clone(), k)))
      .collect();
    let mut out = HashMap::new();
    for chunk in pairs.chunks(500) {
      let images: Vec<&str> = chunk.iter().map(|(_, k)| k.as_str()).collect();
      let body = serde_json::json!({ "key_images": images }).to_string();
      let text = rpc
        .rpc_call("is_key_image_spent", Some(body), RESPONSE_LIMIT)
        .await
        .map_err(node)?;
      let res: SpentResponse = serde_json::from_str(&text)
        .map_err(|_| Error::Node("is_key_image_spent answered an unexpected shape".to_owned()))?;
      if res.status != "OK" || res.spent_status.len() != chunk.len() {
        return Err(Error::Node("is_key_image_spent failed".to_owned()));
      }
      for ((pubkey, _), status) in chunk.iter().zip(res.spent_status) {
        let spent = match status {
          0 => Spent::No,
          1 => Spent::Chain,
          2 => Spent::Pool,
          _ => return Err(Error::Node("is_key_image_spent answered an unknown status".to_owned())),
        };
        out.insert(pubkey.clone(), spent);
      }
    }
    Ok(out)
  }

  /// Finds the spending transaction of outputs the node reports as spent in a block while no spend is
  /// recorded. That happens when a key image became known after the spending block was scanned.
  async fn resolve_spends(&mut self, rpc: &Rpc, node_height: u64, started: Instant, budget: Duration) -> Result<()> {
    let unresolved: Vec<(String, u64)> = self
      .state()?
      .outputs
      .iter()
      .filter(|o| o.key_image.is_some() && o.spend.is_none() && !o.duplicate)
      .map(|o| (o.pubkey.clone(), o.height))
      .collect();
    if unresolved.is_empty() {
      return Ok(());
    }
    let status = self.spent_status().await?;
    let pending: Vec<&(String, u64)> = unresolved
      .iter()
      .filter(|(pubkey, _)| status.get(pubkey) == Some(&Spent::Chain))
      .collect();
    let Some(from) = pending.iter().map(|(_, h)| *h).min() else {
      return Ok(());
    };
    let mut next = from;
    let end = self.state()?.scan_next.min(node_height);
    while next < end && started.elapsed() < budget {
      let last = next
        .saturating_add(SCAN_BATCH.saturating_sub(1))
        .min(end.saturating_sub(1));
      let blocks = rpc
        .contiguous_scannable_blocks(to_usize(next)?..=to_usize(last)?)
        .await
        .map_err(node)?;
      let known: HashMap<String, usize> = self
        .state()?
        .outputs
        .iter()
        .enumerate()
        .filter_map(|(i, o)| o.key_image.clone().map(|k| (k, i)))
        .collect();
      let mut spends: Vec<(usize, SpendRec)> = Vec::new();
      for block in &blocks {
        let number = to_u64(block.block.number())?;
        for (tx_hash, tx) in block.block.transactions.iter().zip(&block.transactions) {
          collect_spends(&known, number, tx_hash, tx, &mut spends);
        }
      }
      let state = self.state_mut()?;
      for (index, spend) in spends {
        if let Some(o) = state.outputs.get_mut(index) {
          o.spend = Some(spend);
        }
      }
      next = last.saturating_add(1);
    }
    self.save()
  }

  /// True while the books are incomplete: an output has no key image yet, or a spend the node knows of
  /// has not been matched to its transaction.
  pub fn import_needed(&self, status: &HashMap<String, Spent>) -> Result<bool> {
    Ok(self.state()?.outputs.iter().any(|o| {
      !o.duplicate && (o.key_image.is_none() || (o.spend.is_none() && status.get(&o.pubkey) == Some(&Spent::Chain)))
    }))
  }

  /// Output keys reserved by proposals this signer gave a signature share for, with the proposal id.
  pub fn reserved(&self) -> Result<HashMap<String, String>> {
    let mut out = HashMap::new();
    for record in &self.state()?.signed {
      for input in &record.inputs {
        out.insert(input.clone(), record.proposal_id.clone());
      }
    }
    Ok(out)
  }
}

/// Burning bug: of several outputs with the same one-time key only one can ever be spent (they share a
/// key image). The first one on the chain keeps its place; every later one is marked `duplicate` and is
/// never spent, never counted and never given a key image. The flags are recomputed from the chain
/// order, so a rescan that finds an earlier output and a reorganisation that removes one stay correct.
pub fn mark_duplicates(outputs: &mut [OutputRec]) {
  let mut order: Vec<usize> = (0..outputs.len()).collect();
  order.sort_by_key(|i| outputs.get(*i).map(|o| (o.height, o.global_index)));
  let mut seen = HashSet::new();
  for i in order {
    if let Some(o) = outputs.get_mut(i) {
      o.duplicate = !seen.insert(o.pubkey.clone());
    }
  }
}

/// True when the output can be spent now, by this daemon's own view of the chain.
pub fn is_unlocked(o: &OutputRec, node_height: u64) -> bool {
  let window = if o.coinbase {
    COINBASE_LOCK_WINDOW
  } else {
    DEFAULT_LOCK_WINDOW
  };
  let Ok(window) = u64::try_from(window) else {
    return false;
  };
  o.unlock_time == 0 && o.height.checked_add(window).is_some_and(|h| h <= node_height)
}

fn collect_spends(
  known: &HashMap<String, usize>,
  number: u64,
  tx_hash: &[u8; 32],
  tx: &Transaction<Pruned>,
  spends: &mut Vec<(usize, SpendRec)>,
) {
  let fee = match tx {
    Transaction::V2 {
      proofs: Some(proofs), ..
    } => proofs.base.fee,
    _ => 0,
  };
  let mut seen = HashSet::new();
  for input in &tx.prefix().inputs {
    if let Input::ToKey { key_image, .. } = input {
      let image = hex::encode(key_image.to_bytes());
      if let Some(index) = known.get(&image) {
        if seen.insert(*index) {
          spends.push((
            *index,
            SpendRec {
              txid: hex::encode(tx_hash),
              height: number,
              fee,
            },
          ));
        }
      }
    }
  }
}

pub fn log(message: &str) {
  // One JSON object per line on stderr. Callers pass public values only.
  eprintln!("{}", serde_json::json!({ "level": "info", "msg": message }));
}

#[cfg(test)]
#[allow(clippy::panic, clippy::unwrap_used, clippy::indexing_slicing)]
mod tests {
  use super::*;

  fn rec(pubkey: &str, txid: &str, height: u64, global_index: u64) -> OutputRec {
    OutputRec {
      pubkey: pubkey.to_owned(),
      txid: txid.to_owned(),
      index_in_tx: 0,
      global_index,
      amount: 5,
      height,
      block_hash: String::new(),
      minor: 1,
      unlock_time: 0,
      coinbase: false,
      duplicate: false,
      wallet_output: String::new(),
      key_image: None,
      ki_shares: Default::default(),
      spend: None,
    }
  }

  #[test]
  fn only_the_first_output_with_a_one_time_key_counts() {
    let mut outputs = vec![
      rec("k1", "a", 10, 100),
      rec("k2", "b", 11, 101),
      rec("k1", "c", 12, 102),
      rec("k1", "d", 12, 103),
    ];
    mark_duplicates(&mut outputs);
    assert_eq!(
      outputs.iter().map(|o| o.duplicate).collect::<Vec<_>>(),
      vec![false, false, true, true]
    );
  }

  #[test]
  fn the_first_on_the_chain_wins_whatever_the_order_of_discovery() {
    // A rescan found the earlier output after the later one was already recorded.
    let mut outputs = vec![rec("k1", "late", 20, 200), rec("k1", "early", 10, 100)];
    mark_duplicates(&mut outputs);
    assert_eq!(
      outputs
        .iter()
        .map(|o| (o.txid.as_str(), o.duplicate))
        .collect::<Vec<_>>(),
      vec![("late", true), ("early", false)]
    );
    // A reorganisation removed the earlier one: the remaining output is the only one again.
    outputs.retain(|o| o.txid != "early");
    mark_duplicates(&mut outputs);
    assert!(!outputs[0].duplicate);
  }

  #[test]
  fn an_output_is_spendable_after_its_lock_window_and_never_with_an_unlock_time() {
    let mut o = rec("k", "t", 100, 1);
    assert!(!is_unlocked(&o, 109));
    assert!(is_unlocked(&o, 110));
    o.coinbase = true;
    assert!(!is_unlocked(&o, 159));
    assert!(is_unlocked(&o, 160));
    o.coinbase = false;
    o.unlock_time = 50; // long past: still never spent by this daemon
    assert!(!is_unlocked(&o, 1_000_000));
    o.unlock_time = 0;
    o.height = u64::MAX;
    assert!(!is_unlocked(&o, u64::MAX));
  }
}
