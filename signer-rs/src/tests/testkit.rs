// SPDX-License-Identifier: GPL-3.0-or-later
//! Test doubles for unit tests (port of `signer/test/unit/helpers.ts`): a scripted vault, an in-memory
//! bridge, scripted peers and a wired context.
//!
//! Where a TypeScript test replaced a method of a double (`vault.describeTransfer = async () => { throw ... }`):
//! - a method that must fail: `vault.fail("describe_transfer", Error::other("..."))` / `evm.fail(...)`
//!   (the name is the Rust method name; `unfail` lifts it);
//! - anything else: wrap the double in your own type that implements the trait and pass it through
//!   `BedOptions::wrap_vault` / `wrap_evm`.
//!
//! Fields of the doubles live behind a mutex: `vault.s().outputs.push(...)`, `evm.s().chain.paused = true`.
//! Do not keep the guard of `s()` across a call into the code under test.
#![allow(dead_code)]

use crate::config::{load_config, online_peers, Config, Env, PeerConfig};
use crate::context::{Ctx, Phase};
use crate::error::{Error, Result};
use crate::evm::eip712::{digest_of, recover_signer, request_hash, sign_message, WithdrawalRequest};
use crate::evm::{
  AbiValue, AdminAction, BridgeDomain, BridgeMessage, BridgeStatic, ChainState, ChainWithdrawal, DepositChainState,
  Evm, Limits, MintQueuedEvent, Proposed, RouteRegistered, WithdrawalRequestedEvent, WithdrawalStatus,
};
use crate::log::{Level, Logger, Sink};
use crate::peer::Peers;
use crate::rt::{Clock, FifoLock};
use crate::store::Store;
use crate::u256::U256;
use crate::vault::backend::{
  Balance, BySigner, Destination, Heights, KeyState, Opened, OutgoingTransfer, OutputList, PoolEntry, ProposedTransfer,
  SignedTransfer, TransferDescription, TxInfo, TxKeyCheck, VaultBackend, VaultKeys, VaultOutput,
};
use crate::xmr::{encode_address, view_pub_from_priv, AddressParts, AddressType, BytesLike, Network};
use curve25519_dalek::constants::ED25519_BASEPOINT_POINT;
use curve25519_dalek::scalar::Scalar;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

/// PUBLIC TEST KEYS: the well-known Anvil / Hardhat development keys. Never use them outside tests.
pub const TEST_KEYS: [&str; 4] = [
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
];
pub const TEST_PASSWORD: &str = "unit-test-wallet-password";
pub const XMR: u64 = 1_000_000_000_000;
pub const BRIDGE: &str = "0x13c03FfD55853d8B68EF5dB130FA457F35950a4b";
pub const ZERO32: &str = "0x0000000000000000000000000000000000000000000000000000000000000000";

pub fn test_addresses() -> Vec<String> {
  TEST_KEYS
    .iter()
    .map(|k| crate::eth::address_of_key(k).unwrap())
    .collect()
}
pub fn test_address(i: usize) -> String {
  test_addresses()[i].clone()
}

/// `n` XMR as a bridge amount.
pub fn xmr(n: u64) -> U256 {
  U256::from_u64(n * XMR)
}

/// A valid ed25519 public key: the (n+1)-th multiple of the base point.
pub fn point(n: u64) -> String {
  hex::encode((ED25519_BASEPOINT_POINT * Scalar::from(n + 1)).compress().to_bytes())
}

/// A well-formed Monero address; every `n` (and type) gives different keys.
pub fn xmr_address_of(n: u64, network: Network, kind: AddressType) -> String {
  let (spend, view) = (point(2 * n), point(2 * n + 1));
  encode_address(&AddressParts {
    network,
    kind,
    spend_pub: BytesLike::Hex(&spend),
    view_pub: BytesLike::Hex(&view),
    payment_id: None,
  })
  .unwrap()
}
pub fn xmr_address(n: u64) -> String {
  xmr_address_of(n, Network::Mainnet, AddressType::Standard)
}
pub fn integrated_address(n: u64) -> String {
  let (spend, view) = (point(2 * n), point(2 * n + 1));
  encode_address(&AddressParts {
    network: Network::Mainnet,
    kind: AddressType::Integrated,
    spend_pub: BytesLike::Hex(&spend),
    view_pub: BytesLike::Hex(&view),
    payment_id: Some(BytesLike::Hex("0102030405060708")),
  })
  .unwrap()
}

/// A consistent test vault: the view public key in the address belongs to the private view key.
pub fn vault_keys() -> VaultKeys {
  let view_priv = format!("{}07", "0".repeat(62));
  let spend = point(1000);
  let view_pub = view_pub_from_priv(view_priv.as_str()).unwrap();
  let address = encode_address(&AddressParts {
    network: Network::Mainnet,
    kind: AddressType::Standard,
    spend_pub: BytesLike::Hex(&spend),
    view_pub: BytesLike::Bytes(&view_pub),
    payment_id: None,
  })
  .unwrap();
  VaultKeys {
    address,
    spend_pub: spend,
    view_priv,
  }
}

pub fn hex32(n: u64) -> String {
  format!("{n:064x}")
}

