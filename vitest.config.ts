import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts', 'core/**/*.test.ts', 'server/**/*.test.ts', 'contracts/**/*.test.ts', 'mcp/**/*.test.ts'],
    environment: 'node',
    // Every test run is a dry run: wallet tools stop before reading keys (tools/test-wallet/guard.ts, ADR 0099).
    env: { SAMPAN_HANTAR_KERING: '1' },
    reporters: process.env.CI ? ['dot'] : ['default'],
  },
});
