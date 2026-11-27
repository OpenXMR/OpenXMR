// Loads compiled artifacts from <contractsDir>/<project>/out/<File>.sol/<Contract>.json.
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Abi, Hex } from 'viem';

export type Project = 'bridge' | 'amm' | 'periphery' | 'gov' | 'stable' | 'lend';

export const CONTRACTS = {
  XmrBridge: ['bridge', 'XmrBridge.sol'],
  OXMR: ['bridge', 'OXMR.sol'],
  WETH9: ['amm', 'WETH9.sol'],
  MockWBTC: ['amm', 'MockWBTC.sol'],
  MockUSDT: ['amm', 'MockUSDT.sol'],
  MockUSDC: ['amm', 'MockUSDC.sol'],
  MockDAI: ['amm', 'MockDAI.sol'],
  UniswapV2Factory: ['amm', 'UniswapV2Factory.sol'],
  UniswapV2Pair: ['amm', 'UniswapV2Pair.sol'],
  UniswapV2Router02: ['amm', 'UniswapV2Router02.sol'],
  LimitOrders: ['periphery', 'LimitOrders.sol'],
  DepositSwapper: ['periphery', 'DepositSwapper.sol'],
  LpVotes: ['gov', 'LpVotes.sol'],
  PoolGovernor: ['gov', 'PoolGovernor.sol'],
  TimelockController: ['gov', 'TimelockController.sol'],
  OUSD: ['stable', 'OUSD.sol'],
  CdpEngine: ['stable', 'CdpEngine.sol'],
  PegStabilityModule: ['stable', 'PegStabilityModule.sol'],
  TwapOracle: ['stable', 'TwapOracle.sol'],
  OracleRouter: ['stable', 'OracleRouter.sol'],
  ChainlinkOracle: ['stable', 'ChainlinkOracle.sol'],
  // The lending market (testnets only). Morpho is the vendored Morpho Blue: its artifact is deployed as built, never recompiled here.
  Morpho: ['lend', 'Morpho.sol'],
  KinkIrm: ['lend', 'KinkIrm.sol'],
  OracleAdapter: ['lend', 'OracleAdapter.sol'],
  LendRouter: ['lend', 'LendRouter.sol'],
  LendLens: ['lend', 'LendLens.sol'],
} as const satisfies Record<string, readonly [Project, string]>;

export type ContractName = keyof typeof CONTRACTS;

export interface Artifact {
  name: ContractName;
  abi: Abi;
  /** Creation code. */
  bytecode: Hex;
  /** Runtime code as compiled (immutables are zero). */
  deployedBytecode: Hex;
  /** Byte ranges of the runtime code that hold immutables. */
  immutableRanges: { start: number; length: number }[];
}

interface RawArtifact {
  abi: Abi;
  bytecode: { object: string };
  deployedBytecode: { object: string; immutableReferences?: Record<string, { start: number; length: number }[]> };
}

export function artifactPath(contractsDir: string, name: ContractName): string {
  const [project, file] = CONTRACTS[name];
  return join(resolve(contractsDir), project, 'out', file, `${name}.json`);
}

export function artifactExists(contractsDir: string, name: ContractName): boolean {
  return existsSync(artifactPath(contractsDir, name));
}

export function loadArtifact(contractsDir: string, name: ContractName): Artifact {
  const p = artifactPath(contractsDir, name);
  if (!existsSync(p)) {
    const [project] = CONTRACTS[name];
    throw new Error(`missing build output for ${name}: ${p} (run "forge build" in contracts/${project})`);
  }
  const raw = JSON.parse(readFileSync(p, 'utf8')) as RawArtifact;
  const bytecode = raw.bytecode.object;
  const runtime = raw.deployedBytecode.object;
  if (!/^0x[0-9a-fA-F]+$/.test(bytecode) || !/^0x[0-9a-fA-F]+$/.test(runtime)) {
    throw new Error(`${name}: artifact has no bytecode (unlinked or abstract?)`);
  }
  const ranges = Object.values(raw.deployedBytecode.immutableReferences ?? {}).flat();
  return {
    name,
    abi: raw.abi,
    bytecode: bytecode as Hex,
    deployedBytecode: runtime as Hex,
    immutableRanges: ranges,
  };
}

/** Zeroes the immutable ranges so on-chain code and artifact code can be compared. */
export function maskImmutables(code: Hex, ranges: { start: number; length: number }[]): string {
  let s = code.toLowerCase();
  for (const r of ranges) {
    const from = 2 + r.start * 2;
    s = s.slice(0, from) + '0'.repeat(r.length * 2) + s.slice(from + r.length * 2);
  }
  return s;
}

/**
 * Removes the CBOR metadata trailer solc appends (its last two bytes give its length). The trailer holds a hash of the
 * compiler inputs (paths, settings), which can differ between two builds of byte-identical code.
 */
export function stripMetadata(code: string): string {
  if (code.length < 6) return code;
  const n = parseInt(code.slice(-4), 16);
  const cut = (n + 2) * 2;
  return cut < code.length ? code.slice(0, code.length - cut) : code;
}
