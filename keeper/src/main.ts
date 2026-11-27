// SPDX-License-Identifier: GPL-3.0-or-later
import { makeClients, Sender } from "./chain.js";
import { ConfigError, parseConfig } from "./config.js";
import { emptyStats } from "./context.js";
import { neededFields, waitForDeployments } from "./deployments.js";
import { Keeper, buildTasks } from "./keeper.js";
import { createLogger } from "./log.js";
import { startStatusServer } from "./status.js";

async function main(): Promise<void> {
  const log = createLogger();
  let cfg;
  try {
    cfg = parseConfig(process.env);
  } catch (e) {
    if (e instanceof ConfigError) {
      log.error("refusing to start", { problems: e.problems });
      process.exit(2);
    }
    throw e;
  }

  const dep = await waitForDeployments(cfg.deploymentsFile, neededFields(cfg), cfg.deploymentsWaitMs);
  const clients = makeClients(cfg);
  const chainId = await clients.pub.getChainId();
  if (chainId !== dep.chainId) throw new Error(`RPC chain id ${chainId} differs from deployments chain id ${dep.chainId}`);

  const sender = new Sender(clients, cfg, log);
  const ctx = { cfg, dep, pub: clients.pub, sender, log, stats: emptyStats(), now: () => Date.now() };
  const keeper = new Keeper(ctx, buildTasks(cfg));
  const server = await startStatusServer(cfg.statusPort, cfg.statusHost, () => keeper.status());
  log.info("keeper started", {
    address: sender.address,
    chainId,
    port: cfg.statusPort,
    features: { orders: cfg.orders, intents: cfg.intents, oracle: cfg.oracle, liquidate: cfg.liquidate, lendLiquidate: cfg.lendLiquidate },
  });
  keeper.start();

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info("shutting down", { signal });
    await keeper.stop();
    server.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((e: unknown) => {
  createLogger().error("fatal", { message: e instanceof Error ? e.message : String(e) });
  process.exit(1);
});
