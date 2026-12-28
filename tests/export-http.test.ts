import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { createServer, get, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp, toNodeListener } from 'h3'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { createChat } from '../server/assistant/chat'
import { setPassword } from '../server/auth'
import { applyPlan } from '../server/engine'
import { Staging } from '../server/export/staging'
import { saveFile } from '../server/files'
import { localFiles } from '../server/files/storage'
import { createApi } from '../server/http/api'
import { useTestDatabase } from './database'
import { unpack } from './export-archive'

const pool = useTestDatabase()
const timeZone = 'Pacific/Kiritimati'
const chat = createChat({ pool, timeZone, provider: { start() { throw new Error('Вызов модели не нужен') } } })
const password = randomUUID()
const browser = { 'Content-Type': 'application/json', 'X-NoteAI': '1' }
let api: ReturnType<typeof createApi>
let server: Server
let base: string
let cookie: string
let root: string

async function login() {
  const res = await fetch(base + '/auth/login', { method: 'POST', headers: browser, body: JSON.stringify({ password }) })
  expect(res.status).toBe(200)
  await res.json()
  return res.headers.get('set-cookie')!.split(';')[0]!
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'export-http-'))
  vi.stubEnv('TMPDIR', root)
  vi.stubEnv('NOTEAI_FILES_DIR', join(root, 'files'))
  vi.stubEnv('NOTEAI_LOCAL_ACCESS', '0')
  await setPassword(pool, password)
  api = createApi(pool, chat, timeZone)
  server = createServer(toNodeListener(createApp().use(api.guard).use(api.handler)))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Не назначен порт тестов')
  base = `http://127.0.0.1:${address.port}/api`
  cookie = await login()
})

afterAll(async () => {
  try {
    api?.close()
    server?.closeAllConnections()
    if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve()))
    await chat.close()
  }
  finally {
    vi.unstubAllEnvs()
    if (root) await rm(root, { recursive: true, force: true })
  }
})

function prepare(signal?: AbortSignal) {
  return fetch(base + '/export', { method: 'POST', headers: { ...browser, cookie }, body: '{}', signal })
}

async function start() {
  const res = await prepare()
  const data = await res.json() as { id: string, name: string }
  expect(res.status, JSON.stringify(data)).toBe(200)
  return { url: base + '/export/' + data.id, name: data.name }
}

async function cleaned() {
  await vi.waitFor(async () => {
    expect((await readdir(root)).filter(name => name.startsWith('noteai-export-'))).toEqual([])
  }, { timeout: 3000 })
}

it('проверяет вход на обоих этапах, запрещает второй экспорт и отдаёт ZIP один раз той же сессии', async () => {
  expect((await fetch(base + '/export', { method: 'POST', headers: browser, body: '{}' })).status).toBe(401)
  expect((await fetch(base + '/export', { method: 'POST', headers: { cookie }, body: '{}' })).status).toBe(403)
  const { url, name } = await start()
  expect((await prepare()).status).toBe(409)
  expect((await fetch(url)).status).toBe(401)
  expect((await fetch(url, { headers: { cookie: await login() } })).status).toBe(404)
  const res = await fetch(url, { headers: { cookie } })
  expect(res.status).toBe(200)
  expect(res.headers.get('content-type')).toBe('application/zip')
  expect(res.headers.get('content-disposition')).toContain(`attachment; filename="${name}"`)
  expect(res.headers.get('cache-control')).toContain('no-store')
  expect(res.headers.get('x-content-type-options')).toBe('nosniff')
  const files = unpack(Buffer.from(await res.arrayBuffer()))
  const { exportedAt } = JSON.parse(files.get('noteai.json')!.toString())
  expect(name).toBe('NoteAI ' + new Date(exportedAt).toLocaleDateString('ru-RU', { timeZone }) + '.zip')
  expect((await fetch(url, { headers: { cookie } })).status).toBe(404)
  await cleaned()
})

it('при обрыве во время подготовки откатывает чтение и удаляет временные данные', async () => {
  const started = Promise.withResolvers<undefined>()
  const write = Staging.prototype.write
  const spy = vi.spyOn(Staging.prototype, 'write').mockImplementationOnce(async function (this: Staging, path, contents) {
    started.resolve(undefined)
    await once(this.signal, 'abort', { signal: AbortSignal.timeout(3000) })
    return write.call(this, path, contents)
  })
  const controller = new AbortController()
  try {
    const waiting = prepare(controller.signal)
    await started.promise
    controller.abort()
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' })
    await cleaned()
    expect(pool.idleCount).toBe(pool.totalCount)
  }
  finally { spy.mockRestore() }
})

it('медленное скачивание не держит транзакцию, разрыв потока освобождает экспорт, само вложение остаётся', async () => {
  const block = Buffer.alloc(1024 * 1024, 33)
  async function* content() {
    for (let i = 0; i < 24; i++) yield block
  }
  const store = localFiles()
  const file = await saveFile(pool, store, randomUUID(), 'Материал.bin', content(), new AbortController().signal)
  const { url } = await start()
  const request = get(url, { headers: { cookie } })
  try {
    const [response] = await once(request, 'response')
    expect(response.statusCode).toBe(200)
    response.pause()
    expect((await prepare()).status).toBe(409)
    const active = await pool.query("select state from pg_stat_activity where datname = current_database() and state like 'idle in transaction%'")
    expect(active.rowCount).toBe(0)
    await applyPlan([{ op: 'createSection', name: 'Параллельная правка' }], {
      pool, source: 'Тест при открытом соединении', clientId: randomUUID(),
    })
  }
  finally { request.destroy() }
  await cleaned()
  expect(await store.available(file.id, file.size)).toBe(true)
  const next = await start()
  expect(next.url).not.toBe(url)
  const res = await fetch(next.url, { headers: { cookie } })
  expect(res.status).toBe(200)
  await res.body!.cancel()
  await cleaned()
})

it('возвращает только безопасное сообщение при ошибке подготовки и разрешает повтор', async () => {
  const spy = vi.spyOn(Staging.prototype, 'write').mockRejectedValueOnce(new Error('Закрытый путь ' + root))
  try {
    const res = await prepare()
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({
      error: { code: 'EXPORT_FAILED', message: 'Не удалось подготовить архив. Попробуйте ещё раз.' },
    })
  }
  finally { spy.mockRestore() }
  await cleaned()
  const { url } = await start()
  const res = await fetch(url, { headers: { cookie } })
  await res.body!.cancel()
  await cleaned()
})
