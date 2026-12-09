import os from 'os';
import path from 'path';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@features': path.resolve(__dirname, 'src/features'),
      '@api': path.resolve(__dirname, 'src/api'),
      '@shared': path.resolve(__dirname, 'src/components/common'),
      '@stores': path.resolve(__dirname, 'src/stores'),
      '@config': path.resolve(__dirname, 'src/config'),
      '@theme': path.resolve(__dirname, 'src/theme'),
    },
  },
  test: {
    globals: true,
    environment: 'jsdom',
    setupFiles: './src/test/setup.ts',
    include: ['src/**/*.{test,spec}.{ts,tsx}'],
    css: false,
    // Tests must not depend on a developer's git-ignored .env: VITE_AUTH_DISABLED=true there
    // would turn on dev mode (every permission granted) and open every role gate under test.
    // A test that needs dev mode stubs it with vi.stubEnv.
    env: { VITE_AUTH_DISABLED: 'false' },
    // Cap workers to available CPU parallelism (up to 4) so 2-vCPU CI runners do not thrash
    // memory and CPU with 4 concurrent jsdom heaps while dev machines stay bounded at 4.
    // A --maxWorkers flag on the command line still overrides this.
    maxWorkers: Math.min(4, Math.max(1, os.availableParallelism())),
    testTimeout: 30_000,
    coverage: {
      provider: 'v8',
      // Floors: the measured value rounded down to a whole percent, minus 2 points
      // (backend/docs/TESTING.md, Coverage Thresholds). Measured 2026-11-25 on 919db006:
      // statements 79.21%, branches 66.26%, functions 75.87%, lines 81.31%.
      thresholds: {
        branches: 64,
        functions: 73,
        lines: 79,
        statements: 77,
      },
    },
  },
});
