// SPDX-License-Identifier: GPL-3.0-or-later
/** Builds the `VaultBackend` the configuration selects (`VAULT_BACKEND`). */
import { ceremonyIdOf, vaultParticipants, type Config } from '../config.js';
import type { VaultBackend } from './backend.js';
import { OxideVault } from './oxide.js';
import { WalletRpcVault } from './walletRpc.js';

export function createVault(cfg: Config): VaultBackend {
  if (cfg.vaultBackend === 'oxide') {
    return new OxideVault({
      vaultUrl: cfg.vaultUrl,
      apiToken: cfg.vaultApiToken,
      daemonRpcUrl: cfg.daemonRpcUrl,
      network: cfg.network,
      threshold: cfg.threshold,
      signers: vaultParticipants(cfg),
      self: cfg.signerAddress,
      peers: cfg.peers.map((p) => p.address),
      offline: cfg.offlineSigners,
      ceremonyId: ceremonyIdOf(cfg),
      timeoutMs: cfg.rpcTimeoutMs,
    });
  }
  return new WalletRpcVault({
    walletRpcUrl: cfg.walletRpcUrl,
    daemonRpcUrl: cfg.daemonRpcUrl,
    walletName: cfg.walletName,
    password: cfg.walletPassword,
    network: cfg.network,
    threshold: cfg.threshold,
    timeoutMs: cfg.rpcTimeoutMs,
  });
}
