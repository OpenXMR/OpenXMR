// SPDX-License-Identifier: GPL-3.0-or-later
//! The keeper of the OPEN XMR PriFi (SPEC 5.3), a Rust port of `keeper/` (TypeScript on viem, SPEC D31).
//!
//! A stateless bot with its own low-value EVM key. It sends only permissionless calls: limit orders, deposit-swap
//! intents (notice and execute), the TWAP oracle update and, when switched on, liquidations. The behaviour is
//! meant to be the same as the TypeScript keeper's: same environment variables, decisions, counters and log events.

#![cfg_attr(
  test,
  allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing, clippy::panic)
)]

pub mod abi;
pub mod address;
pub mod backoff;
pub mod big;
pub mod chain;
pub mod config;
pub mod context;
pub mod deployments;
pub mod errors_gen;
pub mod keeper;
pub mod lend_profit;
pub mod log;
pub mod logscan;
pub mod profit;
pub mod rpc;
pub mod sender;
pub mod sigs;
pub mod status;
pub mod tasks;
pub mod time;
pub mod tx;
pub mod types;
