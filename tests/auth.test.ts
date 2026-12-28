import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { eq } from 'drizzle-orm'
import { createApp, createRouter, eventHandler, readBody, setResponseStatus, toNodeListener } from 'h3'
import type { H3Event } from 'h3'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { authenticate, login, logout, setPassword } from '../server/auth'
import { db } from '../server/db'
import { credentials, sessions } from '../server/db/schema'
import { HttpError } from '../server/http/errors'
import { hashPassword } from '../server/auth/password'
import { useTestDatabase } from './database'
import { withAccounts } from './users-fixture'
import { client, cookie as sessionCookie, withHttp } from './users-http'

const pool = useTestDatabase()
const app = createApp()
const router = createRouter()
const server = createServer(toNodeListener(app))
const currentPassword = randomBytes(24).toString('base64url')
const csrf = { 'X-NoteAI': '1' }
let origin: string

function route(handler: (event: H3Event) => Promise<unknown>) {
  return eventHandler(async (event) => {
    try {
      return await handler(event)
    }
    catch (error) {
      if (!(error instanceof HttpError)) throw error
      setResponseStatus(event, error.status)
      return { code: error.code }
    }
  })
}

router.post('/login', route(async event => login(pool, event, await readBody(event))))
router.post('/logout', route(async (event) => {
  const { tokenHash } = await authenticate(pool, event)
  await logout(pool, event, tokenHash)
  return { ok: true }
}))
const protectedRoute = route(async (event) => {
  const { expiresAt } = await authenticate(pool, event)
  return { expiresAt }
})
router.get('/protected', protectedRoute)
router.post('/protected', protectedRoute)
app.use(router)

beforeAll(async () => {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Тестовый HTTP-сервер не запустился')
  origin = `http://127.0.0.1:${address.port}`
})

afterAll(async () => {
  if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()))
})