/// The environment of signer `i` (0..2). `extra` overrides or adds; `None` removes a variable.
pub fn test_env(i: usize, extra: &[(&str, Option<&str>)]) -> Env {
  let addresses = test_addresses();
  let peers: Vec<String> = (0..3)
    .filter(|j| *j != i)
    .map(|j| format!("{}@http://signer{}.test:7100", addresses[j], j + 1))
    .collect();
  let mut env: Env = [
    ("SIGNER_EVM_KEY", TEST_KEYS[i].to_string()),
    ("WALLET_PASSWORD", TEST_PASSWORD.to_string()),
    ("PEERS", peers.join(",")),
    ("THRESHOLD", "2".to_string()),
    ("MONERO_NETWORK", "mainnet".to_string()),
    ("MONERO_WALLET_RPC_URL", "http://wallet.test:18082".to_string()),
    ("MONERO_DAEMON_RPC_URL", "http://monerod.test:18081".to_string()),
    ("EVM_RPC_URL", "http://evm.test:8545".to_string()),
    ("EVM_CHAIN_ID", "31337".to_string()),
    ("BRIDGE_ADDRESS", BRIDGE.to_string()),
    ("EVM_CONFIRMATIONS", "3".to_string()),
    ("DEPOSIT_CONFIRMATIONS", "10".to_string()),
    // The unit tests run on the devnet chain id, where a payout may count after one confirmation.
    ("PAYOUT_CONFIRMATIONS", "1".to_string()),
    ("DATA_DIR", "./data-test".to_string()),
    ("SLOT_SECONDS", "60".to_string()),
    ("AUDIT_GRACE_SECONDS", "30".to_string()),
  ]
  .into_iter()
  .map(|(k, v)| (k.to_string(), v))
  .collect();
  for (k, v) in extra {
    match v {
      Some(v) => env.insert((*k).to_string(), (*v).to_string()),
      None => env.remove(*k),
    };
  }
  env
}

/// Output `n` of the test vault; `over` changes fields (`output(1, |o| o.minor = 2)`).
pub fn output(n: u64, over: impl FnOnce(&mut VaultOutput)) -> VaultOutput {
  let mut o = VaultOutput {
    pubkey: hex32(0x1000 + n),
    amount: 2 * XMR,
    txid: hex32(0x2000 + n),
    major: 0,
    minor: 1,
    block_height: 90,
    global_index: 700 + n as i64,
    key_image: hex32(0x3000 + n),
    spent: false,
    unlocked: true,
    frozen: false,
    unlock_time: Some(0),
    transfer_type: Some("in".to_string()),
    double_spend_seen: Some(false),
  };
  over(&mut o);
  o
}

/// Which backend shape the mocked vault has by default: `SIGNER_TEST_BACKEND=oxide` runs the suite in the
/// oxide shape (commitments, then signature shares), otherwise the wallet-RPC shape. Tests of the
/// wallet-RPC peer messages themselves return early when this is true (`it.skipIf(ROUNDS)`).
pub fn rounds() -> bool {
  std::env::var("SIGNER_TEST_BACKEND").as_deref() == Ok("oxide")
}

/// The request of `coSign`.
pub struct CoSignRequest {
  pub slot: i64,
  pub set_id: String,
  pub tx_set: String,
  pub withdrawal_ids: Vec<String>,
  pub self_payments: Vec<String>,
}

/// Makes the signer under test co-sign a proposal the way the configured backend shape does it: one
/// `payout/sign` request, or `payout/prepare` followed by `payout/sign` with the commitments.
/// `call(method, body, from)` invokes the peer handler of the signer under test.
pub fn co_sign(
  call: &dyn Fn(&str, &Value, &str) -> Result<Value>,
  p: &CoSignRequest,
  leader: &str,
  me: &str,
) -> Result<Value> {
  let body = json!({ "slot": p.slot, "setId": p.set_id, "txSet": p.tx_set, "withdrawalIds": p.withdrawal_ids, "selfPayments": p.self_payments });
  if !rounds() {
    return call("payout/sign", &body, leader);
  }
  let prepared = call("payout/prepare", &body, leader)?;
  let mut commitments = serde_json::Map::new();
  commitments.insert(leader.to_lowercase(), json!("aa"));
  commitments.insert(me.to_lowercase(), prepared["commitment"].clone());
  call(
    "payout/sign",
    &json!({ "slot": p.slot, "setId": p.set_id, "commitments": commitments }),
    leader,
  )
}

// ------------------------------------------------------------------------------------------------
// MockVault
// ------------------------------------------------------------------------------------------------

type SignFn = Arc<dyn Fn(&str) -> SignedTransfer + Send + Sync>;
type SubmitFn = Arc<dyn Fn() -> Result<Vec<String>> + Send + Sync>;
type HookFn = Arc<dyn Fn() + Send + Sync>;

pub struct MockVaultState {
  pub heights: Heights,
  pub outputs: Vec<VaultOutput>,
  pub pool: Vec<PoolEntry>,
  pub balance: Balance,
  pub txs: HashMap<String, TxInfo>,
  pub descriptions: HashMap<String, Vec<TransferDescription>>,
  /// By address: what `check_tx_key` reports as received.
  pub tx_key_payments: HashMap<String, u64>,
  pub outgoing: Vec<OutgoingTransfer>,
  pub covered: i64,
  pub calls: Vec<String>,
  pub commit_round: bool,
  /// `None`: the default of the shape (`{txSet, share: "ee"}` or `{txSet + "aa", txids: [hex32(0x7777)]}`).
  pub sign_result: Option<SignFn>,
  /// Rounds mode: what `sign_commit` answers, or the error it returns.
  pub commit_result: Result<String>,
  pub submit_result: Option<SubmitFn>,
  pub on_sign: Option<HookFn>,
  pub propose_result: Result<ProposedTransfer>,
  pub key_state_result: KeyState,
  /// Method name -> error it returns instead of its answer.
  pub failing: HashMap<String, Error>,
}

