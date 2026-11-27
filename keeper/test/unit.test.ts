// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { ContractFunctionExecutionError, ContractFunctionRevertedError, encodeErrorResult } from "viem";
import { limitOrdersAbi } from "../src/abi/LimitOrders.js";
import { RetrySchedule, backoffDelay } from "../src/backoff.js";
import { describeError } from "../src/chain.js";
import { ConfigError, parseConfig } from "../src/config.js";
import { neededFields, parseDeployments } from "../src/deployments.js";
import { isProfitable, liquidationProfit, seizedCollateral } from "../src/profit.js";
import { isLostRace } from "../src/tasks/orders.js";

// Anvil's well-known public test key (account 1). Never use it with real funds.
const KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const base = { RPC_URL: "http://127.0.0.1:8575", KEEPER_KEY: KEY, DEPLOYMENTS_FILE: "deployments/31337.json" };

describe("config", () => {
  it("accepts a minimal environment and applies defaults", () => {
    const c = parseConfig(base);
    expect(c.orders && c.intents && c.oracle).toBe(true);
    expect(c.liquidate).toBe(false);
    expect(c.intentsNotice).toBe(true);
    expect(parseConfig({ ...base, INTENTS_NOTICE: "0" }).intentsNotice).toBe(false);
    expect(c.statusPort).toBe(7300);
    expect(c.maxFeePerGas).toBe(100_000_000_000n);
  });

  it("refuses to start on missing values and lists every problem", () => {
    let err: unknown;
    try {
      parseConfig({});
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ConfigError);
    const problems = (err as ConfigError).problems.join("|");
    expect(problems).toContain("RPC_URL");
    expect(problems).toContain("KEEPER_KEY");
    expect(problems).toContain("DEPLOYMENTS_FILE");
  });

  it.each([
    [{ RPC_URL: "ftp://x" }, "RPC_URL"],
    [{ KEEPER_KEY: "0x1234" }, "keeper key"],
    [{ KEEPER_KEY: "not hex" }, "keeper key"],
    [{ ORDERS: "yes" }, "ORDERS"],
    [{ LIQUIDATE: "2" }, "LIQUIDATE"],
    [{ POLL_INTERVAL_MS: "fast" }, "POLL_INTERVAL_MS"],
    [{ POLL_INTERVAL_MS: "10" }, "POLL_INTERVAL_MS"],
    [{ MAX_FEE_PER_GAS: "-1" }, "MAX_FEE_PER_GAS"],
    [{ MAX_FEE_PER_GAS: "0" }, "MAX_FEE_PER_GAS"],
    [{ GAS_MARGIN_BPS: "5000" }, "GAS_MARGIN_BPS"],
    [{ STATUS_PORT: "70000" }, "STATUS_PORT"],
    [{ ORDERS: "0", INTENTS: "0", ORACLE: "0", LIQUIDATE: "0" }, "every feature"],
  ])("rejects malformed value %o", (patch, needle) => {
    expect(() => parseConfig({ ...base, ...patch })).toThrow(needle);
  });

  it("reads the key from a file and refuses both sources at once", () => {
    const { KEEPER_KEY: _k, ...rest } = base;
    const c = parseConfig({ ...rest, KEEPER_KEY_FILE: "key.txt" }, () => `${KEY}\n`);
    expect(c.keeperKey).toBe(KEY);
    expect(() => parseConfig({ ...base, KEEPER_KEY_FILE: "key.txt" }, () => KEY)).toThrow("only one");
    expect(() =>
      parseConfig({ ...rest, KEEPER_KEY_FILE: "missing" }, () => {
        throw new Error("ENOENT");
      }),
    ).toThrow("cannot be read");
  });
});

describe("deployments", () => {
  const addr = "0x" + "11".repeat(20);
  it("requires only what the enabled features need", () => {
    const need = neededFields({ orders: false, intents: false, oracle: true, liquidate: false, lendLiquidate: false });
    const d = parseDeployments(JSON.stringify({ chainId: 31337, oracle: addr }), need);
    expect(d.oracle).toBe(addr);
    expect(() => parseDeployments(JSON.stringify({ chainId: 31337 }), need)).toThrow("oracle");
    expect(() => parseDeployments(JSON.stringify({ chainId: 31337, oracle: "0x12" }), need)).toThrow("oracle");
    expect(() => parseDeployments("{", need)).toThrow("JSON");
  });
});

