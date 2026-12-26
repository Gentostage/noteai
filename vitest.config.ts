import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    fileParallelism: true,
    maxWorkers: 4,
    testTimeout: 15_000,
    include: ['tests/**/*.test.ts'],
  },
})
