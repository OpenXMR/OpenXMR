// SPDX-License-Identifier: GPL-3.0-or-later
import { depositSwapperAbi } from "../abi/DepositSwapper.js";
import { xmrBridgeAbi } from "../abi/XmrBridge.js";
import { RetrySchedule } from "../backoff.js";
import type { Ctx, Task, TaskReport } from "../context.js";
import { LogCursor, latestBlock } from "../logscan.js";

type Read = <T>(functionName: string, args: readonly unknown[]) => Promise<T>;

/**
 * Deposit-swap intents. Who may call `execute` (DepositSwapper, review findings M-1 and L-1):
 * - after `validUntil` nobody but the beneficiary (with a fresh minimum): the keeper drops the route;
 * - before that the beneficiary and the keeper named in the intent at once; anybody else only once the mint
 *   was announced with `notice(route)` and the head start of the contract has passed since.
 * A keeper that is not the named one therefore announces the mint, waits (chain time) and executes afterwards.
 */
export class IntentsTask implements Task {
  readonly name = "intents";
  private readonly cursor: LogCursor;
  private readonly routes = new Set<number>();
  private readonly retry: RetrySchedule;
  /** Chain time (seconds) before which `execute` by this keeper cannot pass; cleared by a new mint. */
  private readonly waitUntil = new Map<number, bigint>();
  /** Routes whose expiry was already logged and counted. */
  private readonly expiredLogged = new Set<number>();

  constructor(startBlock: bigint, chunk: bigint, retryBaseMs: number, retryMaxMs: number) {
    this.cursor = new LogCursor(startBlock, chunk);
    this.retry = new RetrySchedule(retryBaseMs, retryMaxMs);
  }

  private drop(route: number): void {
    this.routes.delete(route);
    this.waitUntil.delete(route);
    this.retry.clear(String(route));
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
      for (const l of logs) {
        if (l.args.routeIndex === undefined) continue;
        this.routes.add(l.args.routeIndex);
        this.waitUntil.delete(l.args.routeIndex); // a new mint needs a new notice: look again
      }
    });

    const me = ctx.sender.address.toLowerCase();
    const read: Read = (functionName, args) =>
      pub.readContract({ address: dep.depositSwapper, abi: depositSwapperAbi, functionName, args } as never) as Promise<never>;

    for (const route of [...this.routes]) {
      const key = String(route);
      const pending = await read<bigint>("pending", [route]);
      if (pending === 0n) {
        this.drop(route);
        continue;
      }
      const until = this.waitUntil.get(route);
      if (until !== undefined && head.timestamp < until) continue; // head start still running: nothing to try

      const intent = await read<{ keeper: string; validUntil: bigint }>("intents", [route]);
      const validUntil = BigInt(intent.validUntil);
      if (head.timestamp > validUntil) {
        this.expire(ctx, route, pending, validUntil);
        continue;
      }
      const named = intent.keeper.toLowerCase() === me;
      if (!named && !(await read<boolean>("canExecute", [route, ctx.sender.address]))) {
        const [minted, noticed] = await Promise.all([
          pub.readContract({ address: dep.bridge, abi: xmrBridgeAbi, functionName: "mintedByRoute", args: [route] }),
          read<bigint>("noticedMinted", [route]),
        ]);
        if (noticed < minted) {
          if (!ctx.cfg.intentsNotice) continue; // somebody else has to announce it (or the named keeper executes)
          const outcome = await ctx.sender.submit({
            address: dep.depositSwapper,
            abi: depositSwapperAbi,
            functionName: "notice",
            args: [route],
          });
          if (outcome.status === "success") {
            ctx.stats.intentsNoticed++;
            ctx.log.info("mint announced, waiting for the head start to pass", { route, pending, hash: outcome.hash });
          } else if (outcome.status === "reverted") {
            ctx.stats.txReverted++;
            ctx.log.warn("notice transaction reverted", { route, hash: outcome.hash });
          } else {
            ctx.stats.skipped++;
          }
        }
        await this.scheduleAfterHeadStart(route, read);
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
          this.drop(route);
          ctx.log.info("intent executed", { route, pending, hash: outcome.hash, gasUsed: outcome.gasUsed });
          break;
        case "simulation-failed": {
          if (outcome.error.name === "NothingPending" || outcome.error.name === "UnknownRoute") {
            this.drop(route); // somebody else executed it, or it is not an intent
            break;
          }
          if (outcome.error.name === "IntentExpired") {
            this.expire(ctx, route, pending, validUntil);
            break;
          }
          if (outcome.error.name === "HeadStartActive") {
            await this.scheduleAfterHeadStart(route, read); // not a missed limit: wait, no backoff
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

  /** After `validUntil` only the beneficiary can swap (with a fresh minimum) or withdraw: nothing for a keeper. */
  private expire(ctx: Ctx, route: number, pending: bigint, validUntil: bigint): void {
    this.drop(route);
    if (this.expiredLogged.has(route)) return;
    this.expiredLogged.add(route);
    ctx.stats.intentsExpired++;
    ctx.log.info("intent expired, left to its beneficiary", { route, pending, validUntil });
  }

  /** Remembers from which chain time anybody may execute; 0 means "not announced yet": look again next run. */
  private async scheduleAfterHeadStart(route: number, read: Read): Promise<void> {
    const publicFrom = await read<bigint>("publicExecutionTime", [route]);
    if (publicFrom > 0n) this.waitUntil.set(route, publicFrom);
    else this.waitUntil.delete(route);
  }
}