describe("profitability rule", () => {
  const input = { gasUnits: 200_000n, gasPriceWei: 10n ** 9n, marginBps: 12_000n, minProfitWei: 0n };
  const gasCost = 200_000n * 10n ** 9n; // 2e14

  it("needs the fee to cover gas times the margin", () => {
    expect(isProfitable({ ...input, feeValueWei: (gasCost * 12_000n) / 10_000n })).toBe(true);
    expect(isProfitable({ ...input, feeValueWei: (gasCost * 12_000n) / 10_000n - 1n })).toBe(false);
  });
  it("needs the minimum profit", () => {
    expect(isProfitable({ ...input, feeValueWei: gasCost * 2n, minProfitWei: gasCost })).toBe(true);
    expect(isProfitable({ ...input, feeValueWei: gasCost * 2n, minProfitWei: gasCost + 1n })).toBe(false);
  });
  it("never executes for a zero fee", () => {
    expect(isProfitable({ ...input, feeValueWei: 0n, gasUnits: 0n })).toBe(false);
  });
});

describe("liquidation profit", () => {
  it("matches the engine's worked example (price 100, 10% bonus)", () => {
    const repay = 300n * 10n ** 18n;
    expect(seizedCollateral(repay, 1000n, 100n * 10n ** 18n)).toBe(3_300_000_000_000n); // 3.3 XMR
    expect(liquidationProfit(repay, 10n * 10n ** 12n, 1000n, 100n * 10n ** 18n)).toBe(30n * 10n ** 18n);
  });
  it("uses what the position holds when collateral runs out", () => {
    // 10 XMR at 38 USD, repay 351.75 offered: contract takes all 10 XMR and charges ceil(380 / 1.1)
    const p = liquidationProfit(351_750n * 10n ** 15n, 10n * 10n ** 12n, 1000n, 38n * 10n ** 18n);
    expect(p).toBe(380n * 10n ** 18n - 345_454_545_454_545_454_546n);
  });
});

describe("backoff", () => {
  it("doubles and is capped", () => {
    expect([0, 1, 2, 3, 4, 10].map((n) => backoffDelay(n, 100, 1_000))).toEqual([0, 100, 200, 400, 800, 1_000]);
    expect(backoffDelay(1000, 100, 1_000)).toBe(1_000);
  });
  it("schedules retries per key and clears on success", () => {
    const r = new RetrySchedule(100, 1_000);
    expect(r.ready("a", 0)).toBe(true);
    expect(r.failed("a", 0)).toBe(100);
    expect(r.ready("a", 99)).toBe(false);
    expect(r.ready("a", 100)).toBe(true);
    expect(r.failed("a", 100)).toBe(200);
    expect(r.ready("b", 0)).toBe(true);
    r.clear("a");
    expect(r.failed("a", 1_000)).toBe(100);
  });
});

describe("someone else executed first", () => {
  const revert = (errorName: "OrderNotOpen" | "LimitNotReached") => {
    const data =
      errorName === "OrderNotOpen"
        ? encodeErrorResult({ abi: limitOrdersAbi, errorName, args: [7n] })
        : encodeErrorResult({ abi: limitOrdersAbi, errorName, args: [1n, 2n] });
    const inner = new ContractFunctionRevertedError({ abi: limitOrdersAbi, data, functionName: "executeAgainstPool" });
    return new ContractFunctionExecutionError(inner, { abi: limitOrdersAbi, functionName: "executeAgainstPool", args: [7n] });
  };

  it("recognises the order-closed revert behind viem's wrapper errors", () => {
    const info = describeError(revert("OrderNotOpen"));
    expect(info.name).toBe("OrderNotOpen");
    expect(isLostRace(info.name)).toBe(true);
  });
  it("does not treat a missed price limit as a lost race", () => {
    const info = describeError(revert("LimitNotReached"));
    expect(info.name).toBe("LimitNotReached");
    expect(isLostRace(info.name)).toBe(false);
    expect(isLostRace(undefined)).toBe(false);
  });
});
