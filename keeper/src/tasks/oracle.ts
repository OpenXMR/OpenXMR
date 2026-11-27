// SPDX-License-Identifier: GPL-3.0-or-later
import { toHex, type Address } from "viem";
import { oracleRouterAbi } from "../abi/OracleRouter.js";
import { twapOracleAbi } from "../abi/TwapOracle.js";
import { uniswapV2PairAbi } from "../abi/UniswapV2Pair.js";
import type { Pub } from "../chain.js";
import type { Ctx, OracleStatus, Task, TaskReport } from "../context.js";
import { latestBlock } from "../logscan.js";

/**
 * Finds the TwapOracle(s) behind the configured oracle address: the address itself, or, for an
 * OracleRouter, its primary and fallback oracles. Anything that is not a TwapOracle (for example a
 * Chainlink oracle) needs no keeper.
 */
export async function resolveTwapOracles(pub: Pub, oracle: Address): Promise<Address[]> {
  const isTwap = async (a: Address): Promise<boolean> => {
    try {
      await pub.readContract({ address: a, abi: twapOracleAbi, functionName: "period" });
      await pub.readContract({ address: a, abi: twapOracleAbi, functionName: "pair" });
      return true;
    } catch {
      return false;
    }
  };
  if (await isTwap(oracle)) return [oracle];
  const found: Address[] = [];
  for (const fn of ["primary", "fallbackOracle"] as const) {
    try {
      const inner = await pub.readContract({ address: oracle, abi: oracleRouterAbi, functionName: fn });
      if (await isTwap(inner)) found.push(inner);
    } catch {
      // not a router
    }
  }
  return found;
}

/** Calls `pair.sync()` then `update()` once per TWAP period, as soon as the period has passed. */
export class OracleTask implements Task {
  readonly name = "oracle";
  private twaps?: Address[];

  async run(ctx: Ctx): Promise<TaskReport> {
    const { pub, dep } = ctx;
    this.twaps ??= await resolveTwapOracles(pub, dep.oracle);
    if (this.twaps.length === 0) {
      return { note: "configured oracle contains no TwapOracle; nothing to do" };
    }
    const statuses: OracleStatus[] = [];
    for (const twap of this.twaps) {
      const head = await latestBlock(pub);
      const [period, pair] = await Promise.all([
        pub.readContract({ address: twap, abi: twapOracleAbi, functionName: "period" }),
        pub.readContract({ address: twap, abi: twapOracleAbi, functionName: "pair" }),
      ]);
      // The contract's own condition: (pair timestamp at update time - pair timestamp of the previous update)
      // mod 2^32 >= period. The previous pair timestamp is private (storage slot 3, low 4 bytes). A sync made
      // now moves the pair timestamp to at least the current block time, so if the condition holds for the
      // current block time, update() will succeed after the sync; if not, nothing is sent.
      const slot = await pub.getStorageAt({ address: twap, slot: toHex(3) });
      const prevPairTs = Number(BigInt(slot ?? "0x0") & 0xffffffffn);
      const nowTs = Number(head.timestamp & 0xffffffffn);
      const [, , pairTs] = await pub.readContract({ address: pair, abi: uniswapV2PairAbi, functionName: "getReserves" });
      if (((nowTs - prevPairTs) >>> 0) >= Number(period)) {
        if (pairTs < nowTs) {
          const sync = await ctx.sender.submit({ address: pair, abi: uniswapV2PairAbi, functionName: "sync" });
          if (sync.status === "success") ctx.stats.oracleSyncs++;
          else ctx.log.warn("pair sync did not succeed", { pair, outcome: sync.status });
        }
        const upd = await ctx.sender.submit({ address: twap, abi: twapOracleAbi, functionName: "update" });
        if (upd.status === "success") {
          ctx.stats.oracleUpdates++;
          ctx.log.info("oracle updated", { oracle: twap, hash: upd.hash });
        } else {
          ctx.log.warn("oracle update did not succeed", {
            oracle: twap,
            outcome: upd.status,
            reason: upd.status === "simulation-failed" ? (upd.error.name ?? upd.error.message) : undefined,
          });
        }
      }
      statuses.push(await this.status(pub, twap));
    }
    return { oracles: statuses };
  }

  private async status(pub: Pub, twap: Address): Promise<OracleStatus> {
    const head = await latestBlock(pub);
    const [period, maxAge, lastUpdate, priced] = await Promise.all([
      pub.readContract({ address: twap, abi: twapOracleAbi, functionName: "period" }),
      pub.readContract({ address: twap, abi: twapOracleAbi, functionName: "maxAge" }),
      pub.readContract({ address: twap, abi: twapOracleAbi, functionName: "lastUpdate" }),
      pub.readContract({ address: twap, abi: twapOracleAbi, functionName: "price" }),
    ]);
    return {
      address: twap,
      valid: priced[1],
      priceE18: priced[0].toString(),
      lastUpdate: Number(lastUpdate),
      period: Number(period),
      maxAge: Number(maxAge),
      secondsUntilStale: Number(lastUpdate + maxAge) - Number(head.timestamp),
    };
  }
}
