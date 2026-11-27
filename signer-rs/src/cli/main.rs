// SPDX-License-Identifier: GPL-3.0-or-later
//! Commands of the signer (port of `signer/src/cli/main.ts`):
//!
//! ```text
//!   start        setup if needed, then run (the container command)
//!   setup        only the key ceremony; prints vault address, public spend key and private view key
//!   run          only the run phase; fails when setup was never completed
//!   admin ...    operator commands (cli/admin.rs)
//!   recover ...  recovery with the offline key: its bridge address, admin messages, the sweep (cli/recover.rs)
//!   healthcheck  exit code 0 when the local daemon reports healthy (used by the container)
//! ```

use crate::app::{App, AppOptions, Mode};
use crate::cli::admin::admin;
use crate::cli::recover::recover;
use crate::cli::setup::wait_for_peers;
use crate::config::{load_config_from, Env};
use crate::error::{Error, Result};
use crate::http::{Http, HttpRequest, UreqHttp};
use crate::rt;
use crate::util::to_json_pretty;
use serde_json::json;
use signal_hook::consts::{SIGINT, SIGTERM};
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

pub const USAGE: &str = "usage: oxmr-signer <start | setup | run | admin <command> | recover <command> | healthcheck>";

fn print(line: &str) {
  let mut out = std::io::stdout().lock();
  let _ = out.write_all(line.as_bytes());
  let _ = out.write_all(b"\n");
  let _ = out.flush();
}

fn print_error(line: &str) {
  let mut out = std::io::stderr().lock();
  let _ = out.write_all(line.as_bytes());
  let _ = out.write_all(b"\n");
  let _ = out.flush();
}

/// A flag that becomes true at the first `signal`. A second one ends the process the default way, as
/// it did once the `process.once` listener of main.ts was gone.
fn once(signal: i32) -> Result<Arc<AtomicBool>> {
  let flag = Arc::new(AtomicBool::new(false));
  let failed = |e: std::io::Error| Error::other(format!("cannot listen for signal {signal}: {e}"));
  signal_hook::flag::register_conditional_default(signal, Arc::clone(&flag)).map_err(failed)?;
  signal_hook::flag::register(signal, Arc::clone(&flag)).map_err(failed)?;
  Ok(flag)
}

fn run(command: &str, args: &[String], env: &Env) -> Result<i32> {
  if command == "healthcheck" {
    // /^\d+$/
    let port = env
      .get("API_PORT")
      .map(String::as_str)
      .filter(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
      .unwrap_or("7100");
    let res = UreqHttp
      .send(&HttpRequest::get(&format!("http://127.0.0.1:{port}/health"), 5_000))
      .map_err(Error::other)?;
    return Ok(if res.status == 200 { 0 } else { 1 });
  }
  #[cfg(feature = "harness")]
  if command == "harness-vault" {
    return Ok(crate::harness::harness_vault());
  }
  let rest = args.get(1..).unwrap_or(&[]);
  if command == "admin" {
    return Ok(admin(rest, env, &print));
  }
  if command == "recover" {
    let read_stdin = || {
      let mut bytes = Vec::new();
      let _ = std::io::stdin().lock().read_to_end(&mut bytes);
      String::from_utf8_lossy(&bytes).into_owned()
    };
    return Ok(recover(rest, env, &print, &read_stdin));
  }
  let Some(mode) = Mode::parse(command) else {
    print(USAGE);
    return Ok(if command == "--help" || command == "help" { 0 } else { 1 });
  };

  let cfg = load_config_from(env)?;
  // This thread runs signer logic too (the wait for the peers after a ceremony).
  let _logic = rt::enter();
  let app = App::new(
    cfg,
    AppOptions {
      mode: Some(mode),
      ..AppOptions::default()
    },
  )?;
  app.start()?;
  if mode == Mode::Setup {
    let done = (|| -> Result<i32> {
      let keys = app.wait_setup()?;
      print(&to_json_pretty(
        &json!({ "vaultAddress": keys.address, "spendPub": format!("0x{}", keys.spend_pub), "viewPriv": format!("0x{}", keys.view_priv) }),
      ));
      // The other signers still need this one's answers to finish their own ceremony.
      if !wait_for_peers(&app.ctx, 300_000) {
        print_error("warning: not every peer reported the end of its ceremony");
      }
      Ok(0)
    })();
    app.stop()?;
    return done;
  }
  let (term, int) = (once(SIGTERM)?, once(SIGINT)?);
  while !term.load(Ordering::SeqCst) && !int.load(Ordering::SeqCst) {
    rt::sleep_ms(100);
  }
  app.stop()?;
  Ok(0)
}

pub fn main(args: &[String], env: &Env) -> i32 {
  let command = args.first().map_or("start", String::as_str);
  match run(command, args, env) {
    Ok(code) => code,
    // A ConfigError lists variable names only; no value of a variable is ever printed.
    Err(e @ Error::Config(_)) => {
      print_error(&e.to_string());
      1
    }
    Err(e) => {
      print_error(&format!("error: {e}"));
      1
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

  fn run_main(args: &[&str], env: &[(&str, &str)]) -> i32 {
    let args: Vec<String> = args.iter().map(|a| (*a).to_string()).collect();
    let env: Env = env.iter().map(|(k, v)| ((*k).to_string(), (*v).to_string())).collect();
    main(&args, &env)
  }

  #[test]
  fn an_unknown_command_gives_the_usage_and_exit_code_1_and_help_gives_0() {
    assert_eq!(run_main(&["--help"], &[]), 0);
    assert_eq!(run_main(&["help"], &[]), 0);
    assert_eq!(run_main(&["version"], &[]), 1);
    assert_eq!(run_main(&["Start"], &[]), 1);
    assert_eq!(
      USAGE,
      "usage: oxmr-signer <start | setup | run | admin <command> | recover <command> | healthcheck>"
    );
  }

  #[test]
  fn the_daemon_does_not_start_on_an_invalid_configuration() {
    // No command is `start`.
    assert_eq!(run_main(&[], &[]), 1);
    assert_eq!(run_main(&["run"], &[("THRESHOLD", "1")]), 1);
    let err = run("setup", &["setup".to_string()], &Env::new()).unwrap_err();
    assert_eq!(err.name(), "ConfigError");
  }

  #[test]
  fn healthcheck_fails_when_nothing_answers() {
    // Port 1 of the loopback interface: nothing listens there.
    assert_eq!(run_main(&["healthcheck"], &[("API_PORT", "1")]), 1);
  }
}
