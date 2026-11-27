// SPDX-License-Identifier: GPL-3.0-or-later
// TEST TOOLING. Drives the Rust keeper (the `oxmr-keeper-driver` binary of the test image) from the same kind of
// tests as the TypeScript keeper's: `runOnce()`, `status()`, the counters and the list of attempted calls.
// The driver runs in Docker (Rust is not installed on the host) and reaches Anvil on the host through
// host.docker.internal. Image: RS_KEEPER_TEST_IMAGE (default oxmr/keeper-test:rs-dev, built with
// `docker build --target test keeper-rs`); production image for the process tests: RS_KEEPER_IMAGE.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PORT, type Env } from "./harness.js";

export const TEST_IMAGE = process.env.RS_KEEPER_TEST_IMAGE ?? "oxmr/keeper-test:rs-dev";
export const KEEPER_IMAGE = process.env.RS_KEEPER_IMAGE ?? "oxmr/keeper:rs-dev";
export const HOST_RPC = `http://host.docker.internal:${PORT}`;

// Anvil's well-known PUBLIC test key (account 1). Never use it with real funds.
export const KEEPER_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";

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
  txSent: number;
}

export interface OracleStatus {
  address: string;
  valid: boolean;
  priceE18: string;
  lastUpdate: number;
  period: number;
  maxAge: number;
  secondsUntilStale: number;
}

export interface KeeperStatus {
  startedAt: string;
  address: string;
  healthy: boolean;
  running: boolean;
  runs: number;
  lastRun?: { startedAt: string; endedAt: string; durationMs: number; ok: boolean };
  consecutiveErrors: number;
  nextDelayMs: number;
  lastError?: { time: string; task: string; message: string };
  features: Record<string, boolean>;
  counts: Stats;
  tasks: Record<string, { tracked?: number; oracles?: OracleStatus[]; note?: string }>;
}

const live = new Set<string>();
let counter = 0;

/** Kills every container this process started (used in afterAll, also when a test failed half way). */
export function killAll(): void {
  for (const name of live) {
    try {
      execFileSync("docker", ["kill", name], { stdio: "ignore" });
    } catch {
      // already gone
    }
  }
  live.clear();
}

/** Environment of a keeper as the TypeScript `testConfig` sets it. */
export function keeperEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    RPC_URL: HOST_RPC,
    KEEPER_KEY,
    POLL_INTERVAL_MS: "100",
    RETRY_BASE_MS: "50",
    RETRY_MAX_MS: "400",
    ...extra,
  };
}

function dockerArgs(name: string, dir: string, env: Record<string, string>, tail: string[]): string[] {
  const args = ["run", "--rm", "-i", "--name", name, "--add-host", "host.docker.internal:host-gateway", "-v", `${dir}:/d:ro`];
  for (const [k, v] of Object.entries(env)) args.push("-e", `${k}=${v}`);
  return [...args, ...tail];
}

export interface TestKeeper {
  keeper: { runOnce(): Promise<boolean>; status(): KeeperStatus };
  ctx: { stats: Stats };
  sender: { sent: number };
  /** Function names of every transaction the keeper tried to send (also those whose simulation failed). */
  calls: string[];
  /** The RPC of the keeper "goes down" (`getBlock` fails) or comes back. */
  failBlock(down: boolean): Promise<void>;
  /** After the next `eth_call` of this function (signature, e.g. `isExecutable(uint256)`), run `fn` before the keeper goes on. */
  afterNextCall(signature: string, fn: () => Promise<void>): Promise<void>;
  stop(): Promise<void>;
}

/** Starts the driver with the deployments `dep` (written to a private folder) and the usual test settings. */
export async function makeKeeper(dep: object, extra: Record<string, string> = {}): Promise<TestKeeper> {
  const dir = mkdtempSync(join(tmpdir(), "keeper-rs-"));
  writeFileSync(join(dir, "deployments.json"), JSON.stringify({ ...dep, tokens: {}, pairs: {} }, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
  const name = `oxmr-keeper-test-${process.pid}-${++counter}`;
  live.add(name);
  const proc: ChildProcess = spawn(
    "docker",
    dockerArgs(name, dir, keeperEnv({ DEPLOYMENTS_FILE: "/d/deployments.json", ...extra }), ["--entrypoint", "oxmr-keeper-driver", TEST_IMAGE]),
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  const lines: string[] = [];
  const waiters: ((l: string | null) => void)[] = [];
  let closed = false;
  createInterface({ input: proc.stdout! }).on("line", (l) => {
    const w = waiters.shift();
    if (w) w(l);
    else lines.push(l);
  });
  proc.on("close", () => {
    closed = true;
    for (const w of waiters.splice(0)) w(null);
  });
  const nextLine = () =>
    new Promise<string | null>((resolve) => {
      const l = lines.shift();
      if (l !== undefined) resolve(l);
      else if (closed) resolve(null);
      else waiters.push(resolve);
    });
  const read = async (): Promise<Record<string, any>> => {
    const l = await nextLine();
    if (l === null) throw new Error("the keeper driver ended");
    return JSON.parse(l) as Record<string, any>;
  };
  const write = (cmd: string) => proc.stdin!.write(`${cmd}\n`);

  const ready = await read();
  if (ready.type !== "ready") throw new Error(`the keeper driver did not start: ${JSON.stringify(ready)}`);

  let last: KeeperStatus | undefined = ready.status as KeeperStatus; // status before the first run
  const hooks: (() => Promise<void>)[] = [];
  const k: TestKeeper = {
    keeper: {
      async runOnce() {
        write("run");
        for (;;) {
          const m = await read();
          if (m.type === "hook") {
            await hooks.shift()?.();
            write("ack");
          } else if (m.type === "run") {
            last = m.status as KeeperStatus;
            k.calls.splice(0, k.calls.length, ...(m.calls as string[]));
            return m.ok as boolean;
          } else {
            throw new Error(`unexpected driver message ${JSON.stringify(m)}`);
          }
        }
      },
      status() {
        if (!last) throw new Error("no run yet");
        return last;
      },
    },
    ctx: {
      get stats() {
        return (last?.counts ?? ({} as Stats)) as Stats;
      },
    },
    sender: {
      get sent() {
        return last?.counts.txSent ?? 0;
      },
    },
    calls: [],
    async failBlock(down) {
      write(`fail-block ${down ? "on" : "off"}`);
      await read();
    },
    async afterNextCall(signature, fn) {
      hooks.push(fn);
      write(`hook ${signature}`);
      await read();
    },
    async stop() {
      write("quit");
      proc.stdin!.end();
      await new Promise<void>((r) => (closed ? r() : proc.once("close", () => r())));
      live.delete(name);
      rmSync(dir, { recursive: true, force: true });
    },
  };
  return k;
}

/** A production-image container (`oxmr-keeper` itself), for the process tests. */
export function startKeeperProcess(dir: string, env: Record<string, string>, hostPort: number): { name: string; proc: ChildProcess; logs: string[] } {
  const name = `oxmr-keeper-proc-${process.pid}-${++counter}`;
  live.add(name);
  const args = dockerArgs(name, dir, { ...env, STATUS_PORT: "7300" }, [KEEPER_IMAGE]);
  args.splice(1, 0, "-p", `127.0.0.1:${hostPort}:7300`);
  const proc = spawn("docker", args, { stdio: ["ignore", "pipe", "inherit"] });
  const logs: string[] = [];
  createInterface({ input: proc.stdout! }).on("line", (l) => logs.push(l));
  return { name, proc, logs };
}
