import { build } from 'esbuild'

await build({
  entryPoints: ['scripts/migrate.ts', 'scripts/password.ts'],
  outdir: '.output/tools',
  outExtension: { '.js': '.mjs' },
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  // Встроенные модули Node из CommonJS-зависимостей pg и dotenv.
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url)" },
})
