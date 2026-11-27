// SPDX-License-Identifier: GPL-3.0-or-later
//! TEST DRIVER, not part of the production image. It runs the same library code as `oxmr-keeper`, but one run at a
//! time on command, so that the Anvil integration tests (`test/*.test.ts`) can do what the TypeScript tests do with
//! `keeper.runOnce()`. Configuration: the same environment variables as the keeper; `DEPLOYMENTS_FILE` is read once.
//!
//! Commands, one per line on stdin; every answer is one JSON line on stdout:
//!   run                        one run of all tasks -> {"type":"run","ok":..,"calls":[..],"status":{..}}
//!   fail-block on|off          make `eth_getBlockByNumber` fail (the RPC is "down") or work again
//!   hook <signature>           after the next `eth_call` of that function: print {"type":"hook"} and wait for a line
//!   quit
//! `calls` lists the function name of every transaction the keeper tried to send so far (also those that failed
//! their simulation), like the `calls` of the TypeScript test harness.

use oxmr_keeper::abi::selector;
use oxmr_keeper::config::parse_config;
use oxmr_keeper::deployments::{needed_fields, parse_deployments};
use oxmr_keeper::keeper::assemble;
use oxmr_keeper::log::Logger;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::sync::{Arc, Mutex};

#[derive(Default)]
struct State {
  fail_block: bool,
  hook_selector: Option<[u8; 4]>,
}

fn say(v: &Value) {
  let out = std::io::stdout();
  let mut h = out.lock();
  let _ = writeln!(h, "{v}");
  let _ = h.flush();
}

fn main() {
  if let Err(m) = drive() {
    say(&json!({ "type": "error", "message": m }));
    std::process::exit(1);
  }
}

fn drive() -> Result<(), String> {
  let env: HashMap<String, String> = std::env::vars().collect();
  let cfg = parse_config(&env, &|p| std::fs::read_to_string(p)).map_err(|e| e.to_string())?;
  let dep_text = std::fs::read_to_string(&cfg.deployments_file).map_err(|e| e.to_string())?;
  let dep = parse_deployments(&dep_text, &needed_fields(&cfg)).map_err(|e| e.0)?;

  let state = Arc::new(Mutex::new(State::default()));
  let calls = Arc::new(Mutex::new(Vec::<String>::new()));
  let hook_state = state.clone();
  let hook: oxmr_keeper::rpc::Hook = Arc::new(move |method: &str, params: &Value, before: bool| {
    let mut s = hook_state.lock().map_err(|e| e.to_string())?;
    if before {
      if s.fail_block && method == "eth_getBlockByNumber" {
        return Err("rpc down".to_string());
      }
      return Ok(());
    }
    if method == "eth_call" {
      let data = params
        .get(0)
        .and_then(|p| p.get("data"))
        .and_then(Value::as_str)
        .unwrap_or("");
      if let Some(sel) = s.hook_selector {
        if data.starts_with(&format!("0x{}", hex::encode(sel))) {
          s.hook_selector = None;
          drop(s);
          say(&json!({ "type": "hook" }));
          let mut line = String::new();
          let _ = std::io::stdin().lock().read_line(&mut line); // the test does its part, then answers
        }
      }
    }
    Ok(())
  });
  let call_log = calls.clone();
  let observer: Box<dyn Fn(&str) + Send + Sync> = Box::new(move |name: &str| {
    if let Ok(mut c) = call_log.lock() {
      c.push(name.to_string());
    }
  });
  let mut keeper = assemble(cfg, dep, Logger::silent(), Some(hook), Some(observer))
    .map_err(|e| e.0)?
    .keeper;
  say(
    &json!({ "type": "ready", "address": keeper.ctx().sender.address().text(), "status": keeper.status_source().status().json }),
  );

  let stdin = std::io::stdin();
  loop {
    let mut line = String::new();
    if stdin.lock().read_line(&mut line).map_err(|e| e.to_string())? == 0 {
      return Ok(());
    }
    let line = line.trim();
    let (cmd, arg) = line.split_once(' ').unwrap_or((line, ""));
    match cmd {
      "run" => {
        let ok = keeper.run_once();
        let names = calls.lock().map(|c| c.clone()).unwrap_or_default();
        say(&json!({ "type": "run", "ok": ok, "calls": names, "status": keeper.status_source().status().json }));
      }
      "fail-block" => {
        if let Ok(mut s) = state.lock() {
          s.fail_block = arg == "on";
        }
        say(&json!({ "type": "ok" }));
      }
      "hook" => {
        if let Ok(mut s) = state.lock() {
          s.hook_selector = Some(selector(arg));
        }
        say(&json!({ "type": "ok" }));
      }
      "quit" => return Ok(()),
      _ => say(&json!({ "type": "error", "message": format!("unknown command: {cmd}") })),
    }
  }
}
