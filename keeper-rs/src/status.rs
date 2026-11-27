// SPDX-License-Identifier: GPL-3.0-or-later
//! `GET /status` returns the keeper state as JSON; `GET /health` returns 200 when healthy, 503 otherwise.
//! Port of `keeper/src/status.ts`.

use crate::keeper::StatusSource;
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::Arc;
use std::time::Duration;
use tiny_http::{Header, Method, Response, Server};

/// `(status code, body)` for a request.
pub fn answer(method_is_get: bool, url: &str, source: &StatusSource) -> (u16, Value) {
  if !method_is_get {
    return (405, json!({ "error": "method not allowed" }));
  }
  let path = url.split('?').next().unwrap_or("");
  match path {
    "/status" => (200, source.status().json),
    "/health" => {
      let healthy = source.status().healthy;
      (if healthy { 200 } else { 503 }, json!({ "healthy": healthy }))
    }
    _ => (404, json!({ "error": "not found" })),
  }
}

/// Starts the server on its own thread. The error is the reason the port could not be opened.
pub fn start_status_server(port: u16, host: &str, source: StatusSource) -> Result<Arc<Server>, String> {
  let server = Arc::new(Server::http((host, port)).map_err(|e| e.to_string())?);
  let worker = server.clone();
  std::thread::spawn(move || {
    for request in worker.incoming_requests() {
      let (code, body) = answer(*request.method() == Method::Get, request.url(), &source);
      let mut response = Response::from_string(body.to_string()).with_status_code(code);
      if let Ok(h) = Header::from_bytes(&b"content-type"[..], &b"application/json"[..]) {
        response = response.with_header(h);
      }
      let _ = request.respond(response);
    }
  });
  Ok(server)
}

/// The container's health check: asks the local `/health`. True when the answer is 200.
pub fn healthcheck(port: u16) -> bool {
  let Some(addr) = ("127.0.0.1", port).to_socket_addrs().ok().and_then(|mut a| a.next()) else {
    return false;
  };
  let Ok(mut s) = TcpStream::connect_timeout(&addr, Duration::from_secs(3)) else {
    return false;
  };
  let _ = s.set_read_timeout(Some(Duration::from_secs(3)));
  if s.write_all(b"GET /health HTTP/1.0\r\nHost: 127.0.0.1\r\n\r\n").is_err() {
    return false;
  }
  let mut text = String::new();
  let _ = s.read_to_string(&mut text);
  text.lines().next().is_some_and(|l| l.contains(" 200"))
}
