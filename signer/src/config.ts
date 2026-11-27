// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Configuration from environment variables only. `loadConfig` collects every problem and throws one
 * `ConfigError`; the process does not start on a missing or malformed value. README.md has the table.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { getAddress, isAddress, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { Network } from '@xmrdex/xmr-utils';
import { LEVELS, type Level } from './log.js';

export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`invalid configuration:\n- ${problems.join('\n- ')}`);
    this.name = 'ConfigError';
  }
}

export interface PeerConfig {
  address: Address;
  url: string;
}

export interface Config {
  /** Secret. Never logged, never returned by the API. */
  signerKey: Hex;
  /** Which `VaultBackend` holds the Monero key share: the oxide vault daemon or monero-wallet-rpc. */
  vaultBackend: VaultBackendName;
  /** Oxide backend: URL of this signer's vault daemon. */
  vaultUrl: string;
  /** Secret. Oxide backend: the token the vault daemon expects. */
  vaultApiToken: string;
  /** Secret. Wallet-RPC backend: password of the wallet file that holds the multisig key share. */
  walletPassword: string;
  signerAddress: Address;
  /**
   * The other signers that have a machine and a URL. A peer that is also listed in `offlineSigners` is
   * contacted during the key ceremony only (the temporary machine that produces the recovery key).
   */
  peers: PeerConfig[];
  /**
   * Signers of the set that run no machine: a recovery key that exists only on paper (README.md,
   * "Offline recovery key"). They count for the signer set and the threshold, hold a key share of the
   * vault, are never contacted in the run phase and never lead a slot. May contain this signer itself
   * (the temporary machine of the ceremony).
   */
  offlineSigners: Address[];
  threshold: number;
  network: Network;
  walletRpcUrl: string;
  daemonRpcUrl: string;
  walletName: string;
  evmRpcUrl: string;
  chainId: number;
  bridgeAddress: Address | null;
  deploymentsFile: string | null;
  bridgeDeployBlock: bigint;
  evmConfirmations: number;
  /** Confirmations of the fast lane: a deposit whose block window holds less than `depositLargeAmount`. */
  depositConfirmations: number;
  /** Confirmations of the slow lane. */
  depositConfirmationsLarge: number;
  /** Piconero of vault deposits inside one window from which every deposit in it takes the slow lane. */
  depositLargeAmount: bigint;
  /** Length of the window in blocks. Never longer than `depositConfirmations` (see deposits/rules.ts). */
  depositWindowBlocks: number;
  payoutConfirmations: number;
  dataDir: string;
  apiHost: string;
  apiPort: number;
  logLevel: Level;
  pollSeconds: number;
  auditSeconds: number;
  auditGraceSeconds: number;
  slotSeconds: number;
  leaderSkewSeconds: number;
  routeMargin: number;
  maxFeePerPayout: bigint;
  minUnlockedOutputs: number;
  minSplitAmount: bigint;
  relayer: boolean;
  routeRateLimitPerHour: number;
  rescanRateLimitPerHour: number;
  signingFailureThreshold: number;
  pauseOnBadProposal: boolean;
  requireAllPeersClear: boolean;
  /** Devnet only: sign admin messages requested by a peer's operator without a local `admin approve`. */
  autoApproveAdmin: boolean;
  /** After this many vetoes of one deposit the signer stops signing for it. */
  maxMintAttempts: number;
  /** Share of the admin delay after which a proposal the operator has not approved is cancelled (0..1). */
  adminVetoAfter: number;
  /** Lifetime of an admin signature made or accepted by this signer, seconds. */
  adminSignatureSeconds: number;
  rpcTimeoutMs: number;
  peerTimeoutMs: number;
}

export type Env = Record<string, string | undefined>;

export type VaultBackendName = 'oxide' | 'wallet-rpc';
const BACKENDS: VaultBackendName[] = ['oxide', 'wallet-rpc'];

/** Chain id of the local devnet (Anvil). The only chain on which devnet-only settings are accepted. */
export const DEVNET_CHAIN_ID = 31337;

const NETWORKS: Network[] = ['mainnet', 'testnet', 'stagenet'];

