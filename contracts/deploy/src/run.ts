// The three commands as functions, so the CLI and the tests run exactly the same code.
import { connect, jsonLogger, type Ctx, type Logger } from './chain.ts';
import { deployCore, preflight } from './core.ts';
import { loadConfig, resolveVaultKeys, type Config } from './env.ts';
import { readDeployments, writeDeployments, writeOutputs } from './outputs.ts';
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

export async function runDeploy(env: Env, log: Logger = jsonLogger): Promise<DeployOutcome> {
  const cfg = await prepare(env, 'deploy');
  const ctx = await connect(cfg, log);
  await preflight(ctx, { needsCore: true });
  const { file, endBlock } = await deployCore(ctx);
  const paths = await writeOutputs(ctx, file);
  log('written', paths);
  const report = await verifyDeployment(ctx, file);
  log('verified', { ok: report.ok, checks: report.checks.length, endBlock: endBlock.toString() });
  return { file, report, paths, ctx };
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
  const fromBlock = env.VERIFY_FROM_BLOCK ? BigInt(env.VERIFY_FROM_BLOCK) : 0n;
  return { report: await verifyDeployment(ctx, d, { fromBlock }), ctx };
}

export { formatReport };