/// A vault that answers from fields a test sets, and records what was asked of it.
pub struct MockVault {
  state: Mutex<MockVaultState>,
  lock: FifoLock,
}

impl MockVault {
  pub fn new() -> MockVault {
    MockVault {
      state: Mutex::new(MockVaultState {
        heights: Heights {
          wallet: 100,
          daemon: 100,
          synced: true,
        },
        outputs: Vec::new(),
        pool: Vec::new(),
        balance: Balance {
          balance: 0,
          unlocked: 0,
          import_needed: false,
        },
        txs: HashMap::new(),
        descriptions: HashMap::new(),
        tx_key_payments: HashMap::new(),
        outgoing: Vec::new(),
        covered: 0,
        calls: Vec::new(),
        commit_round: rounds(),
        sign_result: None,
        commit_result: Ok("c0".to_string()),
        submit_result: None,
        on_sign: None,
        propose_result: Err(Error::other("not scripted")),
        key_state_result: KeyState {
          started: true,
          ready: true,
          threshold: 2,
          total: 3,
        },
        failing: HashMap::new(),
      }),
      lock: FifoLock::new(),
    }
  }
  pub fn s(&self) -> MutexGuard<'_, MockVaultState> {
    self.state.lock().unwrap()
  }
  pub fn calls(&self) -> Vec<String> {
    self.s().calls.clone()
  }
  pub fn clear_calls(&self) {
    self.s().calls.clear();
  }
  pub fn fail(&self, method: &str, e: Error) {
    self.s().failing.insert(method.to_string(), e);
  }
  pub fn unfail(&self, method: &str) {
    self.s().failing.remove(method);
  }
  fn check(&self, method: &str) -> Result<()> {
    match self.s().failing.get(method) {
      Some(e) => Err(e.clone()),
      None => Ok(()),
    }
  }
  /// Registers the output's transaction on the mock node, in the block the output names.
  pub fn confirm(&self, o: &VaultOutput) {
    let mut s = self.s();
    let confirmations = s.heights.daemon - o.block_height;
    s.txs.insert(
      o.txid.clone(),
      TxInfo {
        txid: o.txid.clone(),
        in_pool: false,
        block_height: Some(o.block_height),
        block_hash: Some(hex32(0xb10c_0000 + o.block_height as u64)),
        confirmations,
        key_images: Vec::new(),
        extra: String::new(),
        fee: 1,
        unlock_time: 0,
        double_spend_seen: false,
      },
    );
  }
}

