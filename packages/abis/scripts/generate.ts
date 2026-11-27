// Reads the Foundry build output of the six contract projects and renders the ABI modules.
// Used by `npm run export-abis` and by the freshness test.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface AbiSource {
  /** Foundry project folder under contracts/ */
  project: 'bridge' | 'amm' | 'periphery' | 'gov' | 'stable' | 'lend';
  /** Source file name, as in out/<file>/<contract>.json */
  file: string;
  contract: string;
  /** Artifact name to use when `<contract>.json` does not exist (same source, built by one compiler only). */
  fallbackContract?: string;
  /** Exported constant name */
  name: string;
}

/** Output module -> its contracts. One module per project plus the generic ERC-20 module. */
export const MODULES: Record<string, AbiSource[]> = {
  bridge: [
    { project: 'bridge', file: 'XmrBridge.sol', contract: 'XmrBridge', name: 'xmrBridgeAbi' },
    { project: 'bridge', file: 'OXMR.sol', contract: 'OXMR', name: 'oxmrAbi' },
  ],
  amm: [
    { project: 'amm', file: 'UniswapV2Factory.sol', contract: 'UniswapV2Factory', name: 'factoryAbi' },
    { project: 'amm', file: 'UniswapV2Pair.sol', contract: 'UniswapV2Pair', name: 'pairAbi' },
    { project: 'amm', file: 'UniswapV2Router02.sol', contract: 'UniswapV2Router02', name: 'routerAbi' },
    { project: 'amm', file: 'WETH9.sol', contract: 'WETH9', name: 'wethAbi' },
    { project: 'amm', file: 'MockWBTC.sol', contract: 'MockWBTC', name: 'mockWbtcAbi' },
    { project: 'amm', file: 'MockUSDT.sol', contract: 'MockUSDT', name: 'mockUsdtAbi' },
    { project: 'amm', file: 'MockUSDC.sol', contract: 'MockUSDC', name: 'mockUsdcAbi' },
    { project: 'amm', file: 'MockDAI.sol', contract: 'MockDAI', name: 'mockDaiAbi' },
  ],
  periphery: [
    { project: 'periphery', file: 'LimitOrders.sol', contract: 'LimitOrders', name: 'limitOrdersAbi' },
    { project: 'periphery', file: 'DepositSwapper.sol', contract: 'DepositSwapper', name: 'depositSwapperAbi' },
  ],
  gov: [
    { project: 'gov', file: 'LpVotes.sol', contract: 'LpVotes', name: 'lpVotesAbi' },
    { project: 'gov', file: 'PoolGovernor.sol', contract: 'PoolGovernor', name: 'poolGovernorAbi' },
    { project: 'gov', file: 'TimelockController.sol', contract: 'TimelockController', name: 'timelockAbi' },
  ],
  stable: [
    { project: 'stable', file: 'OUSD.sol', contract: 'OUSD', name: 'ousdAbi' },
    { project: 'stable', file: 'CdpEngine.sol', contract: 'CdpEngine', name: 'cdpEngineAbi' },
    { project: 'stable', file: 'PegStabilityModule.sol', contract: 'PegStabilityModule', name: 'psmAbi' },
    { project: 'stable', file: 'TwapOracle.sol', contract: 'TwapOracle', name: 'twapOracleAbi' },
    { project: 'stable', file: 'OracleRouter.sol', contract: 'OracleRouter', name: 'oracleRouterAbi' },
    { project: 'stable', file: 'ChainlinkOracle.sol', contract: 'ChainlinkOracle', name: 'chainlinkOracleAbi' },
  ],
  // The lending market (testnets only, SPEC D24). Morpho is the vendored Morpho Blue, built once with the upstream settings.
  lend: [
    { project: 'lend', file: 'Morpho.sol', contract: 'Morpho', name: 'morphoAbi' },
    // Morpho emits its events through a library, so the contract ABI above lists none: the events are here.
    // (Foundry adds the compiler profile to the artifact name when a file is built by more than one compiler.)
    { project: 'lend', file: 'EventsLib.sol', contract: 'EventsLib.0.8.19.morpho', fallbackContract: 'EventsLib', name: 'morphoEventsAbi' },
    { project: 'lend', file: 'KinkIrm.sol', contract: 'KinkIrm', name: 'kinkIrmAbi' },
    { project: 'lend', file: 'OracleAdapter.sol', contract: 'OracleAdapter', name: 'lendOracleAdapterAbi' },
    { project: 'lend', file: 'LendRouter.sol', contract: 'LendRouter', name: 'lendRouterAbi' },
    { project: 'lend', file: 'LendLens.sol', contract: 'LendLens', name: 'lendLensAbi' },
  ],
};

