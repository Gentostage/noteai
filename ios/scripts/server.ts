import { fork, spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { access, open, rm } from 'node:fs/promises'
import { createConnection, createServer, type Socket } from 'node:net'
import { constants } from 'node:os'
import { isAbsolute } from 'node:path'
import { setTimeout as deadline } from 'node:timers/promises'
import type { TestDatabase } from '../../e2e/database'
import { modelKey } from '../../e2e/model-config'

const bundle = '.output/server/index.mjs'
const [configPath, executable, ...args] = process.argv.slice(2)
const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
const checkTimeout = 20_000
const stopTimeout = 7000
type StopSignal = typeof signals[number]

class FixtureError extends Error {}

function observe(child: ChildProcess, completion: 'exit' | 'close' = 'exit') {
  const closed = new Promise<{ code: number | null, signal: NodeJS.Signals | null, spawnError?: string }>((resolve) => {
    child.once(completion, (code: number | null, signal: NodeJS.Signals | null) => resolve({ code, signal }))
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (!child.pid) resolve({ code: null, signal: null, spawnError: error.code ?? 'SPAWN_FAILED' })
    })
  })
  return { child, closed }
}

type Running = ReturnType<typeof observe>

function exited(process: Running, name: string) {
  return process.closed.then(({ code, signal, spawnError }) => {
    throw new FixtureError(`${name} завершился (${spawnError ?? signal ?? code}).`)
  })
}

async function waitFor<T>(work: Promise<T>, signal: AbortSignal, message: string): Promise<T> {
  const timer = new AbortController()
  try {
    return await Promise.race([
      work,
      deadline(checkTimeout, undefined, { signal: AbortSignal.any([signal, timer.signal]) })
        .then(() => { throw new FixtureError(message) }),
    ])
  }
  finally { timer.abort() }
}

function sendSignal(pid: number, signal: NodeJS.Signals | 0) {
  try { return process.kill(pid, signal) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw error
  }
}

async function stopTests({ child, closed }: Running, signal: StopSignal = 'SIGTERM') {
  const pid = child.pid
  if (pid && sendSignal(-pid, signal)) {
    // У xcodebuild могут остаться дочерние процессы после выхода самой команды.
    const expires = performance.now() + stopTimeout
    while (sendSignal(-pid, 0) && performance.now() < expires) await deadline(50)
    sendSignal(-pid, 'SIGKILL')
  }
  await closed
}

async function stopServer({ child, closed }: Running) {
  const pid = child.pid
  if (!pid || child.exitCode !== null || child.signalCode !== null || !sendSignal(pid, 'SIGTERM')) {
    await closed
    return
  }
  // На macOS проверка группы может вернуть EPERM, пока ядро освобождает завершившийся процесс.
  const timer = new AbortController()
  try {
    const result = await Promise.race([closed, deadline(stopTimeout, undefined, { signal: timer.signal })])
    if (!result) {
      sendSignal(pid, 'SIGKILL')
      await closed
      throw new FixtureError('Сервер не завершился за 7 секунд после SIGTERM.')
    }
    if (result.code !== 0 && result.signal !== 'SIGTERM') {
      throw new FixtureError(`Сервер завершился с ошибкой (${result.signal ?? result.code}).`)
    }
  }
  finally { timer.abort() }
}

async function checkHealth(origin: string, signal: AbortSignal) {
  while (true) {
    try {
      const response = await fetch(origin + '/api/health', { signal, redirect: 'error' })
      if (response.ok && (await response.json()).ok === true) return
      await response.body?.cancel()
    }
    catch { signal.throwIfAborted() }
    await deadline(100, undefined, { signal })
  }
}