function signIn(password = currentPassword, mode?: 'cookie' | 'bearer', headers: Record<string, string> = csrf) {
  return fetch(`${origin}/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ password, mode }),
  })
}

function browserSession(response: Response): string {
  const cookie = response.headers.get('set-cookie')?.split(';', 1)[0]
  if (!cookie) throw new Error('Результат входа не содержит cookie')
  return cookie
}

it('требует вход и выдаёт cookie на HTTPS с токеном, от которого в базе хранится хеш', async () => {
  expect((await fetch(`${origin}/protected`)).status).toBe(401)
  expect((await signIn()).status).toBe(401)
  await setPassword(pool, currentPassword)

  const response = await signIn(currentPassword, undefined, {
    ...csrf,
    'X-Forwarded-Proto': 'https',
    'Origin': origin.replace('http:', 'https:'),
  })
  expect(response.status).toBe(200)
  expect(response.headers.get('set-cookie')).toMatch(/Path=\/;.*HttpOnly; Secure; SameSite=Strict$/)
  expect(response.headers.get('Cache-Control')).toBe('no-store')
  const { expiresAt } = await response.json() as { expiresAt: string }
  const cookie = browserSession(response)
  const tokenHash = createHash('sha256').update(cookie.slice('noteai_session='.length)).digest('hex')
  const [stored] = await db(pool).select().from(sessions).where(eq(sessions.tokenHash, tokenHash))
  expect(stored).toEqual({ tokenHash, expiresAt: new Date(expiresAt), revokedAt: null })
  expect((await fetch(`${origin}/protected`, { headers: { cookie } })).status).toBe(200)
})

it('проверяет X-NoteAI и Origin при входе и при изменениях с cookie', async () => {
  await setPassword(pool, currentPassword)
  expect((await signIn(currentPassword, 'bearer', {})).status).toBe(403)
  expect((await signIn(currentPassword, 'cookie', { ...csrf, Origin: 'null' })).status).toBe(403)
  const foreign = { ...csrf, Origin: 'https://other.invalid' }
  const denied = await signIn(currentPassword, 'cookie', { ...foreign, 'X-Forwarded-Host': 'other.invalid' })
  expect(denied.status).toBe(403)
  expect(denied.headers.has('access-control-allow-origin')).toBe(false)

  const response = await signIn(currentPassword, 'cookie', { ...csrf, Origin: origin })
  expect(response.headers.get('set-cookie')).not.toContain('Secure')
  expect(await response.json()).not.toHaveProperty('token')
  const cookie = browserSession(response)
  for (const [headers, expected] of [
    [{ cookie, Origin: origin }, 403],
    [{ cookie, ...foreign }, 403],
    [{ cookie, ...csrf, Origin: origin }, 200],
    [{ cookie, ...csrf }, 200],
  ] as const) {
    const mutation = await fetch(`${origin}/protected`, { method: 'POST', headers })
    expect(mutation.status).toBe(expected)
  }
})

it('проверяет срок bearer-сессии и отзывает cookie-сессию при выходе', async () => {
  await setPassword(pool, currentPassword)
  const bearer = await signIn(currentPassword, 'bearer')
  expect(bearer.headers.has('set-cookie')).toBe(false)
  const { token } = await bearer.json() as { token: string }
  const authorization = `Bearer ${token}`
  const protectedUrl = `${origin}/protected`
  expect((await fetch(protectedUrl, { method: 'POST', headers: { authorization } })).status).toBe(200)
  await db(pool).update(sessions).set({ expiresAt: new Date(0) })
    .where(eq(sessions.tokenHash, createHash('sha256').update(token).digest('hex')))
  expect((await fetch(protectedUrl, { headers: { authorization } })).status).toBe(401)

  const cookie = browserSession(await signIn())
  const exit = await fetch(`${origin}/logout`, { method: 'POST', headers: { cookie, ...csrf } })
  expect(exit.status).toBe(200)
  expect(exit.headers.get('set-cookie')).toContain('noteai_session=; Max-Age=0; Path=/; HttpOnly; SameSite=Strict')
  expect((await fetch(protectedUrl, { headers: { cookie } })).status).toBe(401)
})

it('ограничивает параллельные неверные попытки для аккаунта и возобновляет вход после окна', async () => {
  await setPassword(pool, currentPassword)
  const wrongPassword = randomBytes(24).toString('base64url')
  const responses = await Promise.all(Array.from({ length: 7 }, (_, index) =>
    signIn(wrongPassword, undefined, { ...csrf, 'X-Forwarded-For': `192.0.2.${index + 1}` }),
  ))
  expect(responses.map(response => response.status).sort()).toEqual([401, 401, 401, 401, 401, 429, 429])
  const blocked = await signIn()
  expect(blocked.status).toBe(429)
  expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0)
  await db(pool).update(credentials).set({ windowStart: new Date(0) }).where(eq(credentials.id, 1))
  expect((await signIn()).status).toBe(200)
})

it('меняет пароль администратора через stdin и отзывает обе ранее выданные сессии', async () => {
  await withAccounts(async registry => {
    const before = await registry.setAdminPassword(await hashPassword(currentPassword))
    await withHttp(registry, async address => {
      const login = (password: string, mode = 'cookie') => client(address)('POST /auth/login', { name: before.name, password, mode })
      const cookie = sessionCookie(await login(currentPassword))
      const { token } = await (await login(currentPassword, 'bearer')).json() as { token: string }
      const newPassword = randomBytes(24).toString('base64url')
      const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/password.ts'], {
        env: {
          PATH: process.env.PATH, DOTENV_CONFIG_PATH: '/dev/null',
          NOTEAI_ACCOUNTS_URL: '', NOTEAI_ADMIN_NAME: 'admin', NOTEAI_MIGRATIONS_DIR: 'drizzle',
          DATABASE_URL: registry.config.databaseUrl, NOTEAI_FILES_DIR: registry.config.filesDir,
        },
      })
      let output = ''
      child.stdout.on('data', chunk => output += chunk.toString())
      child.stderr.on('data', chunk => output += chunk.toString())
      child.stdin.end(`${newPassword}\n`)
      const [code] = await once(child, 'close')
      expect(code).toBe(0)
      expect(output).toContain('Пароль установлен')
      expect(output).not.toContain(newPassword)
      const { rows: [after] } = await registry.pool.query('select password_hash from accounts where admin')
      expect(after.password_hash).toMatch(/^scrypt\$[a-f0-9]{64}\$[a-f0-9]{128}$/)
      expect(after.password_hash).not.toBe(before.password_hash)
      expect((await client(address, cookie)('GET /auth/session')).status).toBe(401)
      expect((await client(address, token)('GET /auth/session')).status).toBe(401)
      expect((await login(currentPassword)).status).toBe(401)
      expect((await login(newPassword)).status).toBe(200)
    })
  })
}, 40_000)
