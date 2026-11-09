import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Test HOME isolation: each test file gets its own temp HOME (never the real ~/.ist).
    setupFiles: ['./test/home.setup.ts'],
  },
});