async function checkLogin(origin: string, name: string, password: string, shutdown: AbortSignal) {
  const start = performance.now()
  const elapsed = () => Math.round(performance.now() - start)
  const timeout = AbortSignal.timeout(checkTimeout)
  const signal = AbortSignal.any([shutdown, timeout])
  const headers = { 'Origin': origin, 'X-NoteAI': '1' }
  let step = 'POST /api/auth/login'
  try {
    const login = await fetch(origin + '/api/auth/login', {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, password, mode: 'cookie' }), signal, redirect: 'error',
    })
    const loginResult = await login.json() as { expiresAt?: string } | null
    const cookie = login.headers.getSetCookie().find(value => /^noteai_session=[^;]/.test(value))?.split(';', 1)[0]
    if (!login.ok) throw new FixtureError(`HTTP ${login.status}`)
    if (typeof loginResult?.expiresAt !== 'string' || Number.isNaN(Date.parse(loginResult.expiresAt))) {
      throw new FixtureError('сервер не указал корректный срок действия сессии')
    }
    if (!cookie) throw new FixtureError('сервер не выдал cookie сессии')
    console.log(`iOS: ${step} вернул ответ и cookie сессии за ${elapsed()} мс.`)

    // Маршрут выхода проверяет cookie и отзывает эту сессию в реестре.
    step = 'POST /api/auth/logout'
    const authenticated = { ...headers, Cookie: cookie }
    const logout = await fetch(origin + '/api/auth/logout', {
      method: 'POST', headers: authenticated, signal, redirect: 'error',
    })
    const logoutResult = await logout.json() as { ok?: boolean } | null
    if (!logout.ok) throw new FixtureError(`HTTP ${logout.status}`)
    if (logoutResult?.ok !== true) throw new FixtureError('сервер не подтвердил выход')

    step = 'Проверка завершения сессии'
    const session = await fetch(origin + '/api/auth/session', { headers: authenticated, signal, redirect: 'error' })
    if (session.status !== 401) {
      await session.body?.cancel()
      throw new FixtureError(`завершение сессии не подтверждено, HTTP ${session.status}`)
    }
    const status = await session.json() as { error?: { code?: string } } | null
    if (status?.error?.code !== 'SESSION_EXPIRED') throw new FixtureError('сервер не подтвердил отзыв сессии')
    console.log(`iOS: вход и отзыв сессии проверены за ${elapsed()} мс.`)
  }
  catch (error) {
    const detail = timeout.aborted ? 'истёк общий предел 20 секунд'
      : error instanceof FixtureError ? error.message
        : error instanceof SyntaxError ? 'сервер вернул некорректный JSON' : 'не удалось получить ответ сервера'
    throw new FixtureError(`${step}: ${detail} (${elapsed()} мс).`)
  }
}

