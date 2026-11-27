// SPDX-License-Identifier: GPL-3.0-or-later
//! Structured JSON logs, one object per line. Secrets registered with `add_secret` are removed from
//! every line before it is written, so that a key can never reach a log even through an error text.
//!
//! A line is `{"ts", "level", "msg", ...base fields, ...fields}`. Fields are given as a JSON object
//! (`serde_json::json!({...})`) or `Value::Null` for none; an error goes in as `Error::to_log_value()`
//! where the TypeScript signer passed the error object, or as its text where it passed `errMsg(e)`.

use crate::util::{to_json, Obj};
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::io::Write;
use std::sync::{Arc, Mutex, PoisonError};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Level {
  Debug,
  Info,
  Warn,
  Error,
}

pub const LEVELS: [&str; 4] = ["debug", "info", "warn", "error"];

impl Level {
  pub fn parse(text: &str) -> Option<Level> {
    match text {
      "debug" => Some(Level::Debug),
      "info" => Some(Level::Info),
      "warn" => Some(Level::Warn),
      "error" => Some(Level::Error),
      _ => None,
    }
  }
  pub fn as_str(self) -> &'static str {
    match self {
      Level::Debug => "debug",
      Level::Info => "info",
      Level::Warn => "warn",
      Level::Error => "error",
    }
  }
}

pub type Sink = Arc<dyn Fn(&str) + Send + Sync>;

struct Shared {
  level: Level,
  sink: Sink,
  secrets: Mutex<BTreeSet<String>>,
}

#[derive(Clone)]
pub struct Logger {
  shared: Arc<Shared>,
  base: Obj,
}

/// Days since 1970-01-01 -> (year, month, day), proleptic Gregorian calendar.
fn civil_from_days(days: i64) -> (i64, i64, i64) {
  let z = days.saturating_add(719_468);
  let era = z.div_euclid(146_097);
  let doe = z.rem_euclid(146_097);
  let yoe = (doe
    .saturating_sub(doe / 1_460)
    .saturating_add(doe / 36_524)
    .saturating_sub(doe / 146_096))
    / 365;
  let doy = doe.saturating_sub(
    (365i64.saturating_mul(yoe))
      .saturating_add(yoe / 4)
      .saturating_sub(yoe / 100),
  );
  let mp = (5i64.saturating_mul(doy).saturating_add(2)) / 153;
  let day = doy
    .saturating_sub((153i64.saturating_mul(mp).saturating_add(2)) / 5)
    .saturating_add(1);
  let month = if mp < 10 {
    mp.saturating_add(3)
  } else {
    mp.saturating_sub(9)
  };
  let year = yoe
    .saturating_add(era.saturating_mul(400))
    .saturating_add(i64::from(month <= 2));
  (year, month, day)
}

/// Milliseconds since the Unix epoch as `2026-11-27T12:34:56.789Z` (JavaScript `toISOString`).
pub fn iso_time(ms: i64) -> String {
  let secs = ms.div_euclid(1000);
  let millis = ms.rem_euclid(1000);
  let (year, month, day) = civil_from_days(secs.div_euclid(86_400));
  let rem = secs.rem_euclid(86_400);
  format!(
    "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{millis:03}Z",
    rem / 3600,
    (rem % 3600) / 60,
    rem % 60
  )
}

fn stdout_sink() -> Sink {
  Arc::new(|line: &str| {
    let mut out = std::io::stdout().lock();
    let _ = out.write_all(line.as_bytes());
    let _ = out.write_all(b"\n");
    let _ = out.flush();
  })
}

impl Logger {
  /// `sink` receives each finished line; `None` writes to standard output.
  pub fn new(level: Level, sink: Option<Sink>) -> Logger {
    Logger {
      shared: Arc::new(Shared {
        level,
        sink: sink.unwrap_or_else(stdout_sink),
        secrets: Mutex::new(BTreeSet::new()),
      }),
      base: Obj::new(),
    }
  }

  fn redact(&self, line: String) -> String {
    let secrets = self.shared.secrets.lock().unwrap_or_else(PoisonError::into_inner);
    let mut out = line;
    for s in secrets.iter() {
      if out.contains(s.as_str()) {
        out = out.replace(s.as_str(), "[redacted]");
      }
    }
    out
  }

