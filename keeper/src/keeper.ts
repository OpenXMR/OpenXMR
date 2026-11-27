// SPDX-License-Identifier: GPL-3.0-or-later
import { backoffDelay } from "./backoff.js";
import type { Ctx, Task, TaskReport } from "./context.js";
import { IntentsTask } from "./tasks/intents.js";
import { LendLiquidationTask } from "./tasks/lendLiquidate.js";
import { LiquidationTask } from "./tasks/liquidate.js";
import { OracleTask } from "./tasks/oracle.js";
import { OrdersTask } from "./tasks/orders.js";

/**
 * Work order inside one run: oracle first (freshness is the most time-critical duty and liquidations
 * depend on it), then liquidations (stablecoin, then lending market), then limit orders, then deposit-swap
 * intents. The two liquidation tasks exist only when their flag is set.
 */
export function buildTasks(cfg: Ctx["cfg"]): Task[] {
  const tasks: Task[] = [];
  if (cfg.oracle) tasks.push(new OracleTask());
  if (cfg.liquidate) tasks.push(new LiquidationTask(cfg.startBlock, cfg.logChunk));
  if (cfg.lendLiquidate) tasks.push(new LendLiquidationTask(cfg.startBlock, cfg.logChunk));
  if (cfg.orders) tasks.push(new OrdersTask(cfg.startBlock, cfg.logChunk));
  if (cfg.intents) tasks.push(new IntentsTask(cfg.startBlock, cfg.logChunk, cfg.retryBaseMs, cfg.retryMaxMs));
  return tasks;
}

export interface KeeperStatus {
  startedAt: string;
  address: string;
  healthy: boolean;
  running: boolean;
  runs: number;
  lastRun?: { startedAt: string; endedAt: string; durationMs: number; ok: boolean };
  consecutiveErrors: number;
  nextDelayMs: number;
  lastError?: { time: string; task: string; message: string };
  features: Record<string, boolean>;
  counts: Ctx["stats"] & { txSent: number };
  tasks: Record<string, TaskReport>;
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        resolve();
      },
      { once: true },
    );
  });

/** One loop, one run at a time, exponential backoff when a task hits an RPC or other error. */
export class Keeper {
  private readonly startedAt = Date.now();
  private readonly abort = new AbortController();
  private running = false;
  private runs = 0;
  private consecutiveErrors = 0;
  private nextDelayMs: number;
  private lastRun?: NonNullable<KeeperStatus["lastRun"]>;
  private lastError?: KeeperStatus["lastError"];
  private readonly reports: Record<string, TaskReport> = {};
  private loop?: Promise<void>;

  constructor(
    private readonly ctx: Ctx,
    private readonly tasks: Task[],
  ) {
    this.nextDelayMs = ctx.cfg.pollIntervalMs;
  }

  /** Runs every task once. Never overlaps with itself; returns true if no task failed. */
  async runOnce(): Promise<boolean> {
    if (this.running) return false;
    this.running = true;
    const started = this.ctx.now();
    let ok = true;
    try {
      for (const task of this.tasks) {
        if (this.abort.signal.aborted) break;
        try {
          this.reports[task.name] = await task.run(this.ctx);
        } catch (e) {
          ok = false;
          const message = e instanceof Error ? e.message : String(e);
          this.lastError = { time: new Date().toISOString(), task: task.name, message };
          this.ctx.log.error("task failed", { task: task.name, message });
        }
      }
    } finally {
      this.running = false;
    }
    const ended = this.ctx.now();
    this.runs++;
    this.lastRun = {
      startedAt: new Date(started).toISOString(),
      endedAt: new Date(ended).toISOString(),
      durationMs: ended - started,
      ok,
    };
    const { cfg } = this.ctx;
    this.consecutiveErrors = ok ? 0 : this.consecutiveErrors + 1;
    this.nextDelayMs = Math.max(
      cfg.pollIntervalMs,
      backoffDelay(this.consecutiveErrors, cfg.rpcBackoffBaseMs, cfg.rpcBackoffMaxMs),
    );
    return ok;
  }

  start(): void {
    this.loop = (async () => {
      while (!this.abort.signal.aborted) {
        await this.runOnce();
        await sleep(this.nextDelayMs, this.abort.signal);
      }
    })();
  }

  /** Stops after the current run (including its pending receipt) has finished. */
  async stop(): Promise<void> {
    this.abort.abort();
    await this.loop;
  }

  status(): KeeperStatus {
    const { cfg, stats, sender } = this.ctx;
    const now = this.ctx.now();
    const lastEnd = this.lastRun ? Date.parse(this.lastRun.endedAt) : this.startedAt;
    const healthy = now - lastEnd < 3 * this.nextDelayMs + 60_000 && (this.lastRun?.ok ?? true);
    return {
      startedAt: new Date(this.startedAt).toISOString(),
      address: sender.address,
      healthy,
      running: this.running,
      runs: this.runs,
      ...(this.lastRun ? { lastRun: this.lastRun } : {}),
      consecutiveErrors: this.consecutiveErrors,
      nextDelayMs: this.nextDelayMs,
      ...(this.lastError ? { lastError: this.lastError } : {}),
      features: { orders: cfg.orders, intents: cfg.intents, oracle: cfg.oracle, liquidate: cfg.liquidate, lendLiquidate: cfg.lendLiquidate },
      counts: { ...stats, txSent: sender.sent },
      tasks: { ...this.reports },
    };
  }
}
