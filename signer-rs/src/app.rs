// SPDX-License-Identifier: GPL-3.0-or-later
//! The daemon: wires the modules and runs the two phases (port of `signer/src/app.ts`).
//!
//! ```text
//!   setup               key ceremony with the peers (skipped when it is already complete)
//!   waiting-for-bridge  until BRIDGE_ADDRESS is set or DEPLOYMENTS_FILE appears
//!   run                 deposits, attestations, relaying, withdrawals, queue watcher, auditor
//! ```
//!
//! The HTTP server is up in every phase: peers need it for the ceremony, and the deployer reads the
//! vault keys from `GET /v1/status` before the bridge exists. `halted` means a check that must hold
//! failed (for example the bridge holds other vault keys); nothing is signed and `/health` reports it.
//!
//! Threads: the lifecycle and each task loop run on their own thread, and every one of them holds the
//! logic lock (`rt::enter`) for its whole life. The lock is given up only inside an outside call or a
//! sleep, so signer logic never runs on two threads at once (see `rt.rs`).

use crate::api::server::{ledger_view, Api, ApiDeps, HttpServer};
use crate::api::signed::SignedAnswers;
use crate::audit::admin_watcher::{register_admin_handler, AdminWatcher};
use crate::audit::queue_watcher::{pause_bridge, QueueWatcher};
use crate::audit::solvency::SolvencyAuditor;
use crate::cli::setup::{recorded_keys, register_setup_handler, run_ceremony};
use crate::config::{describe_config, online_peers, Config};
use crate::context::{running, Ctx, Phase};
use crate::deposits::watcher::DepositWatcher;
use crate::error::{Error, Result};
use crate::eth::{get_address, is_address};
use crate::evm::client::{EvmClient, EvmClientOptions};
use crate::evm::Evm;
use crate::http::{default_http, Http};
use crate::log::Logger;
use crate::peer::transport::{PeerClient, PeerClientOptions, PeerServer, PeerServerOptions};
use crate::peer::Peers;
use crate::relayer::Relayer;
use crate::rt::{self, system_clock, Clock};
use crate::store::Store;
use crate::util::{as_int, as_object, as_string, dec_to_big, field, is_lower_hex_of, js_num, JsNum};
use crate::vault::backend::{VaultBackend, VaultKeys};
use crate::vault::create::create_vault;
use crate::withdrawals::processor::{ProcessorHooks, WithdrawalProcessor};
use crate::withdrawals::reader::WithdrawalReader;
use crate::xmr::Network;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::thread::JoinHandle;
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
  Start,
  Setup,
  Run,
}

impl Mode {
  pub fn as_str(self) -> &'static str {
    match self {
      Mode::Start => "start",
      Mode::Setup => "setup",
      Mode::Run => "run",
    }
  }
  pub fn parse(text: &str) -> Option<Mode> {
    match text {
      "start" => Some(Mode::Start),
      "setup" => Some(Mode::Setup),
      "run" => Some(Mode::Run),
      _ => None,
    }
  }
}

/// The bridge's number of a Monero network (`NETWORK_IDS` of app.ts).
fn network_id(network: Network) -> i64 {
  match network {
    Network::Mainnet => 0,
    Network::Testnet => 1,
    Network::Stagenet => 2,
  }
}

/// Makes the bridge client for a bridge address (a replacement for tests).
pub type EvmFactory = Arc<dyn Fn(&str) -> Arc<dyn Evm> + Send + Sync>;

#[derive(Default)]
pub struct AppOptions {
  /// Default: `Mode::Start`.
  pub mode: Option<Mode>,
  pub log: Option<Logger>,
  /// `now` of app.ts.
  pub clock: Option<Clock>,
  /// Replacements for tests.
  pub vault: Option<Arc<dyn VaultBackend>>,
  pub evm: Option<EvmFactory>,
  /// The HTTP client of the peer client, the bridge client and the vault backend. Default: the real one.
  pub http: Option<Arc<dyn Http>>,
}

struct Task {
  interval_ms: i64,
  last_done: i64,
}

type TaskRun = Box<dyn Fn() -> Result<()> + Send>;

