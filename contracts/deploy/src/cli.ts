#!/usr/bin/env node
import { ConfigError } from './env.ts';
import { formatReport, runDeploy, runDeployStable, runVerify } from './run.ts';

const USAGE = 'usage: cli.js <deploy | deploy-stable | verify>   (configuration: environment variables only)';

async function main(): Promise<number> {
  const cmd = process.argv[2];
  if (cmd === 'deploy') {
    const o = await runDeploy(process.env);
    console.error(formatReport(o.report));
    console.error('stablecoin phase not run: seed the OXMR/DAI pool, then run "deploy-stable"');
    return o.report.ok ? 0 : 1;
  }
  if (cmd === 'deploy-stable') {
    const o = await runDeployStable(process.env);
    console.error(o.result.message);
    if (o.result.status === 'oracle-pending') return 3;
    if (o.report) console.error(formatReport(o.report));
    return o.report?.ok ? 0 : 1;
  }
  if (cmd === 'verify') {
    const { report } = await runVerify(process.env);
    console.error(formatReport(report));
    return report.ok ? 0 : 1;
  }
  console.error(USAGE);
  return 64;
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
