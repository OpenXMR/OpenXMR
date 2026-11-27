// Devnet-only tooling (GPL-3.0-or-later). Integration test against the RUNNING devnet (monerod, wallet-dev, anvil).
// Needs the compose network; see README ("Integration test"). Env: MONEROD_URL, WALLET_URL, EVM_RPC_URL.
import type { AddressInfo } from 'node:net';
import { createPublicClient, http, parseEther } from 'viem';
import { foundry } from 'viem/chains';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { createFaucetChain, EvmFaucet, loadDeployments } from '../../src/evm.js';
import { assertDevnet } from '../../src/guard.js';
import { Daemon, MoneroRpc, WalletApi } from '../../src/monero.js';
import { createApp } from '../../src/server.js';
import { XmrService } from '../../src/xmr-service.js';
import { parseDecimal } from '../../src/amounts.js';

const cfg = loadConfig({ ...process.env, MINE_INTERVAL_MS: '0', DEPLOYMENTS_FILE: 'does-not-exist.json' });
const daemon = new Daemon(new MoneroRpc(cfg.monerodUrl));
const walletRpc = new MoneroRpc(cfg.walletUrl);
const evm = createPublicClient({ chain: foundry, transport: http(cfg.evmRpcUrl) });
const xmr = new XmrService(daemon, new WalletApi(walletRpc), {
  walletName: cfg.walletName,
  walletPassword: cfg.walletPassword,
  mineIntervalMs: 0,
  maxMineBlocks: cfg.maxMineBlocks,
  xmrFaucetMax: parseDecimal(cfg.xmrFaucetMax, 12),
});
const evmFaucet = new EvmFaucet(createFaucetChain(cfg.evmRpcUrl, cfg.faucetKey), () => loadDeployments(cfg.deploymentsFile), cfg.ethFaucetAmount, cfg.tokenAmounts);

let base = '';
const app = createApp({
  corsOrigins: cfg.corsOrigins,
  xmr,
  evmFaucet,
  bootstrap: { trigger: () => false, status: { state: 'idle', startedAt: null, log: [], result: null, error: null } },
  async status() {
    const bal = await xmr.balance();
    return {
      monero: { height: await daemon.height(), balance: bal.balance.toString(), unlockedBalance: bal.unlocked.toString() },
      evm: { blockNumber: (await evm.getBlockNumber()).toString() },
      deploymentsFound: loadDeployments(cfg.deploymentsFile) !== null,
      miner: xmr.miner,
    };
  },
});
const post = async (path: string, body: unknown) => {
  const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as Record<string, any> };
};

beforeAll(async () => {
  assertDevnet(await evm.getChainId(), (await daemon.getInfo()).nettype);
  await xmr.init();
  await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
});
afterAll(() => void app.close());

describe('against the running devnet', () => {
  it('the guard accepts this devnet', async () => {
    assertDevnet(await evm.getChainId(), (await daemon.getInfo()).nettype);
  });

  it('wallet has spendable coins after init', async () => {
    const { unlocked } = await xmr.balance();
    expect(unlocked).toBeGreaterThan(0n);
  });

  it('POST /mine mines on demand', async () => {
    const before = await daemon.height();
    const r = await post('/mine', { blocks: 3 });
    expect(r.status).toBe(200);
    expect(await daemon.height()).toBe(before + 3);
    expect((await post('/mine', { blocks: cfg.maxMineBlocks + 1 })).status).toBe(400);
  });

  it('the auto-miner tick mines one block and does not overlap', async () => {
    const before = await daemon.height();
    const [a, b] = await Promise.all([xmr.tick(), xmr.tick()]);
    expect([a, b].filter(Boolean).length).toBeGreaterThanOrEqual(1);
    expect(await daemon.height()).toBeGreaterThan(before);
  });

  it('POST /faucet/xmr sends XMR to a fresh second wallet and it arrives', async () => {
    const wallet = new WalletApi(walletRpc);
    // wallet-dev holds one open wallet at a time: create the recipient, then reopen the dev wallet
    const recipientName = `it-recipient-${Date.now()}`;
    await walletRpc.call('close_wallet');
    await walletRpc.call('create_wallet', { filename: recipientName, password: cfg.walletPassword, language: 'English' });
    const sub = await wallet.address();
    await walletRpc.call('close_wallet');
    await wallet.openOrCreate(cfg.walletName, cfg.walletPassword);
    await wallet.refresh();
    const bad = await post('/faucet/xmr', { address: 'not-an-address', amount: '1' });
    expect(bad.status).toBe(400);

    const sent = await post('/faucet/xmr', { address: sub, amount: '0.25' });
    expect(sent.status).toBe(200);
    const txid = sent.body.txid as string;
    expect(txid).toMatch(/^[0-9a-f]{64}$/);

    await post('/mine', { blocks: 2 });
    await wallet.store();
    await walletRpc.call('close_wallet');
    await walletRpc.call('open_wallet', { filename: recipientName, password: cfg.walletPassword });
    await wallet.refresh();
    const t = await walletRpc.call<{ in?: Array<{ txid: string; amount: bigint | number; address: string; confirmations: number | bigint }> }>('get_transfers', {
      in: true,
      account_index: 0,
    });
    const hit = (t.in ?? []).find((x) => x.txid === txid);
    expect(hit, 'incoming transfer for the faucet tx').toBeDefined();
    expect(BigInt(hit!.amount)).toBe(250_000_000_000n);
    expect(hit!.address).toBe(sub);
    expect(Number(hit!.confirmations)).toBeGreaterThanOrEqual(1);
    // leave the dev wallet open, as the service expects
    await walletRpc.call('close_wallet');
    await wallet.openOrCreate(cfg.walletName, cfg.walletPassword);
    expect((await xmr.balance()).balance).toBeGreaterThan(0n);
  });

  it('POST /faucet/evm sets ETH and reports that tokens need a deployments file', async () => {
    const user = '0x1234567890123456789012345678901234567890';
    const r = await post('/faucet/evm', { address: user });
    expect(r.status).toBe(200);
    expect(r.body.note).toMatch(/ETH only/);
    expect(await evm.getBalance({ address: user })).toBe(parseEther(cfg.ethFaucetAmount));
    expect((await post('/faucet/evm', { address: 'nope' })).status).toBe(400);
  });

  it('GET /status reports heights, balances as strings and miner state', async () => {
    const s = (await (await fetch(`${base}/status`)).json()) as Record<string, any>;
    expect(typeof s.monero.balance).toBe('string');
    expect(typeof s.monero.unlockedBalance).toBe('string');
    expect(s.monero.height).toBeGreaterThan(100);
    expect(Number(s.evm.blockNumber)).toBeGreaterThanOrEqual(0);
    expect(s.deploymentsFound).toBe(false);
    expect(s.miner.intervalMs).toBe(0);
  });
});
