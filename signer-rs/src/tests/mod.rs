// SPDX-License-Identifier: GPL-3.0-or-later
//! Unit tests ported from `signer/test/unit/*.test.ts` and `signer/test/review/`, one module per test file,
//! plus the golden vectors made by the TypeScript signer (`golden`) and the test doubles (`testkit`).
#![allow(
  clippy::panic,
  clippy::unwrap_used,
  clippy::expect_used,
  clippy::indexing_slicing,
  clippy::arithmetic_side_effects
)]

mod admin;
mod admin_cli;
mod api;
mod audit;
mod config;
mod deposits;
mod eip712;
mod golden;
mod lanes;
mod ledger;
mod oxide;
mod peer;
mod recover;
mod review_findings;
mod rounds;
mod rpc_store;
mod rpc_store_rpc;
mod rpc_store_wallet;
pub mod testkit;
mod topology;
mod withdrawals;
