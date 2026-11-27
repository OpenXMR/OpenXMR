// SPDX-License-Identifier: GPL-3.0-or-later
import { defineConfig } from 'vitest/config';

// Integration suite: needs Docker (compose project xmrdex-sgtest). See README.md, "Tests".
export default defineConfig({
  test: {
    include: ['test/integration/**/*.itest.ts'],
    globalSetup: ['test/integration/global-setup.ts'],
    fileParallelism: false,
    testTimeout: 600_000,
    hookTimeout: 600_000,
  },
});
