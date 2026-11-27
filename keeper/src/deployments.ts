// SPDX-License-Identifier: GPL-3.0-or-later
import { existsSync, readFileSync } from "node:fs";
import { isAddress, isHex, type Address, type Hex } from "viem";
import type { Config } from "./config.js";

export interface Deployments {
  chainId: number;
  bridge: Address;
  oxmr: Address;
  factory: Address;
  router: Address;
  weth: Address;
  limitOrders: Address;
  depositSwapper: Address;
  ousd: Address;
  cdpEngine: Address;
  oracle: Address;
  /** Lending market (present when that phase was deployed; needed only with LEND_LIQUIDATE=1). */
  morpho: Address;
  lendLens: Address;
  /** Loan token symbol -> market id and its oracle adapter. */
  lendMarkets: Record<string, LendMarket>;
}

export interface LendMarket {
  id: Hex;
  oracle: Address;
}

const FIELDS = [
  "bridge",
  "oxmr",
  "factory",
  "router",
  "weth",
  "limitOrders",
  "depositSwapper",
  "ousd",
  "cdpEngine",
  "oracle",
  "morpho",
  "lendLens",
] as const;

/** Which deployment entries the enabled features need. Entries nobody needs may be missing. */
export function neededFields(c: Pick<Config, "orders" | "intents" | "oracle" | "liquidate" | "lendLiquidate">): string[] {
  const need = new Set<string>();
  if (c.orders) ["limitOrders", "router", "weth", "oxmr"].forEach((f) => need.add(f));
  if (c.intents) ["depositSwapper", "bridge"].forEach((f) => need.add(f));
  if (c.oracle) need.add("oracle");
  if (c.liquidate) ["cdpEngine", "ousd"].forEach((f) => need.add(f));
  if (c.lendLiquidate) ["morpho", "lendLens", "lendMarkets"].forEach((f) => need.add(f));
  return [...need];
}

export function parseDeployments(raw: string, need: string[]): Deployments {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error("deployments file is not valid JSON");
  }
  if (typeof json !== "object" || json === null) throw new Error("deployments file must be a JSON object");
  const o = json as Record<string, unknown>;
  if (typeof o.chainId !== "number") throw new Error("deployments file: chainId missing");
  const out: Record<string, unknown> = { chainId: o.chainId };
  for (const f of FIELDS) {
    const v = o[f];
    if ((v === undefined || v === null) && !need.includes(f)) continue; // phase 1 files carry null for the stablecoin contracts
    if (typeof v !== "string" || !isAddress(v, { strict: false })) {
      throw new Error(`deployments file: ${f} is missing or not an address`);
    }
    out[f] = v;
  }
  // The lending markets: read only when the feature needs them; otherwise the key may be null, absent or anything.
  if (need.includes("lendMarkets")) {
    const m = o.lendMarkets;
    if (typeof m !== "object" || m === null || Array.isArray(m) || Object.keys(m).length === 0) {
      throw new Error("deployments file: lendMarkets is missing or empty (the lending market is not deployed)");
    }
    const markets: Record<string, LendMarket> = {};
    for (const [symbol, raw] of Object.entries(m as Record<string, unknown>)) {
      const e = (raw ?? {}) as Record<string, unknown>;
      if (typeof e.id !== "string" || !isHex(e.id, { strict: true }) || e.id.length !== 66) {
        throw new Error(`deployments file: lendMarkets.${symbol}.id is not 32 bytes of hex`);
      }
      if (typeof e.oracle !== "string" || !isAddress(e.oracle, { strict: false })) {
        throw new Error(`deployments file: lendMarkets.${symbol}.oracle is not an address`);
      }
      markets[symbol] = { id: e.id as Hex, oracle: e.oracle as Address };
    }
    out.lendMarkets = markets;
  }
  return out as unknown as Deployments;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Waits (up to waitMs) until the file exists and is valid, then returns it. */
export async function waitForDeployments(path: string, need: string[], waitMs: number): Promise<Deployments> {
  const deadline = Date.now() + waitMs;
  let lastError = "file does not exist";
  for (;;) {
    if (existsSync(path)) {
      try {
        return parseDeployments(readFileSync(path, "utf8"), need);
      } catch (e) {
        lastError = (e as Error).message;
      }
    }
    if (Date.now() >= deadline) throw new Error(`deployments not available after ${waitMs} ms: ${lastError}`);
    await sleep(Math.min(1_000, Math.max(50, deadline - Date.now())));
  }
}
