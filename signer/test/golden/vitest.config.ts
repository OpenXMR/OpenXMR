// SPDX-License-Identifier: GPL-3.0-or-later
// Writes the golden vectors the Rust port (signer-rs) is tested against, from this TypeScript code:
//   npx vitest run --config test/golden/vitest.config.ts
// Each `*.golden.ts` file writes one fixture into signer-rs/src/tests/vectors/. The files are not part of
// `npm test`. Running them again gives the same bytes: no clock, no randomness.
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: fileURLToPath(new URL('../..', import.meta.url)),
  test: { include: ['test/golden/**/*.golden.ts'], testTimeout: 120_000 },
});