impl VaultBackend for MockVault {
  fn commit_round(&self) -> bool {
    self.s().commit_round
  }
  fn lock(&self) -> &FifoLock {
    &self.lock
  }
  fn open(&self, _create: bool) -> Result<Opened> {
    self.check("open")?;
    Ok(Opened::Opened)
  }
  fn key_state(&self) -> Result<KeyState> {
    self.check("key_state")?;
    Ok(self.s().key_state_result)
  }
  fn ceremony_step(&self, stage: i64, peer_messages: &[String]) -> Result<String> {
    self.check("ceremony_step")?;
    self.s().calls.push(format!("ceremony:{stage}:{}", peer_messages.len()));
    Ok(format!("stage-{stage}"))
  }
  fn get_keys(&self) -> Result<VaultKeys> {
    self.check("get_keys")?;
    Ok(vault_keys())
  }
  fn persist(&self) -> Result<()> {
    self.check("persist")?;
    self.s().calls.push("persist".to_string());
    Ok(())
  }
  fn get_address(&self) -> Result<String> {
    self.check("get_address")?;
    Ok(vault_keys().address)
  }
  fn get_height(&self) -> Result<Heights> {
    self.check("get_height")?;
    Ok(self.s().heights)
  }
  fn list_incoming_outputs(&self, _detail_from: Option<i64>) -> Result<OutputList> {
    self.check("list_incoming_outputs")?;
    let s = self.s();
    Ok(OutputList {
      heights: s.heights,
      outputs: s.outputs.clone(),
    })
  }
  fn get_balance(&self) -> Result<Balance> {
    self.check("get_balance")?;
    Ok(self.s().balance)
  }
  fn export_sync_data(&self) -> Result<String> {
    self.check("export_sync_data")?;
    self.s().calls.push("export".to_string());
    Ok("ab".to_string())
  }
  fn import_sync_data(&self, blobs: &BySigner) -> Result<i64> {
    self.check("import_sync_data")?;
    let mut s = self.s();
    s.calls.push(format!("import:{}", blobs.len()));
    Ok(s.outputs.len() as i64)
  }
  fn propose_transfer(&self, destinations: &[Destination], fee_payers: &[i64]) -> Result<ProposedTransfer> {
    self.check("propose_transfer")?;
    let mut s = self.s();
    let payers: Vec<String> = fee_payers.iter().map(|p| p.to_string()).collect();
    s.calls
      .push(format!("propose:{}:{}", destinations.len(), payers.join(",")));
    s.propose_result.clone()
  }
  fn describe_transfer(&self, tx_set: &str) -> Result<Vec<TransferDescription>> {
    self.check("describe_transfer")?;
    self
      .s()
      .descriptions
      .get(tx_set)
      .cloned()
      .ok_or_else(|| Error::other("unknown transaction set"))
  }
  fn sign_commit(&self, tx_set: &str) -> Result<String> {
    self.check("sign_commit")?;
    let mut s = self.s();
    s.calls.push(format!("commit:{tx_set}"));
    let answer = s.commit_result.clone()?;
    Ok(if s.commit_round { answer } else { String::new() })
  }
  fn sign_abort(&self, commitment: &str) -> Result<()> {
    self.check("sign_abort")?;
    self.s().calls.push(format!("abort:{commitment}"));
    Ok(())
  }
  fn release_transfer(&self, tx_set: &str) -> Result<bool> {
    self.check("release_transfer")?;
    let mut s = self.s();
    s.calls.push(format!("release:{tx_set}"));
    Ok(s.commit_round)
  }
  fn sign_transfer(&self, tx_set: &str, commitments: &BySigner) -> Result<SignedTransfer> {
    self.check("sign_transfer")?;
    let (hook, custom, commit_round) = {
      let mut s = self.s();
      let entry = if s.commit_round {
        format!("sign:{}", commitments.len())
      } else {
        "sign".to_string()
      };
      s.calls.push(entry);
      (s.on_sign.clone(), s.sign_result.clone(), s.commit_round)
    };
    if let Some(hook) = hook {
      hook();
    }
    // A failure scripted from inside `on_sign` applies to this very call (a TypeScript `onSign` could throw).
    self.check("sign_transfer")?;
    let signed = match custom {
      Some(f) => f(tx_set),
      None if commit_round => SignedTransfer {
        tx_set: tx_set.to_string(),
        share: Some("ee".to_string()),
        txids: Vec::new(),
      },
      None => SignedTransfer {
        tx_set: format!("{tx_set}aa"),
        share: None,
        txids: vec![hex32(0x7777)],
      },
    };
    let mut s = self.s();
    if let Some(d) = s.descriptions.get(tx_set).cloned() {
      s.descriptions.insert(signed.tx_set.clone(), d);
    }
    Ok(signed)
  }
  fn submit_transfer(&self, _tx_set: &str, commitments: &BySigner, shares: &BySigner) -> Result<Vec<String>> {
    self.check("submit_transfer")?;
    let custom = {
      let mut s = self.s();
      let entry = if s.commit_round && !commitments.is_empty() {
        format!("submit:{}:{}", commitments.len(), shares.len())
      } else {
        "submit".to_string()
      };
      s.calls.push(entry);
      s.submit_result.clone()
    };
    match custom {
      Some(f) => f(),
      None => Ok(vec![hex32(0x7777)]),
    }
  }
  fn ensure_subaddresses(&self, up_to: i64) -> Result<i64> {
    self.check("ensure_subaddresses")?;
    let mut s = self.s();
    s.covered = s.covered.max(up_to);
    Ok(s.covered)
  }
  fn rescan_tx(&self, txid: &str) -> Result<()> {
    self.check("rescan_tx")?;
    self.s().calls.push(format!("rescan:{txid}"));
    Ok(())
  }
  fn list_pool_incoming(&self) -> Result<Vec<PoolEntry>> {
    self.check("list_pool_incoming")?;
    Ok(self.s().pool.clone())
  }
  fn list_outgoing(&self, above_height: i64) -> Result<Vec<OutgoingTransfer>> {
    self.check("list_outgoing")?;
    let mut s = self.s();
    s.calls.push(format!("outgoing:{above_height}"));
    Ok(
      s.outgoing
        .iter()
        .filter(|t| t.height.is_none_or(|h| h > above_height))
        .cloned()
        .collect(),
    )
  }
  fn get_txs(&self, txids: &[String]) -> Result<Vec<TxInfo>> {
    self.check("get_txs")?;
    let s = self.s();
    Ok(txids.iter().filter_map(|t| s.txs.get(t).cloned()).collect())
  }
  fn block_hash(&self, height: i64) -> Result<String> {
    self.check("block_hash")?;
    Ok(hex32(0xb10c_0000 + height as u64))
  }
  fn key_images_spent(&self, key_images: &[String]) -> Result<Vec<i64>> {
    self.check("key_images_spent")?;
    Ok(key_images.iter().map(|_| 0).collect())
  }
  fn get_tx_key(&self, _txid: &str, _tx_set: Option<&str>) -> Result<String> {
    self.check("get_tx_key")?;
    Ok("cd".repeat(32))
  }
  fn check_tx_key(&self, _txid: &str, _tx_key: &str, address: &str) -> Result<TxKeyCheck> {
    self.check("check_tx_key")?;
    Ok(TxKeyCheck {
      received: self.s().tx_key_payments.get(address).copied().unwrap_or(0),
      in_pool: false,
      confirmations: 1,
    })
  }
}

// ------------------------------------------------------------------------------------------------
// FakeEvm
// ------------------------------------------------------------------------------------------------

/// One recorded write: the bridge function and its arguments as JSON (`uint256` values as decimal
/// strings, small numbers as numbers, `bytes32`/addresses/signatures as strings, lists as arrays).
#[derive(Debug, Clone, PartialEq)]
pub struct Sent {
  pub function: String,
  pub args: Vec<Value>,
}

