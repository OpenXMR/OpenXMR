// SPDX-License-Identifier: GPL-3.0-or-later
//! Walks block ranges from an in-memory cursor to the latest block in chunks. The cursor starts at the configured
//! start block, so a restarted keeper rebuilds its view from the chain.
#![allow(clippy::arithmetic_side_effects)] // `Big` cannot overflow

use crate::big::big;
use crate::chain::Chain;
use crate::types::{Big, Res};

pub struct LogCursor {
  next: Big,
  chunk: Big,
}

impl LogCursor {
  pub fn new(start: Big, chunk: Big) -> LogCursor {
    LogCursor { next: start, chunk }
  }

  pub fn position(&self) -> &Big {
    &self.next
  }

  /// Calls `fetch(from, to)` for each chunk up to `latest` and advances only after a chunk succeeded, so a failure
  /// is retried from the same place.
  pub fn scan(&mut self, latest: &Big, fetch: &mut dyn FnMut(&Big, &Big) -> Res<()>) -> Res<()> {
    while self.next <= *latest {
      let end = &self.next + &self.chunk - big(1);
      let to = if end < *latest { end } else { latest.clone() };
      fetch(&self.next, &to)?;
      self.next = to + big(1);
    }
    Ok(())
  }
}

/// The latest block's number and timestamp.
pub fn latest_block(chain: &Chain) -> Res<(Big, Big)> {
  let b = chain.latest_block()?;
  Ok((b.number, b.timestamp))
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn walks_in_chunks_and_retries_a_failed_chunk_from_the_same_place() {
    let mut c = LogCursor::new(big(0), big(5));
    let mut seen: Vec<(u64, u64)> = Vec::new();
    let mut fail_once = true;
    let mut f = |a: &Big, b: &Big| -> Res<()> {
      if fail_once && *a == big(5) {
        fail_once = false;
        return Err("down".into());
      }
      seen.push((crate::big::to_u64(a).unwrap_or(0), crate::big::to_u64(b).unwrap_or(0)));
      Ok(())
    };
    assert!(c.scan(&big(12), &mut f).is_err());
    assert_eq!(c.position(), &big(5));
    assert!(c.scan(&big(12), &mut f).is_ok());
    assert_eq!(c.position(), &big(13));
    assert_eq!(seen, vec![(0, 4), (5, 9), (10, 12)]);
  }
}
