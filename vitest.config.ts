import { defineConfig } from 'vitest/config';

import { TIME_LIMIT_MS } from './test/helpers/limits.js';

export default defineConfig({
  test: {
    testTimeout: TIME_LIMIT_MS,
    hookTimeout: TIME_LIMIT_MS,
    globalSetup: ['test/globalSetup.ts'],
    setupFiles: ['test/setup.ts'],
  },
});
