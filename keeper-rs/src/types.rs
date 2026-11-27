// SPDX-License-Identifier: GPL-3.0-or-later
use std::fmt;

/// Unbounded signed integer: the TypeScript keeper does its money maths in `bigint`, so this does too.
pub type Big = num_bigint::BigInt;

/// The error of this crate: a message. Its text is what a failed task puts into `lastError`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Error(pub String);

impl fmt::Display for Error {
  fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
    f.write_str(&self.0)
  }
}

impl std::error::Error for Error {}

impl From<String> for Error {
  fn from(s: String) -> Self {
    Error(s)
  }
}

impl From<&str> for Error {
  fn from(s: &str) -> Self {
    Error(s.to_string())
  }
}

pub type Res<T> = Result<T, Error>;

/// `Err(Error(message))`.
pub fn fail<T>(message: impl Into<String>) -> Res<T> {
  Err(Error(message.into()))
}