function safeNitroLine(line: string) {
  // Выводим только заранее известные этапы и коды. Текст исключения и stack могут содержать данные.
  if (/^Listening on http:\/\/127\.0\.0\.1:[1-9]\d*\s*$/.test(line)) return 'Nitro открыл порт.'
  const place = /^NoteAI: \{.*?"place":"(запуск|миграция базы аккаунта|открытие базы аккаунта|проверка базы аккаунта|ход чата|очередь сообщений|POST \/api\/auth\/login|POST \/api\/auth\/logout|GET \/api\/auth\/session)"/.exec(line)?.[1]
  const code = /\b(EACCES|EADDRINUSE|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ENOTFOUND|ENOENT|EPERM|ETIMEDOUT|ERR_MODULE_NOT_FOUND|28P01|3D000|42501|42P01|53300|57P01)\b/.exec(line)?.[1]
  return [place, code].filter(Boolean).join(' · ')
}

function printNitroTail(output: { stdout: string, stderr: string }) {
  console.error('iOS: хвост вывода Nitro')
  for (const [stream, value] of Object.entries(output)) {
    const lines = value.trim().split('\n').filter(Boolean).slice(-8)
    const safe = lines.map(safeNitroLine).filter(Boolean)
    const hidden = lines.length - safe.length
    const items = [...safe, ...(hidden ? [`строк без безопасных сведений: ${hidden}`] : [])]
    console.error(`  ${stream} — ${items.join(' | ') || 'пусто'}`)
  }
}

function testNetwork() {
  const host = '127.0.0.1'
  const lifetime = new AbortController()
  const sockets = new Set<Socket>()
  const failed = Promise.withResolvers<never>()
  function track(socket: Socket) {
    sockets.add(socket)
    socket.on('error', () => socket.destroy())
    socket.once('close', () => sockets.delete(socket))
    return socket
  }
  const server = createServer(socket => track(socket).resume())
  const fail = (error: NodeJS.ErrnoException) => {
    failed.reject(new FixtureError(`Сбой тестового TCP-соединения (${error.code ?? 'TCP_ERROR'}).`))
  }
  server.on('error', fail)

  async function start() {
    const { signal } = lifetime
    await once(server.listen({ port: 0, host, signal }), 'listening', { signal })
    signal.throwIfAborted()
    const address = server.address()
    if (!address || typeof address === 'string') throw new FixtureError('Не удалось получить адрес тестового TCP-сервера.')

    // У открытого исходящего соединения есть выделенный ОС порт без слушателя.
    const reservation = track(createConnection(address.port, host))
    reservation.on('error', fail)
    await once(reservation, 'connect', { signal })
    if (!reservation.localPort) throw new FixtureError('Не удалось получить порт для отказа в соединении.')
    return {
      silentOrigin: `http://${host}:${address.port}`,
      unavailableOrigin: `http://${host}:${reservation.localPort}`,
    }
  }

  async function stop() {
    const closed = server.listening ? once(server, 'close') : undefined
    lifetime.abort()
    const disconnected = Array.from(sockets, (socket) => {
      const closed = new Promise<void>(resolve => socket.once('close', resolve))
      socket.destroy()
      return closed
    })
    await Promise.all([closed, ...disconnected])
  }
  return { start, stop, failed: failed.promise }
}

async function cleanup(action: () => Promise<unknown>, message: string) {
  try { await action() }
  catch (error) {
    const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined
    const detail = error instanceof FixtureError ? error.message : code ? `Код ошибки ${code}.` : ''
    console.error(`iOS: ${message}${detail ? ' ' + detail : ''}`)
    process.exitCode ||= 1
  }
}

async function run(path: string, command: string | undefined, testDatabaseUrl: string) {
  const shutdown = new AbortController()
  let signal: StopSignal | undefined
  const interrupt = (received: StopSignal) => {
    signal ??= received
    shutdown.abort()
  }
  for (const event of signals) process.on(event, interrupt)

  const network = testNetwork()
  let database: Running | undefined
  let nitro: Running | undefined
  let tests: Running | undefined
  const output = { stdout: '', stderr: '' }
  let createdConfig = false
  let failure = 'Не удалось запустить процесс подготовки базы.'
  try {
    database = observe(fork('./e2e/database.ts', [], {
      detached: true,
      execArgv: ['--import', 'tsx'],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { TEST_DATABASE_URL: testDatabaseUrl, DOTENV_CONFIG_PATH: '.env.example' },
    }))
    const prepared = new Promise<TestDatabase>(resolve => database!.child.once('message', resolve))
    const { config, password } = await waitFor(Promise.race([prepared, exited(database, 'Процесс подготовки базы')]),
      shutdown.signal, 'Не удалось подготовить временную базу за 20 секунд.')
    shutdown.signal.throwIfAborted()

    failure = 'Не удалось запустить тестовый сервер.'
    nitro = observe(fork(bundle, [], {
      detached: true,
      execArgv: ['--import', 'tsx', '--import', './e2e/mock.ts'],
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: {
        NODE_ENV: 'production',
        NITRO_HOST: '127.0.0.1',
        NITRO_PORT: '0',
        NITRO_SHUTDOWN_TIMEOUT: '5000',
        NUXT_PUBLIC_API_BASE: '/api',
        DATABASE_URL: config.databaseUrl,
        NOTEAI_ACCOUNTS_URL: config.databaseUrl + '_accounts',
        NOTEAI_ADMIN_NAME: config.adminName,
        NOTEAI_FILES_DIR: config.filesDir,
        NOTEAI_SECRET: randomBytes(32).toString('hex'),
        NOTEAI_TIME_ZONE: config.timeZone,
        NOTEAI_CURRENCY: 'RUB',
        OPENAI_API_KEY: modelKey,
        OPENAI_MODEL: 'gpt-6.1-terra',
        AI_PROXY_URL: '',
      },
    }), 'close')
    const listening = Promise.withResolvers<string>()
    nitro.child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
      output.stdout = (output.stdout + chunk).slice(-4096)
      const origin = /Listening on (http:\/\/127\.0\.0\.1:[1-9]\d*)\s/.exec(output.stdout)?.[1]
      if (origin) listening.resolve(origin)
    })
    nitro.child.stderr!.setEncoding('utf8').on('data', (chunk: string) => {
      output.stderr = (output.stderr + chunk).slice(-4096)
    })
    const serviceExited = Promise.race([exited(nitro, 'Тестовый сервер'), exited(database, 'Процесс временной базы')])
    const origin = await waitFor(Promise.race([listening.promise, serviceExited]), shutdown.signal,
      'Тестовый сервер не открыл порт за 20 секунд.')
    failure = 'Тестовый сервер не ответил на /api/health за 20 секунд.'
    await Promise.race([checkHealth(origin, AbortSignal.any([shutdown.signal, AbortSignal.timeout(checkTimeout)])), serviceExited])
    shutdown.signal.throwIfAborted()

    await Promise.race([checkLogin(origin, config.adminName, password, shutdown.signal), serviceExited])
    shutdown.signal.throwIfAborted()

    failure = 'Не удалось подготовить адреса для проверки недоступного сервера.'
    const origins = await waitFor(Promise.race([network.start(), network.failed, serviceExited]), shutdown.signal,
      'Не удалось подготовить адреса для проверки недоступного сервера за 20 секунд.')
    shutdown.signal.throwIfAborted()

    failure = 'Не удалось создать временный Server.json. Проверьте каталог и наличие файла.'
    const file = await open(path, 'wx', 0o600)
    createdConfig = true
    try { await file.writeFile(JSON.stringify({ origin, name: config.adminName, password, ...origins })) }
    finally { await file.close() }
    shutdown.signal.throwIfAborted()

    const interrupted = new Promise<undefined>(resolve => shutdown.signal.addEventListener('abort', () => resolve(undefined), { once: true }))
    if (command === undefined) {
      console.log('iOS: тестовый сервер и Server.json готовы. Для остановки нажмите Ctrl+C.')
      await Promise.race([serviceExited, network.failed, interrupted])
      return
    }

    failure = 'Не удалось запустить команду проверки.'
    const env = { ...process.env }
    delete env.TEST_DATABASE_URL
    tests = observe(spawn(command, args, { detached: true, stdio: 'inherit', env }))
    const result = await Promise.race([tests.closed, serviceExited, network.failed, interrupted])
    if (result?.spawnError) throw new FixtureError(`${failure} (${result.spawnError})`)
    if (result) process.exitCode = result.code ?? (128 + constants.signals[result.signal ?? 'SIGTERM'])
  }
  catch (error) {
    if (!signal) {
      console.error(`iOS: ${error instanceof FixtureError ? error.message : failure}`)
      process.exitCode = 1
    }
  }
  finally {
    shutdown.abort()
    await cleanup(async () => {
      if (tests) await stopTests(tests, signal)
    }, 'Не удалось остановить команду проверки.')
    await cleanup(network.stop, 'Не удалось закрыть тестовые TCP-сокеты.')
    await cleanup(async () => {
      if (nitro) await stopServer(nitro)
    }, 'Не удалось остановить тестовый сервер.')
    if (nitro && !signal && process.exitCode) printNitroTail(output)
    await cleanup(async () => {
      if (!database) return
      if (database.child.connected) database.child.disconnect()
      if ((await database.closed).code !== 0) throw new Error()
    }, 'Процесс временной базы завершился с ошибкой. Очистка базы, ролей и файлов не подтверждена.')
    await cleanup(async () => {
      if (createdConfig) await rm(path, { force: true })
    }, 'Не удалось удалить временный Server.json.')
    for (const event of signals) process.off(event, interrupt)
    if (signal) process.exitCode = 128 + constants.signals[signal]
  }
}

const testDatabaseUrl = process.env.TEST_DATABASE_URL
if (!configPath || !isAbsolute(configPath) || executable === '') {
  console.error('Использование: node --import tsx ios/scripts/server.ts /путь/к/Server.json [команда [аргументы...]]')
  process.exitCode = 1
}
else if (!testDatabaseUrl) {
  console.error('iOS: задайте TEST_DATABASE_URL для тестового PostgreSQL.')
  process.exitCode = 1
}
else if (!await access(bundle).then(() => true, () => false)) {
  console.error('iOS: тестовый сервер не собран. Выполните npm run build из корня проекта.')
  process.exitCode = 1
}
else {
  await run(configPath, executable, testDatabaseUrl)
}
