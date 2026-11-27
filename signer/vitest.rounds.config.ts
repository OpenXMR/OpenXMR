// SPDX-License-Identifier: GPL-3.0-or-later
import { defineConfig } from 'vitest/config';

// The unit suite once more, with the mocked vault in the shape of the oxide backend (a commitment round
// before the signature shares). Tests of the wallet-RPC peer messages themselves are skipped here; their
// counterparts are in test/unit/rounds.test.ts.
export default defineConfig({
  test: {
    include: ['test/unit/**/*.test.ts', 'test/review/**/*.test.ts'],
    testTimeout: 30_000,
    env: { SIGNER_TEST_BACKEND: 'oxide' },
  },
});
