import { fork } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { setTimeout as deadline } from 'node:timers/promises'
import { test as base, expect } from '@playwright/test'
import { setPassword } from '../server/auth'
import { temporaryDatabase } from '../tests/temp-db'
import { draftStarted, modelKey, releaseResponse } from './model-config'

export async function startServer(databaseUrl: string, {
  waitForHealth = true,
  host = '127.0.0.1',
  localAccess = false,
} = {}) {
  const child = fork('.output/server/index.mjs', [], {
    execArgv: ['--import', 'tsx', '--import', './e2e/mock.ts'],
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: {
      NODE_ENV: 'production',
      NITRO_HOST: host,
      NITRO_PORT: '0',
      NITRO_SHUTDOWN_TIMEOUT: '5000',
      NUXT_PUBLIC_API_BASE: '/api',
      DATABASE_URL: databaseUrl,
      NOTEAI_TIME_ZONE: 'Europe/Moscow',
      NOTEAI_CURRENCY: 'RUB',
      ...(localAccess && { NOTEAI_LOCAL_ACCESS: '1' }),
      OPENAI_API_KEY: modelKey,
      OPENAI_MODEL: 'gpt-6.1-terra',
      AI_PROXY_URL: '',
    },
  })

  let output = ''
  const ready = Promise.withResolvers<string>()
  const draft = Promise.withResolvers<undefined>()
  child.on('message', (message) => { if (message === draftStarted) draft.resolve(undefined) })
  const closed = new Promise<{ code: number | null, signal: NodeJS.Signals | null }>(
    resolve => child.once('close', (code, signal) => resolve({ code, signal })),
  )
  child.on('error', ready.reject)
  child.stdout!.setEncoding('utf8').on('data', (text: string) => {
    output = (output + text).slice(-4096)
    // Nitro сам занимает свободный порт, чтобы два проекта не делили один адрес.
    const origin = /Listening on (http:\/\/(?:127\.0\.0\.1|0\.0\.0\.0):\d+)\s/.exec(output)?.[1]
    if (origin) ready.resolve(origin)
  })
  child.stderr!.setEncoding('utf8').on('data', (text: string) => {
    output = (output + text).slice(-4096)
  })

  async function terminate() {
    const startedAt = performance.now()
    child.kill('SIGTERM')
    const timer = new AbortController()
    try {
      if (!await Promise.race([closed.then(() => true), deadline(7000, false, { signal: timer.signal })])) {
        child.kill('SIGKILL')
      }
      return { ...await closed, elapsedMs: performance.now() - startedAt }
    }
    finally { timer.abort() }
  }

  let stopping: ReturnType<typeof terminate> | undefined
  const stop = () => stopping ??= terminate()
  const timer = new AbortController()
  try {
    const origin = await Promise.race([
      ready.promise,
      closed.then(({ code, signal }) => {
        throw new Error(`Nitro завершился до запуска (код выхода ${code}, сигнал ${signal}).\n${output}`)
      }),
      deadline(10_000, undefined, { signal: timer.signal }).then(() => {
        throw new Error(`Nitro не открыл порт.\n${output}`)
      }),
    ])
    if (waitForHealth) {
      const signal = AbortSignal.timeout(5000)
      try {
        while (true) {
          const health = await fetch(origin + '/api/health', { signal })
          if ((await health.json()).ok && health.ok) break
          await deadline(100, undefined, { signal })
        }
      }
      catch {
        throw new Error(`Nitro не прошёл проверку /api/health.\n${output}`)
      }
    }
    return {
      origin,
      stop,
      draft: draft.promise,
      completeResponse: () => new Promise<void>((resolve, reject) => {
        child.send(releaseResponse, error => error ? reject(error) : resolve())
      }),
    }
  }
  catch (error) {
    await stop()
    throw error
  }
  finally { timer.abort() }
}

type App = Awaited<ReturnType<typeof startServer>> & {
  password: string
  pool: ReturnType<typeof temporaryDatabase>['pool']
}

export const test = base.extend<{ app: App }>({
  app: async ({ context }, use) => {
    const database = temporaryDatabase()
    try {
      await database.start()
      const password = randomBytes(24).toString('base64url')
      await setPassword(database.pool, password)
      const databaseUrl = database.pool.options.connectionString
      if (!databaseUrl) throw new Error('Временная БД создана без строки подключения')
      const server = await startServer(databaseUrl)
      try {
        await context.route('**/*', route => new URL(route.request().url()).origin === server.origin
          ? route.continue()
          : route.abort())
        await use({ ...server, password, pool: database.pool })
      }
      finally { await server.stop() }
    }
    finally { await database.close() }
  },
})

export { expect }
