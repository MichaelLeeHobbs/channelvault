import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Windows CI runners stall: one held a test that starts no process, and normally takes under
    // 0.3 s, for 15.7 s, and others past 20 s (issue #85). Hooks run the CLI too, so they get the same.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    globalSetup: ['test/globalSetup.ts'],
    setupFiles: ['test/setup.ts'],
  },
});
