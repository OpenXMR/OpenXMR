// Lending market phase (SPEC D20b, D24): Morpho Blue (vendored, deployed from the artifact the lend tests ran against),
// the interest-rate model, one OracleAdapter and one market per loan token (DAI, USDC, USDT) against OXMR, LendRouter
// and LendLens with the 50% borrow limit, and the owner role handed to the governance timelock.
//
// TESTNET ONLY. SPEC D24: no lending market on mainnet while the XMR price comes from the pool TWAP alone. The refusal
// is in code (assertLendAllowed), not in a document.
import { createHash } from 'node:crypto';
import { encodeAbiParameters, keccak256, zeroAddress, type Address, type Hex } from 'viem';
import { LEND_MARKET_KEYS, type LendMarket, type LendMarketKey } from '@xmrdex/abis';
import { loadArtifact } from './artifacts.ts';
import { deployArtifact, read, send, type Ctx } from './chain.ts';
import { requireArtifacts } from './core.ts';
import { ConfigError, ETHEREUM_MAINNET_CHAIN_ID, type Config } from './env.ts';
import { abiOf, type DeploymentFile } from './model.ts';

export const LEND_MAINNET_REFUSAL =
  'deploy-lend: REFUSED on Ethereum mainnet (chain id 1). Owner decision SPEC D24: the lending market is testnet only ' +
  'until a second, independent XMR price source exists; no mainnet lending market on the pool TWAP alone. ' +
  'Nothing was sent.';

/**
 * SHA-256 of the creation bytecode of the vendored Morpho Blue built with the upstream settings (the same constant
 * as contracts/lend/scripts/check-upstream.mjs, which explains where it comes from). The deployer sends this
 * bytecode or nothing: an artifact compiled with other settings is refused.
 */
export const MORPHO_CREATION_CODE_SHA256 = '4ceb4afc3d61b043adfc4653565457e3b63bba6636b6765a63457e2d7fcf497a';

export function assertMorphoArtifactIsPinned(contractsDir: string): void {
  const code = loadArtifact(contractsDir, 'Morpho').bytecode.slice(2);
  const hash = createHash('sha256').update(Buffer.from(code, 'hex')).digest('hex');
  if (hash !== MORPHO_CREATION_CODE_SHA256) {
    throw new ConfigError([
      `deploy-lend: contracts/lend/out/Morpho.sol/Morpho.json is not the pinned Morpho Blue build (creation code SHA-256 ${hash}, expected ${MORPHO_CREATION_CODE_SHA256}). ` +
        'Build contracts/lend with its own foundry.toml (forge build) and do not change the compiler settings.',
    ]);
  }
}

/** Throws before anything is sent when this chain may not have the lending market. */
export function assertLendAllowed(cfg: Config, chainId: number): void {
  if (chainId === ETHEREUM_MAINNET_CHAIN_ID) throw new ConfigError([LEND_MAINNET_REFUSAL]);
  if (!cfg.testChainIds.includes(chainId)) {
    throw new ConfigError([
      `deploy-lend: refused on chain id ${chainId}: the lending market is testnet only (SPEC D24) and this is not a known test chain ` +
        `(known: ${cfg.testChainIds.join(', ')}; a real testnet can be added with TESTNET_CHAIN_IDS)`,
    ]);
  }
}

export interface MarketParams {
  loanToken: Address;
  collateralToken: Address;
  oracle: Address;
  irm: Address;
  lltv: bigint;
}

/** Morpho's market id: keccak256(abi.encode(loanToken, collateralToken, oracle, irm, lltv)). */
export function marketId(p: MarketParams): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: 'address' }, { type: 'address' }, { type: 'address' }, { type: 'address' }, { type: 'uint256' }],
      [p.loanToken, p.collateralToken, p.oracle, p.irm, p.lltv],
    ),
  );
}

