// Stablecoin phase with a Chainlink-style feed as primary oracle and the TWAP as fallback (OracleRouter).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cdpEngineAbi, erc20Abi, mockDaiAbi, oracleRouterAbi, routerAbi, xmrBridgeAbi } from '@xmrdex/abis';
import type { Abi, Address } from 'viem';
import { createWalletClient, http } from 'viem';
import { runDeploy, runDeployStable, runVerify } from '../src/run.ts';
import { ACCOUNTS, RPC, baseEnv, bridgeMint, pub, startAnvil, tmpOut, tx, view, type AnvilHandle } from './helpers.ts';

let anvil: AnvilHandle;
const out = tmpOut();
const silent = () => {};
const abi = (a: unknown) => a as Abi;
const XMR = 10n ** 12n;
const E18 = 10n ** 18n;

beforeAll(async () => {
  anvil = await startAnvil();
});
afterAll(async () => {
  await anvil.stop();
  out.cleanup();
});

describe('stablecoin phase with a Chainlink feed', () => {
  it('deploys the router (feed primary, TWAP fallback) and the engine reads a valid price at once', async () => {
    const env0 = baseEnv(out.dir);
    const o = await runDeploy(env0, silent);
    const d = o.file;
    const alice = ACCOUNTS[5]!.address;
    await tx(5, d.bridge, abi(xmrBridgeAbi), 'registerRoute', [alice]);
    await bridgeMint(d.bridge, abi(xmrBridgeAbi), 1, 50n * XMR);
    await tx(5, d.tokens.DAI, abi(mockDaiAbi), 'mint', [alice, 8_000n * E18]);
    await tx(5, d.oxmr, abi(erc20Abi), 'approve', [d.router, 2n ** 256n - 1n]);
    await tx(5, d.tokens.DAI, abi(erc20Abi), 'approve', [d.router, 2n ** 256n - 1n]);
    const dl = (await pub.getBlock()).timestamp + 3600n;
    await tx(5, d.router, abi(routerAbi), 'addLiquidity', [d.oxmr, d.tokens.DAI, 50n * XMR, 7_500n * E18, 0n, 0n, alice, dl]);

    // mock feed: 150 USD with 8 decimals (the stable project's own test aggregator, from its build output)
    const art = JSON.parse(readFileSync(join('..', 'stable', 'out', 'MockAggregator.sol', 'MockAggregator.json'), 'utf8')) as { abi: Abi; bytecode: { object: `0x${string}` } };
    const w = createWalletClient({ account: ACCOUNTS[0]!, transport: http(RPC) });
    const hash = await w.deployContract({ abi: art.abi, bytecode: art.bytecode.object, args: [8, 150n * 10n ** 8n], chain: null });
    const feed = (await pub.waitForTransactionReceipt({ hash })).contractAddress as Address;

    const env = { ...env0, CHAINLINK_FEED: feed, CHAINLINK_MAX_STALENESS: '3600' };
    const s = await runDeployStable(env, silent);
    expect(s.result.status).toBe('done');
    expect(s.report?.checks.filter((c) => !c.ok)).toEqual([]);
    const f = s.result.file;
    expect(await view<Address>(f.oracle!, abi(oracleRouterAbi), 'primary')).not.toBe(f.oracle);
    const [price, valid] = await view<readonly [bigint, boolean]>(f.oracle!, abi(oracleRouterAbi), 'price');
    expect(valid).toBe(true);
    expect(price).toBe(150n * E18);
    expect(await view<Address>(f.cdpEngine!, abi(cdpEngineAbi), 'oracle')).toBe(f.oracle);
    // verify alone, with the same environment, agrees
    const r = await runVerify({ ...env, DEPLOYER_KEY: undefined, DEPLOYER_ADDRESS: ACCOUNTS[0]!.address }, silent);
    expect(r.report.checks.filter((c) => !c.ok)).toEqual([]);
  });
});