/// What the task threads, the hooks of the processor and the HTTP server share with the `App`.
struct Shared {
  stopping: AtomicBool,
  auditing: AtomicBool,
  tasks: Mutex<Vec<Task>>,
  /// The lifecycle, the task loops and the audits started by `on_synced`.
  threads: Mutex<Vec<JoinHandle<()>>>,
  /// The result of the key ceremony (`setupDone` of app.ts), once there is one.
  setup: Mutex<Option<Result<VaultKeys>>>,
  setup_settled: Condvar,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
  m.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Shared {
  fn stopping(&self) -> bool {
    self.stopping.load(Ordering::SeqCst)
  }

  /// The first result stays (a promise settles once).
  fn settle_setup(&self, result: Result<VaultKeys>) {
    let mut slot = lock(&self.setup);
    if slot.is_none() {
      *slot = Some(result);
    }
    drop(slot);
    self.setup_settled.notify_all();
  }

  /// The guard of `auditNow`: false when an audit is running or the daemon stops.
  fn begin_audit(&self) -> bool {
    if self.auditing.load(Ordering::SeqCst) || self.stopping() {
      return false;
    }
    self.auditing.store(true, Ordering::SeqCst);
    true
  }

  fn keep(&self, handle: JoinHandle<()>) {
    let mut threads = lock(&self.threads);
    threads.retain(|h| !h.is_finished());
    threads.push(handle);
  }
}

/// The body of `auditNow` after its guard.
fn run_audit(shared: &Shared, ctx: &Ctx, auditor: &SolvencyAuditor) {
  if let Err(e) = auditor.audit() {
    ctx.log.error("audit failed", json!({ "err": e.to_string() }));
  }
  shared.auditing.store(false, Ordering::SeqCst);
}

fn audit_now(shared: &Shared, ctx: &Ctx, auditor: &SolvencyAuditor) {
  if shared.begin_audit() {
    run_audit(shared, ctx, auditor);
  }
}

fn healthy(ctx: &Ctx, shared: &Shared) -> bool {
  if ctx.phase() == Phase::Halted {
    return false;
  }
  lock(&shared.tasks)
    .iter()
    .all(|t| ctx.now().saturating_sub(t.last_done) < t.interval_ms.saturating_mul(10).max(300_000))
}

fn spawn(name: &str, f: impl FnOnce() + Send + 'static) -> Result<JoinHandle<()>> {
  std::thread::Builder::new()
    .name(name.to_string())
    .spawn(f)
    .map_err(|e| Error::other(format!("cannot start a thread: {e}")))
}

/// A number as JavaScript prints it (`String(n)`), for a value that is not a safe integer.
fn js_number_text(value: f64) -> String {
  if value.is_nan() {
    return "NaN".to_string();
  }
  if value.is_infinite() {
    return if value < 0.0 { "-Infinity" } else { "Infinity" }.to_string();
  }
  if value == 0.0 {
    return "0".to_string();
  }
  // Rust's exponent form has the same shortest digits: "d.ddde-n".
  let text = format!("{:e}", value.abs());
  let (mantissa, exponent) = text.split_once('e').unwrap_or((text.as_str(), "0"));
  let digits: String = mantissa.chars().filter(|c| *c != '.').collect();
  let exponent: i64 = exponent.parse().unwrap_or(0);
  let count = i64::try_from(digits.len()).unwrap_or(i64::MAX);
  // The position of the decimal point, counted from the first digit.
  let point = exponent.saturating_add(1);
  let zeros = |n: i64| "0".repeat(usize::try_from(n).unwrap_or(0));
  let body = if !(-5..=21).contains(&point) {
    let (first, rest) = digits.split_at(1.min(digits.len()));
    let sign = if exponent < 0 { '-' } else { '+' };
    let fraction = if rest.is_empty() {
      String::new()
    } else {
      format!(".{rest}")
    };
    format!("{first}{fraction}e{sign}{}", exponent.unsigned_abs())
  } else if point <= 0 {
    format!("0.{}{digits}", zeros(point.saturating_neg()))
  } else if point >= count {
    format!("{digits}{}", zeros(point.saturating_sub(count)))
  } else {
    let (whole, fraction) = digits.split_at(usize::try_from(point).unwrap_or(0).min(digits.len()));
    format!("{whole}.{fraction}")
  };
  format!("{}{body}", if value < 0.0 { "-" } else { "" })
}

/// `String(value)` of JavaScript for a value read from JSON; `None` is `undefined`.
fn js_string(value: Option<&Value>) -> String {
  match value {
    None => "undefined".to_string(),
    Some(Value::Null) => "null".to_string(),
    Some(Value::Bool(b)) => b.to_string(),
    Some(Value::String(s)) => s.clone(),
    Some(Value::Number(n)) => match js_num(n) {
      JsNum::Safe(i) => i.to_string(),
      JsNum::Big(text) => js_number_text(text.parse().unwrap_or(f64::NAN)),
      JsNum::Float(f) => js_number_text(f),
    },
    Some(Value::Array(list)) => list
      .iter()
      .map(|x| if x.is_null() { String::new() } else { js_string(Some(x)) })
      .collect::<Vec<_>>()
      .join(","),
    Some(Value::Object(_)) => "[object Object]".to_string(),
  }
}

pub struct App {
  pub cfg: Config,
  pub ctx: Arc<Ctx>,
  pub peer_server: Arc<PeerServer>,
  pub watcher: Arc<DepositWatcher>,
  pub reader: Arc<WithdrawalReader>,
  pub processor: Arc<WithdrawalProcessor>,
  pub relayer: Arc<Relayer>,
  pub queue_watcher: Arc<QueueWatcher>,
  pub auditor: Arc<SolvencyAuditor>,
  pub admin_watcher: Arc<AdminWatcher>,
  pub signed: Arc<SignedAnswers>,
  mode: Mode,
  evm_factory: Option<EvmFactory>,
  http: Arc<dyn Http>,
  shared: Arc<Shared>,
  server: Mutex<Option<HttpServer>>,
}

impl App {
  pub fn new(cfg: Config, options: AppOptions) -> Result<Arc<App>> {
    let clock = options.clock.unwrap_or_else(system_clock);
    let log = options.log.unwrap_or_else(|| Logger::new(cfg.log_level, None));
    log.add_secret(&cfg.signer_key);
    // `length` of a JavaScript string counts UTF-16 code units.
    if cfg.wallet_password.encode_utf16().count() >= 8 {
      log.add_secret(&cfg.wallet_password);
    }
    if cfg.vault_api_token.encode_utf16().count() >= 8 {
      log.add_secret(&cfg.vault_api_token);
    }
    let http = options.http.unwrap_or_else(default_http);
    let store_path = std::path::Path::new(&cfg.data_dir).join("signer.sqlite");
    let store = Arc::new(Store::new(&store_path.to_string_lossy(), Arc::clone(&clock))?);
    let vault = match options.vault {
      Some(vault) => vault,
      None => create_vault(&cfg, Arc::clone(&http))?,
    };
    let peers: Arc<dyn Peers> = Arc::new(PeerClient::new(PeerClientOptions {
      key: cfg.signer_key.clone(),
      address: cfg.signer_address.clone(),
      peers: cfg.peers.clone(),
      run_peers: Some(online_peers(&cfg)),
      timeout_ms: cfg.peer_timeout_ms,
      now: Arc::clone(&clock),
      http: Arc::clone(&http),
    }));
    let ctx = Arc::new(Ctx::new(
      cfg.clone(),
      log.clone(),
      Arc::clone(&store),
      vault,
      peers,
      Arc::clone(&clock),
    ));

    let chain_ctx = Arc::clone(&ctx);
    let peer_server = Arc::new(PeerServer::new(PeerServerOptions {
      key: cfg.signer_key.clone(),
      address: cfg.signer_address.clone(),
      peers: cfg.peers.clone(),
      store: Arc::clone(&store) as Arc<dyn crate::peer::NonceStore>,
      now: Arc::clone(&clock),
      log,
      on_chain_signers: Box::new(move || chain_ctx.chain().map(|chain| chain.signers)),
    }));
    let watcher = Arc::new(DepositWatcher::new(Arc::clone(&ctx)));
    let reader = Arc::new(WithdrawalReader::new(Arc::clone(&ctx)));
    let relayer = Arc::new(Relayer::new(Arc::clone(&ctx)));
    let auditor = Arc::new(SolvencyAuditor::new(Arc::clone(&ctx)));
    let admin_watcher = Arc::new(AdminWatcher::new(Arc::clone(&ctx)));
    let ledger_store = Arc::clone(&store);
    let signed = Arc::new(SignedAnswers::new(
      Arc::clone(&ctx),
      Arc::new(move || ledger_view(&ledger_store)),
    ));
    let scan_watcher = Arc::clone(&watcher);
    let queue_watcher = Arc::new(QueueWatcher::new(
      Arc::clone(&ctx),
      Arc::new(move || scan_watcher.scan()),
    ));
    let shared = Arc::new(Shared {
      stopping: AtomicBool::new(false),
      auditing: AtomicBool::new(false),
      tasks: Mutex::new(Vec::new()),
      threads: Mutex::new(Vec::new()),
      setup: Mutex::new(None),
      setup_settled: Condvar::new(),
    });

    let (synced_shared, synced_ctx, synced_auditor) = (Arc::clone(&shared), Arc::clone(&ctx), Arc::clone(&auditor));
    let bad_ctx = Arc::clone(&ctx);
    let processor = Arc::new(WithdrawalProcessor::new(
      Arc::clone(&ctx),
      Arc::clone(&reader),
      ProcessorHooks {
        // `void this.auditNow()`: the audit is started and not waited for. In the daemon it runs on its
        // own thread (under the logic lock); without the lock (a unit test) it runs here and now.
        on_synced: Arc::new(move || {
          if !synced_shared.begin_audit() {
            return;
          }
          if !rt::in_logic() {
            run_audit(&synced_shared, &synced_ctx, &synced_auditor);
            return;
          }
          let (shared, ctx, auditor) = (
            Arc::clone(&synced_shared),
            Arc::clone(&synced_ctx),
            Arc::clone(&synced_auditor),
          );
          let started = spawn("audit-now", move || {
            let _logic = rt::enter();
            run_audit(&shared, &ctx, &auditor);
          });
          match started {
            Ok(handle) => synced_shared.keep(handle),
            Err(e) => {
              synced_shared.auditing.store(false, Ordering::SeqCst);
              synced_ctx.log.error("audit failed", json!({ "err": e.to_string() }));
            }
          }
        }),
        on_bad_proposal: Arc::new(move |leader: &str, code: &str, reason: &str| {
          if let Some(r) = running(&bad_ctx) {
            if bad_ctx.cfg.pause_on_bad_proposal {
              pause_bridge(
                &bad_ctx,
                &r,
                &format!("leader {leader} proposed a payout set that fails verification ({code}: {reason})"),
              )?;
            }
          }
          Ok(())
        }),
      },
    ));

    let app = Arc::new(App {
      cfg,
      ctx,
      peer_server,
      watcher,
      reader,
      processor,
      relayer,
      queue_watcher,
      auditor,
      admin_watcher,
      signed,
      mode: options.mode.unwrap_or(Mode::Start),
      evm_factory: options.evm,
      http,
      shared,
      server: Mutex::new(None),
    });
    app.register_peer_handlers();
    Ok(app)
  }

