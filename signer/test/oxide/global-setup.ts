// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Builds the vault daemon image from `vault/`, starts the chain layer of the oxide tests (compose project
 * oxmr-vaulttest) and removes it, volumes included, afterwards. Set OXTEST_KEEP=1 to leave it running.
 * A stack left over from an earlier run is removed first: every run starts with empty vault daemons.
 */
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const composeFile = join(dirname(fileURLToPath(import.meta.url)), 'docker-compose.yml');
const compose = (...args: string[]) => execFileSync('docker', ['compose', '-f', composeFile, ...args], { stdio: 'inherit' });

export function setup(): void {
  compose('down', '-v', '--remove-orphans');
  compose('build', 'vault1');
  compose('up', '-d', '--wait');
}

export function teardown(): void {
  if (process.env.OXTEST_KEEP === '1') return;
  compose('down', '-v', '--remove-orphans');
}