pub struct FakeEvmState {
  pub chain: ChainState,
  pub routes: HashMap<i64, String>,
  /// By `0x` output key.
  pub deposits: HashMap<String, DepositChainState>,
  pub attempts: HashMap<String, i64>,
  pub queued_epochs: HashMap<String, u64>,
  pub admin_actions: HashMap<U256, AdminAction>,
  pub static_info: BridgeStatic,
  pub withdrawals: HashMap<U256, ChainWithdrawal>,
  pub requests: Vec<WithdrawalRequestedEvent>,
  pub queued: Vec<MintQueuedEvent>,
  pub sent: Vec<Sent>,
  pub signed_messages: Vec<BridgeMessage>,
  pub failing: HashMap<String, Error>,
}

/// The bridge in memory. Signatures are real (EIP-712 with the test key); writes are recorded.
pub struct FakeEvm {
  key: String,
  clock: Clock,
  address: String,
  pub domain: BridgeDomain,
  state: Mutex<FakeEvmState>,
}

fn abi_to_json(v: &AbiValue) -> Value {
  match v {
    AbiValue::Uint(u) => json!(u.to_string()),
    AbiValue::Address(s) | AbiValue::Bytes32(s) | AbiValue::String(s) => json!(s),
    AbiValue::Bool(b) => json!(b),
    AbiValue::Bytes(b) => json!(format!("0x{}", hex::encode(b))),
    AbiValue::Array(list) | AbiValue::Tuple(list) => Value::Array(list.iter().map(abi_to_json).collect()),
  }
}

impl FakeEvm {
  pub fn new(key: &str, clock: Clock) -> FakeEvm {
    let addresses = test_addresses();
    let keys = vault_keys();
    let now = clock();
    let chain = ChainState {
      block: 1000,
      block_time: 1_700_000_000,
      epoch: 1,
      signers: addresses[..3].to_vec(),
      threshold: 2,
      paused: false,
      next_route_index: 2,
      admin_nonce: U256::ZERO,
      limits: Limits {
        supply_cap: xmr(10_000),
        mint_window_cap: xmr(500),
        mint_window: 3600,
        instant_mint_max: xmr(100),
        large_mint_delay: 600,
        min_deposit: U256::from_u64(XMR / 1000),
        min_withdrawal: U256::from_u64(XMR / 100),
      },
      total_supply: U256::ZERO,
      pending_withdrawals: U256::ZERO,
      queued: U256::ZERO,
      pause_count: 0,
      last_unpaused_at: 0,
      next_admin_action_id: U256::ONE,
      pending_recovery_id: U256::ZERO,
      fetched_at: now,
    };
    FakeEvm {
      key: key.to_string(),
      clock,
      address: crate::eth::address_of_key(key).unwrap(),
      domain: BridgeDomain {
        chain_id: 31337,
        verifying_contract: BRIDGE.to_string(),
      },
      state: Mutex::new(FakeEvmState {
        chain,
        routes: HashMap::from([(1, addresses[3].clone())]),
        deposits: HashMap::new(),
        attempts: HashMap::new(),
        queued_epochs: HashMap::new(),
        admin_actions: HashMap::new(),
        static_info: BridgeStatic {
          admin_delay: 600,
          recovery_delay: 1200,
          monero_network: 0,
          vault_spend_pub: format!("0x{}", keys.spend_pub),
          vault_view_priv: format!("0x{}", keys.view_priv),
          oxmr: BRIDGE.to_string(),
        },
        withdrawals: HashMap::new(),
        requests: Vec::new(),
        queued: Vec::new(),
        sent: Vec::new(),
        signed_messages: Vec::new(),
        failing: HashMap::new(),
      }),
    }
  }
  pub fn s(&self) -> MutexGuard<'_, FakeEvmState> {
    self.state.lock().unwrap()
  }
  pub fn sent(&self) -> Vec<Sent> {
    self.s().sent.clone()
  }
  /// The names of the bridge functions called so far, in order.
  pub fn sent_functions(&self) -> Vec<String> {
    self.s().sent.iter().map(|x| x.function.clone()).collect()
  }
  pub fn fail(&self, method: &str, e: Error) {
    self.s().failing.insert(method.to_string(), e);
  }
  pub fn unfail(&self, method: &str) {
    self.s().failing.remove(method);
  }
  fn check(&self, method: &str) -> Result<()> {
    match self.s().failing.get(method) {
      Some(e) => Err(e.clone()),
      None => Ok(()),
    }
  }
  fn record(&self, function: &str, args: Vec<Value>) -> String {
    let mut s = self.s();
    s.sent.push(Sent {
      function: function.to_string(),
      args,
    });
    format!("0x{}", hex32(s.sent.len() as u64))
  }
  fn empty_action(id: &U256) -> AdminAction {
    AdminAction {
      id: *id,
      kind: "none".to_string(),
      executable_at: 0,
      epoch: 0,
      pause_count: 0,
      threshold: 0,
      signers: Vec::new(),
      spend_pub: ZERO32.to_string(),
      view_priv: ZERO32.to_string(),
    }
  }
  fn next_action_id(&self) -> U256 {
    let mut s = self.s();
    let id = s.chain.next_admin_action_id;
    s.chain.next_admin_action_id = id.checked_add(&U256::ONE).unwrap();
    id
  }

  /// Adds a Pending withdrawal and its event (block 900).
  pub fn request(&self, id: u64, amount: U256, xmr_address: &str) {
    self.request_at(id, amount, xmr_address, 900);
  }
  pub fn request_at(&self, id: u64, amount: U256, xmr_address: &str, block_number: u64) {
    let requester = test_address(3);
    let requested_at = 1_700_000_000 + id;
    let hash = request_hash(&WithdrawalRequest {
      requester: requester.clone(),
      amount,
      xmr_address: xmr_address.to_string(),
      requested_at,
    });
    let mut s = self.s();
    s.withdrawals.insert(
      U256::from_u64(id),
      ChainWithdrawal {
        requester: requester.clone(),
        amount,
        requested_at,
        request_hash: hash,
        status: WithdrawalStatus::Pending,
        xmr_txid: ZERO32.to_string(),
        xmr_address: xmr_address.to_string(),
      },
    );
    s.requests.push(WithdrawalRequestedEvent {
      id: U256::from_u64(id),
      requester,
      amount,
      xmr_address: xmr_address.to_string(),
      block_number,
    });
  }
}

