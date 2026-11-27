// SPDX-License-Identifier: GPL-3.0-or-later
import { erc20Abi, maxUint256, parseAbi, type Address } from "viem";
import { cdpEngineAbi } from "../abi/CdpEngine.js";
import type { Ctx, Task, TaskReport } from "../context.js";
import { LogCursor, latestBlock } from "../logscan.js";
import { liquidationProfit } from "../profit.js";

const priceOracleAbi = parseAbi(["function price() view returns (uint256 priceE18, bool valid)"]);

/** Optional: liquidates unsafe positions. Only ever instantiated when LIQUIDATE=1. */
export class LiquidationTask implements Task {
  readonly name = "liquidations";
  private readonly cursor: LogCursor;
  private readonly owners = new Set<Address>();
  private readonly lastNote = new Map<Address, string>();

  constructor(startBlock: bigint, chunk: bigint) {
    this.cursor = new LogCursor(startBlock, chunk);
  }

  private note(ctx: Ctx, owner: Address, text: string): void {
    if (this.lastNote.get(owner) === text) return;
    this.lastNote.set(owner, text);
    ctx.log.info("position not liquidated", { owner, reason: text });
  }

  async run(ctx: Ctx): Promise<TaskReport> {
    const { pub, dep } = ctx;
    const head = await latestBlock(pub);
    await this.cursor.scan(head.number, async (from, to) => {
      const logs = await pub.getContractEvents({
        address: dep.cdpEngine,
        abi: cdpEngineAbi,
        eventName: "Borrowed",
        fromBlock: from,
        toBlock: to,
      });
      for (const l of logs) if (l.args.owner !== undefined) this.owners.add(l.args.owner);
    });

    // Never act (or spam) while the oracle is invalid: the engine refuses liquidations then.
    const oracleAddress = await pub.readContract({ address: dep.cdpEngine, abi: cdpEngineAbi, functionName: "oracle" });
    const [priceE18, valid] = await pub.readContract({ address: oracleAddress, abi: priceOracleAbi, functionName: "price" });
    if (!valid) return { tracked: this.owners.size, note: "oracle invalid; liquidations paused" };

    const bonus = await pub.readContract({ address: dep.cdpEngine, abi: cdpEngineAbi, functionName: "liquidationBonusBps" });
    const minProfit = ctx.cfg.liqMinProfitOusd > 0n ? ctx.cfg.liqMinProfitOusd : 1n; // profit must be positive

    for (const owner of [...this.owners]) {
      const [collateral, debt] = await pub.readContract({
        address: dep.cdpEngine,
        abi: cdpEngineAbi,
        functionName: "position",
        args: [owner],
      });
      if (debt === 0n) {
        this.owners.delete(owner);
        this.lastNote.delete(owner);
        continue;
      }
      const unsafe = await pub.readContract({
        address: dep.cdpEngine,
        abi: cdpEngineAbi,
        functionName: "isLiquidatable",
        args: [owner],
      });
      if (!unsafe) continue;

      const repay = await pub.readContract({
        address: dep.cdpEngine,
        abi: cdpEngineAbi,
        functionName: "maxRepay",
        args: [owner],
      });
      const balance = await pub.readContract({
        address: dep.ousd,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [ctx.sender.address],
      });
      // The debt grows with interest every second, so the engine will ask for a little more than `repay` when
      // the transaction is mined: keep 0.01% in hand (hours of interest at the highest rate the engine allows).
      const needed = repay + repay / 10_000n + 1n;
      if (balance < needed) {
        ctx.stats.skipped++;
        this.note(ctx, owner, `keeper holds ${balance} OUSD, needs ${needed}`);
        continue;
      }
      const profit = liquidationProfit(repay, collateral, bonus, priceE18);
      if (profit < minProfit) {
        ctx.stats.skipped++;
        this.note(ctx, owner, `profit ${profit} OUSD below required ${minProfit}`);
        continue;
      }
      const outcome = await ctx.sender.submit({
        address: dep.cdpEngine,
        abi: cdpEngineAbi,
        functionName: "liquidate",
        // "The limit of the block the transaction lands in" (the engine's meaning of the maximum value). The
        // amount read above is stale by then: for a position that may be closed completely it would leave a
        // few base units of interest behind, which the engine refuses (DustRemainder).
        args: [owner, maxUint256],
      });
      switch (outcome.status) {
        case "success":
          ctx.stats.liquidations++;
          this.lastNote.delete(owner);
          ctx.log.info("position liquidated", { owner, repaid: repay, profit, hash: outcome.hash });
          break;
        case "simulation-failed":
          ctx.stats.skipped++;
          this.note(ctx, owner, `simulation failed: ${outcome.error.name ?? outcome.error.message}`);
          break;
        case "skipped":
          ctx.stats.skipped++;
          this.note(ctx, owner, outcome.reason);
          break;
        case "reverted":
          ctx.stats.txReverted++;
          ctx.log.warn("liquidation transaction reverted", { owner, hash: outcome.hash });
          break;
      }
    }
    return { tracked: this.owners.size };
  }
}
