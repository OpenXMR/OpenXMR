// SPDX-License-Identifier: GPL-3.0-or-later
//! `oxmr-keeper`: the keeper process. Configuration from environment variables only (see README.md).
//! `oxmr-keeper healthcheck` asks the running process's `/health` (used by the container's HEALTHCHECK).

use oxmr_keeper::config::parse_config;
use oxmr_keeper::deployments::{needed_fields, wait_for_deployments};
use oxmr_keeper::keeper::{assemble, features_json};
use oxmr_keeper::log::Logger;
use oxmr_keeper::status::{healthcheck, start_status_server};
use serde_json::json;
use signal_hook::consts::{SIGINT, SIGTERM};
use signal_hook::iterator::Signals;
use std::collections::HashMap;
use std::process::ExitCode;
use std::sync::atomic::Ordering;

fn main() -> ExitCode {
  let env: HashMap<String, String> = std::env::vars_os()
    .map(|(k, v)| (k.to_string_lossy().into_owned(), v.to_string_lossy().into_owned()))
    .collect();
  if std::env::args().nth(1).as_deref() == Some("healthcheck") {
    let port = env
      .get("STATUS_PORT")
      .and_then(|p| p.trim().parse::<u16>().ok())
      .unwrap_or(7300);
    return if healthcheck(port) {
      ExitCode::SUCCESS
    } else {
      ExitCode::FAILURE
    };
  }
  let log = Logger::stdout();
  match run(&env, &log) {
    Ok(code) => code,
    Err(message) => {
      log.error("fatal", json!({ "message": message }));
      ExitCode::from(1)
    }
  }
}

fn run(env: &HashMap<String, String>, log: &Logger) -> Result<ExitCode, String> {
  let cfg = match parse_config(env, &|p| std::fs::read_to_string(p)) {
    Ok(c) => c,
    Err(e) => {
      log.error("refusing to start", json!({ "problems": e.problems }));
      return Ok(ExitCode::from(2));
    }
  };

  let dep =
    wait_for_deployments(&cfg.deployments_file, &needed_fields(&cfg), cfg.deployments_wait_ms).map_err(|e| e.0)?;
  let (status_port, status_host) = (cfg.status_port, cfg.status_host.clone());
  let features = features_json(&cfg);
  let assembly = assemble(cfg, dep, log.clone(), None, None).map_err(|e| e.0)?;
  let mut keeper = assembly.keeper;
  let _server = start_status_server(status_port, &status_host, keeper.status_source())?;
  log.info(
    "keeper started",
    json!({ "address": keeper.ctx().sender.address().text(), "chainId": assembly.chain_id, "port": status_port, "features": features }),
  );

  // SIGINT and SIGTERM: stop after the current run (including its pending receipt) has finished.
  let abort = keeper.abort_flag();
  let mut signals = Signals::new([SIGINT, SIGTERM]).map_err(|e| e.to_string())?;
  let signal_log = log.clone();
  std::thread::spawn(move || {
    if let Some(sig) = signals.forever().next() {
      let name = if sig == SIGINT { "SIGINT" } else { "SIGTERM" };
      signal_log.info("shutting down", json!({ "signal": name }));
      abort.store(true, Ordering::SeqCst);
    }
  });

  keeper.run_loop();
  Ok(ExitCode::SUCCESS)
}
