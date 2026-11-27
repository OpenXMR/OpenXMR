// SPDX-License-Identifier: GPL-3.0-or-later
import type { Address } from "viem";
import type { Pub, Sender } from "./chain.js";
import type { Config } from "./config.js";
import type { Deployments } from "./deployments.js";
import type { Logger } from "./log.js";

export interface Stats {
  ordersExecuted: number;
  ordersLostRace: number;
  intentsExecuted: number;
  intentsRetried: number;
  intentsNoticed: number;
  intentsExpired: number;
  oracleSyncs: number;
  oracleUpdates: number;
  liquidations: number;
  lendLiquidations: number;
  txReverted: number;
  skipped: number;
}

export function emptyStats(): Stats {
  return {
    ordersExecuted: 0,
    ordersLostRace: 0,
    intentsExecuted: 0,
    intentsRetried: 0,
    intentsNoticed: 0,
    intentsExpired: 0,
    oracleSyncs: 0,
    oracleUpdates: 0,
    liquidations: 0,
    lendLiquidations: 0,
    txReverted: 0,
    skipped: 0,
  };
}

export interface OracleStatus {
  address: Address;
  valid: boolean;
  priceE18: string;
  lastUpdate: number;
  period: number;
  maxAge: number;
  /** Seconds (chain time) until the price turns invalid for age; negative once it has. */
  secondsUntilStale: number;
}

export interface Ctx {
  cfg: Config;
  dep: Deployments;
  pub: Pub;
  sender: Sender;
  log: Logger;
  stats: Stats;
  /** Wall clock in ms (injectable for tests). */
  now: () => number;
}

/** What a task reports in /status. */
export interface TaskReport {
  tracked?: number;
  oracles?: OracleStatus[];
  note?: string;
}

export interface Task {
  readonly name: string;
  run(ctx: Ctx): Promise<TaskReport>;
}