impl Evm for FakeEvm {
  fn address(&self) -> String {
    self.address.clone()
  }
  fn bridge(&self) -> String {
    BRIDGE.to_string()
  }
  fn chain_id(&self) -> u64 {
    31337
  }
  fn init(&self) -> Result<BridgeStatic> {
    self.check("init")?;
    Ok(self.s().static_info.clone())
  }
  fn state(&self) -> Result<ChainState> {
    self.check("state")?;
    let mut chain = self.s().chain.clone();
    chain.fetched_at = (self.clock)();
    Ok(chain)
  }
  fn route_recipient(&self, index: i64, _at_block: Option<u64>) -> Result<Option<String>> {
    self.check("route_recipient")?;
    Ok(self.s().routes.get(&index).cloned())
  }
  fn deposit_state(&self, out_pub_key: &str) -> Result<DepositChainState> {
    self.check("deposit_state")?;
    Ok(
      self
        .s()
        .deposits
        .get(out_pub_key)
        .copied()
        .unwrap_or(DepositChainState::None),
    )
  }
  fn mint_attempt(&self, out_pub_key: &str) -> Result<i64> {
    self.check("mint_attempt")?;
    Ok(self.s().attempts.get(out_pub_key).copied().unwrap_or(0))
  }
  fn queued_mint_epoch(&self, out_pub_key: &str) -> Result<u64> {
    self.check("queued_mint_epoch")?;
    let s = self.s();
    Ok(s.queued_epochs.get(out_pub_key).copied().unwrap_or(s.chain.epoch))
  }
  fn admin_action(&self, id: &U256) -> Result<AdminAction> {
    self.check("admin_action")?;
    Ok(
      self
        .s()
        .admin_actions
        .get(id)
        .cloned()
        .unwrap_or_else(|| FakeEvm::empty_action(id)),
    )
  }
  fn withdrawal(&self, id: &U256, _at_block: Option<u64>) -> Result<ChainWithdrawal> {
    self.check("withdrawal")?;
    Ok(
      self
        .s()
        .withdrawals
        .get(id)
        .cloned()
        .unwrap_or_else(|| ChainWithdrawal {
          requester: crate::eth::ZERO_ADDRESS.to_string(),
          amount: U256::ZERO,
          requested_at: 0,
          request_hash: ZERO32.to_string(),
          status: WithdrawalStatus::None,
          xmr_txid: ZERO32.to_string(),
          xmr_address: String::new(),
        }),
    )
  }
  fn withdrawal_requests(&self, from_block: u64, to_block: u64) -> Result<Vec<WithdrawalRequestedEvent>> {
    self.check("withdrawal_requests")?;
    Ok(
      self
        .s()
        .requests
        .iter()
        .filter(|e| e.block_number >= from_block && e.block_number <= to_block)
        .cloned()
        .collect(),
    )
  }
  fn mint_queued_events(&self, from_block: u64, to_block: u64) -> Result<Vec<MintQueuedEvent>> {
    self.check("mint_queued_events")?;
    Ok(
      self
        .s()
        .queued
        .iter()
        .filter(|e| e.block_number >= from_block && e.block_number <= to_block)
        .cloned()
        .collect(),
    )
  }
  fn digest(&self, m: &BridgeMessage) -> String {
    digest_of(&self.domain, m)
  }
  fn sign(&self, m: &BridgeMessage) -> Result<String> {
    self.check("sign")?;
    self.s().signed_messages.push(m.clone());
    sign_message(&self.key, &self.domain, m)
  }
  fn recover(&self, m: &BridgeMessage, signature: &str) -> Result<String> {
    recover_signer(&self.domain, m, signature)
  }
  fn mint(&self, out_pub_key: &str, txid: &str, route_index: i64, amount: &U256, sigs: &[String]) -> Result<String> {
    self.check("mint")?;
    Ok(self.record(
      "mint",
      vec![
        json!(out_pub_key),
        json!(txid),
        json!(route_index),
        json!(amount.to_string()),
        json!(sigs),
      ],
    ))
  }
  fn execute_queued_mint(&self, out_pub_key: &str) -> Result<String> {
    self.check("execute_queued_mint")?;
    Ok(self.record("executeQueuedMint", vec![json!(out_pub_key)]))
  }
  fn mark_withdrawals_paid(&self, ids: &[U256], xmr_txid: &str, sigs: &[String]) -> Result<String> {
    self.check("mark_withdrawals_paid")?;
    let ids: Vec<String> = ids.iter().map(|i| i.to_string()).collect();
    Ok(self.record("markWithdrawalsPaid", vec![json!(ids), json!(xmr_txid), json!(sigs)]))
  }
  fn refund_withdrawal(&self, id: &U256, sigs: &[String]) -> Result<String> {
    self.check("refund_withdrawal")?;
    Ok(self.record("refundWithdrawal", vec![json!(id.to_string()), json!(sigs)]))
  }
  fn cancel_queued_mint(&self, out_pub_key: &str) -> Result<String> {
    self.check("cancel_queued_mint")?;
    {
      let mut s = self.s();
      s.deposits.insert(out_pub_key.to_string(), DepositChainState::None);
      *s.attempts.entry(out_pub_key.to_string()).or_insert(0) += 1;
    }
    Ok(self.record("cancelQueuedMint", vec![json!(out_pub_key)]))
  }
  fn pause(&self) -> Result<String> {
    self.check("pause")?;
    self.s().chain.paused = true;
    Ok(self.record("pause", Vec::new()))
  }
  fn propose_unpause(&self, deadline: u64, sigs: &[String]) -> Result<Proposed> {
    self.check("propose_unpause")?;
    let id = self.next_action_id();
    {
      let mut s = self.s();
      let mut action = s
        .admin_actions
        .get(&id)
        .cloned()
        .unwrap_or_else(|| FakeEvm::empty_action(&id));
      action.kind = "unpause".to_string();
      action.executable_at = s.chain.block_time + s.static_info.admin_delay;
      action.epoch = s.chain.epoch;
      action.pause_count = s.chain.pause_count;
      s.admin_actions.insert(id, action);
    }
    Ok(Proposed {
      tx_hash: self.record("proposeUnpause", vec![json!(deadline), json!(sigs)]),
      id,
    })
  }
  fn propose_admin(&self, function: &str, args: &[AbiValue]) -> Result<Proposed> {
    self.check("propose_admin")?;
    let id = self.next_action_id();
    Ok(Proposed {
      tx_hash: self.record(function, args.iter().map(abi_to_json).collect()),
      id,
    })
  }
  fn execute_admin(&self, id: &U256) -> Result<String> {
    self.check("execute_admin")?;
    self.s().admin_actions.remove(id);
    Ok(self.record("executeAdmin", vec![json!(id.to_string())]))
  }
  fn cancel_admin(&self, id: &U256) -> Result<String> {
    self.check("cancel_admin")?;
    self.s().admin_actions.remove(id);
    Ok(self.record("cancelAdmin", vec![json!(id.to_string())]))
  }
  fn cancel_recovery(&self, id: &U256, deadline: u64, sigs: &[String]) -> Result<String> {
    self.check("cancel_recovery")?;
    self.s().admin_actions.remove(id);
    Ok(self.record(
      "cancelRecovery",
      vec![json!(id.to_string()), json!(deadline), json!(sigs)],
    ))
  }
  fn drop_stale_queued_mint(&self, out_pub_key: &str) -> Result<String> {
    self.check("drop_stale_queued_mint")?;
    self
      .s()
      .deposits
      .insert(out_pub_key.to_string(), DepositChainState::None);
    Ok(self.record("dropStaleQueuedMint", vec![json!(out_pub_key)]))
  }
  fn register_route(&self, recipient: &str) -> Result<RouteRegistered> {
    self.check("register_route")?;
    let index = {
      let mut s = self.s();
      let index = s.chain.next_route_index;
      s.chain.next_route_index += 1;
      s.routes.insert(index, recipient.to_string());
      index
    };
    Ok(RouteRegistered {
      tx_hash: self.record("registerRoute", vec![json!(recipient)]),
      index,
    })
  }
}

