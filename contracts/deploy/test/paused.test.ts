// A paused bridge is a normal state of a running bridge: the later phases and `verify` report it and do not fail.
// The deployment records its first block, and the web config tells the app to read event history from there.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseDeployments, parseWebConfig, xmrBridgeAbi } from '@xmrdex/abis';
import type { Abi } from 'viem';
import { runDeploy, runDeployPeriphery, runVerify } from '../src/run.ts';
import { chunkedEvents, formatReport, isRangeError } from '../src/verify.ts';
import { ACCOUNTS, baseEnv, pub, startAnvil, tmpOut, tx, view, type AnvilHandle } from './helpers.ts';

const silent = () => {};
let anvil: AnvilHandle | null = null;
let out = tmpOut();

afterEach(async () => {
  if (anvil !== null) await anvil.stop();
  anvil = null;
  out.cleanup();
  out = tmpOut();
});

const failed = (r: { checks: { ok: boolean; name: string }[] }) => r.checks.filter((c) => !c.ok).map((c) => c.name);

describe('a paused bridge', () => {
  it('a later phase deploys, reports the pause as a note and passes; verify alone does the same', async () => {
    anvil = await startAnvil();
    const env = baseEnv(out.dir);
    const core = await runDeploy(env, silent);
    expect(failed(core.report)).toEqual([]);
    expect(core.report.notes).toEqual([]);
    // signer 1 pauses (what a signer does on a solvency or veto alarm)
    const bridge = core.file.bridge;
    await tx(1, bridge, xmrBridgeAbi as Abi, 'pause');
    expect(await view<boolean>(bridge, xmrBridgeAbi as Abi, 'paused')).toBe(true);

    const p = await runDeployPeriphery(env, silent);
    expect(failed(p.report)).toEqual([]);
    expect(p.report.ok).toBe(true);
    expect(p.file.limitOrders).not.toBeNull();
    expect(p.report.notes).toHaveLength(1);
    expect(p.report.notes[0]).toContain('the bridge is PAUSED (pause number 1)');
    const text = formatReport(p.report);
    expect(text).toContain('NOTE: the bridge is PAUSED');
    expect(text).toContain('signer/RUNBOOK.md, section 7');
    expect(text).not.toContain('MISMATCH');

    const v = (await runVerify({ ...env, DEPLOYER_KEY: undefined, DEPLOYER_ADDRESS: ACCOUNTS[0]!.address }, silent)).report;
    expect(v.ok).toBe(true);
    expect(v.notes[0]).toContain('PAUSED');
  });

  it('phase 1 still requires a bridge that is not paused (it was deployed a moment ago)', async () => {
    // the check itself: runDeploy asks for requireUnpaused; a later phase does not
    anvil = await startAnvil();
    const env = baseEnv(out.dir);
    const core = await runDeploy(env, silent);
    expect(core.report.checks.map((c) => c.name)).toContain('bridge paused');
    const p = await runDeployPeriphery(env, silent);
    expect(p.report.checks.map((c) => c.name)).not.toContain('bridge paused');
  });
});

describe('the first block of the deployment', () => {
  it('is recorded before the first transaction, kept by later phases and written to config.json as chain.startBlock', async () => {
    anvil = await startAnvil();
    const before = await pub.getBlockNumber({ cacheTime: 0 });
    const env = baseEnv(out.dir);
    const core = await runDeploy(env, silent);
    const deployBlock = core.file.deployBlock;
    expect(deployBlock).toBe(Number(before));
    // no event of the bridge is older than the recorded block
    const first = await pub.getLogs({ address: core.file.bridge, fromBlock: 0n, toBlock: 'latest' });
    for (const l of first) expect(l.blockNumber! >= BigInt(deployBlock!)).toBe(true);
    await runDeployPeriphery({ ...env, WEB_LOG_CHUNK: '500' }, silent);
    const d = parseDeployments(JSON.parse(readFileSync(join(out.dir, 'deployments', '31337.json'), 'utf8')));
    expect(d.deployBlock).toBe(deployBlock);
    const cfg = parseWebConfig(JSON.parse(readFileSync(join(out.dir, 'config.json'), 'utf8')));
    expect(cfg.chain.startBlock).toBe(deployBlock);
    expect(cfg.chain.logChunk).toBe(500);
    expect((cfg.contracts as Record<string, unknown>).deployBlock).toBeUndefined();
  });
});

describe('chunkedEvents (the role-history scan in windows)', () => {
  it('reads windows of at most the chunk size and halves a window the RPC refuses as too large', async () => {
    const calls: [bigint, bigint][] = [];
    const out = await chunkedEvents(async (from, to) => {
      calls.push([from, to]);
      if (to - from + 1n > 300n) throw new Error('eth_getLogs: block range too large');
      return [from];
    }, 10n, 1009n, 1000n);
    expect(calls).toEqual([[10n, 1009n], [10n, 509n], [10n, 259n], [260n, 509n], [510n, 759n], [760n, 1009n]]);
    expect(out).toEqual([10n, 260n, 510n, 760n]);
    await expect(chunkedEvents(async () => { throw new Error('connection refused'); }, 0n, 5n, 2n)).rejects.toThrow('connection refused');
    expect(isRangeError(new Error('query returned more than 10000 results'))).toBe(true);
    expect(isRangeError(new Error('execution reverted'))).toBe(false);
  });
});
