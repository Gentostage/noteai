import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './e2e',
  outputDir: '.data/playwright',
  workers: 2,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  use: {
    browserName: 'chromium',
    serviceWorkers: 'block',
    locale: 'ru-RU',
    timezoneId: 'Europe/Moscow',
    trace: 'retain-on-failure',
  },
  projects: [
    { name: 'mobile', use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
    { name: 'mobile-360', testMatch: ['**/chats.spec.ts', '**/widgets.spec.ts', '**/event-display.spec.ts', '**/rules.spec.ts', '**/planner.spec.ts', '**/goals.spec.ts', '**/notebook*.spec.ts'], use: { viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true } },
    { name: 'desktop', use: { viewport: { width: 1440, height: 960 } } },
    { name: 'home-760', testMatch: '**/home.spec.ts', use: { viewport: { width: 760, height: 820 } } },
    { name: 'home-380', testMatch: '**/home.spec.ts', use: { viewport: { width: 380, height: 844 }, isMobile: true, hasTouch: true } },
  ],
})