  fn write(&self, level: Level, msg: &str, fields: Value) {
    if level < self.shared.level {
      return;
    }
    let now = (crate::rt::system_clock())();
    let mut entry = Obj::new();
    entry.insert("ts".to_string(), json!(iso_time(now)));
    entry.insert("level".to_string(), json!(level.as_str()));
    entry.insert("msg".to_string(), json!(msg));
    for (k, v) in &self.base {
      entry.insert(k.clone(), v.clone());
    }
    if let Value::Object(map) = fields {
      for (k, v) in map {
        entry.insert(k, v);
      }
    }
    let line = to_json(&Value::Object(entry));
    (self.shared.sink)(&self.redact(line));
  }

  pub fn debug(&self, msg: &str, fields: Value) {
    self.write(Level::Debug, msg, fields);
  }
  pub fn info(&self, msg: &str, fields: Value) {
    self.write(Level::Info, msg, fields);
  }
  pub fn warn(&self, msg: &str, fields: Value) {
    self.write(Level::Warn, msg, fields);
  }
  pub fn error(&self, msg: &str, fields: Value) {
    self.write(Level::Error, msg, fields);
  }

  /// A logger that adds `fields` to every line. It shares level, sink and secrets with its parent.
  pub fn child(&self, fields: Value) -> Logger {
    let mut base = self.base.clone();
    if let Value::Object(map) = fields {
      for (k, v) in map {
        base.insert(k, v);
      }
    }
    Logger {
      shared: Arc::clone(&self.shared),
      base,
    }
  }

  /// Registers a secret in every spelling a key could take in a message: with and without `0x`,
  /// either case. Secrets shorter than 8 characters are ignored.
  pub fn add_secret(&self, secret: &str) {
    let bare = if secret.len() >= 2
      && secret.is_char_boundary(2)
      && secret.get(..2).is_some_and(|p| p.eq_ignore_ascii_case("0x"))
    {
      secret.get(2..).unwrap_or(secret)
    } else {
      secret
    };
    if bare.chars().count() < 8 {
      return;
    }
    let mut secrets = self.shared.secrets.lock().unwrap_or_else(PoisonError::into_inner);
    secrets.insert(bare.to_string());
    secrets.insert(bare.to_lowercase());
    secrets.insert(bare.to_uppercase());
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

  fn capture(level: Level) -> (Logger, Arc<Mutex<Vec<String>>>) {
    let lines = Arc::new(Mutex::new(Vec::new()));
    let sink_lines = Arc::clone(&lines);
    let sink: Sink = Arc::new(move |line: &str| sink_lines.lock().unwrap().push(line.to_string()));
    (Logger::new(level, Some(sink)), lines)
  }

  #[test]
  fn iso_time_matches_javascript() {
    assert_eq!(iso_time(0), "1970-01-01T00:00:00.000Z");
    assert_eq!(iso_time(1_700_000_000_123), "2023-11-14T22:13:20.123Z");
    assert_eq!(iso_time(951_782_400_000), "2000-02-29T00:00:00.000Z");
    assert_eq!(iso_time(1_798_761_599_999), "2026-12-31T23:59:59.999Z");
  }

  #[test]
  fn lines_levels_children_and_redaction() {
    let (log, lines) = capture(Level::Info);
    log.debug("hidden", Value::Null);
    let child = log.child(json!({ "part": "x" }));
    log.add_secret("0xAbCdEf0123456789");
    child.warn("careful", json!({ "n": 5, "key": "the key is abcdef0123456789 or ABCDEF0123456789 or AbCdEf0123456789", "err": crate::error::Error::refusal("bound", "no").to_log_value() }));
    let got = lines.lock().unwrap().clone();
    assert_eq!(got.len(), 1);
    let v: Value = serde_json::from_str(&got[0]).unwrap();
    assert_eq!(v["level"], "warn");
    assert_eq!(v["msg"], "careful");
    assert_eq!(v["part"], "x");
    assert_eq!(v["n"], 5);
    assert_eq!(v["key"], "the key is [redacted] or [redacted] or [redacted]");
    assert_eq!(
      v["err"],
      json!({ "name": "PeerRefusal", "message": "no", "code": "bound" })
    );
    assert!(got[0].starts_with("{\"ts\":\""));
    log.add_secret("short");
    log.info("short stays", Value::Null);
    assert!(lines.lock().unwrap()[1].contains("short stays"));
  }
}