// ------------------------------------------------------------------------------------------------
// Peers and the test bed
// ------------------------------------------------------------------------------------------------

/// The answer of a peer to one method: `(to, body) -> result`.
pub type PeerAnswer = Arc<dyn Fn(&str, &Value) -> Result<Value> + Send + Sync>;

/// Scripted peers. Default: every call fails as unreachable (a plain error, as in helpers.ts).
pub struct MockPeers {
  peers: Vec<PeerConfig>,
  answers: Mutex<HashMap<String, PeerAnswer>>,
  /// Every call made: (to, method, body).
  pub calls: Mutex<Vec<(String, String, Value)>>,
}

impl MockPeers {
  pub fn set(&self, method: &str, answer: impl Fn(&str, &Value) -> Result<Value> + Send + Sync + 'static) {
    self
      .answers
      .lock()
      .unwrap()
      .insert(method.to_string(), Arc::new(answer));
  }
  pub fn remove(&self, method: &str) {
    self.answers.lock().unwrap().remove(method);
  }
  pub fn calls(&self) -> Vec<(String, String, Value)> {
    self.calls.lock().unwrap().clone()
  }
  /// The methods called so far, in order.
  pub fn methods(&self) -> Vec<String> {
    self.calls.lock().unwrap().iter().map(|c| c.1.clone()).collect()
  }
}

impl Peers for MockPeers {
  fn peers(&self) -> Vec<PeerConfig> {
    self.peers.clone()
  }
  fn call(&self, to: &str, method: &str, body: &Value, _timeout_ms: Option<u64>) -> Result<Value> {
    self
      .calls
      .lock()
      .unwrap()
      .push((to.to_string(), method.to_string(), body.clone()));
    let answer = self.answers.lock().unwrap().get(method).cloned();
    match answer {
      Some(f) => f(to, body),
      None => Err(Error::other(format!("peer {to} unreachable"))),
    }
  }
}

