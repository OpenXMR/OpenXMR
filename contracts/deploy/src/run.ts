// The commands as functions, so the CLI and the tests run exactly the same code.
//
// Phases (each is its own command and deploys on its own; a later phase reads deployments/<chainId>.json):
//   deploy             phase 1: bridge, AMM, the five launch pairs. Nothing else (SPEC D25).
//   deploy-periphery   LimitOrders, DepositSwapper
//   deploy-stable      oracle, OUSD, CdpEngine, PSM, OUSD/DAI pool (deploys the timelock if governance has not run)
//   deploy-governance  LpVotes, bootstrap stake, PoolGovernor, guardian, roles, pairCreator -> timelock
//   deploy-lend        the lending market; refused on Ethereum mainnet (SPEC D24)
import { connect, jsonLogger, type Ctx, type Logger } from './chain.ts';
import { deployCore, preflight } from './core.ts';
import { loadConfig, resolveVaultKeys, type Config } from './env.ts';
import { deployGovernance, type GovernanceResult } from './governance.ts';
import { assertLendAllowed, deployLend } from './lend.ts';
import { readDeployments, writeDeployments, writeOutputs } from './outputs.ts';
import { deployPeriphery } from './periphery.ts';
import { deployStable, type StableResult } from './stable.ts';
import { formatReport, verifyDeployment, type VerifyReport } from './verify.ts';
import type { DeploymentFile } from './model.ts';

type Env = Record<string, string | undefined>;

async function prepare(env: Env, mode: 'deploy' | 'verify'): Promise<Config> {
  // Every variable is validated, and the vault keys are fetched, before the first RPC call.
  return resolveVaultKeys(loadConfig(env, mode));
}

export interface DeployOutcome {
  file: DeploymentFile;
  report: VerifyReport;
  paths: { deployments: string; config: string };
  ctx: Ctx;
}

/** Phase 1 only. */
export async function runDeploy(env: Env, log: Logger = jsonLogger): Promise<DeployOutcome> {
  const cfg = await prepare(env, 'deploy');
  const ctx = await connect(cfg, log);
  await preflight(ctx, { needsCore: true });
  const { file, endBlock } = await deployCore(ctx);
  const paths = await writeOutputs(ctx, file);
  log('written', paths);
  // a bridge deployed a moment ago must not be paused; later phases accept a paused bridge (see VerifyOptions)
  const report = await verifyDeployment(ctx, file, { requireUnpaused: true });
  log('verified', { ok: report.ok, checks: report.checks.length, endBlock: endBlock.toString() });
  return { file, report, paths, ctx };
}

/** A later phase: reads the deployments file, runs `phase`, writes both output files, verifies. */
async function runPhase(env: Env, log: Logger, phase: (ctx: Ctx, start: DeploymentFile, save: (f: DeploymentFile) => void) => Promise<DeploymentFile>, guard?: (ctx: Ctx) => void): Promise<DeployOutcome> {
  const cfg = await prepare(env, 'deploy');
  const ctx = await connect(cfg, log);
  guard?.(ctx); // refusals that depend only on the chain come before anything else is read
  await preflight(ctx, { needsCore: false });
  const start = readDeployments(cfg.outDir, ctx.chainId);
  const file = await phase(ctx, start, (f) => {
    writeDeployments(cfg.outDir, f);
  });
  const paths = await writeOutputs(ctx, file);
  log('written', paths);
  const report = await verifyDeployment(ctx, file);
  log('verified', { ok: report.ok, checks: report.checks.length });
  return { file, report, paths, ctx };
}

export function runDeployPeriphery(env: Env, log: Logger = jsonLogger): Promise<DeployOutcome> {
  return runPhase(env, log, (ctx, start) => deployPeriphery(ctx, start));
}

export interface GovernanceOutcome extends DeployOutcome {
  governance: GovernanceResult;
}

export async function runDeployGovernance(env: Env, log: Logger = jsonLogger): Promise<GovernanceOutcome> {
  let governance: GovernanceResult | null = null;
  const o = await runPhase(env, log, async (ctx, start, save) => {
    governance = await deployGovernance(ctx, start, save);
    return governance.file;
  });
  return { ...o, governance: governance! };
}

export function runDeployLend(env: Env, log: Logger = jsonLogger): Promise<DeployOutcome> {
  return runPhase(env, log, (ctx, start, save) => deployLend(ctx, start, save), (ctx) => assertLendAllowed(ctx.cfg, ctx.chainId));
}

export interface StableOutcome {
  result: StableResult;
  report: VerifyReport | null;
  paths: { deployments: string; config: string } | null;
  ctx: Ctx;
}

export async function runDeployStable(env: Env, log: Logger = jsonLogger): Promise<StableOutcome> {
  const cfg = await prepare(env, 'deploy');
  const ctx = await connect(cfg, log);
  await preflight(ctx, { needsCore: false });
  const start = readDeployments(cfg.outDir, ctx.chainId);
  // The oracle can be deployed while the engine is still pending: persist progress as it happens.
  const result = await deployStable(ctx, start, (f) => {
    writeDeployments(cfg.outDir, f);
  });
  // Always persist the final state (oracle may have been deployed even when the engine is pending).
  const paths = await writeOutputs(ctx, result.file);
  if (result.status !== 'done') return { result, report: null, paths, ctx };
  const report = await verifyDeployment(ctx, result.file);
  log('verified', { ok: report.ok, checks: report.checks.length });
  return { result, report, paths, ctx };
}

export async function runVerify(env: Env, log: Logger = jsonLogger): Promise<{ report: VerifyReport; ctx: Ctx }> {
  const cfg = await prepare(env, 'verify');
  const ctx = await connect(cfg, log);
  const d = readDeployments(cfg.outDir, ctx.chainId);
  // the role-history scan starts at VERIFY_FROM_BLOCK, else at the deployment's own first block
  const fromBlock = env.VERIFY_FROM_BLOCK ? BigInt(env.VERIFY_FROM_BLOCK) : undefined;
  return { report: await verifyDeployment(ctx, d, fromBlock === undefined ? {} : { fromBlock }), ctx };
}

export { formatReport };
