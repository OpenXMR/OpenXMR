// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Commands of the signer:
 *   start        setup if needed, then run (the container command)
 *   setup        only the key ceremony; prints vault address, public spend key and private view key
 *   run          only the run phase; fails when setup was never completed
 *   admin ...    operator commands (src/cli/admin.ts)
 *   recover ...  recovery with the offline key: its bridge address, admin messages, the sweep (src/cli/recover.ts)
 *   healthcheck  exit code 0 when the local daemon reports healthy (used by the container)
 */
import { App, type Mode } from '../app.js';
import { ConfigError, loadConfig, type Env } from '../config.js';
import { errMsg } from '../util.js';
import { admin } from './admin.js';
import { recover } from './recover.js';
import { waitForPeers } from './setup.js';

const USAGE = 'usage: xmrdex-signer <start | setup | run | admin <command> | recover <command> | healthcheck>';

export async function main(args: string[], env: Env): Promise<number> {
  const command = args[0] ?? 'start';
  const print = (line: string) => void process.stdout.write(`${line}\n`);
  try {
    if (command === 'healthcheck') {
      const port = /^\d+$/.test(env.API_PORT ?? '') ? env.API_PORT : '7100';
      const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(5_000) });
      return res.status === 200 ? 0 : 1;
    }
    if (command === 'admin') return await admin(args.slice(1), env, print);
    if (command === 'recover') return await recover(args.slice(1), env, print);
    if (command !== 'start' && command !== 'setup' && command !== 'run') {
      print(USAGE);
      return command === '--help' || command === 'help' ? 0 : 1;
    }

    const app = new App(loadConfig(env), { mode: command as Mode });
    await app.start();
    if (command === 'setup') {
      try {
        const keys = await app.setupDone;
        print(JSON.stringify({ vaultAddress: keys.address, spendPub: `0x${keys.spendPub}`, viewPriv: `0x${keys.viewPriv}` }, null, 2));
        // The other signers still need this one's answers to finish their own ceremony.
        if (!(await waitForPeers(app.ctx, 300_000))) process.stderr.write('warning: not every peer reported the end of its ceremony\n');
        return 0;
      } finally {
        await app.stop();
      }
    }
    await new Promise<void>((resolve) => {
      process.once('SIGTERM', resolve);
      process.once('SIGINT', resolve);
    });
    await app.stop();
    return 0;
  } catch (e) {
    // A ConfigError lists variable names only; no value of a variable is ever printed.
    process.stderr.write(`${e instanceof ConfigError ? e.message : `error: ${errMsg(e)}`}\n`);
    return 1;
  }
}