  fn register_peer_handlers(&self) {
    register_setup_handler(&self.ctx, &self.peer_server);
    self.processor.register(&self.peer_server);
    let ctx = Arc::clone(&self.ctx);
    self.peer_server.register(
      "sigs/mint",
      Arc::new(move |body: &Value, _from: &str| {
        let b = as_object(body, "request")?;
        let key = as_string(field(b, "outPubKey"), "outPubKey")?;
        if !is_lower_hex_of(key, 32) {
          return Err(Error::refusal("malformed", "outPubKey must be 32 bytes of hex"));
        }
        let epoch = dec_to_big(field(b, "epoch"), "epoch")?;
        let attempt = as_int(field(b, "attempt"), "attempt")?;
        // A number SQLite cannot hold: the TypeScript store failed to bind it.
        let epoch = epoch
          .to_u64()
          .ok_or_else(|| Error::other("BigInt value is too large to bind."))?;
        Ok(json!({ "signature": ctx.store.attestation(key, epoch, attempt)? }))
      }),
      false,
    );
    register_admin_handler(&self.ctx, &self.peer_server);
    self.signed.register(&self.peer_server);
  }

  /// Port the HTTP server listens on (after `start`), 0 before.
  pub fn port(&self) -> u16 {
    lock(&self.server).as_ref().map_or(0, HttpServer::port)
  }

