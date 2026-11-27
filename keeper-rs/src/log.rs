// SPDX-License-Identifier: GPL-3.0-or-later
//! Structured JSON logs, one object per line on stdout: `{"time":..,"level":..,"msg":..,<fields>}`.

use crate::time::{iso, now_ms};
use serde_json::{Map, Value};
use std::io::Write;
use std::sync::Arc;

type Sink = Arc<dyn Fn(&str) + Send + Sync>;

#[derive(Clone)]
pub struct Logger {
  sink: Option<Sink>,
}

/// One log line for the given time, in the key order of the TypeScript keeper: time, level, msg, then the fields.
pub fn line(time: &str, level: &str, msg: &str, fields: Value) -> String {
  let mut m = Map::new();
  m.insert("time".into(), Value::String(time.into()));
  m.insert("level".into(), Value::String(level.into()));
  m.insert("msg".into(), Value::String(msg.into()));
  if let Value::Object(f) = fields {
    for (k, v) in f {
      m.insert(k, v);
    }
  }
  Value::Object(m).to_string()
}

impl Logger {
  /// Lines go to stdout.
  pub fn stdout() -> Logger {
    Logger {
      sink: Some(Arc::new(|l: &str| {
        let out = std::io::stdout();
        let mut h = out.lock();
        let _ = writeln!(h, "{l}");
        let _ = h.flush();
      })),
    }
  }

  /// Lines go to `f` (used by tests).
  pub fn to(f: impl Fn(&str) + Send + Sync + 'static) -> Logger {
    Logger {
      sink: Some(Arc::new(f)),
    }
  }

  pub fn silent() -> Logger {
    Logger { sink: None }
  }

  fn emit(&self, level: &str, msg: &str, fields: Value) {
    if let Some(s) = &self.sink {
      s(&line(&iso(now_ms()), level, msg, fields));
    }
  }

  pub fn info(&self, msg: &str, fields: Value) {
    self.emit("info", msg, fields);
  }
  pub fn warn(&self, msg: &str, fields: Value) {
    self.emit("warn", msg, fields);
  }
  pub fn error(&self, msg: &str, fields: Value) {
    self.emit("error", msg, fields);
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use serde_json::json;

  #[test]
  fn keys_come_in_the_documented_order() {
    let l = line(
      "2026-01-01T00:00:00.000Z",
      "info",
      "order executed",
      json!({ "id": "7", "hash": "0xab" }),
    );
    assert_eq!(
      l,
      r#"{"time":"2026-01-01T00:00:00.000Z","level":"info","msg":"order executed","id":"7","hash":"0xab"}"#
    );
  }
}
