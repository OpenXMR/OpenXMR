// SPDX-License-Identifier: GPL-3.0-or-later
//! The one HTTP client of the signer (vault daemon, monerod, wallet RPC, EVM JSON-RPC, peers).
//!
//! `Http` is the port; unit tests put a scripted implementation in its place (the `fetchImpl` of the
//! TypeScript signer). `UreqHttp` is the real one: blocking, with a timeout for the whole exchange, and
//! it gives up the logic lock while it waits (`rt::blocking`).

use crate::rt;
use std::io::Read;
use std::sync::Arc;
use std::time::Duration;

#[derive(Debug, Clone)]
pub struct HttpRequest {
  /// "GET" or "POST".
  pub method: String,
  pub url: String,
  pub headers: Vec<(String, String)>,
  pub body: Option<String>,
  /// Limit for the whole exchange, milliseconds.
  pub timeout_ms: u64,
}

impl HttpRequest {
  pub fn get(url: &str, timeout_ms: u64) -> HttpRequest {
    HttpRequest {
      method: "GET".to_string(),
      url: url.to_string(),
      headers: Vec::new(),
      body: None,
      timeout_ms,
    }
  }
  /// A POST with `content-type: application/json`.
  pub fn post_json(url: &str, body: String, timeout_ms: u64) -> HttpRequest {
    HttpRequest {
      method: "POST".to_string(),
      url: url.to_string(),
      headers: vec![("content-type".to_string(), "application/json".to_string())],
      body: Some(body),
      timeout_ms,
    }
  }
  pub fn header(mut self, name: &str, value: &str) -> HttpRequest {
    self.headers.push((name.to_string(), value.to_string()));
    self
  }
}

#[derive(Debug, Clone)]
pub struct HttpResponse {
  pub status: u16,
  pub body: String,
}

/// `Err` carries the reason when there is no HTTP answer at all (connection, timeout, unreadable body).
/// An answer with any status code is `Ok`.
pub trait Http: Send + Sync {
  fn send(&self, request: &HttpRequest) -> Result<HttpResponse, String>;
}

/// Largest answer body that is read (a peer request may carry up to 64 MiB).
const MAX_BODY: u64 = 128 * 1024 * 1024;

pub struct UreqHttp;

impl Http for UreqHttp {
  fn send(&self, request: &HttpRequest) -> Result<HttpResponse, String> {
    rt::blocking(|| {
      let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_millis(request.timeout_ms))
        .build();
      let mut call = agent.request(&request.method, &request.url);
      for (name, value) in &request.headers {
        call = call.set(name, value);
      }
      let answer = match &request.body {
        Some(body) => call.send_string(body),
        None => call.call(),
      };
      let response = match answer {
        Ok(r) => r,
        Err(ureq::Error::Status(_, r)) => r,
        Err(ureq::Error::Transport(t)) => return Err(t.to_string()),
      };
      let status = response.status();
      let mut bytes = Vec::new();
      response
        .into_reader()
        .take(MAX_BODY)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("reading the answer failed: {e}"))?;
      // As `Response.text()`: bytes that are not UTF-8 become replacement characters.
      let body = String::from_utf8_lossy(&bytes).into_owned();
      Ok(HttpResponse { status, body })
    })
  }
}

pub fn default_http() -> Arc<dyn Http> {
  Arc::new(UreqHttp)
}
