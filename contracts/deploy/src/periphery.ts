// Periphery phase: LimitOrders and DepositSwapper. Needs phase 1; touches no role.
import { deployArtifact, type Ctx } from './chain.ts';
import { requireArtifacts } from './core.ts';
import { ConfigError } from './env.ts';
import type { DeploymentFile } from './model.ts';

export async function deployPeriphery(ctx: Ctx, start: DeploymentFile): Promise<DeploymentFile> {
  const { cfg } = ctx;
  requireArtifacts(ctx, ['LimitOrders', 'DepositSwapper']);
  if (start.limitOrders !== null || start.depositSwapper !== null) {
    throw new ConfigError(['the periphery is already deployed on this chain (limitOrders/depositSwapper are set)']);
  }
  const file: DeploymentFile = { ...start };
  file.limitOrders = await deployArtifact(ctx, 'LimitOrders', [file.router]);
  // The head start: for this many seconds after a mint was noticed only the beneficiary or the keeper named in the
  // intent may run the swap (review finding L-1).
  file.depositSwapper = await deployArtifact(ctx, 'DepositSwapper', [file.bridge, file.router, cfg.depositSwap.headStart]);
  file.depositSwapKeeper = cfg.depositSwap.keeper;
  ctx.log('periphery-done', { limitOrders: file.limitOrders, depositSwapper: file.depositSwapper, headStart: cfg.depositSwap.headStart, keeper: cfg.depositSwap.keeper });
  return file;
}
