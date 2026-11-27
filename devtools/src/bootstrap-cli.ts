// Devnet-only tooling (GPL-3.0-or-later). Never part of the product; refuses to run outside the devnet.
// `npm run bootstrap`: runs the liquidity bootstrap in this process. XMR sending and mining go through the
// running devtools service (DEVTOOLS_URL), so the dev wallet is only ever used by that one service.
import { createPublicClient, http } from 'viem';
import { foundry } from 'viem/chains';
import { formatXmr } from './amounts.js';
import { runBootstrap } from './bootstrap.js';
import { createBootstrapPorts } from './bootstrap-ports.js';
import { loadConfig } from './config.js';
import { assertDevnet } from './guard.js';
import { Daemon, MoneroRpc } from './monero.js';

async function post(base: string, path: string, body: unknown): Promise<Record<string, unknown>> {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as Record<string, unknown>;
  if (!res.ok) throw new Error(`${path}: ${String(json.error ?? res.status)}`);
  return json;
}

async function main(): Promise<void> {
  const cfg = loadConfig();
  assertDevnet(
    await createPublicClient({ chain: foundry, transport: http(cfg.evmRpcUrl) }).getChainId(),
    (await new Daemon(new MoneroRpc(cfg.monerodUrl)).getInfo()).nettype,
  );
  const status = (await (await fetch(`${cfg.devtoolsUrl}/status`)).json()) as { monero?: { address?: string } };
  if (!status.monero) throw new Error(`devtools is not answering at ${cfg.devtoolsUrl}`);

  const ports = createBootstrapPorts({
    evmRpcUrl: cfg.evmRpcUrl,
    lpKey: cfg.lpKey,
    deploymentsFile: cfg.deploymentsFile,
    sendXmr: async (address, pico) => String((await post(cfg.devtoolsUrl, '/faucet/xmr', { address, amount: formatXmr(pico) })).txid),
    mineBlocks: async (blocks) => {
      for (let left = blocks; left > 0; left -= cfg.maxMineBlocks) {
        await post(cfg.devtoolsUrl, '/mine', { blocks: Math.min(left, cfg.maxMineBlocks) });
      }
    },
  });
  const result = await runBootstrap(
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
    (m) => console.log(m),
  );
  console.log(JSON.stringify(result));
}

main().catch((e: unknown) => {
  console.error(`bootstrap: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
