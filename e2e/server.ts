import 'dotenv/config'
import { fork } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { setTimeout as deadline } from 'node:timers/promises'
import { test as base, expect, type APIRequestContext, type BrowserContext, type Page } from '@playwright/test'
import { Pool } from 'pg'
import type { RegistryConfig } from '../server/accounts/model'
import { bindFiles } from '../server/files/storage'
import type { TestDatabase } from './database'
import { draftStarted, modelKey, releaseResponse } from './model-config'

async function startServer(config: RegistryConfig, localAccess: boolean, port = 0) {
  const child = fork('.output/server/index.mjs', [], {
    execArgv: ['--import', 'tsx', '--import', './e2e/mock.ts'],
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: {
      NODE_ENV: 'production',
      NITRO_HOST: '127.0.0.1',
      NITRO_PORT: String(port),
      NITRO_SHUTDOWN_TIMEOUT: '5000',
      NUXT_PUBLIC_API_BASE: '/api',
      DATABASE_URL: config.databaseUrl,
      NOTEAI_ACCOUNTS_URL: config.databaseUrl + '_accounts',
      NOTEAI_ADMIN_NAME: config.adminName,
      NOTEAI_FILES_DIR: config.filesDir,
      NOTEAI_SECRET: testSecret,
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
    // По умолчанию Nitro сам занимает свободный порт.
    const origin = /Listening on (http:\/\/127\.0\.0\.1:\d+)\s/.exec(output)?.[1]
    if (origin) ready.resolve(origin)
  })
  child.stderr!.setEncoding('utf8').on('data', (text: string) => {
    output = (output + text).slice(-4096)
  })

  async function terminate() {
    child.kill('SIGTERM')
    const timer = new AbortController()
    try {
      if (!await Promise.race([closed.then(() => true), deadline(7000, false, { signal: timer.signal })])) {
        child.kill('SIGKILL')
      }
      return await closed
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
    const signal = AbortSignal.timeout(12_000)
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

const admin = 'admin'
const testSecret = randomBytes(32).toString('hex')

async function withTestDatabase(run: (database: TestDatabase) => Promise<void>) {
  const child = fork('./e2e/database.ts', [], {
    detached: true,
    execArgv: ['--import', 'tsx'],
    env: { TEST_DATABASE_URL: process.env.TEST_DATABASE_URL, DOTENV_CONFIG_PATH: '.env.example' },
  })
  const ready = Promise.withResolvers<TestDatabase>()
  child.once('message', ready.resolve)
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', resolve)
  })
  try {
    const database = await Promise.race([
      ready.promise,
      closed.then(() => { throw new Error('Не удалось подготовить временную базу.') }),
    ])
    await run(database)
  }
  finally {
    if (child.connected) child.disconnect()
    expect(await closed, 'Завершение процесса временной базы и очистка ресурсов').toBe(0)
  }
}

type Credentials = { origin: string, password: string }
type Server = Awaited<ReturnType<typeof startServer>>
export type App = Server & Credentials & {
  pool: Pool
  restart(): Promise<void>
  otherPage(): Promise<Page>
  allowApiFailure(path: string, reason: number | 'ERR_FAILED'): void
}

export async function login(request: APIRequestContext, app: Credentials) {
  const response = await request.post(app.origin + '/api/auth/login', {
    headers: { 'X-NoteAI': '1' }, data: { name: admin, password: app.password },
  })
  await expect(response).toBeOK()
}

export async function openApp(page: Page, app: Credentials) {
  await login(page.request, app)
  await page.goto(app.origin)
  await expect(page.getByTestId('home-page')).toBeVisible()
}

export async function openChat(page: Page) {
  const messages = page.getByTestId('chat-messages')
  if (!await messages.isVisible()) {
    const opener = page.getByRole('button', { name: 'Чат', exact: true })
    if (await opener.isVisible()) await opener.click()
    else await page.getByRole('textbox', { name: 'Сообщение', exact: true }).click()
  }
  await expect(messages).toBeVisible()
}

export async function closeChat(page: Page) {
  const chat = page.getByTestId('chat-pane')
  await chat.getByRole('button', { name: /^(Закрыть|К данным раздела)$/ }).click()
  await expect(chat.getByTestId('chat-messages')).toBeHidden()
}

export async function openPanel(page: Page) {
  const panel = page.getByTestId('sidebar')
  const opener = page.getByRole('button', { name: 'Показать панель', exact: true })
  await expect(panel.or(opener).filter({ visible: true }).first()).toBeVisible()
  if (!await panel.isVisible()) {
    if ((page.viewportSize()?.width ?? 0) <= 820 && await page.getByTestId('chat-messages').isVisible()) await closeChat(page)
    await opener.click()
  }
  await expect(panel).toBeVisible()
  return panel
}

export async function openSection(page: Page, name: string) {
  const panel = await openPanel(page)
  await panel.getByRole('button', { name, exact: true }).click()
  await expect(page.getByRole('dialog', { name: 'Разделы' })).toBeHidden()
}

export async function openJournal(page: Page) {
  await openSection(page, 'Профиль')
  await page.getByRole('button', { name: 'Журнал', exact: true }).click()
  await expect(page.getByRole('dialog', { name: 'Журнал', exact: true })).toBeVisible()
}

type Diagnostics = {
  errors: string[]
  expected: Set<string>
  restarts: { start: number, end: number }[]
}

// В той же шкале времени, что и ConsoleMessage.timestamp(), с долями миллисекунды.
const timestamp = () => performance.timeOrigin + performance.now()

async function watchPages(context: BrowserContext, diagnostics: Diagnostics) {
  const { errors, expected, restarts } = diagnostics
  context.on('weberror', event => errors.push(String(event.error())))
  context.on('console', message => {
    if (message.type() !== 'error') return
    // Chromium также присылает сетевую диагностику без аргументов.
    // console.error приложения не подавляем даже при таком же тексте.
    const text = message.text()
    const { url } = message.location()
    if (!message.args().length && text.startsWith('Failed to load resource:')) {
      if (text.endsWith('net::ERR_INTERNET_DISCONNECTED')) return
      if (/^http:\/\/127\.0\.0\.1:\d+\/api\//.test(url)) {
        const path = new URL(url).pathname
        const reason = /(?:status of |net::)(\w+)/.exec(text)?.[1]
        if (expected.has(path + ' ' + reason)) return
        // Диагностика Chromium может дойти уже после успешного /api/health.
        if (reason === '503' || reason?.startsWith('ERR_CONNECTION_')) {
          const time = message.timestamp()
          if (restarts.some(({ start, end }) => start <= time && time < end)) return
        }
        errors.push(path + ' ' + text)
        return
      }
    }
    errors.push(text)
  })
  await context.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', event => {
      console.error('CSP', event.violatedDirective, event.blockedURI)
    })
  })
}

