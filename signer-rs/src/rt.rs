// SPDX-License-Identifier: GPL-3.0-or-later
//! How the daemon runs its logic on several threads with the guarantees of the TypeScript signer.
//!
//! The TypeScript signer ran on one thread: between two `await`s no other code could run, and its money
//! paths were written and reviewed with that in mind. This port keeps the rule. All signer logic runs
//! under one process-wide lock (`enter`); the lock is given up only while a thread waits for something
//! outside the process (`blocking`: an HTTP call, a sleep, waiting for the vault lock). So code between
//! two outside calls is atomic, exactly as it was between two `await`s.
//!
//! Unit tests run on one thread and never take the lock; every function here then does the plain thing.

use std::cell::Cell;
use std::collections::VecDeque;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

/// Wall clock in milliseconds; replaced by a fake in unit tests.
pub type Clock = Arc<dyn Fn() -> i64 + Send + Sync>;

pub fn system_clock() -> Clock {
  Arc::new(|| {
    let now = std::time::SystemTime::now()
      .duration_since(std::time::UNIX_EPOCH)
      .unwrap_or(Duration::ZERO);
    i64::try_from(now.as_millis()).unwrap_or(i64::MAX)
  })
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
  m.lock().unwrap_or_else(PoisonError::into_inner)
}

struct Gil {
  held: Mutex<bool>,
  free: Condvar,
}
static GIL: Gil = Gil {
  held: Mutex::new(false),
  free: Condvar::new(),
};

thread_local! {
  /// How many `enter` guards this thread holds (0: it does not hold the logic lock).
  static DEPTH: Cell<u32> = const { Cell::new(0) };
}

fn acquire() {
  let mut held = lock(&GIL.held);
  while *held {
    held = GIL.free.wait(held).unwrap_or_else(PoisonError::into_inner);
  }
  *held = true;
}

fn release() {
  *lock(&GIL.held) = false;
  GIL.free.notify_one();
}

/// Holds the logic lock for the current thread until dropped. Nested calls are counted.
pub struct LogicGuard(());

/// Takes the logic lock. Every daemon thread that runs signer logic (a task loop, an HTTP request)
/// calls this first.
pub fn enter() -> LogicGuard {
  DEPTH.with(|d| {
    if d.get() == 0 {
      acquire();
    }
    d.set(d.get().saturating_add(1));
  });
  LogicGuard(())
}

impl Drop for LogicGuard {
  fn drop(&mut self) {
    DEPTH.with(|d| {
      let left = d.get().saturating_sub(1);
      d.set(left);
      if left == 0 {
        release();
      }
    });
  }
}

/// True when the current thread holds the logic lock (it is a daemon thread, not a unit test).
pub fn in_logic() -> bool {
  DEPTH.with(|d| d.get() > 0)
}

/// Runs `f` (something that waits for the outside world) without the logic lock, then takes it again.
/// Every HTTP call and every sleep goes through here. A no-op wrapper when the lock is not held.
pub fn blocking<T>(f: impl FnOnce() -> T) -> T {
  let depth = DEPTH.with(|d| d.replace(0));
  if depth > 0 {
    release();
  }
  let out = f();
  if depth > 0 {
    acquire();
    DEPTH.with(|d| d.set(depth));
  }
  out
}

pub fn sleep_ms(ms: u64) {
  blocking(|| std::thread::sleep(Duration::from_millis(ms)));
}

/// Runs the jobs and returns their results in the order of the jobs (`Promise.all`).
///
/// In the daemon (the caller holds the logic lock) every job runs on its own thread under the logic
/// lock, so the jobs interleave only at their outside calls. Without the lock (unit tests) the jobs run
/// one after another in order.
pub fn parallel<'a, T: Send + 'a>(jobs: Vec<Box<dyn FnOnce() -> T + Send + 'a>>) -> Vec<T> {
  if !in_logic() || jobs.len() < 2 {
    return jobs.into_iter().map(|job| job()).collect();
  }
  blocking(|| {
    std::thread::scope(|scope| {
      let handles: Vec<_> = jobs
        .into_iter()
        .map(|job| {
          scope.spawn(move || {
            let _logic = enter();
            job()
          })
        })
        .collect();
      // A job that panicked aborts the process in release builds (`panic = "abort"`).
      handles.into_iter().filter_map(|h| h.join().ok()).collect()
    })
  })
}

