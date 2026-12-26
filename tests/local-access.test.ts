import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer, request } from 'node:http'
import { createApp, toNodeListener } from 'h3'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { createChat } from '../server/assistant/chat'
import { setPassword } from '../server/auth'
import { assertLocalAccessHost } from '../server/auth/local-access'
import { createApi } from '../server/http/api'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const password = randomUUID()
const chat = createChat({ pool, timeZone: 'Europe/Moscow', provider: { start() { throw new Error('Вызов модели не нужен') } } })
const api = createApi(pool, chat, 'Europe/Moscow')
const app = createApp().use(api.guard).use(api.handler)
const server = createServer(toNodeListener(app))
let port: number
let origin: string

beforeAll(async () => {
  await setPassword(pool, password)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Не удалось получить порт')
  port = address.port
  origin = 'http://127.0.0.1:' + port
})

beforeEach(() => {
  vi.stubEnv('NOTEAI_LOCAL_ACCESS', '1')
  vi.stubEnv('NITRO_HOST', '127.0.0.1')
  vi.stubEnv('NITRO_UNIX_SOCKET', undefined)
})

afterEach(() => vi.unstubAllEnvs())
afterAll(async () => {
  api.close()
  server.closeAllConnections()
  if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()))
  await chat.close()
})

// fetch подставляет Host сам. Здесь нужен настоящий запрос с заданным заголовком.
function read(host: string, extra: Record<string, string> = {}) {
  return new Promise<number | undefined>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: '/api/catalog', headers: { host, ...extra } }, res => {
      res.resume()
      resolve(res.statusCode)
    })
    req.on('error', reject).end()
  })
}

it.each(['127.0.0.1', 'localhost', '[::1]'])('разрешает точный Host %s с портом сокета', async host => {
  expect(await read(host + ':' + port, { origin: 'http://' + host + ':' + port })).toBe(200)
})

it('не создаёт сессию и сохраняет вход с прежним паролем при выключении режима', async () => {
  const local = await fetch(origin + '/api/auth/session')
  expect(await local.json()).toMatchObject({ localAccess: true, expiresAt: null })
  expect(local.headers.get('set-cookie')).toBeNull()
  expect((await pool.query('select * from app.sessions')).rowCount).toBe(0)
  vi.stubEnv('NOTEAI_LOCAL_ACCESS', undefined)
  expect((await fetch(origin + '/api/catalog')).status).toBe(401)
  const login = await fetch(origin + '/api/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-noteai': '1', origin },
    body: JSON.stringify({ password }),
  })
  expect(login.status).toBe(200)
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!
  expect((await fetch(origin + '/api/catalog', { headers: { cookie } })).status).toBe(200)
})

it('отклоняет чужой Host, похожее имя, неправильный порт и любой заголовок прокси', async () => {
  for (const host of ['other.invalid:' + port, 'localhost.invalid:' + port, 'localhost', '127.0.0.1:' + (port - 1)]) {
    expect(await read(host), host).toBe(401)
  }
  for (const header of ['Forwarded', 'X-Forwarded-For', 'X-Forwarded-Proto', 'X-Forwarded-Custom', 'X-Real-IP']) {
    expect(await read('localhost:' + port, { [header]: '' }), header).toBe(401)
  }
})

it('проверяет Origin при чтении, записи и подписке, а X-NoteAI при записи', async () => {
  const foreign = { origin: 'https://other.invalid' }
  for (const path of ['/api/catalog', '/api/events', '/api/auth/session']) {
    expect((await fetch(origin + path, { headers: foreign })).status, path).toBe(403)
  }
  expect(await read('localhost:' + port, { 'sec-fetch-site': 'cross-site' })).toBe(403)
  const write = (extra: Record<string, string>) => fetch(origin + '/api/plan', {
    method: 'POST', headers: { 'content-type': 'application/json', ...extra },
    body: JSON.stringify({ clientId: randomUUID(), commands: [{ op: 'createSection', name: 'Чтение' }] }),
  })
  expect((await write({ origin })).status).toBe(403)
  expect((await write({ ...foreign, 'x-noteai': '1' })).status).toBe(403)
  expect((await write({ origin, 'x-noteai': '1' })).status).toBe(200)
  const events = await fetch(origin + '/api/events', { headers: { origin }, signal: AbortSignal.timeout(3000) })
  expect(events.status).toBe(200)
  const reader = events.body!.getReader()
  try { expect(new TextDecoder().decode((await reader.read()).value)).toContain('event: ready') }
  finally { await reader.cancel() }
})

it('проверяет адрес Nitro до запуска, в том числе при отсутствии явного host', () => {
  vi.stubEnv('HOST', 'localhost')
  vi.stubEnv('NITRO_HOST', '0.0.0.0')
  expect(assertLocalAccessHost).toThrow('NOTEAI_LOCAL_ACCESS')
  vi.stubEnv('NITRO_HOST', undefined)
  expect(assertLocalAccessHost).not.toThrow()
  vi.stubEnv('HOST', undefined)
  expect(assertLocalAccessHost).toThrow('NOTEAI_LOCAL_ACCESS')
  vi.stubEnv('NITRO_HOST', '::1')
  expect(assertLocalAccessHost).not.toThrow()
  vi.stubEnv('NOTEAI_LOCAL_ACCESS', '0')
  vi.stubEnv('NITRO_HOST', '::')
  expect(assertLocalAccessHost).not.toThrow()
})
