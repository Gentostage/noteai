import { spawn } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { expect, it } from 'vitest'
import { hashPassword } from '../server/auth/password'
import { withAccounts } from './users-fixture'
import { client, cookie, withHttp } from './users-http'

const password = randomBytes(24).toString('base64url')
const login = 'POST /auth/login'
const session = 'GET /auth/session'

function sectionPlan(name: string) {
  return { clientId: randomUUID(), commands: [{ op: 'createSection', name }] }
}

it('требует вход и выдаёт cookie на HTTPS с токеном, от которого в реестре хранится хеш', async () => {
  await withAccounts(async registry => {
    const credentials = { name: registry.config.adminName, password }
    await withHttp(registry, async address => {
      const api = client(address)
      expect((await api(session)).status).toBe(401)
      expect((await api(login, credentials)).status).toBe(401)
      const admin = await registry.setAdminPassword(await hashPassword(password))

      const response = await api(login, credentials, {
        'X-Forwarded-Proto': 'https',
        'Origin': address.replace('http:', 'https:'),
      })
      expect(response.status).toBe(200)
      expect(response.headers.get('set-cookie')).toMatch(/Path=\/;.*HttpOnly; Secure; SameSite=Strict$/)
      expect(response.headers.get('Cache-Control')).toBe('no-store')
      const { expiresAt } = await response.json() as { expiresAt: string }
      const identity = cookie(response)
      const tokenHash = createHash('sha256').update(identity.slice('noteai_session='.length)).digest('hex')
      const { rows } = await registry.pool.query('select * from sessions')
      expect(rows).toEqual([{ token_hash: tokenHash, account_id: admin.id, expires_at: new Date(expiresAt) }])
      expect((await client(address, identity)(session)).status).toBe(200)
    }, { trustedProxy: '127.0.0.1' })
  })
})

it('проверяет X-NoteAI и Origin при входе и при изменениях с cookie', async () => {
  await withAccounts(async registry => {
    const admin = await registry.setAdminPassword(await hashPassword(password))
    const credentials = { name: admin.name, password, mode: 'cookie' }
    await withHttp(registry, async address => {
      const api = client(address)
      const withoutHeader = await fetch(address + '/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...credentials, mode: 'bearer' }),
      })
      expect(withoutHeader.status).toBe(403)
      expect((await api(login, credentials, { Origin: 'null' })).status).toBe(403)
      const foreign = { Origin: 'https://other.invalid' }
      const denied = await api(login, credentials, { ...foreign, 'X-Forwarded-Host': 'other.invalid' })
      expect(denied.status).toBe(403)
      expect(denied.headers.has('access-control-allow-origin')).toBe(false)

      const response = await api(login, credentials, { Origin: address })
      expect(response.status).toBe(200)
      expect(response.headers.get('set-cookie')).not.toContain('Secure')
      expect(await response.json()).not.toHaveProperty('token')
      const identity = cookie(response)
      const withoutCsrf = await fetch(address + '/api/plan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie: identity, Origin: address },
        body: JSON.stringify(sectionPlan('Проверка заголовка')),
      })
      expect(withoutCsrf.status).toBe(403)
      const browser = client(address, identity)
      expect((await browser('POST /plan', sectionPlan('Чужой источник'), foreign)).status).toBe(403)
      expect((await browser('POST /plan', sectionPlan('Свой источник'), { Origin: address })).status).toBe(200)
      expect((await browser('POST /plan', sectionPlan('Без источника'))).status).toBe(200)
    })
  })
})

it('проверяет срок bearer-сессии и отзывает cookie-сессию при выходе', async () => {
  await withAccounts(async registry => {
    const admin = await registry.setAdminPassword(await hashPassword(password))
    const credentials = { name: admin.name, password }
    await withHttp(registry, async address => {
      const api = client(address)
      const bearer = await api(login, { ...credentials, mode: 'bearer' })
      expect(bearer.status).toBe(200)
      expect(bearer.headers.has('set-cookie')).toBe(false)
      const { token } = await bearer.json() as { token: string }
      const write = await fetch(address + '/api/plan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify(sectionPlan('Новая запись')),
      })
      expect(write.status).toBe(200)
      const tokenHash = createHash('sha256').update(token).digest('hex')
      const expired = await registry.pool.query('update sessions set expires_at=$1 where token_hash=$2', [new Date(0), tokenHash])
      expect(expired.rowCount).toBe(1)
      expect((await client(address, token)(session)).status).toBe(401)

      const browser = client(address, cookie(await api(login, credentials)))
      const exit = await browser('POST /auth/logout')
      expect(exit.status).toBe(200)
      expect(exit.headers.get('set-cookie')).toContain('noteai_session=; Max-Age=0; Path=/; HttpOnly; SameSite=Strict')
      expect((await browser(session)).status).toBe(401)
    })
  })
})

it('ограничивает параллельные неверные попытки и возобновляет вход после окна', async () => {
  await withAccounts(async registry => {
    const admin = await registry.setAdminPassword(await hashPassword(password))
    const wrongPassword = randomBytes(24).toString('base64url')
    await withHttp(registry, async address => {
      const api = client(address)
      const responses = await Promise.all(Array.from({ length: 7 }, (_, index) =>
        api(login, { name: admin.name, password: wrongPassword }, { 'X-Forwarded-For': `192.0.2.${index + 1}` }),
      ))
      expect(responses.map(response => response.status).sort()).toEqual([401, 401, 401, 401, 401, 429, 429])
      const credentials = { name: admin.name, password }
      const blocked = await api(login, credentials)
      expect(blocked.status).toBe(429)
      expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0)
      const window = await registry.pool.query("update login_attempts set window_start=$1 where bucket like 'pair:%'", [new Date(0)])
      expect(window.rowCount).toBe(1)
      expect((await api(login, credentials)).status).toBe(200)
    })
  })
})

it('меняет пароль администратора через stdin и отзывает обе ранее выданные сессии', async () => {
  await withAccounts(async registry => {
    const before = await registry.setAdminPassword(await hashPassword(password))
    await withHttp(registry, async address => {
      const signIn = (password: string, mode = 'cookie') => client(address)(login, { name: before.name, password, mode })
      const browser = client(address, cookie(await signIn(password)))
      const { token } = await (await signIn(password, 'bearer')).json() as { token: string }
      const bearer = client(address, token)
      expect((await browser(session)).status).toBe(200)
      expect((await bearer(session)).status).toBe(200)
      const newPassword = randomBytes(24).toString('base64url')
      const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/password.ts'], {
        env: {
          PATH: process.env.PATH, DOTENV_CONFIG_PATH: '/dev/null',
          NOTEAI_ACCOUNTS_URL: '', NOTEAI_ADMIN_NAME: registry.config.adminName, NOTEAI_MIGRATIONS_DIR: 'drizzle',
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
      expect((await browser(session)).status).toBe(401)
      expect((await bearer(session)).status).toBe(401)
      expect((await signIn(password)).status).toBe(401)
      expect((await signIn(newPassword)).status).toBe(200)
    })
  })
}, 40_000)