/// A clock a test moves by hand (milliseconds).
#[derive(Clone)]
pub struct TestClock(pub Arc<AtomicI64>);
impl TestClock {
  pub fn get(&self) -> i64 {
    self.0.load(Ordering::SeqCst)
  }
  pub fn set(&self, t: i64) {
    self.0.store(t, Ordering::SeqCst);
  }
  pub fn advance(&self, ms: i64) {
    self.0.fetch_add(ms, Ordering::SeqCst);
  }
  pub fn clock(&self) -> Clock {
    let inner = Arc::clone(&self.0);
    Arc::new(move || inner.load(Ordering::SeqCst))
  }
}

pub struct TestBed {
  pub ctx: Arc<Ctx>,
  pub cfg: Config,
  pub vault: Arc<MockVault>,
  pub evm: Arc<FakeEvm>,
  pub clock: TestClock,
  /// Every log line so far, parsed.
  pub logs: Arc<Mutex<Vec<Value>>>,
  /// Answers of peers, by method (`bed.peers.set("sigs/mint", |to, body| ...)`).
  pub peers: Arc<MockPeers>,
}

impl TestBed {
  pub fn logs(&self) -> Vec<Value> {
    self.logs.lock().unwrap().clone()
  }
  /// The `msg` of every log line so far.
  pub fn log_messages(&self) -> Vec<String> {
    self
      .logs()
      .iter()
      .map(|l| l["msg"].as_str().unwrap_or("").to_string())
      .collect()
  }
  /// The log lines with this `msg`.
  pub fn logged(&self, msg: &str) -> Vec<Value> {
    self.logs().into_iter().filter(|l| l["msg"] == msg).collect()
  }
  pub fn clear_logs(&self) {
    self.logs.lock().unwrap().clear();
  }
}

/// Reference of the opening entry `test_bed` puts into the conservation ledger.
pub const TEST_OPENING: &str = "unit-test:opening";

type VaultWrap = Box<dyn FnOnce(Arc<MockVault>) -> Arc<dyn VaultBackend>>;
type EvmWrap = Box<dyn FnOnce(Arc<FakeEvm>) -> Arc<dyn Evm>>;

#[derive(Default)]
pub struct BedOptions<'a> {
  /// Which of the three test signers this is (0..2).
  pub i: usize,
  pub env: &'a [(&'a str, Option<&'a str>)],
  /// Default: an in-memory store.
  pub store_path: Option<String>,
  /// True: start with an empty conservation ledger (`ledger: false` in helpers.ts).
  pub empty_ledger: bool,
  /// Puts a wrapper around the mock vault before it goes into the context.
  pub wrap_vault: Option<VaultWrap>,
  /// Puts a wrapper around the fake bridge before it goes into the context.
  pub wrap_evm: Option<EvmWrap>,
}

pub fn test_bed(options: BedOptions<'_>) -> TestBed {
  let clock = TestClock(Arc::new(AtomicI64::new(1_700_000_000_000)));
  let cfg = load_config(&test_env(options.i, options.env), &|_| {
    Err(std::io::Error::other("no files in unit tests"))
  })
  .unwrap();
  let logs: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
  let sink_logs = Arc::clone(&logs);
  let sink: Sink = Arc::new(move |line: &str| sink_logs.lock().unwrap().push(serde_json::from_str(line).unwrap()));
  let log = Logger::new(Level::Debug, Some(sink));
  let vault = Arc::new(MockVault::new());
  let evm = Arc::new(FakeEvm::new(&cfg.signer_key, clock.clock()));
  let peers = Arc::new(MockPeers {
    peers: online_peers(&cfg),
    answers: Mutex::new(HashMap::new()),
    calls: Mutex::new(Vec::new()),
  });
  let store = Arc::new(Store::new(options.store_path.as_deref().unwrap_or(":memory:"), clock.clock()).unwrap());
  let ctx_vault: Arc<dyn VaultBackend> = match options.wrap_vault {
    Some(wrap) => wrap(Arc::clone(&vault)),
    None => vault.clone(),
  };
  let ctx_evm: Arc<dyn Evm> = match options.wrap_evm {
    Some(wrap) => wrap(Arc::clone(&evm)),
    None => evm.clone(),
  };
  let ctx = Arc::new(Ctx::new(
    cfg.clone(),
    log,
    Arc::clone(&store),
    ctx_vault,
    peers.clone(),
    clock.clock(),
  ));
  let (chain, static_info) = {
    let s = evm.s();
    (s.chain.clone(), s.static_info.clone())
  };
  ctx.with(|s| {
    s.phase = Phase::Run;
    s.keys = Some(vault_keys());
    s.evm = Some(ctx_evm);
    s.chain = Some(chain);
    s.bridge_static = Some(static_info);
  });
  // Tests of other things than the conservation ledger start with XMR verified in, as a vault in use has.
  if !options.empty_ledger {
    store
      .ledger_funding(TEST_OPENING, 1_000_000 * u128::from(XMR), "unit test opening balance")
      .unwrap();
  }
  // Route 1 was first seen registered when the Monero chain was at height 50 (test outputs are above that).
  store.record_route(1, &test_address(3), 50).unwrap();
  store.set_meta("confirmed_next_route", "2").unwrap();
  TestBed {
    ctx,
    cfg,
    vault,
    evm,
    clock,
    logs,
    peers,
  }
}

/// Copies the fake bridge's state into the context, as the bridge-state task does.
pub fn refresh_chain(bed: &TestBed) {
  bed.ctx.set_chain(Some(bed.evm.state().unwrap()));
}
