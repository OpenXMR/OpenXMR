#!/usr/bin/env node
import { ConfigError } from './env.ts';
import { formatReport, runDeploy, runDeployGovernance, runDeployLend, runDeployPeriphery, runDeployStable, runVerify } from './run.ts';

const COMMANDS = ['deploy', 'deploy-periphery', 'deploy-stable', 'deploy-governance', 'deploy-lend', 'verify'] as const;
type Command = (typeof COMMANDS)[number];

const USAGE =
  `usage: cli.js <command> [<command> ...]   (configuration: environment variables only)\n` +
  `  deploy             phase 1: bridge, AMM, the five launch pairs (nothing else)\n` +
  `  deploy-periphery   limit orders and the deposit swapper\n` +
  `  deploy-stable      OUSD (oracle, engine, PSM) and the OUSD/DAI pool; exit 3 while the oracle has no price yet\n` +
  `  deploy-governance  pool voting: weights from the pools, bootstrap stake, quorum floor, guardian, roles\n` +
  `  deploy-lend        the lending market (testnets only; refused on Ethereum mainnet)\n` +
  `  verify             read-back of an existing deployment\n` +
  `Several commands run in the order given and stop at the first one that does not end with exit code 0.`;

async function runOne(cmd: Command): Promise<number> {
  if (cmd === 'deploy') {
    const o = await runDeploy(process.env);
    console.error(formatReport(o.report));
    console.error('phase 1 deployed (bridge, AMM, launch pairs). Later phases: deploy-periphery, deploy-stable, deploy-governance, deploy-lend');
    return o.report.ok ? 0 : 1;
  }
  if (cmd === 'deploy-periphery') {
    const o = await runDeployPeriphery(process.env);
    console.error(formatReport(o.report));
    return o.report.ok ? 0 : 1;
  }
  if (cmd === 'deploy-governance') {
    const o = await runDeployGovernance(process.env);
    for (const w of o.governance.warnings) console.error(`WARNING: ${w}`);
    if (!o.governance.pairCreatorHandedOver) console.error('WARNING: the factory\'s pairCreator was not handed to the timelock (somebody else holds it)');
    console.error(formatReport(o.report));
    return o.report.ok ? 0 : 1;
  }
  if (cmd === 'deploy-lend') {
    const o = await runDeployLend(process.env);
    console.error(formatReport(o.report));
    return o.report.ok ? 0 : 1;
  }
  if (cmd === 'deploy-stable') {
    const o = await runDeployStable(process.env);
    console.error(o.result.message);
    if (o.result.status === 'oracle-pending') return 3;
    if (o.report) console.error(formatReport(o.report));
    return o.report?.ok ? 0 : 1;
  }
  const { report } = await runVerify(process.env);
  console.error(formatReport(report));
  return report.ok ? 0 : 1;
}

async function main(): Promise<number> {
  const cmds = process.argv.slice(2);
  if (cmds.length === 0 || cmds.some((c) => !(COMMANDS as readonly string[]).includes(c))) {
    console.error(USAGE);
    return 64;
  }
  for (const cmd of cmds as Command[]) {
    const code = await runOne(cmd);
    if (code !== 0) return code;
  }
  return 0;
}

main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    if (e instanceof ConfigError) {
      console.error(e.message);
      process.exit(2);
    }
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  },
);
