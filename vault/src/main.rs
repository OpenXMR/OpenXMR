// SPDX-License-Identifier: GPL-3.0-or-later
//! oxmr-vault: the vault daemon of the OPEN XMR PriFi bridge. See README.md.
//!
//! One daemon runs next to each signer process and serves only that process. Requests are handled one
//! at a time, in the order they arrive: there is no concurrent access to the key share, the books or a
//! signing attempt.

mod api;
mod config;
mod error;
mod keyimage;
mod keys;
mod recovery;
mod sign;
mod store;
mod tx;
mod vault;

use std::{
  collections::HashMap,
  io::{IsTerminal as _, Read as _, Write as _},
  net::{SocketAddr, TcpStream},
  process::ExitCode,
  time::Duration,
};

use serde_json::{json, Value};
use subtle::ConstantTimeEq as _;

use crate::{error::Error, vault::Vault};

const MAX_BODY: u64 = 4 * 1024 * 1024;

fn log_line(level: &str, message: &str, fields: Value) {
  eprintln!("{}", json!({ "level": level, "msg": message, "fields": fields }));
}

fn authorised(request: &tiny_http::Request, token: &str) -> bool {
  let expected = format!("Bearer {token}");
  request
    .headers()
    .iter()
    .any(|h| h.field.equiv("Authorization") && bool::from(h.value.as_str().as_bytes().ct_eq(expected.as_bytes())))
}

fn respond(request: tiny_http::Request, status: u16, body: &Value) {
  let mut response = tiny_http::Response::from_string(body.to_string()).with_status_code(status);
  if let Ok(header) = tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"application/json"[..]) {
    response = response.with_header(header);
  }
  // A caller that went away is not an error of the daemon.
  let _ = request.respond(response);
}

fn error_body(e: &Error) -> Value {
  json!({ "error": { "code": e.code(), "message": e.message() } })
}

/// `oxmr-vault healthcheck`: asks the running daemon on this machine for /health (for container health checks).
fn healthcheck(listen: SocketAddr) -> bool {
  let target = SocketAddr::from(([127, 0, 0, 1], listen.port()));
  let Ok(mut stream) = TcpStream::connect_timeout(&target, Duration::from_secs(3)) else {
    return false;
  };
  let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
  if stream
    .write_all(b"GET /health HTTP/1.0\r\nHost: localhost\r\n\r\n")
    .is_err()
  {
    return false;
  }
  // The status line is enough; the server may keep the connection open.
  let mut head = [0u8; 12];
  if stream.read_exact(&mut head).is_err() {
    return false;
  }
  head.starts_with(b"HTTP/1.") && head.ends_with(b" 200")
}

fn main() -> ExitCode {
  let env: HashMap<String, String> = std::env::vars().collect();
  if std::env::args().nth(1).as_deref() == Some("healthcheck") {
    let listen = env
      .get("VAULT_LISTEN")
      .and_then(|v| v.trim().parse::<SocketAddr>().ok());
    let listen = listen.unwrap_or_else(|| SocketAddr::from(([127, 0, 0, 1], 7400)));
    return if healthcheck(listen) {
      ExitCode::SUCCESS
    } else {
      ExitCode::from(1)
    };
  }
  // The offline commands for a recovery key on paper (see recovery.rs). They need neither the node
  // nor the API token.
  let args: Vec<String> = std::env::args().skip(1).collect();
  if let Some((command, rest)) = args.split_first() {
    if !recovery::COMMANDS.contains(&command.as_str()) {
      eprintln!("oxmr-vault: unknown command; without a command the daemon starts");
      return ExitCode::from(2);
    }
    let stdout = std::io::stdout();
    let stdout_is_terminal = stdout.is_terminal();
    return ExitCode::from(recovery::run(
      command,
      rest,
      &env,
      &mut recovery::Streams {
        stdin: &mut std::io::stdin().lock(),
        stdout: &mut stdout.lock(),
        stderr: &mut std::io::stderr().lock(),
        stdout_is_terminal,
      },
    ));
  }
  let read_file = |path: &str| std::fs::read_to_string(path).map_err(|e| e.to_string());
  let cfg = match config::load(&env, &read_file) {
    Ok(cfg) => cfg,
    Err(problems) => {
      log_line("error", "configuration refused", json!({ "problems": problems }));
      return ExitCode::from(2);
    }
  };
  let debug = cfg.debug;
  let listen = cfg.listen;
  let token = cfg.api_token.clone();

  let runtime = match tokio::runtime::Builder::new_current_thread().enable_all().build() {
    Ok(runtime) => runtime,
    Err(e) => {
      log_line("error", "cannot start the runtime", json!({ "err": e.to_string() }));
      return ExitCode::from(1);
    }
  };
  let mut vault = match Vault::open(cfg) {
    Ok(vault) => vault,
    Err(e) => {
      log_line("error", "cannot open the vault", json!({ "err": e.to_string() }));
      return ExitCode::from(1);
    }
  };
  let server = match tiny_http::Server::http(listen) {
    Ok(server) => server,
    Err(e) => {
      log_line(
        "error",
        "cannot listen",
        json!({ "listen": listen.to_string(), "err": e.to_string() }),
      );
      return ExitCode::from(1);
    }
  };
  log_line(
    "info",
    "oxmr-vault started",
    json!({ "listen": listen.to_string(), "hasKey": vault.keys.is_some(), "version": env!("CARGO_PKG_VERSION") }),
  );

  for mut request in server.incoming_requests() {
    let path = request.url().split('?').next().unwrap_or_default().to_owned();
    if path == "/health" {
      respond(request, 200, &json!({ "ok": true }));
      continue;
    }
    if !authorised(&request, token.as_str()) {
      respond(request, 401, &error_body(&Error::Unauthorized));
      continue;
    }
    if *request.method() != tiny_http::Method::Post {
      respond(
        request,
        405,
        &json!({ "error": { "code": "method", "message": "use POST" } }),
      );
      continue;
    }
    let mut raw = Vec::new();
    let read = request
      .as_reader()
      .take(MAX_BODY.saturating_add(1))
      .read_to_end(&mut raw);
    let parsed = match read {
      Ok(n) if u64::try_from(n).is_ok_and(|n| n <= MAX_BODY) => {
        if raw.is_empty() {
          Ok(json!({}))
        } else {
          serde_json::from_slice::<Value>(&raw).map_err(|_| Error::BadRequest("the body is not JSON".to_owned()))
        }
      }
      Ok(_) => Err(Error::BadRequest("the body is too large".to_owned())),
      Err(_) => Err(Error::BadRequest("the body could not be read".to_owned())),
    };
    let result = match parsed {
      Ok(body) => runtime.block_on(vault.handle(&path, &body)),
      Err(e) => Err(e),
    };
    match result {
      Ok(value) => {
        if debug {
          log_line("debug", "request served", json!({ "path": path }));
        }
        respond(request, 200, &value);
      }
      Err(e) => {
        // Error messages are built from public values only (see error.rs).
        log_line(
          if e.status() >= 500 { "error" } else { "warn" },
          "request refused",
          json!({ "path": path, "code": e.code(), "message": e.message() }),
        );
        respond(request, e.status(), &error_body(&e));
      }
    }
  }
  ExitCode::SUCCESS
}
