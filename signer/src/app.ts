// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * The daemon: wires the modules and runs the two phases.
 *
 *   setup               key ceremony with the peers (skipped when it is already complete)
 *   waiting-for-bridge  until BRIDGE_ADDRESS is set or DEPLOYMENTS_FILE appears
 *   run                 deposits, attestations, relaying, withdrawals, queue watcher, auditor
 *
 * The HTTP server is up in every phase: peers need it for the ceremony, and the deployer reads the
 * vault keys from `GET /v1/status` before the bridge exists. `halted` means a check that must hold
 * failed (for example the bridge holds other vault keys); nothing is signed and `/health` reports it.
 */
import { existsSync, readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { join } from 'node:path';
import { getAddress, isAddress, type Address } from 'viem';
import { createApi, ledgerView } from './api/server.js';
import { SignedAnswers } from './api/signed.js';
import { AdminWatcher, registerAdminHandler } from './audit/adminWatcher.js';
import { pauseBridge, QueueWatcher } from './audit/queueWatcher.js';
import { SolvencyAuditor } from './audit/solvency.js';
import { recordedKeys, registerSetupHandler, runCeremony } from './cli/setup.js';
import { describeConfig, onlinePeers, type Config } from './config.js';
import { running, type Ctx } from './context.js';
import { DepositWatcher } from './deposits/watcher.js';
import { ViemEvm, type Evm } from './evm/bridge.js';
import { createLogger, type Logger } from './log.js';
import { PeerClient, PeerRefusal, PeerServer } from './peer/transport.js';
import { Relayer } from './relayer/relayer.js';
import { Store } from './store/store.js';
import { asInt, asObject, asString, decToBig, errMsg, FailClosed, sleep, systemClock, type Clock } from './util.js';
import type { VaultBackend, VaultKeys } from './vault/backend.js';
import { createVault } from './vault/create.js';
import { WithdrawalProcessor } from './withdrawals/processor.js';
import { WithdrawalReader } from './withdrawals/reader.js';

export type Mode = 'start' | 'setup' | 'run';
const NETWORK_IDS = { mainnet: 0, testnet: 1, stagenet: 2 } as const;

export interface AppOptions {
  mode?: Mode;
  log?: Logger;
  now?: Clock;
  /** Replacements for tests. */
  vault?: VaultBackend;
  evm?: (bridge: Address) => Evm;
}

interface Task {
  name: string;
  intervalMs: number;
  lastDone: number;
  run: () => Promise<void>;
}

export class App {
  readonly ctx: Ctx;
  readonly peerServer: PeerServer;
  readonly watcher: DepositWatcher;
  readonly reader: WithdrawalReader;
  readonly processor: WithdrawalProcessor;
  readonly relayer: Relayer;
  readonly queueWatcher: QueueWatcher;
  readonly auditor: SolvencyAuditor;
  readonly adminWatcher: AdminWatcher;
  readonly signed: SignedAnswers;
  private readonly tasks: Task[] = [];
  private server: Server | null = null;
  private stopping = false;
  private loops: Promise<void>[] = [];
  private lifecycle: Promise<void> = Promise.resolve();
  private auditing = false;
  /** Resolves when the key ceremony is complete. */
  readonly setupDone: Promise<VaultKeys>;
  private resolveSetup!: (k: VaultKeys) => void;
  private rejectSetup!: (e: unknown) => void;

  constructor(
    readonly cfg: Config,
    private readonly options: AppOptions = {},
  ) {
    const now = options.now ?? systemClock;
    const log = options.log ?? createLogger({ level: cfg.logLevel });
    log.addSecret(cfg.signerKey);
    if (cfg.walletPassword.length >= 8) log.addSecret(cfg.walletPassword);
    if (cfg.vaultApiToken.length >= 8) log.addSecret(cfg.vaultApiToken);
    const store = new Store(join(cfg.dataDir, 'signer.sqlite'), now);
    const vault = options.vault ?? createVault(cfg);
    const peers = new PeerClient({ key: cfg.signerKey, address: cfg.signerAddress, peers: cfg.peers, runPeers: onlinePeers(cfg), timeoutMs: cfg.peerTimeoutMs, now });
    this.ctx = {
      cfg, log, store, vault, peers, now, phase: 'starting', haltReason: null, keys: null, evm: null, chain: null,
      heights: null, importNeeded: null, pool: [], reserves: null, failures: new Map(),
      bridgeStatic: null, solvencyAlarm: false, admin: { pending: [], recoveryAlert: null },
    };
    const { ctx } = this;
    this.peerServer = new PeerServer({
      key: cfg.signerKey, address: cfg.signerAddress, peers: cfg.peers, store, now, log,
      onChainSigners: () => (ctx.chain ? ctx.chain.signers : null),
    });
    this.watcher = new DepositWatcher(ctx);
    this.reader = new WithdrawalReader(ctx);
    this.relayer = new Relayer(ctx);
    this.auditor = new SolvencyAuditor(ctx);
    this.adminWatcher = new AdminWatcher(ctx);
    this.signed = new SignedAnswers(ctx, () => ledgerView(store));
    this.queueWatcher = new QueueWatcher(ctx, () => this.watcher.scan());
    this.processor = new WithdrawalProcessor(ctx, this.reader, {
      onSynced: () => void this.auditNow(),
      onBadProposal: async (leader, code, reason) => {
        const r = running(ctx);
        if (r && cfg.pauseOnBadProposal) await pauseBridge(ctx, r, `leader ${leader} proposed a payout set that fails verification (${code}: ${reason})`);
      },
    });
    this.setupDone = new Promise((resolve, reject) => {
      this.resolveSetup = resolve;
      this.rejectSetup = reject;
    });
    this.setupDone.catch(() => undefined);
    this.registerPeerHandlers();
  }

  private registerPeerHandlers(): void {
    const { ctx } = this;
    registerSetupHandler(ctx, this.peerServer);
    this.processor.register(this.peerServer);
    this.peerServer.register('sigs/mint', async (body) => {
      const b = asObject(body, 'request');
      const key = asString(b.outPubKey, 'outPubKey');
      if (!/^[0-9a-f]{64}$/.test(key)) throw new PeerRefusal('malformed', 'outPubKey must be 32 bytes of hex');
      return { signature: ctx.store.attestation(key, decToBig(b.epoch, 'epoch'), asInt(b.attempt, 'attempt')) };
    });
    registerAdminHandler(ctx, this.peerServer);
    this.signed.register(this.peerServer);
  }

  /** Port the HTTP server listens on (after `start`). */
  get port(): number {
    const a = this.server?.address();
    return typeof a === 'object' && a !== null ? a.port : 0;
  }

  async start(): Promise<void> {
    const { ctx, cfg } = this;
    ctx.log.info('signer starting', { mode: this.options.mode ?? 'start', config: describeConfig(cfg) });
    const api = createApi({ ctx, peerServer: this.peerServer, relayer: this.relayer, watcher: this.watcher, healthy: () => this.healthy(), signed: this.signed });
    this.server = api.server;
    await new Promise<void>((resolve, reject) => {
      api.server.once('error', reject);
      api.server.listen(cfg.apiPort, cfg.apiHost, () => resolve());
    });
    this.lifecycle = this.runLifecycle().catch((e: unknown) => {
      if (this.stopping) return;
      ctx.phase = 'halted';
      ctx.haltReason = errMsg(e);
      ctx.log.error('signer halted', { reason: ctx.haltReason });
      this.rejectSetup(e);
    });
  }

  private async runLifecycle(): Promise<void> {
    const { ctx, cfg } = this;
    const mode = this.options.mode ?? 'start';
    ctx.phase = 'setup';
    if (mode === 'run' && recordedKeys(ctx) === null) throw new FailClosed('setup has not been completed; run "setup" or "start" first');
    ctx.keys = await this.retry('key ceremony', () => runCeremony(ctx, () => this.stopping));
    this.resolveSetup(ctx.keys);
    if (mode === 'setup') return;

    ctx.phase = 'waiting-for-bridge';
    const bridge = await this.bridgeAddress();
    const evm = this.options.evm ? this.options.evm(bridge) : new ViemEvm({ rpcUrl: cfg.evmRpcUrl, chainId: cfg.chainId, bridge, signerKey: cfg.signerKey, timeoutMs: cfg.rpcTimeoutMs, now: ctx.now });
    const info = await this.retry('bridge check', () => evm.init());
    if (info.moneroNetwork !== NETWORK_IDS[cfg.network]) throw new FailClosed(`the bridge is for Monero network ${info.moneroNetwork}, configured is ${cfg.network}`);
    if (info.vaultSpendPub.toLowerCase() !== `0x${ctx.keys.spendPub}` || info.vaultViewPriv.toLowerCase() !== `0x${ctx.keys.viewPriv}`) {
      throw new FailClosed('the bridge holds vault keys that are not the keys of this signer\'s vault');
    }
    ctx.evm = evm;
    ctx.bridgeStatic = info;
    ctx.chain = await this.retry('bridge state', () => evm.state());
    ctx.phase = 'run';
    ctx.log.info('running', { bridge, epoch: ctx.chain.epoch, signers: ctx.chain.signers, threshold: ctx.chain.threshold });
    this.startTasks(evm);
  }

  /** Repeats a step that can fail for transient reasons (a service not up yet). `FailClosed` is final. */
  private async retry<T>(what: string, fn: () => Promise<T>): Promise<T> {
    for (;;) {
      try {
        return await fn();
      } catch (e) {
        if (e instanceof FailClosed || this.stopping) throw e;
        this.ctx.log.warn(`${what} failed; trying again`, { err: errMsg(e) });
        await sleep(2_000);
      }
    }
  }

  private async bridgeAddress(): Promise<Address> {
    const { cfg, log } = this.ctx;
    if (cfg.bridgeAddress) return cfg.bridgeAddress;
    if (!cfg.deploymentsFile) throw new FailClosed('neither BRIDGE_ADDRESS nor DEPLOYMENTS_FILE is set');
    log.info('waiting for the deployments file', { file: cfg.deploymentsFile });
    for (;;) {
      if (this.stopping) throw new Error('stopped');
      if (existsSync(cfg.deploymentsFile)) {
        let json: { chainId?: unknown; bridge?: unknown } | null = null;
        try {
          json = JSON.parse(readFileSync(cfg.deploymentsFile, 'utf8')) as { chainId?: unknown; bridge?: unknown };
        } catch {
          // still being written
        }
        if (json !== null && typeof json === 'object') {
          if (json.chainId !== cfg.chainId) throw new FailClosed(`deployments file is for chain ${String(json.chainId)}, configured is ${cfg.chainId}`);
          if (typeof json.bridge !== 'string' || !isAddress(json.bridge, { strict: false })) throw new FailClosed('deployments file has no valid "bridge" address');
          return getAddress(json.bridge);
        }
      }
      await sleep(2_000);
    }
  }

  private startTasks(evm: Evm): void {
    const { ctx, cfg } = this;
    const poll = cfg.pollSeconds * 1000;
    const add = (name: string, intervalMs: number, run: () => Promise<void>) => this.tasks.push({ name, intervalMs, lastDone: ctx.now(), run });
    add('bridge-state', poll, async () => {
      ctx.chain = await evm.state();
      await this.watcher.trackRoutes();
    });
    add('admin-watcher', poll, () => this.adminWatcher.run());
    add('routes', poll, () => this.watcher.coverRoutes());
    add('deposits', poll, () => this.watcher.scan());
    add('withdrawals', poll, () => this.reader.sync());
    add('queue-watcher', poll, () => this.queueWatcher.run());
    add('relayer', poll, () => this.relayer.run());
    add('leader', Math.min(poll, Math.max(500, (cfg.slotSeconds * 1000) / 8)), () => this.processor.leaderRound());
    add('payouts', poll, () => this.processor.track());
    add('audit', cfg.auditSeconds * 1000, () => this.auditNow());
    this.loops = this.tasks.map((t) => this.loop(t));
  }

  private async loop(t: Task): Promise<void> {
    while (!this.stopping) {
      try {
        await t.run();
      } catch (e) {
        this.ctx.log.error('task failed', { task: t.name, err: errMsg(e) });
      }
      t.lastDone = this.ctx.now();
      for (let waited = 0; waited < t.intervalMs && !this.stopping; waited += 100) await sleep(Math.min(100, t.intervalMs - waited));
    }
  }

  private async auditNow(): Promise<void> {
    if (this.auditing || this.stopping) return;
    this.auditing = true;
    try {
      await this.auditor.audit();
    } catch (e) {
      this.ctx.log.error('audit failed', { err: errMsg(e) });
    } finally {
      this.auditing = false;
    }
  }

  healthy(): boolean {
    const { ctx } = this;
    if (ctx.phase === 'halted') return false;
    return this.tasks.every((t) => ctx.now() - t.lastDone < Math.max(10 * t.intervalMs, 300_000));
  }

  async stop(): Promise<void> {
    this.stopping = true;
    await Promise.allSettled([this.lifecycle, ...this.loops]);
    if (this.server) {
      const server = this.server;
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    this.ctx.store.close();
  }
}
