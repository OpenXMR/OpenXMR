// SPDX-License-Identifier: GPL-3.0-or-later
//! One error type for the whole daemon. Every variant maps to an HTTP status and a short machine code.
//! Messages never contain key material: they are built from public values only.

use std::fmt;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
  /// The caller did not present the API token.
  Unauthorized,
  /// The request is malformed.
  BadRequest(String),
  /// The daemon is not in the state the call needs (no key yet, not synchronised, ...).
  NotReady(&'static str, String),
  /// The daemon understood the request and will not do it. The code tells the caller why.
  Refused(&'static str, String),
  /// The Monero node failed or answered something unusable.
  Node(String),
  /// A bug or a broken data directory. Fail closed.
  Internal(String),
}

pub type Result<T> = std::result::Result<T, Error>;

impl Error {
  pub fn status(&self) -> u16 {
    match self {
      Error::Unauthorized => 401,
      Error::BadRequest(_) => 400,
      Error::NotReady(..) => 409,
      Error::Refused(..) => 422,
      Error::Node(_) => 502,
      Error::Internal(_) => 500,
    }
  }

  pub fn code(&self) -> &'static str {
    match self {
      Error::Unauthorized => "unauthorized",
      Error::BadRequest(_) => "bad-request",
      Error::NotReady(code, _) | Error::Refused(code, _) => code,
      Error::Node(_) => "node",
      Error::Internal(_) => "internal",
    }
  }

  pub fn message(&self) -> String {
    match self {
      Error::Unauthorized => "missing or wrong API token".to_owned(),
      Error::BadRequest(m) | Error::NotReady(_, m) | Error::Refused(_, m) | Error::Node(m) | Error::Internal(m) => {
        m.clone()
      }
    }
  }
}

impl fmt::Display for Error {
  fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
    write!(f, "{}: {}", self.code(), self.message())
  }
}

impl std::error::Error for Error {}

pub fn bad(message: impl Into<String>) -> Error {
  Error::BadRequest(message.into())
}

pub fn refused(code: &'static str, message: impl Into<String>) -> Error {
  Error::Refused(code, message.into())
}

pub fn not_ready(code: &'static str, message: impl Into<String>) -> Error {
  Error::NotReady(code, message.into())
}

pub fn internal(message: impl Into<String>) -> Error {
  Error::Internal(message.into())
}

pub fn node(e: impl fmt::Display) -> Error {
  Error::Node(e.to_string())
}