type Fixtures = {
  localAccess: boolean
  app: App
  diagnostics: Diagnostics
}

export const test = base.extend<Fixtures>({
  localAccess: [false, { option: true }],
  diagnostics: [async ({ context }, use) => {
    const diagnostics: Diagnostics = {
      errors: [], restarts: [],
      expected: new Set(['/api/auth/session 401', '/api/account 401']),
    }
    await watchPages(context, diagnostics)
    await use(diagnostics)
    expect(diagnostics.errors, 'Ошибки страницы, консоли и политики содержимого').toEqual([])
  }, { auto: true }],

  app: async ({ context, browser, isMobile, localAccess, diagnostics }, use) => {
    await withTestDatabase(async ({ config, connection, password }) => {
      const pool = new Pool({ connectionString: connection, max: 2 })
      bindFiles(pool, config.filesDir)
      const others: BrowserContext[] = []
      let server: Server | undefined
      try {
        server = await startServer(config, localAccess)
        const { origin } = server
        const localOnly = (target: BrowserContext) => target.route('**/*', route =>
          new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
        const stop = () => {
          if (diagnostics.restarts.at(-1)?.end !== Infinity) {
            diagnostics.restarts.push({ start: timestamp(), end: Infinity })
          }
          return server!.stop()
        }
        await localOnly(context)
        await use({
          origin, password, pool,
          get draft() { return server!.draft },
          completeResponse: () => server!.completeResponse(),
          allowApiFailure(path, reason) { diagnostics.expected.add(path + ' ' + reason) },
          stop,
          async restart() {
            await stop()
            server = await startServer(config, localAccess, Number(new URL(origin).port))
            diagnostics.restarts.at(-1)!.end = timestamp()
            expect(server.origin).toBe(origin)
          },
          async otherPage() {
            const other = await browser.newContext({
              viewport: isMobile ? { width: 1440, height: 960 } : { width: 390, height: 844 },
              isMobile: !isMobile, hasTouch: !isMobile, serviceWorkers: 'block',
              locale: 'ru-RU', timezoneId: 'Europe/Moscow',
            })
            others.push(other)
            await watchPages(other, diagnostics)
            await localOnly(other)
            return other.newPage()
          },
        })
      }
      finally {
        // Сначала закрываем страницы. Иначе после остановки Nitro ещё живой
        // клиент успевает начать переподключение SSE к уже закрытому порту.
        try {
          await Promise.all([...context.pages().map(page => page.close()), ...others.map(other => other.close())])
        }
        finally {
          await Promise.all([server?.stop(), pool.end()])
        }
      }
    })
  },
})

export { expect }
