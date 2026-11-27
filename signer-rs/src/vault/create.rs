// SPDX-License-Identifier: GPL-3.0-or-later
//! Builds the `VaultBackend` the configuration selects (`VAULT_BACKEND`). A port of
//! `signer/src/vault/create.ts`. `http` is the client every call of the backend goes through.

use crate::config::{ceremony_id_of, vault_participants, Config, VaultBackendName};
use crate::error::Result;
use crate::http::Http;
use crate::vault::backend::VaultBackend;
use crate::vault::oxide::{OxideVault, OxideVaultOptions};
use crate::vault::wallet_rpc::{WalletRpcVault, WalletRpcVaultOptions};
use std::sync::Arc;

pub fn create_vault(cfg: &Config, http: Arc<dyn Http>) -> Result<Arc<dyn VaultBackend>> {
  if cfg.vault_backend == VaultBackendName::Oxide {
    return Ok(Arc::new(OxideVault::new(OxideVaultOptions {
      vault_url: cfg.vault_url.clone(),
      api_token: cfg.vault_api_token.clone(),
      daemon_rpc_url: cfg.daemon_rpc_url.clone(),
      network: cfg.network,
      threshold: cfg.threshold,
      signers: vault_participants(cfg),
      self_address: cfg.signer_address.clone(),
      peers: cfg.peers.iter().map(|p| p.address.clone()).collect(),
      offline: cfg.offline_signers.clone(),
      ceremony_id: ceremony_id_of(cfg),
      timeout_ms: cfg.rpc_timeout_ms,
      http,
    })?));
  }
  Ok(Arc::new(WalletRpcVault::new(WalletRpcVaultOptions {
    wallet_rpc_url: cfg.wallet_rpc_url.clone(),
    daemon_rpc_url: cfg.daemon_rpc_url.clone(),
    wallet_name: cfg.wallet_name.clone(),
    password: cfg.wallet_password.clone(),
    network: cfg.network,
    threshold: cfg.threshold,
    timeout_ms: cfg.rpc_timeout_ms,
    http,
  })))
}
