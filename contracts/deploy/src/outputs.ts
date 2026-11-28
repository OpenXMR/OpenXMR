// Writes deployments/<chainId>.json (SPEC 4.6) and config.json (SPEC 5.5) to OUT_DIR.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Abi, Address } from 'viem';
import { LEND_MARKET_KEYS, erc20Abi, parseDeployments, parseWebConfig, type WebConfig, type WebLendMarket, type WebPool, type WebToken } from '@xmrdex/abis';
import { read, type Ctx } from './chain.ts';
import type { DeploymentFile } from './model.ts';

function writeAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, text, { encoding: 'utf8' });
  renameSync(tmp, path);
}

export function deploymentsPath(outDir: string, chainId: number): string {
  return join(outDir, 'deployments', `${chainId}.json`);
}

export function writeDeployments(outDir: string, file: DeploymentFile): string {
  parseDeployments(file); // never write a file the loader would refuse
  const path = deploymentsPath(outDir, file.chainId);
  writeAtomic(path, `${JSON.stringify(file, null, 2)}\n`);
  return path;
}

export function readDeployments(outDir: string, chainId: number): DeploymentFile {
  return parseDeployments(JSON.parse(readFileSync(deploymentsPath(outDir, chainId), 'utf8')));
}

async function tokenMeta(ctx: Ctx, address: Address, fallback: string): Promise<{ symbol: string; name: string; decimals: number }> {
  const str = async (fn: string, def: string): Promise<string> => {
    try {
      const v = await read<string>(ctx, address, erc20Abi as Abi, fn);
      return typeof v === 'string' && v.length > 0 ? v : def;
    } catch {
      return def;
    }
  };
  return {
    symbol: await str('symbol', fallback),
    name: await str('name', fallback),
    decimals: Number(await read<number>(ctx, address, erc20Abi as Abi, 'decimals')),
  };
}

export async function buildWebConfig(ctx: Ctx, d: DeploymentFile): Promise<WebConfig> {
  const w = ctx.cfg.web;
  const entries: { key: string; address: Address; freezable: boolean; role: WebToken['role'] }[] = [
    { key: 'OXMR', address: d.oxmr, freezable: false, role: 'oxmr' },
    { key: 'WETH', address: d.weth, freezable: false, role: 'weth' },
    { key: 'WBTC', address: d.tokens.WBTC, freezable: false, role: null },
    { key: 'USDT', address: d.tokens.USDT, freezable: true, role: null },
    { key: 'USDC', address: d.tokens.USDC, freezable: true, role: null },
    { key: 'DAI', address: d.tokens.DAI, freezable: false, role: 'dai' },
  ];
  if (d.ousd !== null) entries.push({ key: 'OUSD', address: d.ousd, freezable: false, role: 'ousd' });
  const tokens: WebToken[] = [];
  for (const e of entries) {
    const m = await tokenMeta(ctx, e.address, e.key);
    tokens.push({ symbol: m.symbol, name: m.name, address: e.address, decimals: m.decimals, freezable: e.freezable, role: e.role });
  }
  const { chainId: _chainId, adminDelay: _a, recoveryDelay: _r, deployBlock: _b, tokens: _t, pairs: _p, gov: _g, lendMarkets: _l, ...contracts } = d;
  const symbolOf = (address: Address): string => tokens.find((t) => t.address.toLowerCase() === address.toLowerCase())?.symbol ?? '';
  // Pools without OXMR: the app finds OXMR pools through the factory, these it has to be told about.
  const pools: WebPool[] = [];
  if (d.pairs['OUSD/DAI'] !== undefined && d.ousd !== null) pools.push({ tokenA: symbolOf(d.ousd), tokenB: symbolOf(d.tokens.DAI), pair: d.pairs['OUSD/DAI'] });
  let lend: WebConfig['lend'] = null;
  if (d.morpho !== null && d.lendMarkets !== null) {
    const markets: WebLendMarket[] = [];
    for (const k of LEND_MARKET_KEYS) {
      const m = d.lendMarkets[k];
      if (m !== undefined) markets.push({ loanToken: symbolOf(d.tokens[k]), id: m.id, oracle: m.oracle });
    }
    lend = { markets };
  }
  const cfg: WebConfig = {
    chain: {
      id: d.chainId,
      name: w.chainName,
      rpcUrl: w.publicRpcUrl,
      explorerUrl: w.explorerUrl,
      nativeSymbol: w.nativeSymbol,
      // the app reads event history from here on, in chunks (public RPCs refuse a log query from block 0)
      startBlock: d.deployBlock ?? 0,
      ...(w.logChunk !== null ? { logChunk: w.logChunk } : {}),
    },
    monero: { network: ctx.cfg.moneroNetwork, confirmations: w.moneroConfirmations },
    contracts,
    tokens,
    pools,
    depositSwap: d.depositSwapper === null ? null : { keeper: d.depositSwapKeeper },
    lend,
    signerApis: w.signerApis,
    devnet: w.devnetToolsUrl === null ? null : { toolsUrl: w.devnetToolsUrl, testKeys: w.devnetTestKeys },
  };
  return parseWebConfig(cfg); // our own validator must accept what we write
}

export async function writeOutputs(ctx: Ctx, d: DeploymentFile): Promise<{ deployments: string; config: string }> {
  const deployments = writeDeployments(ctx.cfg.outDir, d);
  const web = await buildWebConfig(ctx, d);
  const config = join(ctx.cfg.outDir, 'config.json');
  writeAtomic(config, `${JSON.stringify(web, null, 2)}\n`);
  return { deployments, config };
}
