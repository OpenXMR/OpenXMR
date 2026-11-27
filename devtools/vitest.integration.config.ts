// Devnet-only tooling (GPL-3.0-or-later). Needs the running devnet; see README.
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: { include: ['test/integration/**/*.test.ts'], testTimeout: 120_000, hookTimeout: 120_000, fileParallelism: false },
});
