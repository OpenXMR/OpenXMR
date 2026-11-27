// Devnet-only tooling (GPL-3.0-or-later).
import { defineConfig } from 'vitest/config';

export default defineConfig({ test: { include: ['test/unit/**/*.test.ts'] } });
