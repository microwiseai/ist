import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // This is a types-only package: the meaningful assertions are type-level
    // (`*.test-d.ts`, checked by tsc via vitest --typecheck). A single runtime
    // smoke test keeps the runtime project non-empty.
    include: ['test/**/*.test.ts'],
    typecheck: {
      enabled: true,
      tsconfig: './tsconfig.vitest.json',
      include: ['test/**/*.test-d.ts'],
    },
  },
})
