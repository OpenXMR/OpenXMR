// SPDX-License-Identifier: GPL-3.0-or-later
import { depositSwapperAbi } from "../abi/DepositSwapper.js";
import { xmrBridgeAbi } from "../abi/XmrBridge.js";
import { RetrySchedule } from "../backoff.js";
import type { Ctx, Task, TaskReport } from "../context.js";
import { LogCursor, latestBlock } from "../logscan.js";

export class IntentsTask implements Task {
  readonly name = "intents";
  private readonly cursor: LogCursor;
  private readonly routes = new Set<number>();
  private readonly retry: RetrySchedule;

  constructor(startBlock: bigint, chunk: bigint, retryBaseMs: number, retryMaxMs: number) {
    this.cursor = new LogCursor(startBlock, chunk);
    this.retry = new RetrySchedule(retryBaseMs, retryMaxMs);
  }

  async run(ctx: Ctx): Promise<TaskReport> {
    const { pub, dep } = ctx;
    const head = await latestBlock(pub);
    // Every mint to a route owned by the DepositSwapper (instant mints and executed queued mints).
    await this.cursor.scan(head.number, async (from, to) => {
      const logs = await pub.getContractEvents({
        address: dep.bridge,
        abi: xmrBridgeAbi,
        eventName: "Minted",
        args: { recipient: dep.depositSwapper },
        fromBlock: from,
        toBlock: to,
      });
      for (const l of logs) if (l.args.routeIndex !== undefined) this.routes.add(l.args.routeIndex);
    });

    for (const route of [...this.routes]) {
      const key = String(route);
      const pending = await pub.readContract({
        address: dep.depositSwapper,
        abi: depositSwapperAbi,
        functionName: "pending",
        args: [route],
      });
      if (pending === 0n) {
        this.routes.delete(route);
        this.retry.clear(key);
        continue;
      }
      if (!this.retry.ready(key, ctx.now())) continue;

      const outcome = await ctx.sender.submit({
        address: dep.depositSwapper,
        abi: depositSwapperAbi,
        functionName: "execute",
        args: [route],
      });
      switch (outcome.status) {
        case "success":
          ctx.stats.intentsExecuted++;
          this.routes.delete(route);
          this.retry.clear(key);
          ctx.log.info("intent executed", { route, pending, hash: outcome.hash, gasUsed: outcome.gasUsed });
          break;
        case "simulation-failed": {
          if (outcome.error.name === "NothingPending" || outcome.error.name === "UnknownRoute") {
            this.routes.delete(route); // somebody else executed it, or it is not an intent
            break;
          }
          // Usually the price limit is not met (or the pool is empty). The beneficiary can also withdraw.
          const delayMs = this.retry.failed(key, ctx.now());
          ctx.stats.intentsRetried++;
          ctx.log.info("intent cannot be executed now, will retry", {
            route,
            pending,
            reason: outcome.error.name ?? outcome.error.message,
            retryInMs: delayMs,
          });
          break;
        }
        case "skipped": {
          ctx.stats.skipped++;
          const delayMs = this.retry.failed(key, ctx.now());
          ctx.log.info("intent skipped", { route, reason: outcome.reason, retryInMs: delayMs });
          break;
        }
        case "reverted": {
          ctx.stats.txReverted++;
          const delayMs = this.retry.failed(key, ctx.now());
          ctx.log.warn("intent transaction reverted", { route, hash: outcome.hash, retryInMs: delayMs });
          break;
        }
      }
    }
    return { tracked: this.routes.size };
  }
}