const here = dirname(fileURLToPath(import.meta.url));
export const PACKAGE_ROOT = resolve(here, '..');
export const CONTRACTS_ROOT = resolve(PACKAGE_ROOT, '../../contracts');

type AbiItem = { type: string; name?: string; outputs?: unknown[] };
type Artifact = { abi: AbiItem[] };

export function artifactPath(s: AbiSource, contractsRoot = CONTRACTS_ROOT): string {
  const primary = join(contractsRoot, s.project, 'out', s.file, `${s.contract}.json`);
  if (existsSync(primary) || s.fallbackContract === undefined) return primary;
  return join(contractsRoot, s.project, 'out', s.file, `${s.fallbackContract}.json`);
}

export function readAbi(s: AbiSource, contractsRoot = CONTRACTS_ROOT): AbiItem[] {
  const p = artifactPath(s, contractsRoot);
  if (!existsSync(p)) {
    throw new Error(`missing build output ${p}: run "forge build" in contracts/${s.project} first`);
  }
  const art = JSON.parse(readFileSync(p, 'utf8')) as Artifact;
  if (!Array.isArray(art.abi) || art.abi.length === 0) throw new Error(`no abi in ${p}`);
  return art.abi;
}

const HEADER =
  '// SPDX-License-Identifier: GPL-3.0-or-later\n' +
  '// GENERATED by scripts/export-abis.ts from the Foundry build output. Do not edit by hand.\n\n';

function render(name: string, abi: unknown): string {
  return `export const ${name} = ${JSON.stringify(abi, null, 2)} as const;\n`;
}

/** The standard ERC-20 ABI (with metadata), taken from the OpenZeppelin interface build in the stable project. */
function erc20Abi(contractsRoot: string): AbiItem[] {
  const p = join(contractsRoot, 'stable', 'out', 'IERC20Metadata.sol', 'IERC20Metadata.json');
  if (!existsSync(p)) throw new Error(`missing build output ${p}: run "forge build" in contracts/stable first`);
  return (JSON.parse(readFileSync(p, 'utf8')) as Artifact).abi;
}

/** Same functions, but transfer/transferFrom/approve return nothing (USDT-style tokens). */
function erc20NoReturnAbi(base: AbiItem[]): AbiItem[] {
  const noReturn = new Set(['transfer', 'transferFrom', 'approve']);
  return base.map((i) => (i.type === 'function' && i.name && noReturn.has(i.name) ? { ...i, outputs: [] } : i));
}

/** Returns file name (relative to src/) -> file content. */
export function generate(contractsRoot = CONTRACTS_ROOT): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [module, sources] of Object.entries(MODULES)) {
    out[`${module}.ts`] = HEADER + sources.map((s) => render(s.name, readAbi(s, contractsRoot))).join('\n');
  }
  const erc = erc20Abi(contractsRoot);
  out['erc20.ts'] =
    HEADER + render('erc20Abi', erc) + '\n' + '/** For tokens whose transfer/approve return no value (USDT). */\n' + render('erc20NoReturnAbi', erc20NoReturnAbi(erc));
  return out;
}
