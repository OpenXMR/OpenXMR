// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Starts the chain layer of the integration tests (compose project xmrdex-sgtest) and removes it,
 * volumes included, afterwards. Set SGTEST_KEEP=1 to leave it running between runs.
 */
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const composeFile = join(dirname(fileURLToPath(import.meta.url)), 'docker-compose.yml');
const compose = (...args: string[]) => execFileSync('docker', ['compose', '-f', composeFile, ...args], { stdio: 'inherit' });

export function setup(): void {
  compose('up', '-d', '--wait');
}

export function teardown(): void {
  if (process.env.SGTEST_KEEP === '1') return;
  compose('down', '-v', '--remove-orphans');
}
