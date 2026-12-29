import { randomUUID } from 'node:crypto'
import { request } from 'node:http'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { assertLocalAccessHost } from '../server/auth/local-access'
import { hashPassword } from '../server/auth/password'
import { withAccounts } from './users-fixture'
import { client, cookie, withHttp } from './users-http'

const password = randomUUID()
const catalog = 'GET /catalog'
const session = 'GET /auth/session'

beforeEach(() => {
  vi.stubEnv('NOTEAI_LOCAL_ACCESS', '1')
  vi.stubEnv('NOTEAI_TRUSTED_PROXY', undefined)
  vi.stubEnv('NITRO_HOST', '127.0.0.1')
  vi.stubEnv('NITRO_UNIX_SOCKET', undefined)
})

afterEach(() => vi.unstubAllEnvs())

// fetch подставляет Host сам. Здесь нужен настоящий запрос с заданным заголовком.
function read(origin: string, host: string, extra: Record<string, string> = {}) {
  return new Promise<number | undefined>((resolve, reject) => {
    const req = request(origin + '/api/catalog', { headers: { host, ...extra } }, res => {
      res.resume()
      resolve(res.statusCode)
    })
    req.on('error', reject).end()
  })
}

it.each(['127.0.0.1', 'localhost', '[::1]'])('разрешает точный Host %s с портом сокета', async host => {
  await withAccounts(async registry => {
    await registry.setAdminPassword(await hashPassword(password))
    await withHttp(registry, async address => {
      const authority = host + ':' + new URL(address).port
      expect(await read(address, authority, { origin: 'http://' + authority })).toBe(200)
    })
  })
})

it('не создаёт сессию и сохраняет вход с прежним паролем при выключении режима', async () => {
  await withAccounts(async registry => {
    const admin = await registry.setAdminPassword(await hashPassword(password))
    await withHttp(registry, async address => {
      const api = client(address)
      const local = await api(session)
      expect(await local.json()).toMatchObject({ localAccess: true, expiresAt: null, account: { id: admin.id, admin: true } })
      expect(local.headers.get('set-cookie')).toBeNull()
      expect((await registry.pool.query('select * from sessions')).rowCount).toBe(0)
      vi.stubEnv('NOTEAI_LOCAL_ACCESS', undefined)
      expect((await api(catalog)).status).toBe(401)
      const login = await api('POST /auth/login', { name: admin.name, password }, { Origin: address })
      expect(login.status).toBe(200)
      expect((await client(address, cookie(login))(catalog)).status).toBe(200)
    })
  })
})

it('отклоняет чужой Host, похожее имя, неправильный порт и любой заголовок прокси', async () => {
  await withAccounts(async registry => {
    await registry.setAdminPassword(await hashPassword(password))
    await withHttp(registry, async address => {
      const port = Number(new URL(address).port)
      for (const host of ['other.invalid:' + port, 'localhost.invalid:' + port, 'localhost', '127.0.0.1:' + (port - 1)]) {
        expect(await read(address, host), host).toBe(401)
      }
      for (const header of ['Forwarded', 'X-Forwarded-For', 'X-Forwarded-Proto', 'X-Forwarded-Custom', 'X-Real-IP']) {
        expect(await read(address, 'localhost:' + port, { [header]: '' }), header).toBe(401)
      }
    })
  })
})

it('проверяет Origin при чтении, записи и подписке, а X-NoteAI при записи', async () => {
  await withAccounts(async registry => {
    await registry.setAdminPassword(await hashPassword(password))
    await withHttp(registry, async address => {
      const api = client(address)
      const foreign = { Origin: 'https://other.invalid' }
      const eventsRoute = 'GET /events'
      for (const route of [catalog, eventsRoute, session]) {
        expect((await api(route, undefined, foreign)).status, route).toBe(403)
      }
      expect(await read(address, 'localhost:' + new URL(address).port, { 'sec-fetch-site': 'cross-site' })).toBe(403)
      const plan = () => ({ clientId: randomUUID(), commands: [{ op: 'createSection', name: 'Чтение' }] })
      const withoutHeader = await fetch(address + '/api/plan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: address },
        body: JSON.stringify(plan()),
      })
      expect(withoutHeader.status).toBe(403)
      expect((await api('POST /plan', plan(), foreign)).status).toBe(403)
      expect((await api('POST /plan', plan(), { Origin: address })).status).toBe(200)
      const events = await api(eventsRoute, undefined, { Origin: address }, AbortSignal.timeout(3000))
      expect(events.status).toBe(200)
      const reader = events.body!.getReader()
      try { expect(new TextDecoder().decode((await reader.read()).value)).toContain('event: ready') }
      finally { await reader.cancel() }
    })
  })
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