export function loadConfig(env: Env, readFile: (path: string) => string = (p) => readFileSync(p, 'utf8')): Config {
  const problems: string[] = [];
  const raw = (name: string): string | undefined => {
    const v = env[name];
    return v === undefined || v.trim() === '' ? undefined : v.trim();
  };
  const required = (name: string): string | undefined => {
    const v = raw(name);
    if (v === undefined) problems.push(`${name} is required`);
    return v;
  };
  /** A secret given directly or as a path in NAME_FILE (exactly one of the two). */
  const secret = (name: string): string | undefined => {
    const direct = raw(name);
    const file = raw(`${name}_FILE`);
    if (direct !== undefined && file !== undefined) {
      problems.push(`set either ${name} or ${name}_FILE, not both`);
      return undefined;
    }
    if (direct !== undefined) return direct;
    if (file === undefined) {
      problems.push(`${name} (or ${name}_FILE) is required`);
      return undefined;
    }
    try {
      const text = readFile(file).trim();
      if (text === '') problems.push(`${name}_FILE points to an empty file`);
      return text === '' ? undefined : text;
    } catch {
      problems.push(`${name}_FILE cannot be read`);
      return undefined;
    }
  };
  const int = (name: string, fallback: number | undefined, min: number, max: number): number => {
    const v = fallback === undefined ? required(name) : raw(name);
    if (v === undefined) return fallback ?? min;
    if (!/^\d+$/.test(v) || !Number.isSafeInteger(Number(v)) || Number(v) < min || Number(v) > max) {
      problems.push(`${name} must be an integer between ${min} and ${max}`);
      return fallback ?? min;
    }
    return Number(v);
  };
  const big = (name: string, fallback: bigint, max: bigint): bigint => {
    const v = raw(name);
    if (v === undefined) return fallback;
    if (!/^\d+$/.test(v) || BigInt(v) > max) {
      problems.push(`${name} must be a non-negative integer of at most ${max}`);
      return fallback;
    }
    return BigInt(v);
  };
  const fraction = (name: string, fallback: number): number => {
    const v = raw(name);
    if (v === undefined) return fallback;
    if (!/^(0(\.\d+)?|1(\.0+)?)$/.test(v)) {
      problems.push(`${name} must be a number between 0 and 1`);
      return fallback;
    }
    return Number(v);
  };
  const bool = (name: string, fallback: boolean): boolean => {
    const v = raw(name);
    if (v === undefined) return fallback;
    if (!['true', 'false', '1', '0'].includes(v)) {
      problems.push(`${name} must be "true"/"1" or "false"/"0"`);
      return fallback;
    }
    return v === 'true' || v === '1';
  };
  const url = (name: string): string => {
    const v = required(name);
    if (v === undefined) return '';
    try {
      const u = new URL(v);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('protocol');
      if (u.username !== '' || u.password !== '') throw new Error('credentials');
      return v.replace(/\/+$/, '');
    } catch {
      problems.push(`${name} must be an http(s) URL without credentials`);
      return '';
    }
  };
  const address = (name: string, value: string | undefined): Address | null => {
    if (value === undefined) return null;
    if (!isAddress(value, { strict: false })) {
      problems.push(`${name} must be an EVM address`);
      return null;
    }
    return getAddress(value);
  };

  // --- secrets -------------------------------------------------------------------------------
  let signerKey: Hex = '0x';
  let signerAddress: Address = '0x0000000000000000000000000000000000000000';
  const keyText = secret('SIGNER_EVM_KEY');
  if (keyText !== undefined) {
    const bare = keyText.replace(/^0x/, '');
    if (!/^[0-9a-fA-F]{64}$/.test(bare)) {
      problems.push('SIGNER_EVM_KEY must be 32 bytes of hex');
    } else {
      try {
        signerKey = `0x${bare.toLowerCase()}`;
        signerAddress = privateKeyToAccount(signerKey).address;
      } catch {
        problems.push('SIGNER_EVM_KEY is not a valid secp256k1 private key');
      }
    }
  }
  // --- vault backend -------------------------------------------------------------------------
  const backendText = raw('VAULT_BACKEND') ?? 'wallet-rpc';
  if (!BACKENDS.includes(backendText as VaultBackendName)) problems.push(`VAULT_BACKEND must be one of ${BACKENDS.join(', ')}`);
  const vaultBackend: VaultBackendName = backendText === 'oxide' ? 'oxide' : 'wallet-rpc';
  const walletPassword = vaultBackend === 'wallet-rpc' ? (secret('WALLET_PASSWORD') ?? '') : '';
  const vaultApiToken = vaultBackend === 'oxide' ? (secret('VAULT_API_TOKEN') ?? '') : '';
  if (vaultBackend === 'oxide' && vaultApiToken !== '' && vaultApiToken.length < 32) problems.push('VAULT_API_TOKEN must be at least 32 characters');

  // --- signer set ----------------------------------------------------------------------------
  // A vault with ONE signer (THRESHOLD=1, no PEERS) exists only on the oxide backend. Every other set
  // names its peers and needs a majority threshold.
  const single = vaultBackend === 'oxide' && raw('THRESHOLD') === '1';
  const peers: PeerConfig[] = [];
  const peersText = single ? raw('PEERS') : required('PEERS');
  if (single && peersText !== undefined) problems.push('THRESHOLD=1 is a vault with a single signer: PEERS must be empty');
  if (peersText !== undefined && !single) {
    for (const item of peersText.split(',').map((s) => s.trim())) {
      const at = item.indexOf('@');
      const addr = at > 0 ? item.slice(0, at) : '';
      const peerUrl = at > 0 ? item.slice(at + 1) : '';
      let ok = isAddress(addr, { strict: false });
      try {
        const u = new URL(peerUrl);
        ok &&= (u.protocol === 'http:' || u.protocol === 'https:') && u.username === '' && u.password === '';
      } catch {
        ok = false;
      }
      if (!ok) {
        problems.push('PEERS must be a comma-separated list of <address>@<http(s) url>');
        break;
      }
      peers.push({ address: getAddress(addr), url: peerUrl.replace(/\/+$/, '') });
    }
    const seen = new Set(peers.map((p) => p.address));
    if (seen.size !== peers.length) problems.push('PEERS contains an address twice');
    if (seen.has(signerAddress)) problems.push('PEERS must not contain this signer itself');
  }
  const offlineSigners: Address[] = [];
  const offlineText = raw('OFFLINE_SIGNERS');
  if (offlineText !== undefined) {
    for (const item of offlineText.split(',').map((s) => s.trim())) {
      if (!isAddress(item, { strict: false })) {
        problems.push('OFFLINE_SIGNERS must be a comma-separated list of EVM addresses');
        break;
      }
      offlineSigners.push(getAddress(item));
    }
    if (new Set(offlineSigners).size !== offlineSigners.length) problems.push('OFFLINE_SIGNERS contains an address twice');
    if (single) problems.push('THRESHOLD=1 is a vault with a single signer: OFFLINE_SIGNERS must be empty');
    if (vaultBackend !== 'oxide') problems.push('OFFLINE_SIGNERS needs VAULT_BACKEND=oxide');
  }
  const n = new Set([signerAddress, ...peers.map((p) => p.address), ...offlineSigners]).size;
  const threshold = int('THRESHOLD', undefined, single ? 1 : 2, 16);
  if (n > 16) problems.push('at most 16 signers are supported');
  if (!single && peersText !== undefined && raw('THRESHOLD') !== undefined && (threshold > n || 2 * threshold <= n)) {
    problems.push(`THRESHOLD must be a majority of the ${n} signers and at most ${n}`);
  }
  // The signers with a machine must be able to sign by themselves: the offline keys are for recovery only.
  if (offlineSigners.length > 0 && raw('THRESHOLD') !== undefined && n - offlineSigners.length < threshold) {
    problems.push('OFFLINE_SIGNERS leaves fewer signers online than THRESHOLD');
  }

  const networkText = required('MONERO_NETWORK');
  if (networkText !== undefined && !NETWORKS.includes(networkText as Network)) {
    problems.push(`MONERO_NETWORK must be one of ${NETWORKS.join(', ')} (regtest uses mainnet)`);
  }
  const levelText = raw('LOG_LEVEL') ?? 'info';
  if (!LEVELS.includes(levelText as Level)) problems.push(`LOG_LEVEL must be one of ${LEVELS.join(', ')}`);

  const slotSeconds = int('SLOT_SECONDS', 120, 5, 86_400);
  const leaderSkewSeconds = int('LEADER_SKEW_SECONDS', 2, 0, 3_600);
  if (leaderSkewSeconds * 2 >= slotSeconds) problems.push('LEADER_SKEW_SECONDS must be below half of SLOT_SECONDS');

  const walletName = raw('WALLET_NAME') ?? 'vault';
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(walletName)) problems.push('WALLET_NAME may only contain letters, digits, ".", "_" and "-"');

  // S-1: `Pending -> Paid` on the bridge is final, so a payout waits as long as a deposit before it counts
  // as paid. Only the local devnet (chain id 31337) may use less than 10.
  const chainId = int('EVM_CHAIN_ID', undefined, 1, Number.MAX_SAFE_INTEGER);
  const depositConfirmations = int('DEPOSIT_CONFIRMATIONS', 10, 10, 10_000);
  // The slow lane is never shorter than the fast one. The window is never longer than the fast lane: then
  // every block of every window around a deposit exists before the deposit can be attested, and the lane
  // is decided from the chain alone (deposits/rules.ts).
  const depositConfirmationsLarge = int('DEPOSIT_CONFIRMATIONS_LARGE', Math.max(30, depositConfirmations), 10, 10_000);
  if (depositConfirmationsLarge < depositConfirmations) problems.push('DEPOSIT_CONFIRMATIONS_LARGE must not be below DEPOSIT_CONFIRMATIONS');
  const depositWindowBlocks = int('DEPOSIT_WINDOW_BLOCKS', 10, 1, 10_000);
  if (depositWindowBlocks > depositConfirmations) problems.push('DEPOSIT_WINDOW_BLOCKS must not exceed DEPOSIT_CONFIRMATIONS');
  const payoutConfirmations = int('PAYOUT_CONFIRMATIONS', depositConfirmations, chainId === DEVNET_CHAIN_ID ? 1 : 10, 10_000);

  const config: Config = {
    signerKey,
    vaultBackend,
    vaultUrl: vaultBackend === 'oxide' ? url('VAULT_URL') : '',
    vaultApiToken,
    walletPassword,
    signerAddress,
    peers,
    offlineSigners,
    threshold,
    network: (networkText ?? 'mainnet') as Network,
    walletRpcUrl: vaultBackend === 'wallet-rpc' ? url('MONERO_WALLET_RPC_URL') : '',
    daemonRpcUrl: url('MONERO_DAEMON_RPC_URL'),
    walletName,
    evmRpcUrl: url('EVM_RPC_URL'),
    chainId,
    bridgeAddress: address('BRIDGE_ADDRESS', raw('BRIDGE_ADDRESS')),
    deploymentsFile: raw('DEPLOYMENTS_FILE') ?? null,
    bridgeDeployBlock: big('BRIDGE_DEPLOY_BLOCK', 0n, (1n << 62n) - 1n),
    evmConfirmations: int('EVM_CONFIRMATIONS', 12, 0, 10_000),
    depositConfirmations,
    depositConfirmationsLarge,
    depositLargeAmount: big('DEPOSIT_LARGE_AMOUNT', 50_000_000_000_000n, (1n << 64n) - 1n),
    depositWindowBlocks,
    payoutConfirmations,
    dataDir: raw('DATA_DIR') ?? './data',
    apiHost: raw('API_HOST') ?? '0.0.0.0',
    apiPort: int('API_PORT', 7100, 1, 65_535),
    logLevel: (LEVELS.includes(levelText as Level) ? levelText : 'info') as Level,
    pollSeconds: int('POLL_INTERVAL_SECONDS', 10, 1, 3_600),
    auditSeconds: int('AUDIT_INTERVAL_SECONDS', 60, 1, 86_400),
    auditGraceSeconds: int('AUDIT_GRACE_SECONDS', 300, 0, 86_400),
    slotSeconds,
    leaderSkewSeconds,
    routeMargin: int('ROUTE_MARGIN', 50, 1, 100_000),
    maxFeePerPayout: big('MAX_FEE_PER_PAYOUT', 5_000_000_000n, (1n << 64n) - 1n),
    minUnlockedOutputs: int('MIN_UNLOCKED_OUTPUTS', 3, 1, 8),
    minSplitAmount: big('MIN_SPLIT_AMOUNT', 100_000_000_000n, (1n << 64n) - 1n),
    relayer: bool('RELAYER_ENABLED', false),
    routeRateLimitPerHour: int('ROUTE_RATE_LIMIT_PER_HOUR', 10, 1, 100_000),
    rescanRateLimitPerHour: int('RESCAN_RATE_LIMIT_PER_HOUR', 6, 1, 100_000),
    signingFailureThreshold: int('SIGNING_FAILURE_THRESHOLD', 3, 1, 1_000_000),
    pauseOnBadProposal: bool('PAUSE_ON_BAD_PROPOSAL', true),
    requireAllPeersClear: bool('PAYOUT_REQUIRE_ALL_PEERS', true),
    autoApproveAdmin: bool('AUTO_APPROVE_ADMIN', false),
    maxMintAttempts: int('MAX_MINT_ATTEMPTS', 3, 1, 100),
    adminVetoAfter: fraction('ADMIN_VETO_AFTER', 0.5),
    adminSignatureSeconds: int('ADMIN_SIGNATURE_SECONDS', 3_600, 60, 604_800),
    rpcTimeoutMs: int('RPC_TIMEOUT_MS', 120_000, 1_000, 3_600_000),
    peerTimeoutMs: int('PEER_TIMEOUT_MS', 30_000, 1_000, 3_600_000),
  };

  // S-6: automatic approval switches the admin watcher's veto off; it must never reach a network with value.
  if (config.depositLargeAmount === 0n) problems.push('DEPOSIT_LARGE_AMOUNT must be at least 1');
  if (config.autoApproveAdmin && chainId !== DEVNET_CHAIN_ID) problems.push(`AUTO_APPROVE_ADMIN is only allowed on the local devnet (EVM_CHAIN_ID ${DEVNET_CHAIN_ID})`);

  if (problems.length > 0) throw new ConfigError(problems);
  return config;
}

