// SPDX-License-Identifier: GPL-3.0-or-later
import { readFileSync } from "node:fs";
import { isHex, type Hex } from "viem";

export class ConfigError extends Error {
  constructor(public readonly problems: string[]) {
    super(`invalid configuration: ${problems.join("; ")}`);
    this.name = "ConfigError";
  }
}

export interface Config {
  rpcUrl: string;
  keeperKey: Hex;
  deploymentsFile: string;
  deploymentsWaitMs: number;
  pollIntervalMs: number;
  orders: boolean;
  intents: boolean;
  /** Intents: announce a mint (`notice`) when this keeper is not the one named in the intent. */
  intentsNotice: boolean;
  oracle: boolean;
  liquidate: boolean;
  /** Optional: liquidate unhealthy positions of the lending market (contracts/lend). Off by default. */
  lendLiquidate: boolean;
  /** Upper bound for maxFeePerGas (wei). Nothing is sent when the network asks for more. */
  maxFeePerGas: bigint;
  maxGasLimit: bigint;
  /** Orders: the keeper fee must cover gas by this margin (10000 = exactly, 12000 = 1.2x). */
  gasMarginBps: bigint;
  /** Orders: required profit (fee value minus gas cost) in wei. */
  minProfitWei: bigint;
  /** Liquidations: required profit in OUSD base units (18 decimals). */
  liqMinProfitOusd: bigint;
  /** Lending liquidations: required profit in 1/10000 of the repaid loan tokens (the profit must also be above 0). */
  lendLiqMinProfitBps: bigint;
  startBlock: bigint;
  logChunk: bigint;
  retryBaseMs: number;
  retryMaxMs: number;
  rpcBackoffBaseMs: number;
  rpcBackoffMaxMs: number;
  receiptTimeoutMs: number;
  statusPort: number;
  statusHost: string;
}

type Env = Record<string, string | undefined>;

export function parseConfig(env: Env, readFile: (p: string) => string = (p) => readFileSync(p, "utf8")): Config {
  const problems: string[] = [];
  const text = (name: string): string | undefined => {
    const v = env[name]?.trim();
    return v === undefined || v === "" ? undefined : v;
  };
  const required = (name: string): string => {
    const v = text(name);
    if (v === undefined) {
      problems.push(`${name} is required`);
      return "";
    }
    return v;
  };
  const flag = (name: string, def: boolean): boolean => {
    const v = text(name);
    if (v === undefined) return def;
    if (v !== "0" && v !== "1") {
      problems.push(`${name} must be 0 or 1`);
      return def;
    }
    return v === "1";
  };
  const int = (name: string, def: number, min: number, max = Number.MAX_SAFE_INTEGER): number => {
    const v = text(name);
    if (v === undefined) return def;
    if (!/^\d+$/.test(v) || Number(v) < min || Number(v) > max) {
      problems.push(`${name} must be an integer between ${min} and ${max}`);
      return def;
    }
    return Number(v);
  };
  const big = (name: string, def: bigint, min = 0n): bigint => {
    const v = text(name);
    if (v === undefined) return def;
    if (!/^\d+$/.test(v) || BigInt(v) < min) {
      problems.push(`${name} must be an integer >= ${min}`);
      return def;
    }
    return BigInt(v);
  };

  const rpcUrl = required("RPC_URL");
  if (rpcUrl !== "" && !/^(https?|wss?):\/\/\S+$/.test(rpcUrl)) problems.push("RPC_URL must be an http(s) or ws(s) URL");

  let key = text("KEEPER_KEY");
  const keyFile = text("KEEPER_KEY_FILE");
  if (key !== undefined && keyFile !== undefined) problems.push("set only one of KEEPER_KEY and KEEPER_KEY_FILE");
  else if (key === undefined && keyFile !== undefined) {
    try {
      key = readFile(keyFile).trim();
    } catch {
      problems.push("KEEPER_KEY_FILE cannot be read");
    }
  } else if (key === undefined) problems.push("KEEPER_KEY or KEEPER_KEY_FILE is required");
  if (key !== undefined && !(isHex(key, { strict: true }) && key.length === 66)) {
    problems.push("the keeper key must be 0x followed by 64 hex characters");
  }

  const cfg: Config = {
    rpcUrl,
    keeperKey: (key ?? "0x") as Hex,
    deploymentsFile: required("DEPLOYMENTS_FILE"),
    deploymentsWaitMs: int("DEPLOYMENTS_WAIT_MS", 300_000, 0),
    pollIntervalMs: int("POLL_INTERVAL_MS", 5_000, 100),
    orders: flag("ORDERS", true),
    intents: flag("INTENTS", true),
    intentsNotice: flag("INTENTS_NOTICE", true),
    oracle: flag("ORACLE", true),
    liquidate: flag("LIQUIDATE", false),
    lendLiquidate: flag("LEND_LIQUIDATE", false),
    maxFeePerGas: big("MAX_FEE_PER_GAS", 100_000_000_000n, 1n),
    maxGasLimit: big("MAX_GAS_LIMIT", 1_500_000n, 21_000n),
    gasMarginBps: big("GAS_MARGIN_BPS", 12_000n, 10_000n),
    minProfitWei: big("MIN_PROFIT_WEI", 0n),
    liqMinProfitOusd: big("LIQ_MIN_PROFIT_OUSD", 0n),
    lendLiqMinProfitBps: big("LEND_LIQ_MIN_PROFIT_BPS", 0n),
    startBlock: big("START_BLOCK", 0n),
    logChunk: big("LOG_CHUNK", 5_000n, 1n),
    retryBaseMs: int("RETRY_BASE_MS", 10_000, 1),
    retryMaxMs: int("RETRY_MAX_MS", 600_000, 1),
    rpcBackoffBaseMs: int("RPC_BACKOFF_BASE_MS", 1_000, 1),
    rpcBackoffMaxMs: int("RPC_BACKOFF_MAX_MS", 60_000, 1),
    receiptTimeoutMs: int("RECEIPT_TIMEOUT_MS", 120_000, 1_000),
    statusPort: int("STATUS_PORT", 7300, 1, 65_535),
    statusHost: text("STATUS_HOST") ?? "0.0.0.0",
  };
  if (!cfg.orders && !cfg.intents && !cfg.oracle && !cfg.liquidate && !cfg.lendLiquidate) problems.push("every feature is switched off");
  if (cfg.retryMaxMs < cfg.retryBaseMs) problems.push("RETRY_MAX_MS must be >= RETRY_BASE_MS");
  if (cfg.rpcBackoffMaxMs < cfg.rpcBackoffBaseMs) problems.push("RPC_BACKOFF_MAX_MS must be >= RPC_BACKOFF_BASE_MS");
  if (problems.length > 0) throw new ConfigError(problems);
  return cfg;
}
