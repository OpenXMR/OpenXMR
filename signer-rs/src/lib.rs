// SPDX-License-Identifier: GPL-3.0-or-later
//! The vault signer of the OPEN XMR PriFi bridge, in Rust. A port of the TypeScript signer in
//! `signer/`: the module tree mirrors `signer/src`, and every module names the file it was ported from.
//! README.md has the build, the dependency list, the test table and the differences.

pub mod error;
pub mod eth;
pub mod http;
pub mod log;
pub mod rt;
pub mod u256;
pub mod util;

pub mod config;
pub mod store;
pub mod xmr;

pub mod evm;
pub mod monero;
pub mod peer;
pub mod vault;

pub mod context;

pub mod api;
pub mod app;
pub mod audit;
pub mod cli;
pub mod deposits;
pub mod relayer;
pub mod withdrawals;

#[cfg(feature = "harness")]
pub mod harness;

#[cfg(test)]
mod tests;