/** The configuration without its secrets, for the start-up log line. */
export function describeConfig(c: Config): Record<string, unknown> {
  const { signerKey: _key, walletPassword: _password, vaultApiToken: _token, ...rest } = c;
  return { ...rest, bridgeDeployBlock: c.bridgeDeployBlock.toString(), maxFeePerPayout: c.maxFeePerPayout.toString(), depositLargeAmount: c.depositLargeAmount.toString(), minSplitAmount: c.minSplitAmount.toString() };
}

/** All signer addresses of the configured set, sorted ascending by numeric value. */
export function sortAddresses<T extends string>(addresses: readonly T[]): T[] {
  return [...addresses].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0));
}

const isOffline = (c: Pick<Config, 'offlineSigners'>, a: string): boolean => c.offlineSigners.some((o) => o.toLowerCase() === a.toLowerCase());

/** The whole signer set (with and without a machine), sorted: what the bridge must hold. */
export const configuredSigners = (c: Config): Address[] => sortAddresses([...new Set([c.signerAddress, ...c.peers.map((p) => p.address), ...c.offlineSigners])]);

/** The signers that run a machine, sorted: they lead slots and sign day to day. */
export const onlineSigners = (c: Config): Address[] => configuredSigners(c).filter((a) => !isOffline(c, a));

/** The peers this signer talks to in the run phase. */
export const onlinePeers = (c: Config): PeerConfig[] => c.peers.filter((p) => !isOffline(c, p.address));

/**
 * The order in which the signers are numbered for the vault's threshold scheme (participant 1, 2, ...):
 * the signers with a machine by address, then the offline ones by address. A recovery key therefore
 * keeps its number whatever its address is. That matters because its permanent address is derived from
 * the phrase, which exists only after the ceremony, while the ceremony itself runs under a throwaway
 * address on the temporary machine. Without offline signers this is the sorted signer set.
 */
export const vaultParticipants = (c: Config): Address[] => [...onlineSigners(c), ...configuredSigners(c).filter((a) => isOffline(c, a))];

/**
 * Identifies a key ceremony: signer set, who of it is offline, threshold and network. Every signer of the
 * set computes the same value.
 */
export const ceremonyIdOf = (c: Config): string => {
  const offline = sortAddresses(c.offlineSigners).join(',').toLowerCase();
  return createHash('sha256').update(`${configuredSigners(c).join(',').toLowerCase()}|${c.threshold}|${c.network}${offline === '' ? '' : `|offline:${offline}`}`).digest('hex');
};