  /// Binds the HTTP server, then runs the lifecycle on its own thread.
  pub fn start(self: &Arc<Self>) -> Result<()> {
    let (ctx, cfg) = (&self.ctx, &self.cfg);
    ctx.log.info(
      "signer starting",
      json!({ "mode": self.mode.as_str(), "config": describe_config(cfg) }),
    );
    let (health_ctx, health_shared) = (Arc::clone(ctx), Arc::clone(&self.shared));
    let api = Api::new(ApiDeps {
      ctx: Arc::clone(ctx),
      peer_server: Arc::clone(&self.peer_server),
      relayer: Arc::clone(&self.relayer),
      watcher: Arc::clone(&self.watcher),
      healthy: Arc::new(move || healthy(&health_ctx, &health_shared)),
      signed: Some(Arc::clone(&self.signed)),
    });
    let server = HttpServer::bind(&cfg.api_host, cfg.api_port, api)?;
    *lock(&self.server) = Some(server);
    let app = Arc::clone(self);
    let handle = spawn("lifecycle", move || {
      let _logic = rt::enter();
      if let Err(e) = app.run_lifecycle() {
        if app.shared.stopping() {
          return;
        }
        let reason = e.to_string();
        app.ctx.with(|s| {
          s.phase = Phase::Halted;
          s.halt_reason = Some(reason.clone());
        });
        app.ctx.log.error("signer halted", json!({ "reason": reason }));
        app.shared.settle_setup(Err(e));
      }
    })?;
    self.shared.keep(handle);
    Ok(())
  }