export async function deployLend(ctx: Ctx, start: DeploymentFile, onProgress: (f: DeploymentFile) => void = () => {}): Promise<DeploymentFile> {
  const { cfg } = ctx;
  assertLendAllowed(cfg, ctx.chainId);
  requireArtifacts(ctx, ['Morpho', 'KinkIrm', 'OracleAdapter', 'LendRouter', 'LendLens']);
  assertMorphoArtifactIsPinned(cfg.contractsDir);
  if (start.morpho !== null || start.lendRouter !== null || start.lendLens !== null || start.lendIrm !== null) {
    throw new ConfigError(['the lending market is already deployed on this chain (morpho/lendIrm/lendRouter/lendLens are set)']);
  }
  if (start.oracle === null) {
    throw new ConfigError(['deploy-lend needs the XMR price oracle of the stablecoin phase (deployments.oracle is null): run "deploy-stable" first']);
  }
  if (start.timelock === null) {
    throw new ConfigError(['deploy-lend needs the governance timelock as the market\'s owner (deployments.timelock is null): run "deploy-stable" or "deploy-governance" first']);
  }
  const l = cfg.lend;
  const file: DeploymentFile = { ...start };
  const mAbi = abiOf('Morpho');

  // 1. The market contract; the deployer is its owner until the hand-over in step 6.
  const morpho = await deployArtifact(ctx, 'Morpho', [cfg.deployer]);
  // 2. Interest: baseRate at 0% utilisation, rateAtKink at the kink, rateAtFull at 100% (WAD per year).
  const irm = await deployArtifact(ctx, 'KinkIrm', [l.kink, l.baseRatePerYear, l.rateAtKinkPerYear, l.rateAtFullPerYear]);
  // 3. Only enabled models and limits can be used by a market.
  await send(ctx, { address: morpho, abi: mAbi, functionName: 'enableIrm', args: [irm] });
  await send(ctx, { address: morpho, abi: mAbi, functionName: 'enableLltv', args: [l.lltv] });

  // 4./5. One adapter and one market per loan token.
  const markets: Partial<Record<LendMarketKey, LendMarket>> = {};
  for (const sym of LEND_MARKET_KEYS) {
    const loanToken = file.tokens[sym];
    const adapter = await deployArtifact(ctx, 'OracleAdapter', [file.oracle, file.oxmr, loanToken]);
    const params: MarketParams = { loanToken, collateralToken: file.oxmr, oracle: adapter, irm, lltv: l.lltv };
    await send(ctx, { address: morpho, abi: mAbi, functionName: 'createMarket', args: [params] });
    const id = marketId(params);
    const stored = await read<readonly [Address, Address, Address, Address, bigint]>(ctx, morpho, mAbi, 'idToMarketParams', [id]);
    if (stored[0].toLowerCase() !== loanToken.toLowerCase() || stored[2].toLowerCase() !== adapter.toLowerCase()) {
      throw new Error(`market ${sym}: the id computed here (${id}) is not the one Morpho created`);
    }
    markets[sym] = { id, oracle: adapter };
    ctx.log('lend-market', { loanToken: sym, id, oracle: adapter });
  }

  // 6. The app's path (enforces the borrow limit) and the read-only lens.
  const lendRouter = await deployArtifact(ctx, 'LendRouter', [morpho, l.borrowLtv]);
  const lendLens = await deployArtifact(ctx, 'LendLens', [morpho, l.borrowLtv]);

  // 7. Owner -> timelock. Fees stay 0 and no fee recipient is set: both are the owner's to decide later.
  await send(ctx, { address: morpho, abi: mAbi, functionName: 'setOwner', args: [file.timelock] });
  const owner = await read<Address>(ctx, morpho, mAbi, 'owner');
  if (owner.toLowerCase() !== file.timelock!.toLowerCase() || owner === zeroAddress) throw new Error(`Morpho owner is ${owner}, expected the timelock ${file.timelock}`);

  file.morpho = morpho;
  file.lendIrm = irm;
  file.lendRouter = lendRouter;
  file.lendLens = lendLens;
  file.lendMarkets = markets;
  onProgress(file);
  ctx.log('lend-done', { morpho, irm, lendRouter, lendLens, owner, lltv: l.lltv.toString(), borrowLtv: l.borrowLtv.toString() });
  return file;
}
