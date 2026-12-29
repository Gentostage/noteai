import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    fileParallelism: true,
    maxWorkers: 4,
    // При параллельной работе DROP DATABASE может ждать контрольной точки PostgreSQL.
    testTimeout: 45_000,
    include: ['tests/**/*.test.ts'],
  },
})
