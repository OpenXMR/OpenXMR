// SPDX-License-Identifier: GPL-3.0-or-later
import { defineConfig } from 'vitest/config';

// Oxide vault suite: the real vault daemon (vault/) on a regtest chain. Needs Docker (compose project
// oxmr-vaulttest). See README.md, "Tests".
export default defineConfig({
  test: {
    include: ['test/oxide/**/*.itest.ts'],
    globalSetup: ['test/oxide/global-setup.ts'],
    fileParallelism: false,
    testTimeout: 600_000,
    hookTimeout: 600_000,
  },
});
