// SPDX-License-Identifier: GPL-3.0-or-later
//! The vault: the `VaultBackend` interface, its two implementations and the factory that picks one.
pub mod backend;
pub mod create;
pub mod oxide;
pub mod wallet_rpc;
