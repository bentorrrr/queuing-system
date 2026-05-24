import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: [
      'packages/**/*.integration.test.ts',
      'services/**/*.integration.test.ts',
      'tests/**/*.integration.test.ts',
    ],
    testTimeout: 60000,
    hookTimeout: 120000,
    passWithNoTests: true,
  },
});
