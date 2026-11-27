// SPDX-License-Identifier: GPL-3.0-or-later
// Integration tests of the RUST keeper, the "loop and status" and "process" groups of keeper/test/integration.test.ts.
// RS: the process tests run the production image (`oxmr-keeper`, built from keeper-rs/Dockerfile) as the container
// would run on machine A; the status endpoints, the loop and the shutdown on SIGTERM are tested on that.
import { execFileSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { E18, XMR, abis, blockTime, deployEnv, giveOxmr, keeperAccount, maker, pub, send, startAnvil, stopAnvil, type Env } from "./harness.js";
import { HOST_RPC, KEEPER_IMAGE, KEEPER_KEY, killAll, makeKeeper, startKeeperProcess, type KeeperStatus, type TestKeeper } from "./rustKeeper.js";

let anvil: ChildProcess | undefined;
beforeAll(async () => {
  anvil = await startAnvil();
});
afterAll(() => {
  killAll();
  stopAnvil(anvil);
});

const started: TestKeeper[] = [];
afterEach(async () => {
  for (const k of started.splice(0)) await k.stop().catch(() => undefined);
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function placeOrder(e: Env, minOut: bigint, feeBps = 100, amountIn = 10n * XMR): Promise<bigint> {
  await send(maker, e.oxmr, abis.erc20, "approve", [e.limitOrders, amountIn]);
  const expiry = (await blockTime()) + 10_000_000n;
  await send(maker, e.limitOrders, abis.limitOrders, "placeOrder", [e.oxmr, e.dai, amountIn, minOut, expiry, feeBps]);
  return ((await pub.readContract({ address: e.limitOrders, abi: abis.limitOrders, functionName: "nextOrderId" })) as bigint) - 1n;
}

const getJson = async (url: string, init?: RequestInit) => {
  const res = await fetch(url, init);
  return { status: res.status, body: (await res.json()) as Record<string, any> };
};

describe("loop and status", () => {
  it("backs off and recovers when the RPC fails", async () => {
    const e = await deployEnv();
    const k = await makeKeeper(e, { ORACLE: "0", INTENTS: "0", RPC_BACKOFF_BASE_MS: "500" });
    started.push(k);
    await k.failBlock(true);
    expect(await k.keeper.runOnce()).toBe(false);
    expect(k.keeper.status().consecutiveErrors).toBe(1);
    expect(k.keeper.status().nextDelayMs).toBe(500);
    expect(await k.keeper.runOnce()).toBe(false);
    expect(k.keeper.status().nextDelayMs).toBe(1000);
    expect(k.keeper.status().lastError?.message).toContain("rpc down");
    await k.failBlock(false);
    expect(await k.keeper.runOnce()).toBe(true);
    expect(k.keeper.status().consecutiveErrors).toBe(0);
    expect(k.keeper.status().nextDelayMs).toBe(100);
  });
});

describe("process (production image)", () => {
  it("serves /status and /health, refuses other paths and methods, and stops gracefully on SIGTERM", async () => {
    const e = await deployEnv();
    const dir = mkdtempSync(join(tmpdir(), "keeper-rs-proc-"));
    writeFileSync(join(dir, "31337.json"), JSON.stringify({ ...e, tokens: {}, pairs: {} }));
    const { name, proc, logs } = startKeeperProcess(
      dir,
      { RPC_URL: HOST_RPC, KEEPER_KEY, DEPLOYMENTS_FILE: "/d/31337.json", POLL_INTERVAL_MS: "200", ORACLE: "0", INTENTS: "0" },
      17301,
    );
    try {
      let status: Record<string, any> = {};
      for (let i = 0; i < 100 && !((status.runs ?? 0) >= 2); i++) {
        await sleep(200);
        status = (await getJson("http://127.0.0.1:17301/status").then((r) => r.body).catch(() => ({}))) as Record<string, any>;
      }
      const s = status as unknown as KeeperStatus;
      expect(s.runs).toBeGreaterThanOrEqual(2);
      expect(s.lastRun?.ok).toBe(true);
      expect(s.address).toBe(keeperAccount.address);
      expect(s.features).toEqual({ orders: true, intents: false, oracle: false, liquidate: false, lendLiquidate: false });
      expect(Object.keys(s.counts)).toEqual([
        "ordersExecuted", "ordersLostRace", "intentsExecuted", "intentsRetried", "intentsNoticed", "intentsExpired",
        "oracleSyncs", "oracleUpdates", "liquidations", "lendLiquidations", "txReverted", "skipped", "txSent",
      ]);
      expect(s.tasks.orders).toEqual({ tracked: 0 });
      expect(await getJson("http://127.0.0.1:17301/health")).toEqual({ status: 200, body: { healthy: true } });
      expect((await getJson("http://127.0.0.1:17301/nope")).status).toBe(404);
      const post = await getJson("http://127.0.0.1:17301/status", { method: "POST" });
      expect(post).toEqual({ status: 405, body: { error: "method not allowed" } });
      // the image's own health check (no curl in the image)
      expect(execFileSync("docker", ["exec", name, "oxmr-keeper", "healthcheck"]).length).toBe(0);

      const exit = new Promise<number | null>((r) => proc.once("close", (c) => r(c)));
      execFileSync("docker", ["stop", "--time", "20", name], { stdio: "ignore" });
      expect(await exit).toBe(0);
      const text = logs.join("\n");
      expect(text).toContain('"msg":"keeper started"');
      expect(text).toContain('"msg":"shutting down","signal":"SIGTERM"');
    } finally {
      killAll();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("starts from environment variables only, waits for the deployments file, and executes an order", async () => {
    const e = await deployEnv();
    await giveOxmr(e, maker.address, 20n * XMR);
    const id = await placeOrder(e, 1_000n * E18);
    const dir = mkdtempSync(join(tmpdir(), "keeper-rs-proc-"));
    const file = join(dir, "31337.json");
    const { proc } = startKeeperProcess(
      dir,
      { RPC_URL: HOST_RPC, KEEPER_KEY, DEPLOYMENTS_FILE: "/d/31337.json", DEPLOYMENTS_WAIT_MS: "60000", POLL_INTERVAL_MS: "200", ORACLE: "0", INTENTS: "0" },
      17301,
    );
    try {
      await sleep(2_500); // the file does not exist yet: the process must be waiting, not dead
      expect(proc.exitCode).toBeNull();
      writeFileSync(file, JSON.stringify({ ...e, tokens: {}, pairs: {} }));
      let status: { counts?: { ordersExecuted: number } } = {};
      for (let i = 0; i < 100 && status.counts?.ordersExecuted !== 1; i++) {
        await sleep(200);
        status = (await getJson("http://127.0.0.1:17301/status").then((r) => r.body).catch(() => ({}))) as typeof status;
      }
      expect(status.counts?.ordersExecuted).toBe(1);
      const o = (await pub.readContract({ address: e.limitOrders, abi: abis.limitOrders, functionName: "orders", args: [id] })) as { status: number };
      expect(o.status).toBe(2); // Filled
    } finally {
      killAll();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses to start on a bad configuration: exit code 2 and the problems in one log line", async () => {
    const dir = mkdtempSync(join(tmpdir(), "keeper-rs-proc-"));
    try {
      const out = (() => {
        try {
          execFileSync("docker", ["run", "--rm", "-e", "ORDERS=yes", KEEPER_IMAGE], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
          return { code: 0, stdout: "" };
        } catch (err) {
          const x = err as { status: number; stdout: string };
          return { code: x.status, stdout: x.stdout };
        }
      })();
      expect(out.code).toBe(2);
      const line = JSON.parse(out.stdout.trim()) as { level: string; msg: string; problems: string[] };
      expect(line.level).toBe("error");
      expect(line.msg).toBe("refusing to start");
      expect(line.problems).toEqual([
        "RPC_URL is required",
        "KEEPER_KEY or KEEPER_KEY_FILE is required",
        "DEPLOYMENTS_FILE is required",
        "ORDERS must be 0 or 1",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

