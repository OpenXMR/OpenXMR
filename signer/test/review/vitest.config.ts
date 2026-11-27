// SPDX-License-Identifier: GPL-3.0-or-later
// Regression tests of the security review findings on their own (they are also part of `npm test`):
//   npx vitest run --config test/review/vitest.config.ts
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: fileURLToPath(new URL('../..', import.meta.url)),
  test: { include: ['test/review/**/*.test.ts'], testTimeout: 30_000 },
});
