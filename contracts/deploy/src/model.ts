import type { Abi } from 'viem';
import * as abis from '@xmrdex/abis';
import type { Deployments } from '@xmrdex/abis';
import type { ContractName } from './artifacts.ts';

export type DeploymentFile = Deployments;

const ABI_BY_CONTRACT: Record<ContractName, Abi> = {
  XmrBridge: abis.xmrBridgeAbi as Abi,
  OXMR: abis.oxmrAbi as Abi,
  WETH9: abis.wethAbi as Abi,
  MockWBTC: abis.mockWbtcAbi as Abi,
  MockUSDT: abis.mockUsdtAbi as Abi,
  MockUSDC: abis.mockUsdcAbi as Abi,
  MockDAI: abis.mockDaiAbi as Abi,
  UniswapV2Factory: abis.factoryAbi as Abi,
  UniswapV2Pair: abis.pairAbi as Abi,
  UniswapV2Router02: abis.routerAbi as Abi,
  LimitOrders: abis.limitOrdersAbi as Abi,
  DepositSwapper: abis.depositSwapperAbi as Abi,
  LpVotes: abis.lpVotesAbi as Abi,
  PoolGovernor: abis.poolGovernorAbi as Abi,
  TimelockController: abis.timelockAbi as Abi,
  OUSD: abis.ousdAbi as Abi,
  CdpEngine: abis.cdpEngineAbi as Abi,
  PegStabilityModule: abis.psmAbi as Abi,
  TwapOracle: abis.twapOracleAbi as Abi,
  OracleRouter: abis.oracleRouterAbi as Abi,
  ChainlinkOracle: abis.chainlinkOracleAbi as Abi,
  Morpho: abis.morphoAbi as Abi,
  KinkIrm: abis.kinkIrmAbi as Abi,
  OracleAdapter: abis.lendOracleAdapterAbi as Abi,
  LendRouter: abis.lendRouterAbi as Abi,
  LendLens: abis.lendLensAbi as Abi,
};

/** ABI of a contract, from the generated @xmrdex/abis package (checked against the build output by its tests). */
export function abiOf(name: ContractName): Abi {
  return ABI_BY_CONTRACT[name];
}
