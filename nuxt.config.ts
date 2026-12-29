export default defineNuxtConfig({
  ssr: false,
  devtools: { enabled: false },
  app: {
    head: {
      title: 'NoteAI',
      htmlAttrs: { lang: 'ru' },
      viewport: 'width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content',
      link: [
        { rel: 'icon', href: '/noteai.svg', type: 'image/svg+xml' },
        { rel: 'apple-touch-icon', href: '/apple-touch-icon.png' },
        { rel: 'manifest', href: '/manifest.webmanifest' },
      ],
      meta: [
        { name: 'theme-color', content: '#ffffff', media: '(prefers-color-scheme: light)' },
        { name: 'theme-color', content: '#191919', media: '(prefers-color-scheme: dark)' },
      ],
    },
  },
  icon: { provider: 'none', clientBundle: { scan: true } },
  compatibilityDate: '2026-12-25',
  modules: ['@nuxt/ui', '@nuxt/eslint'],
  css: ['~/assets/css/main.css'],
  nitro: {
    preset: 'node-server',
  },
  routeRules: {
    '/push-sw.js': { headers: { 'cache-control': 'no-cache, must-revalidate', 'content-security-policy': "default-src 'none'; img-src 'self'" } },
  },
  typescript: {
    strict: true,
    nodeTsConfig: {
      compilerOptions: {
        types: ['node'],
      },
      include: [
        '../drizzle.config.ts', '../vitest.config.ts', '../playwright.config.ts',
        '../tests/**/*.ts', '../scripts/**/*.ts', '../e2e/**/*.ts',
      ],
    },
  },
  runtimeConfig: {
    public: {
      apiBase: '/api',
    },
  },
})
