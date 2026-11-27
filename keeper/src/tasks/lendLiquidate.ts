// SPDX-License-Identifier: GPL-3.0-or-later
import { maxUint256, parseAbi, zeroAddress, type Address, type Hex } from "viem";
import { lendLensAbi } from "../abi/LendLens.js";
import { morphoAbi } from "../abi/Morpho.js";
import { morphoEventsAbi } from "../abi/MorphoEvents.js";
import type { Ctx, Task, TaskReport } from "../context.js";
import { LogCursor, latestBlock } from "../logscan.js";
import { lendProfitEnough, planLendLiquidation } from "../lendProfit.js";

// `approve` without a return value in the ABI: works for standard tokens and for USDT-style tokens alike.
const tokenAbi = parseAbi([
  "function approve(address spender, uint256 amount)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function balanceOf(address owner) view returns (uint256)",
]);

/** Interest that accrues between reading the position and the transaction being mined: 0.01% in hand. */
const MARGIN_BPS = 1n;

interface MarketParams {
  loanToken: Address;
  collateralToken: Address;
  oracle: Address;
  irm: Address;
  lltv: bigint;
}

/**
 * Optional: liquidates unhealthy positions of the lending market (contracts/lend, Morpho Blue). Only ever
 * instantiated when LEND_LIQUIDATE=1. Liquidation there is open to anybody; this task is a convenience for
 * the operator and nothing in the system depends on it.
 */
export class LendLiquidationTask implements Task {
  readonly name = "lendLiquidations";
  private readonly cursor: LogCursor;
  /** `${marketId}:${borrower}` */
  private readonly positions = new Map<string, { id: Hex; symbol: string; borrower: Address }>();
  private readonly lastNote = new Map<string, string>();

  constructor(startBlock: bigint, chunk: bigint) {
    this.cursor = new LogCursor(startBlock, chunk);
  }

  private note(ctx: Ctx, key: string, market: string, borrower: Address, text: string): void {
    if (this.lastNote.get(key) === text) return;
    this.lastNote.set(key, text);
    ctx.log.info("lending position not liquidated", { market, borrower, reason: text });
  }

