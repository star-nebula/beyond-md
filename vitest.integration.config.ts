import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    setupFiles: ['./test/setup-vault-environment.ts'],
    globalSetup: ['./test/global-sandbox-teardown.ts'],
    include: ['test/integration.test.ts'],
    testTimeout: 120_000,
  },
});