/// Serialises sections that contain outside calls: `run` calls execute one after another, in call order
/// (the `Mutex` of util.ts). Waiting happens without the logic lock.
pub struct FifoLock {
  state: Mutex<FifoState>,
  turn: Condvar,
}
struct FifoState {
  busy: bool,
  next_ticket: u64,
  queue: VecDeque<u64>,
}

impl Default for FifoLock {
  fn default() -> Self {
    FifoLock::new()
  }
}

impl FifoLock {
  pub fn new() -> FifoLock {
    FifoLock {
      state: Mutex::new(FifoState {
        busy: false,
        next_ticket: 0,
        queue: VecDeque::new(),
      }),
      turn: Condvar::new(),
    }
  }

  fn take(&self) {
    let mut s = lock(&self.state);
    if !s.busy && s.queue.is_empty() {
      s.busy = true;
      return;
    }
    let ticket = s.next_ticket;
    s.next_ticket = s.next_ticket.wrapping_add(1);
    s.queue.push_back(ticket);
    drop(s);
    blocking(|| {
      let mut s = lock(&self.state);
      while s.busy || s.queue.front() != Some(&ticket) {
        s = self.turn.wait(s).unwrap_or_else(PoisonError::into_inner);
      }
      s.queue.pop_front();
      s.busy = true;
    });
  }

  fn give(&self) {
    lock(&self.state).busy = false;
    self.turn.notify_all();
  }

  /// Runs `f` alone. Not re-entrant: a nested `run` on the same lock never returns (as in util.ts).
  pub fn run<T>(&self, f: impl FnOnce() -> T) -> T {
    self.take();
    let guard = FifoRelease(self);
    let out = f();
    drop(guard);
    out
  }
}

struct FifoRelease<'a>(&'a FifoLock);
impl Drop for FifoRelease<'_> {
  fn drop(&mut self) {
    self.0.give();
  }
}

#[cfg(test)]
#[allow(clippy::panic, clippy::unwrap_used, clippy::arithmetic_side_effects)]
mod tests {
  use super::*;
  use std::sync::atomic::{AtomicU32, Ordering};

  #[test]
  fn logic_runs_one_thread_at_a_time_and_blocking_lets_others_in() {
    let inside = AtomicU32::new(0);
    let most = AtomicU32::new(0);
    let jobs: Vec<Box<dyn FnOnce() -> u32 + Send>> = (0..8u32)
      .map(|i| {
        let inside = &inside;
        let most = &most;
        Box::new(move || {
          for _ in 0..20 {
            let now = inside.fetch_add(1, Ordering::SeqCst) + 1;
            most.fetch_max(now, Ordering::SeqCst);
            std::thread::yield_now();
            inside.fetch_sub(1, Ordering::SeqCst);
            sleep_ms(1);
          }
          i
        }) as Box<dyn FnOnce() -> u32 + Send>
      })
      .collect();
    let guard = enter();
    let out = parallel(jobs);
    drop(guard);
    assert_eq!(out, (0..8).collect::<Vec<_>>());
    assert_eq!(most.load(Ordering::SeqCst), 1);
    assert!(!in_logic());
  }

  #[test]
  fn without_the_lock_jobs_run_in_order() {
    let order = Mutex::new(Vec::new());
    let jobs: Vec<Box<dyn FnOnce() + Send>> = (0..4)
      .map(|i| {
        let order = &order;
        Box::new(move || order.lock().unwrap().push(i)) as Box<dyn FnOnce() + Send>
      })
      .collect();
    parallel(jobs);
    assert_eq!(*order.lock().unwrap(), vec![0, 1, 2, 3]);
  }

  #[test]
  fn fifo_lock_serialises_sections() {
    let fifo = FifoLock::new();
    let inside = AtomicU32::new(0);
    std::thread::scope(|s| {
      for _ in 0..6 {
        s.spawn(|| {
          let _logic = enter();
          for _ in 0..10 {
            fifo.run(|| {
              assert_eq!(inside.fetch_add(1, Ordering::SeqCst), 0);
              sleep_ms(1);
              inside.fetch_sub(1, Ordering::SeqCst);
            });
          }
        });
      }
    });
    assert_eq!(fifo.run(|| 7), 7);
  }
}
