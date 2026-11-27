// Devnet-only tooling (GPL-3.0-or-later). Never part of the product; refuses to run outside the devnet.
import { createPublicClient, http } from 'viem';
import { foundry } from 'viem/chains';
import { parseDecimal } from './amounts.js';
import { BootstrapRunner, runBootstrap } from './bootstrap.js';
import { createBootstrapPorts } from './bootstrap-ports.js';
import { loadConfig, ConfigError } from './config.js';
import { createFaucetChain, EvmFaucet, loadDeployments } from './evm.js';
import { assertDevnet, GuardError } from './guard.js';
import { Daemon, MoneroRpc, WalletApi } from './monero.js';
import { createApp } from './server.js';
import { XmrService } from './xmr-service.js';

const log = (msg: string): void => console.log(JSON.stringify({ t: new Date().toISOString(), msg }));
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Retries only while a service is unreachable; a wrong answer fails at once (see assertDevnet). */
async function probe<T>(what: string, fn: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= 30) throw new Error(`${what} is not reachable: ${(e as Error).message}`);
      await sleep(2000);
    }
  }
}

async function main(): Promise<void> {
  const cfg = loadConfig();
  const daemon = new Daemon(new MoneroRpc(cfg.monerodUrl));
  const evmPublic = createPublicClient({ chain: foundry, transport: http(cfg.evmRpcUrl) });

  // Startup guard (DT-04): devnet only.
  const [chainId, info] = await Promise.all([
    probe('EVM node', () => evmPublic.getChainId()),
    probe('monerod', () => daemon.getInfo()),
  ]);
  assertDevnet(chainId, info.nettype);
  log(`devnet confirmed: chain id ${chainId}, monerod nettype ${info.nettype}`);

  const wallet = new WalletApi(new MoneroRpc(cfg.walletUrl));
  const xmr = new XmrService(daemon, wallet, {
    walletName: cfg.walletName,
    walletPassword: cfg.walletPassword,
    mineIntervalMs: cfg.mineIntervalMs,
    maxMineBlocks: cfg.maxMineBlocks,
    xmrFaucetMax: parseDecimal(cfg.xmrFaucetMax, 12),
    log,
  });
  await probe('dev wallet', () => xmr.init());

  const chain = createFaucetChain(cfg.evmRpcUrl, cfg.faucetKey);
  const evmFaucet = new EvmFaucet(chain, () => loadDeployments(cfg.deploymentsFile), cfg.ethFaucetAmount, cfg.tokenAmounts);

  const ports = createBootstrapPorts({
    evmRpcUrl: cfg.evmRpcUrl,
    lpKey: cfg.lpKey,
    deploymentsFile: cfg.deploymentsFile,
    sendXmr: (address, pico) => xmr.sendPico(address, pico),
    mineBlocks: async (n) => void (await xmr.mine(n, { skipCap: true })),
  });
  const bootstrap = new BootstrapRunner((l) =>
    runBootstrap(
      {
        xmrPerPool: cfg.xmrPerPool,
        prices: cfg.prices,
        signerApis: cfg.signerApis,
        depositConfirmations: cfg.depositConfirmations,
        waitMs: cfg.bootstrapWaitMs,
        pollMs: 3000,
        ousdDaiPerSide: cfg.ousdDaiPerSide,
      },
      ports,
      (m) => {
        l(m);
        log(`bootstrap: ${m}`);
      },
    ),
  );

  const app = createApp({
    corsOrigins: cfg.corsOrigins,
    xmr,
    tools: {
      async warp(seconds) {
        const rpc = async (method: string, params: unknown[]): Promise<unknown> => {
          const res = await fetch(cfg.evmRpcUrl, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
          });
          const j = (await res.json()) as { result?: unknown; error?: { message: string } };
          if (j.error) throw new Error(`${method}: ${j.error.message}`);
          return j.result;
        };
        await rpc('evm_increaseTime', [seconds]);
        await rpc('evm_mine', []);
        const b = (await rpc('eth_getBlockByNumber', ['latest', false])) as { number: string; timestamp: string };
        return { blockNumber: BigInt(b.number).toString(), timestamp: BigInt(b.timestamp).toString() };
      },
      freshAddress: () => wallet.createSubaddressWithIndex('e2e'),
      received: (index) => wallet.subaddressBalance(index),
    },
    evmFaucet,
    bootstrap,
    async status() {
      const [height, bal, evmBlock] = await Promise.all([daemon.height(), xmr.balance(), evmPublic.getBlockNumber()]);
      return {
        monero: { height, address: xmr.address, balance: bal.balance.toString(), unlockedBalance: bal.unlocked.toString() },
        evm: { blockNumber: evmBlock.toString() },
        deploymentsFound: loadDeployments(cfg.deploymentsFile) !== null,
        miner: xmr.miner,
      };
    },
  });
  app.listen(cfg.port, cfg.host, () => log(`devtools listening on ${cfg.host}:${cfg.port}`));
  xmr.startMiner();

  const stop = (): void => {
    xmr.stopMiner();
    app.close();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main().catch((e: unknown) => {
  const msg = e instanceof Error ? e.message : String(e);
  console.error(`devtools: ${msg}`);
  process.exit(e instanceof GuardError || e instanceof ConfigError ? 2 : 1);
});
