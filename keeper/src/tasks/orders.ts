// SPDX-License-Identifier: GPL-3.0-or-later
import type { Address } from "viem";
import { limitOrdersAbi } from "../abi/LimitOrders.js";
import { uniswapV2Router02Abi } from "../abi/UniswapV2Router02.js";
import type { Pub } from "../chain.js";
import type { Ctx, Task, TaskReport } from "../context.js";
import { LogCursor, latestBlock } from "../logscan.js";
import { isProfitable } from "../profit.js";

const OPEN = 1; // OrderStatus.Open

/** Contract errors that mean "another keeper or the maker got there first". They are not failures. */
const LOST_RACE = new Set(["OrderNotOpen", "OrderExpired"]);

export function isLostRace(errorName: string | undefined): boolean {
  return errorName !== undefined && LOST_RACE.has(errorName);
}

/** Converts an amount of `token` into wei through the router (direct, or through OXMR). Undefined if unpriced. */
export async function toWei(
  pub: Pub,
  router: Address,
  weth: Address,
  oxmr: Address,
  token: Address,
  amount: bigint,
): Promise<bigint | undefined> {
  if (amount === 0n) return 0n;
  if (token.toLowerCase() === weth.toLowerCase()) return amount;
  const paths: Address[][] = [[token, weth]];
  if (token.toLowerCase() !== oxmr.toLowerCase()) paths.push([token, oxmr, weth]);
  for (const path of paths) {
    try {
      const out = await pub.readContract({
        address: router,
        abi: uniswapV2Router02Abi,
        functionName: "getAmountsOut",
        args: [amount, path],
      });
      const last = out[out.length - 1];
      if (last !== undefined) return last;
    } catch {
      // no pool on this path
    }
  }
  return undefined;
}

export class OrdersTask implements Task {
  readonly name = "orders";
  private cursor: LogCursor;
  private readonly open = new Set<bigint>();
  private readonly inflight = new Set<bigint>();
  private readonly lastNote = new Map<bigint, string>();

  constructor(startBlock: bigint, chunk: bigint) {
    this.cursor = new LogCursor(startBlock, chunk);
  }

  async run(ctx: Ctx): Promise<TaskReport> {
    const { pub, dep } = ctx;
    const head = await latestBlock(pub);
    await this.cursor.scan(head.number, async (from, to) => {
      const logs = await pub.getContractEvents({
        address: dep.limitOrders,
        abi: limitOrdersAbi,
        eventName: "OrderPlaced",
        fromBlock: from,
        toBlock: to,
      });
      for (const l of logs) if (l.args.id !== undefined) this.open.add(l.args.id);
    });

    for (const id of [...this.open]) {
      const order = await pub.readContract({
        address: dep.limitOrders,
        abi: limitOrdersAbi,
        functionName: "orders",
        args: [id],
      });
      if (order.status !== OPEN || BigInt(order.expiry) < head.timestamp) {
        this.open.delete(id);
        this.lastNote.delete(id);
        continue;
      }
      const executable = await pub.readContract({
        address: dep.limitOrders,
        abi: limitOrdersAbi,
        functionName: "isExecutable",
        args: [id],
      });
      if (!executable) continue;
      await this.execute(ctx, id, order.tokenIn, order.tokenOut, order.amountInRemaining, order.keeperFeeBps);
    }
    return { tracked: this.open.size };
  }

  private note(ctx: Ctx, id: bigint, text: string): void {
    if (this.lastNote.get(id) === text) return;
    this.lastNote.set(id, text);
    ctx.log.info("order not executed", { id, reason: text });
  }

  private async execute(
    ctx: Ctx,
    id: bigint,
    tokenIn: Address,
    tokenOut: Address,
    amountIn: bigint,
    feeBps: number,
  ): Promise<void> {
    if (this.inflight.has(id)) return;
    this.inflight.add(id);
    try {
      const { pub, dep, cfg } = ctx;
      // expected keeper fee, in tokenOut, then in wei
      const quote = await pub.readContract({
        address: dep.router,
        abi: uniswapV2Router02Abi,
        functionName: "getAmountsOut",
        args: [amountIn, [tokenIn, tokenOut]],
      });
      const out = quote[quote.length - 1] ?? 0n;
      const fee = (out * BigInt(feeBps)) / 10_000n;
      const feeWei = await toWei(pub, dep.router, dep.weth, dep.oxmr, tokenOut, fee);
      if (feeWei === undefined) {
        ctx.stats.skipped++;
        this.note(ctx, id, "keeper fee cannot be priced in the native token (no pool to WETH)");
        return;
      }
      const outcome = await ctx.sender.submit(
        { address: dep.limitOrders, abi: limitOrdersAbi, functionName: "executeAgainstPool", args: [id] },
        (q) =>
          isProfitable({
            feeValueWei: feeWei,
            gasUnits: q.gas,
            gasPriceWei: q.maxFeePerGas,
            marginBps: cfg.gasMarginBps,
            minProfitWei: cfg.minProfitWei,
          }),
      );
      switch (outcome.status) {
        case "success":
          ctx.stats.ordersExecuted++;
          this.open.delete(id);
          ctx.log.info("order executed", { id, hash: outcome.hash, gasUsed: outcome.gasUsed });
          return;
        case "skipped":
          ctx.stats.skipped++;
          this.note(ctx, id, outcome.reason);
          return;
        case "simulation-failed":
          if (isLostRace(outcome.error.name)) {
            ctx.stats.ordersLostRace++;
            this.open.delete(id);
            ctx.log.info("order already handled by someone else", { id, reason: outcome.error.name });
          } else {
            ctx.stats.skipped++;
            this.note(ctx, id, `simulation failed: ${outcome.error.name ?? outcome.error.message}`);
          }
          return;
        case "reverted": {
          ctx.stats.txReverted++;
          const o = await pub.readContract({
            address: dep.limitOrders,
            abi: limitOrdersAbi,
            functionName: "orders",
            args: [id],
          });
          if (o.status !== OPEN) {
            ctx.stats.ordersLostRace++;
            this.open.delete(id);
            ctx.log.info("order was taken before our transaction", { id, hash: outcome.hash });
          } else {
            ctx.log.warn("order transaction reverted", { id, hash: outcome.hash });
          }
          return;
        }
      }
    } finally {
      this.inflight.delete(id);
    }
  }
}