  fn run_lifecycle(&self) -> Result<()> {
    let (ctx, cfg) = (&self.ctx, &self.cfg);
    let shared = &self.shared;
    ctx.set_phase(Phase::Setup);
    if self.mode == Mode::Run && recorded_keys(ctx)?.is_none() {
      return Err(Error::fail_closed(
        "setup has not been completed; run \"setup\" or \"start\" first",
      ));
    }
    let keys = self.retry("key ceremony", || run_ceremony(ctx, &|| shared.stopping()))?;
    ctx.set_keys(Some(keys.clone()));
    shared.settle_setup(Ok(keys.clone()));
    if self.mode == Mode::Setup {
      return Ok(());
    }

    ctx.set_phase(Phase::WaitingForBridge);
    let bridge = self.bridge_address()?;
    let evm: Arc<dyn Evm> = match &self.evm_factory {
      Some(make) => make(&bridge),
      None => Arc::new(EvmClient::new(EvmClientOptions {
        rpc_url: cfg.evm_rpc_url.clone(),
        chain_id: cfg.chain_id,
        bridge: bridge.clone(),
        signer_key: cfg.signer_key.clone(),
        timeout_ms: cfg.rpc_timeout_ms,
        clock: Arc::clone(&ctx.clock),
        http: Arc::clone(&self.http),
      })?),
    };
    let info = self.retry("bridge check", || evm.init())?;
    if info.monero_network != network_id(cfg.network) {
      return Err(Error::fail_closed(format!(
        "the bridge is for Monero network {}, configured is {}",
        info.monero_network,
        cfg.network.as_str()
      )));
    }
    if info.vault_spend_pub.to_lowercase() != format!("0x{}", keys.spend_pub)
      || info.vault_view_priv.to_lowercase() != format!("0x{}", keys.view_priv)
    {
      return Err(Error::fail_closed(
        "the bridge holds vault keys that are not the keys of this signer's vault",
      ));
    }
    ctx.set_evm(Some(Arc::clone(&evm)));
    ctx.set_bridge_static(Some(info));
    let chain = self.retry("bridge state", || evm.state())?;
    ctx.set_chain(Some(chain.clone()));
    ctx.set_phase(Phase::Run);
    ctx.log.info(
      "running",
      json!({ "bridge": bridge, "epoch": chain.epoch, "signers": chain.signers, "threshold": chain.threshold }),
    );
    self.start_tasks(evm)
  }

  /// Repeats a step that can fail for transient reasons (a service not up yet). `FailClosed` is final.
  fn retry<T>(&self, what: &str, f: impl Fn() -> Result<T>) -> Result<T> {
    loop {
      match f() {
        Ok(value) => return Ok(value),
        Err(e) => {
          if e.is_fail_closed() || self.shared.stopping() {
            return Err(e);
          }
          self
            .ctx
            .log
            .warn(&format!("{what} failed; trying again"), json!({ "err": e.to_string() }));
          rt::sleep_ms(2_000);
        }
      }
    }
  }

  fn bridge_address(&self) -> Result<String> {
    let (cfg, log) = (&self.ctx.cfg, &self.ctx.log);
    if let Some(bridge) = &cfg.bridge_address {
      return Ok(bridge.clone());
    }
    let Some(file) = &cfg.deployments_file else {
      return Err(Error::fail_closed("neither BRIDGE_ADDRESS nor DEPLOYMENTS_FILE is set"));
    };
    log.info("waiting for the deployments file", json!({ "file": file }));
    loop {
      if self.shared.stopping() {
        return Err(Error::other("stopped"));
      }
      if std::path::Path::new(file).exists() {
        // A file that cannot be read or is not JSON yet is still being written.
        let json: Option<Value> = std::fs::read(file)
          .ok()
          .and_then(|bytes| serde_json::from_str(&String::from_utf8_lossy(&bytes)).ok());
        if let Some(json) = json.filter(|v| v.is_object() || v.is_array()) {
          let chain_id = json.get("chainId");
          let same_chain = match chain_id {
            Some(Value::Number(n)) => matches!(js_num(n), JsNum::Safe(i) if u64::try_from(i) == Ok(cfg.chain_id)),
            _ => false,
          };
          if !same_chain {
            return Err(Error::fail_closed(format!(
              "deployments file is for chain {}, configured is {}",
              js_string(chain_id),
              cfg.chain_id
            )));
          }
          return match json.get("bridge").and_then(Value::as_str) {
            Some(bridge) if is_address(bridge) => get_address(bridge),
            _ => Err(Error::fail_closed("deployments file has no valid \"bridge\" address")),
          };
        }
      }
      rt::sleep_ms(2_000);
    }
  }

