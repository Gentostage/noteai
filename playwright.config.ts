import { defineConfig } from '@playwright/test'

// Параллельные запуски --shard не должны очищать трассы соседей.
const shard = process.argv.join(' ').match(/--shard[= ](\d+)\/\d+/)?.[1]

export default defineConfig({
  testDir: './e2e',
  outputDir: shard ? `test-results/shard-${shard}` : 'test-results/all',
  fullyParallel: true,
  workers: 2,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  use: {
    browserName: 'chromium',
    // Сэмплы синтетического микрофона не должны зависеть от звукового выхода машины.
    launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--disable-audio-output'] },
    serviceWorkers: 'block',
    locale: 'ru-RU',
    timezoneId: 'Europe/Moscow',
    trace: { mode: 'retain-on-failure', screenshots: false },
  },
  projects: [
    { name: 'mobile', grepInvert: /@desktop/, use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
    { name: 'desktop', grepInvert: /@touch/, use: { viewport: { width: 1440, height: 960 } } },
  ],
})