  async run(ctx: Ctx): Promise<TaskReport> {
    const { pub, dep } = ctx;
    const morpho = dep.morpho;
    const lens = dep.lendLens;
    const markets = Object.entries(dep.lendMarkets ?? {});
    if (markets.length === 0) return { tracked: 0, note: "no lending markets configured" };
    const symbolOf = new Map(markets.map(([symbol, m]) => [m.id.toLowerCase(), symbol]));

    const head = await latestBlock(pub);
    await this.cursor.scan(head.number, async (from, to) => {
      // Only the configured markets: anybody can create other markets in the same contract.
      const logs = await pub.getContractEvents({
        address: morpho,
        abi: morphoEventsAbi,
        eventName: "Borrow",
        args: { id: markets.map(([, m]) => m.id) },
        fromBlock: from,
        toBlock: to,
      });
      for (const l of logs) {
        const { id, onBehalf } = l.args as { id?: Hex; onBehalf?: Address };
        if (id === undefined || onBehalf === undefined) continue;
        const symbol = symbolOf.get(id.toLowerCase());
        if (symbol === undefined) continue;
        this.positions.set(`${id.toLowerCase()}:${onBehalf.toLowerCase()}`, { id, symbol, borrower: onBehalf });
      }
    });

    let paused = 0;
    const marketData = new Map<string, Awaited<ReturnType<typeof this.readMarket>>>();
    for (const [key, p] of [...this.positions]) {
      let market = marketData.get(p.id);
      if (market === undefined) {
        market = await this.readMarket(ctx, lens, p.id);
        marketData.set(p.id, market);
      }
      // Never act (or spam) while the price is invalid: the market refuses liquidations then.
      if (!market.oracleValid || market.oraclePrice === 0n) {
        paused++;
        continue;
      }
      const pos = await pub.readContract({ address: lens, abi: lendLensAbi, functionName: "getPosition", args: [p.id, p.borrower, zeroAddress] });
      if (pos.borrowShares === 0n) {
        this.positions.delete(key);
        this.lastNote.delete(key);
        continue;
      }
      if (!pos.liquidatable) continue;

      const params = market.params as MarketParams;
      const balance = await pub.readContract({ address: params.loanToken, abi: tokenAbi, functionName: "balanceOf", args: [ctx.sender.address] });
      const plan = planLendLiquidation({
        collateral: pos.collateral,
        borrowAssets: pos.borrowAssets,
        borrowShares: pos.borrowShares,
        oraclePrice: market.oraclePrice,
        incentiveFactor: market.liquidationIncentiveFactor,
        balance,
        marginBps: MARGIN_BPS,
      });
      if (plan.mode === "none") {
        ctx.stats.skipped++;
        this.note(ctx, key, p.symbol, p.borrower, plan.reason);
        continue;
      }
      if (!lendProfitEnough(plan.profit, plan.expectedRepay, ctx.cfg.lendLiqMinProfitBps)) {
        ctx.stats.skipped++;
        this.note(ctx, key, p.symbol, p.borrower, `profit ${plan.profit} on a repayment of ${plan.expectedRepay} is below ${ctx.cfg.lendLiqMinProfitBps} bps`);
        continue;
      }
      if (!(await this.ensureAllowance(ctx, params.loanToken, morpho, plan.expectedRepay + plan.expectedRepay / 100n + 1n))) {
        this.note(ctx, key, p.symbol, p.borrower, "the loan token could not be approved for the market");
        continue;
      }
      const outcome = await ctx.sender.submit({
        address: morpho,
        abi: morphoAbi,
        functionName: "liquidate",
        args: [params, p.borrower, plan.seizedAssets, plan.repaidShares, "0x"],
      });
      switch (outcome.status) {
        case "success":
          ctx.stats.lendLiquidations++;
          this.lastNote.delete(key);
          ctx.log.info("lending position liquidated", {
            market: p.symbol,
            borrower: p.borrower,
            mode: plan.mode,
            repaid: plan.expectedRepay,
            seized: plan.expectedSeized,
            profit: plan.profit,
            hash: outcome.hash,
          });
          break;
        case "simulation-failed":
          ctx.stats.skipped++;
          this.note(ctx, key, p.symbol, p.borrower, `simulation failed: ${outcome.error.name ?? outcome.error.message}`);
          break;
        case "skipped":
          ctx.stats.skipped++;
          this.note(ctx, key, p.symbol, p.borrower, outcome.reason);
          break;
        case "reverted":
          ctx.stats.txReverted++;
          ctx.log.warn("lending liquidation transaction reverted", { market: p.symbol, borrower: p.borrower, hash: outcome.hash });
          break;
      }
    }
    return paused > 0
      ? { tracked: this.positions.size, note: `oracle invalid for ${paused} position(s); liquidations paused there` }
      : { tracked: this.positions.size };
  }

  private readMarket(ctx: Ctx, lens: Address, id: Hex) {
    return ctx.pub.readContract({ address: lens, abi: lendLensAbi, functionName: "getMarket", args: [id] });
  }

  /** Makes sure the market may pull `needed` loan tokens. USDT-style: a non-zero allowance is reset to 0 first. */
  private async ensureAllowance(ctx: Ctx, token: Address, spender: Address, needed: bigint): Promise<boolean> {
    const current = await ctx.pub.readContract({ address: token, abi: tokenAbi, functionName: "allowance", args: [ctx.sender.address, spender] });
    if (current >= needed) return true;
    if (current > 0n) {
      const reset = await ctx.sender.submit({ address: token, abi: tokenAbi, functionName: "approve", args: [spender, 0n] });
      if (reset.status !== "success") return false;
    }
    const set = await ctx.sender.submit({ address: token, abi: tokenAbi, functionName: "approve", args: [spender, maxUint256] });
    return set.status === "success";
  }
}