  fn start_tasks(&self, evm: Arc<dyn Evm>) -> Result<()> {
    let (ctx, cfg) = (&self.ctx, &self.cfg);
    let poll = cfg.poll_seconds.saturating_mul(1000);
    let mut runs: Vec<(&'static str, i64, TaskRun)> = Vec::new();
    {
      let (ctx, watcher) = (Arc::clone(ctx), Arc::clone(&self.watcher));
      runs.push((
        "bridge-state",
        poll,
        Box::new(move || {
          ctx.set_chain(Some(evm.state()?));
          watcher.track_routes()
        }),
      ));
    }
    let admin_watcher = Arc::clone(&self.admin_watcher);
    runs.push(("admin-watcher", poll, Box::new(move || admin_watcher.run())));
    let watcher = Arc::clone(&self.watcher);
    runs.push(("routes", poll, Box::new(move || watcher.cover_routes())));
    let watcher = Arc::clone(&self.watcher);
    runs.push(("deposits", poll, Box::new(move || watcher.scan())));
    let reader = Arc::clone(&self.reader);
    runs.push(("withdrawals", poll, Box::new(move || reader.sync())));
    let queue_watcher = Arc::clone(&self.queue_watcher);
    runs.push(("queue-watcher", poll, Box::new(move || queue_watcher.run())));
    let relayer = Arc::clone(&self.relayer);
    runs.push(("relayer", poll, Box::new(move || relayer.run())));
    // Math.min(poll, Math.max(500, (cfg.slotSeconds * 1000) / 8)): a whole number, 1000 / 8 = 125.
    let processor = Arc::clone(&self.processor);
    runs.push((
      "leader",
      poll.min(cfg.slot_seconds.saturating_mul(125).max(500)),
      Box::new(move || processor.leader_round()),
    ));
    let processor = Arc::clone(&self.processor);
    runs.push(("payouts", poll, Box::new(move || processor.track())));
    {
      let (shared, ctx, auditor) = (Arc::clone(&self.shared), Arc::clone(ctx), Arc::clone(&self.auditor));
      runs.push((
        "audit",
        cfg.audit_seconds.saturating_mul(1000),
        Box::new(move || {
          audit_now(&shared, &ctx, &auditor);
          Ok(())
        }),
      ));
    }

    {
      let mut tasks = lock(&self.shared.tasks);
      for (_, interval_ms, _) in &runs {
        tasks.push(Task {
          interval_ms: *interval_ms,
          last_done: ctx.now(),
        });
      }
    }
    // The loops begin in the order of the list, as they did in TypeScript: a loop takes the logic lock
    // for the first time only when the one before it has taken it.
    let turn: Arc<(Mutex<usize>, Condvar)> = Arc::new((Mutex::new(0), Condvar::new()));
    for (index, (name, interval_ms, run)) in runs.into_iter().enumerate() {
      let (shared, ctx, turn) = (Arc::clone(&self.shared), Arc::clone(ctx), Arc::clone(&turn));
      let handle = spawn(name, move || {
        {
          let mut next = lock(&turn.0);
          while *next != index {
            next = turn.1.wait(next).unwrap_or_else(PoisonError::into_inner);
          }
        }
        let _logic = rt::enter();
        *lock(&turn.0) = index.saturating_add(1);
        turn.1.notify_all();
        run_loop(&shared, &ctx, index, name, interval_ms, &run);
      })?;
      self.shared.keep(handle);
    }
    Ok(())
  }

  pub fn healthy(&self) -> bool {
    healthy(&self.ctx, &self.shared)
  }

  /// The result of the key ceremony, or `None` while there is none (`setupDone` of app.ts, not settled).
  pub fn setup_done(&self) -> Option<Result<VaultKeys>> {
    lock(&self.shared.setup).clone()
  }

  /// Waits for the result of the key ceremony (`await app.setupDone`). The wait happens outside the
  /// logic lock. When the daemon is stopped before there is a result, this returns an error (the
  /// TypeScript promise then never settled).
  pub fn wait_setup(&self) -> Result<VaultKeys> {
    rt::blocking(|| {
      let mut slot = lock(&self.shared.setup);
      loop {
        if let Some(result) = slot.as_ref() {
          return result.clone();
        }
        if self.shared.stopping() {
          return Err(Error::other("stopped"));
        }
        slot = self
          .shared
          .setup_settled
          .wait_timeout(slot, Duration::from_millis(100))
          .unwrap_or_else(PoisonError::into_inner)
          .0;
      }
    })
  }

  /// Stops the lifecycle and the tasks, waits for them, closes the HTTP server and the store.
  pub fn stop(&self) -> Result<()> {
    self.shared.stopping.store(true, Ordering::SeqCst);
    loop {
      let handles: Vec<JoinHandle<()>> = std::mem::take(&mut *lock(&self.shared.threads));
      if handles.is_empty() {
        break;
      }
      rt::blocking(|| {
        for handle in handles {
          let _ = handle.join();
        }
      });
    }
    if let Some(server) = lock(&self.server).take() {
      server.stop();
    }
    self.ctx.store.close()
  }
}

/// One task: run, note the time, wait for the interval in steps of 100 ms (so that `stop` is quick).
fn run_loop(shared: &Shared, ctx: &Ctx, index: usize, name: &str, interval_ms: i64, run: &TaskRun) {
  while !shared.stopping() {
    if let Err(e) = run() {
      ctx
        .log
        .error("task failed", json!({ "task": name, "err": e.to_string() }));
    }
    let now = ctx.now();
    if let Some(task) = lock(&shared.tasks).get_mut(index) {
      task.last_done = now;
    }
    let mut waited: i64 = 0;
    while waited < interval_ms && !shared.stopping() {
      rt::sleep_ms(u64::try_from(interval_ms.saturating_sub(waited).min(100)).unwrap_or(0));
      waited = waited.saturating_add(100);
    }
  }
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
  use crate::config::load_config;
  use crate::log::Level;
  use crate::tests::testkit::{test_env, MockVault, TestClock, BRIDGE};
  use std::sync::atomic::AtomicI64;

  /// A daemon that is never started, with a mocked vault and its store in a new directory.
  fn app(env: &[(&str, Option<&str>)]) -> (Arc<App>, TestClock, std::path::PathBuf) {
    let nanos = std::time::SystemTime::now()
      .duration_since(std::time::UNIX_EPOCH)
      .unwrap()
      .as_nanos();
    let dir = std::env::temp_dir().join(format!("sg-app-{}-{nanos}", std::process::id()));
    let dir_text = dir.to_string_lossy().into_owned();
    let mut all: Vec<(&str, Option<&str>)> = vec![("DATA_DIR", Some(dir_text.as_str()))];
    all.extend_from_slice(env);
    let cfg = load_config(&test_env(0, &all), &|_| {
      Err(std::io::Error::other("no files in unit tests"))
    })
    .unwrap();
    let clock = TestClock(Arc::new(AtomicI64::new(1_700_000_000_000)));
    let vault: Arc<dyn VaultBackend> = Arc::new(MockVault::new());
    let options = AppOptions {
      clock: Some(clock.clock()),
      vault: Some(vault),
      log: Some(Logger::new(Level::Error, Some(Arc::new(|_: &str| {})))),
      ..AppOptions::default()
    };
    (App::new(cfg, options).unwrap(), clock, dir)
  }
  fn done(app: &App, dir: &std::path::Path) {
    app.stop().unwrap();
    let _ = std::fs::remove_dir_all(dir);
  }

  #[test]
  fn the_bridge_address_comes_from_the_configuration_or_from_the_deployments_file() {
    let (configured, _, dir) = app(&[]);
    assert_eq!(configured.bridge_address().unwrap(), BRIDGE);
    done(&configured, &dir);

    let (neither, _, dir) = app(&[("BRIDGE_ADDRESS", None)]);
    let err = neither.bridge_address().unwrap_err();
    assert!(err.is_fail_closed());
    assert_eq!(err.to_string(), "neither BRIDGE_ADDRESS nor DEPLOYMENTS_FILE is set");
    done(&neither, &dir);

    let file_dir = std::env::temp_dir().join(format!("sg-app-file-{}", std::process::id()));
    std::fs::create_dir_all(&file_dir).unwrap();
    let file = file_dir.join("31337.json").to_string_lossy().into_owned();
    let (waiting, _, dir) = app(&[("BRIDGE_ADDRESS", None), ("DEPLOYMENTS_FILE", Some(file.as_str()))]);
    let with = |text: &str| {
      std::fs::write(&file, text).unwrap();
      waiting.bridge_address()
    };
    let refused = |text: &str| {
      let err = with(text).unwrap_err();
      assert!(err.is_fail_closed(), "{text}");
      err.to_string()
    };
    // The address is returned in checksum form, whatever its case in the file.
    assert_eq!(
      with(&format!(r#"{{"chainId":31337,"bridge":"{}"}}"#, BRIDGE.to_lowercase())).unwrap(),
      BRIDGE
    );
    assert_eq!(
      with(&format!(r#"{{"chainId":31337.0,"bridge":"{BRIDGE}","more":1}}"#)).unwrap(),
      BRIDGE
    );
    assert_eq!(
      refused(&format!(r#"{{"chainId":1,"bridge":"{BRIDGE}"}}"#)),
      "deployments file is for chain 1, configured is 31337"
    );
    assert_eq!(
      refused(&format!(r#"{{"chainId":"31337","bridge":"{BRIDGE}"}}"#)),
      "deployments file is for chain 31337, configured is 31337"
    );
    assert_eq!(
      refused(&format!(r#"{{"bridge":"{BRIDGE}"}}"#)),
      "deployments file is for chain undefined, configured is 31337"
    );
    assert_eq!(
      refused("[]"),
      "deployments file is for chain undefined, configured is 31337"
    );
    assert_eq!(
      refused(r#"{"chainId":null}"#),
      "deployments file is for chain null, configured is 31337"
    );
    assert_eq!(
      refused(r#"{"chainId":31337}"#),
      "deployments file has no valid \"bridge\" address"
    );
    assert_eq!(
      refused(r#"{"chainId":31337,"bridge":"0x1234"}"#),
      "deployments file has no valid \"bridge\" address"
    );
    assert_eq!(
      refused(r#"{"chainId":31337,"bridge":7}"#),
      "deployments file has no valid \"bridge\" address"
    );
    // A stop ends the wait, also while the file is still being written.
    std::fs::write(&file, r#"{"chainId":313"#).unwrap();
    waiting.shared.stopping.store(true, Ordering::SeqCst);
    let stopped = waiting.bridge_address().unwrap_err();
    assert_eq!((stopped.name(), stopped.to_string()), ("Error", "stopped".to_string()));
    done(&waiting, &dir);
    let _ = std::fs::remove_dir_all(&file_dir);
  }

  #[test]
  fn healthy_means_not_halted_and_every_task_finished_a_round_lately() {
    let (app, clock, dir) = app(&[]);
    assert!(app.healthy());
    assert_eq!(app.port(), 0);
    assert_eq!(app.setup_done(), None);
    let now = clock.get();
    *lock(&app.shared.tasks) = vec![
      Task {
        interval_ms: 2_000,
        last_done: now,
      },
      Task {
        interval_ms: 60_000,
        last_done: now,
      },
    ];
    // A task with a short interval may be silent for five minutes, one with a long interval for ten rounds.
    clock.advance(299_999);
    assert!(app.healthy());
    clock.advance(1);
    assert!(!app.healthy());
    lock(&app.shared.tasks)[0].last_done = clock.get();
    clock.advance(299_999);
    assert!(app.healthy());
    clock.advance(1);
    assert!(!app.healthy());
    *lock(&app.shared.tasks) = Vec::new();
    assert!(app.healthy());
    app.ctx.set_phase(Phase::Halted);
    assert!(!app.healthy());
    done(&app, &dir);
  }

  #[test]
  fn an_audit_is_not_started_while_one_runs_or_when_the_daemon_stops() {
    let (app, _, dir) = app(&[]);
    assert!(app.shared.begin_audit());
    assert!(!app.shared.begin_audit());
    app.shared.auditing.store(false, Ordering::SeqCst);
    app.shared.stopping.store(true, Ordering::SeqCst);
    assert!(!app.shared.begin_audit());
    // A daemon that was stopped before the ceremony ended has no keys to wait for.
    assert_eq!(app.wait_setup().unwrap_err().to_string(), "stopped");
    app.shared.settle_setup(Err(Error::fail_closed("first")));
    app.shared.settle_setup(Err(Error::fail_closed("second")));
    assert_eq!(app.wait_setup().unwrap_err().to_string(), "first");
    done(&app, &dir);
  }

  #[test]
  fn js_string_prints_as_javascript_does() {
    let v: Value = serde_json::from_str(r#"{"a":31337,"b":"1","c":null,"d":true,"e":1.5,"f":1e21,"g":[1,null,"x"],"h":{},"i":31337.0,"j":1e-7,"k":123456789012345680000}"#).unwrap();
    let s = |k: &str| js_string(v.get(k));
    assert_eq!(s("a"), "31337");
    assert_eq!(s("b"), "1");
    assert_eq!(s("c"), "null");
    assert_eq!(s("d"), "true");
    assert_eq!(s("e"), "1.5");
    assert_eq!(s("f"), "1e+21");
    assert_eq!(s("g"), "1,,x");
    assert_eq!(s("h"), "[object Object]");
    assert_eq!(s("i"), "31337");
    assert_eq!(s("j"), "1e-7");
    assert_eq!(s("k"), "123456789012345680000");
    assert_eq!(s("zz"), "undefined");
  }
}
