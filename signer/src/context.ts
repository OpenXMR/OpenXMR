// SPDX-License-Identifier: GPL-3.0-or-later
/** State shared by the daemon's modules, and the one place that decides whether money paths may run. */
import type { Address } from 'viem';
import { configuredSigners, onlineSigners, sortAddresses, type Config } from './config.js';
import type { BridgeStatic, ChainState, Evm } from './evm/bridge.js';
import type { Logger } from './log.js';
import type { PeerClient } from './peer/transport.js';
import type { Store } from './store/store.js';
import type { Clock } from './util.js';
import type { Heights, PoolEntry, VaultBackend, VaultKeys } from './vault/backend.js';

export type Phase = 'starting' | 'setup' | 'waiting-for-bridge' | 'run' | 'halted';

export interface PeerFailures {
  refused: number;
  failed: number;
  /** Rounds in a row without a usable answer from this peer. */
  consecutive: number;
  /** Info-exchange rounds of this signer (as leader) in which the peer objected to planned withdrawals. */
  objections: number;
  consecutiveObjections: number;
  lastError: string | null;
}

export interface ReserveOutput {
  outputKey: string;
  amount: string;
  height: number;
  txid: string;
  route: number;
  isSpent: boolean;
  spent: { keyImage: string; txid: string } | null;
}

export interface ReservesSnapshot {
  height: number;
  vaultBalance: string;
  unlockedBalance: string;
  supply: string;
  pendingWithdrawals: string;
  queuedMints: string;
  inFlight: string;
  attestedNotMinted: string;
  /** False when outputs are not covered by an info exchange or heights disagree: the balance may be wrong. */
  trusted: boolean;
  solvent: boolean | null;
  updatedAt: number;
  outputs: ReserveOutput[];
}

/** A pending admin action of the bridge as this signer sees it (GET /v1/status). */
export interface PendingAdmin {
  id: string;
  kind: string;
  executableAt: number;
  /** Approved by this signer's operator (or signed by this signer). */
  approved: boolean;
  /** When this signer cancels it unless it is approved; null when it cannot or will not cancel. */
  vetoAt: number | null;
  /** Proposed in an earlier epoch: it can no longer be executed. */
  stale: boolean;
}

export interface Ctx {
  cfg: Config;
  log: Logger;
  store: Store;
  vault: VaultBackend;
  peers: PeerClient;
  now: Clock;
  phase: Phase;
  haltReason: string | null;
  keys: VaultKeys | null;
  evm: Evm | null;
  chain: ChainState | null;
  heights: Heights | null;
  importNeeded: boolean | null;
  pool: PoolEntry[];
  reserves: ReservesSnapshot | null;
  failures: Map<Address, PeerFailures>;
  /** Immutable settings of the bridge (admin delays), known in the run phase. */
  bridgeStatic: BridgeStatic | null;
  /** True while this signer's own solvency check fails: no payout is proposed or co-signed. */
  solvencyAlarm: boolean;
  /** Pending admin actions; a recovery rotation the operator has not approved is an alarm. */
  admin: { pending: PendingAdmin[]; recoveryAlert: PendingAdmin | null };
}

export interface Running {
  evm: Evm;
  chain: ChainState;
  keys: VaultKeys;
  /** The on-chain signer set, ascending. Equal to the configured set. */
  signers: Address[];
  /** The signers that run a machine, ascending: slots are led by these only. Equal to `signers` without offline keys. */
  active: Address[];
}

/**
 * The run-phase handles, or null when a money path must not run now: bridge unknown, chain snapshot
 * stale, or the on-chain signer set / threshold differs from this signer's configuration.
 */
export function running(ctx: Ctx): Running | null {
  if (ctx.phase !== 'run' || !ctx.evm || !ctx.chain || !ctx.keys) return null;
  if (ctx.now() - ctx.chain.fetchedAt > (3 * ctx.cfg.pollSeconds + 30) * 1000) return null;
  const onChain = sortAddresses(ctx.chain.signers);
  const mine = configuredSigners(ctx.cfg);
  if (ctx.chain.threshold !== ctx.cfg.threshold || onChain.length !== mine.length || onChain.some((a, i) => a.toLowerCase() !== mine[i]?.toLowerCase())) {
    return null;
  }
  return { evm: ctx.evm, chain: ctx.chain, keys: ctx.keys, signers: mine, active: onlineSigners(ctx.cfg) };
}

/**
 * Counts what a peer answered about the plan in one info-exchange round led by this signer (review S-4).
 * One signer that objects to the plan round after round stops withdrawals without any event on the
 * bridge; from the threshold on this is an alarm.
 */
export function recordObjections(ctx: Ctx, peer: Address, ids: readonly string[]): void {
  const f = ctx.failures.get(peer) ?? { refused: 0, failed: 0, consecutive: 0, objections: 0, consecutiveObjections: 0, lastError: null };
  if (ids.length === 0) {
    f.consecutiveObjections = 0;
  } else {
    f.objections += 1;
    f.consecutiveObjections += 1;
    const fields = { peer, ids: ids.slice(0, 20), rounds: f.consecutiveObjections };
    if (f.consecutiveObjections >= ctx.cfg.signingFailureThreshold) ctx.log.error('a peer keeps objecting to planned withdrawals: payouts are held back by this signer', fields);
    else ctx.log.warn('a peer objects to planned withdrawals', fields);
  }
  ctx.failures.set(peer, f);
}

/** Counts the outcome of one signing-related request to a peer (SG-24). */
export function recordPeer(ctx: Ctx, peer: Address, outcome: 'ok' | 'refused' | 'failed', detail = ''): void {
  const f = ctx.failures.get(peer) ?? { refused: 0, failed: 0, consecutive: 0, objections: 0, consecutiveObjections: 0, lastError: null };
  if (outcome === 'ok') {
    f.consecutive = 0;
  } else {
    f[outcome] += 1;
    f.consecutive += 1;
    f.lastError = detail.slice(0, 200);
    const fields = { peer, outcome, detail: f.lastError, consecutive: f.consecutive };
    if (f.consecutive >= ctx.cfg.signingFailureThreshold) ctx.log.error('signing rounds with this peer keep failing', fields);
    else ctx.log.warn('signing round with a peer failed', fields);
  }
  ctx.failures.set(peer, f);
}
