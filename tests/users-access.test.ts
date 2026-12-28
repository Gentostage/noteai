import { randomBytes, randomUUID } from 'node:crypto'
import { request } from 'node:http'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import type { AccountInfo } from '../shared/accounts'
import { digest, privateToken } from '../server/accounts/auth'
import { decryptKey } from '../server/accounts/keys'
import { accountFiles, type Account } from '../server/accounts/model'
import { hashPassword } from '../server/auth/password'
import { assertLocalAccessHost } from '../server/auth/local-access'
import { withAccounts } from './users-fixture'
import { client, cookie, createGuest, testSession, withHttp } from './users-http'

const secret = () => randomBytes(32).toString('base64url')
const name = 'Первый читатель'
const password = secret()
const otherPassword = secret()
const access = { name, password, mode: 'bearer' }
const login = 'POST /auth/login'
const stream = 'GET /events'
const session = 'GET /auth/session'

afterEach(() => vi.unstubAllEnvs())

test('пустая установка закрыта, в локальном режиме сессия приглашённого важнее администратора', async () => {
  vi.stubEnv('NITRO_HOST', '127.0.0.1')
  vi.stubEnv('NOTEAI_LOCAL_ACCESS', '1')
  vi.stubEnv('NOTEAI_TRUSTED_PROXY', '')
  await withAccounts(async registry => {
    await withHttp(registry, async address => {
      const local = client(address)
      expect((await local(session)).status).toBe(401)
      expect((await local(login, { name: 'admin', password })).status).toBe(401)
      const admin = await registry.setAdminPassword(await hashPassword(password))
      expect(await (await local(session)).json()).toMatchObject({ localAccess: true, account: { id: admin.id, admin: true } })
      const invite = await (await local('POST /users', { name })).json()
      expect(await (await local('POST /auth/invite/preview', invite)).json()).toMatchObject({ error: { code: 'INVALID_INVITE' } })
      expect(await (await local('POST /auth/invite/preview', { token: invite.token })).json()).toEqual({ name })
      const identity = cookie(await local('POST /auth/invite', { token: invite.token, password }))
      const visitor = client(address, identity)
      const result = await (await visitor(session)).json()
      expect(result.account).toMatchObject({ name, admin: false })
      expect(result.localAccess).toBeUndefined()
      expect((await visitor('GET /users')).status).toBe(403)
      expect((await visitor('POST /auth/logout')).status).toBe(200)
      expect((await visitor(session)).status).toBe(401)
      expect((await local('GET /catalog', undefined, { 'X-NoteAI-Account': result.account.id })).status).toBe(409)
      expect((await local(session, undefined, { 'X-Forwarded-For': '127.0.0.1' })).status).toBe(401)
      expect((await local('GET /catalog', undefined, { Origin: 'https://other.invalid' })).status).toBe(403)
      expect((await local('POST /account/cleanup', {}, { 'X-NoteAI': '' })).status).toBe(403)
    })
  })
  vi.stubEnv('NOTEAI_TRUSTED_PROXY', 'localhost')
  expect(assertLocalAccessHost).toThrow('NOTEAI_LOCAL_ACCESS')
}, 45_000)

test('однократная ссылка, срок, замена, гонки регистрации и немедленный отзыв доступа и потока', async () => {
  await withAccounts(async registry => {
    const owner = await registry.setAdminPassword(await hashPassword(password))
    const adminToken = await testSession(registry, owner)
    await withHttp(registry, async address => {
      const admin = client(address, adminToken)
      const publicApi = client(address)
      const create = (user: string) => admin('POST /users', { name: user, sharedKey: true, monthlyLimit: '2.5' })
      const pair = await Promise.all([create(name), create(name.toUpperCase())])
      expect(pair.map(r => r.status).sort()).toEqual([200, 409])
      const { token } = await pair.find(r => r.ok)!.json()
      const { rows: [user] } = await registry.pool.query<Account>('select * from accounts where not admin')
      const id = user!.id
      expect(user!.invite_hash).toBe(digest(token))
      expect(user!.invite_expires_at!.getTime() - Date.now()).toBeGreaterThan(6.99 * 86400_000)
      const accept = (code: string) => publicApi('POST /auth/invite', { token: code, password, mode: 'bearer' })
      const reset = async () => (await (await admin('POST /users/invite', { id })).json()).token as string
      await registry.pool.query("update accounts set invite_expires_at=now()-interval '1 second' where id=$1", [id])
      expect((await accept(token)).status).toBe(410)
      const old = await reset()
      const fresh = await reset()
      expect((await accept(old)).status).toBe(410)
      const attempts = await Promise.all([accept(fresh), accept(fresh)])
      expect(attempts.map(r => r.status).sort()).toEqual([200, 410])
      expect((await accept(fresh)).status).toBe(410)
      const guest = client(address, (await attempts.find(r => r.ok)!.json()).token)
      const info: AccountInfo = await (await guest('GET /account')).json()
      expect(info).toMatchObject({ admin: false, pending: false, quotaMb: 500, monthlyLimit: '2.5' })
      for (const route of ['GET /users', 'POST /users', 'POST /users/invite', 'PATCH /users']) {
        expect((await guest(route, route.startsWith('GET') ? undefined : { id: owner.id })).status).toBe(403)
      }
      expect((await admin('PATCH /users', { id: owner.id, enabled: false })).status).toBe(403)
      expect((await admin('POST /users/invite', { id: owner.id })).status).toBe(403)
      expect((await admin('DELETE /account', { password })).status).toBe(403)
      const opened = await guest(stream)
      const reader = opened.body!.getReader()
      expect((await reader.read()).done).toBe(false)
      expect((await admin('PATCH /users', { id, enabled: false })).status).toBe(200)
      expect((await reader.read()).done).toBe(true)
      expect((await guest('POST /messages', { text: 'Текст', clientId: privateToken() })).status).toBe(401)
      expect((await publicApi(login, access)).status).toBe(401)
      expect((await admin('PATCH /users', { id, enabled: true })).status).toBe(200)
      expect((await guest(session)).status).toBe(401)
      const signed = client(address, (await (await publicApi(login, access)).json()).token)
      const current = (await signed(stream)).body!.getReader()
      await current.read()
      const replacement = await reset()
      expect((await current.read()).done).toBe(true)
      expect((await signed(session)).status).toBe(401)
      expect((await publicApi(login, access)).status).toBe(401)
      const after = await publicApi('POST /auth/invite', { token: replacement, password: otherPassword })
      expect(after.status).toBe(200)
      expect((await publicApi(login, { ...access, password: otherPassword })).status).toBe(200)
    })
  })
}, 50_000)

test('свой ключ, смена пароля, отзыв прочих сессий, квота, часовой пояс и удаление только своего аккаунта', async () => {
  await withAccounts(async registry => {
    const owner = await registry.setAdminPassword(await hashPassword(password))
    const visitor = await createGuest(registry, name, owner.password_hash!)
    const secretKey = secret()
    const ownKey = secret()
    const serverKey = secret()
    const ownerFile = join(registry.config.filesDir, 'свой')
    await writeFile(ownerFile, 'останется')
    await withHttp(registry, async address => {
      const admin = client(address, await testSession(registry, owner))
      const first = client(address, await testSession(registry, visitor))
      const second = client(address, await testSession(registry, visitor))
      const patch = (data: unknown) => first('PATCH /account', data)
      const id = visitor.id
      expect((await patch({ timeZone: 'Wrong/Name' })).status).toBe(400)
      expect(await (await patch({ timeZone: 'Asia/Tokyo' })).json()).toMatchObject({ timeZone: 'Asia/Tokyo' })
      expect(await (await first(session)).json()).toMatchObject({ timeZone: 'Asia/Tokyo' })
      expect((await patch({ currentPassword: otherPassword, newPassword: secret() })).status).toBe(403)
      expect((await patch({ currentPassword: password, newPassword: otherPassword })).status).toBe(200)
      expect((await first(session)).status).toBe(200)
      expect((await second(session)).status).toBe(401)
      expect((await admin('PATCH /users', { id, quotaMb: null })).status).toBe(400)
      expect((await admin('PATCH /users', { id, sharedKey: true })).status).toBe(400)
      expect((await admin('PATCH /users', { id, sharedKey: true, monthlyLimit: '1.23', quotaMb: 48 })).status).toBe(200)
      const personal = await (await patch({ apiKey: ownKey })).json()
      expect(personal).toMatchObject({ id, key: 'own', keySuffix: ownKey.slice(-4), quotaMb: 48, monthlyLimit: '1.23' })
      const { rows: [row] } = await registry.pool.query('select key_cipher from accounts where id=$1', [id])
      expect(decryptKey(row.key_cipher, id, secretKey)).toBe(ownKey)
      const overview = await (await admin('GET /users')).json()
      expect(overview.items).toHaveLength(2)
      expect(overview.items[1]).not.toHaveProperty('keySuffix')
      const invalid = await (await patch({ apiKey: ownKey + '\n' + serverKey })).json()
      expect(invalid.error.code).toBe('INVALID_MODEL_KEY')
      const payload = JSON.stringify([personal, overview, invalid, await (await first('GET /journal')).json()])
      for (const data of [password, otherPassword, ownKey, serverKey, secretKey, row.key_cipher, owner.db_password, visitor.db_password, owner.password_hash]) {
        expect(payload).not.toContain(data)
      }
      expect(await (await patch({ apiKey: null })).json()).toMatchObject({ key: 'shared' })
      const fileHeaders = {
        'X-NoteAI-File-Name': 'temp.txt', 'X-NoteAI-Client-Id': privateToken(), 'Content-Type': 'application/octet-stream',
        'X-NoteAI-Window': randomUUID(), 'X-NoteAI-Generation': 'initial',
      }
      const browser = client(address, cookie(await client(address)(login, { name, password: otherPassword })))
      expect((await browser('POST /files', Buffer.from('черновик'), fileHeaders)).status).toBe(409)
      const upload = await browser('POST /files', Buffer.from('данные'), { ...fileHeaders, 'X-NoteAI-Account': id })
      expect(upload.status).toBe(200)
      const folder = accountFiles(registry.config, visitor)
      const file = (await upload.json()).id
      expect(await readFile(join(folder, file), 'utf8')).toBe('данные')
      expect((await first('DELETE /account', { password })).status).toBe(403)
      expect((await first('DELETE /account', { password: otherPassword, id: owner.id })).status).toBe(400)
      expect((await first('DELETE /account', { password: otherPassword })).status).toBe(200)
      expect((await first(session)).status).toBe(401)
      expect((await admin(session)).status).toBe(200)
      expect(await readFile(ownerFile, 'utf8')).toBe('останется')
      await expect(readFile(join(folder, file))).rejects.toMatchObject({ code: 'ENOENT' })
      for (const sql of ['select 1 from accounts where database_name=$1', 'select 1 from pg_database where datname=$1', 'select 1 from pg_roles where rolname=$1']) {
        expect((await registry.pool.query(sql, [visitor.database_name])).rowCount).toBe(0)
      }
    }, { secret: secretKey, apiKey: serverKey })
  })
}, 45_000)

test('адрес берётся от своего прокси, имя и адрес ограничиваются независимо, неизвестное имя не отличить', async () => {
  await withAccounts(async registry => {
    await registry.setAdminPassword(await hashPassword(password))
    await withHttp(registry, async address => {
      const ask = (user: string, last: number) => client(address)(login, { name: user, password: otherPassword }, {
        'X-Forwarded-For': '198.51.100.1, 192.0.2.' + last,
      })
      const missing = await ask(name, 6)
      const wrong = await ask('admin', 6)
      expect(missing.status).toBe(401)
      expect(await missing.json()).toEqual(await wrong.json())
      for (let i = 0; i < 5; i++) expect((await ask(name, 8)).status).toBe(401)
      expect((await ask(name.toUpperCase(), 8)).status).toBe(429)
      // Чужие ошибки не закрывают вход с другого адреса, пока не исчерпан общий предел имени.
      expect((await ask(name, 7)).status).toBe(401)
      await registry.pool.query("update login_attempts set attempts = 100 where bucket=$1", ['name:' + digest(name.toLowerCase())])
      expect((await ask(name, 9)).status).toBe(429)
      await registry.pool.query("update login_attempts set attempts = 20 where bucket=$1", ['ip:' + digest('192.0.2.6')])
      expect((await ask('другое', 6)).status).toBe(429)
      const success = await client(address)(login, { name: 'ADMIN', password }, {
        'X-Forwarded-For': '192.0.2.3', 'X-Forwarded-Proto': 'https', Origin: address.replace('http:', 'https:'),
      })
      expect(success.headers.get('set-cookie')).toContain('Secure')
    }, { trustedProxy: '127.0.0.1' })
    await withHttp(registry, async address => {
      const attempt = () => client(address)(login, { name: 'admin', password }, { 'X-Forwarded-For': '192.0.2.6', 'X-Forwarded-Proto': 'https' })
      expect((await attempt()).headers.get('set-cookie')).not.toContain('Secure')
      await registry.pool.query("update login_attempts set attempts = 20 where bucket=$1", ['ip:' + digest('127.0.0.1')])
      expect((await attempt()).status).toBe(429)
    }, { trustedProxy: '192.0.2.20' })
  })
}, 40_000)

test('долгое сохранение с отозванной сессией прекращается до изменения базы', async () => {
  await withAccounts(async registry => {
    const admin = await registry.setAdminPassword(privateToken())
    const user = await createGuest(registry, name)
    const token = await testSession(registry, user)
    await withHttp(registry, async address => {
      const first = client(address, await testSession(registry, admin))
      const file = request(address + '/api/files', {
        method: 'POST', headers: {
          'Authorization': 'Bearer ' + token, 'X-NoteAI-File-Name': 'file.txt', 'X-NoteAI-Client-Id': privateToken(),
        },
      })
      file.on('error', () => {})
      const closed = new Promise<void>(resolve => file.once('close', resolve))
      file.write('часть')
      await client(address, token)(session)
      await first('PATCH /users', { id: user.id, enabled: false })
      file.end()
      await closed
      expect((await first('PATCH /users', { id: user.id, enabled: true })).status).toBe(200)
      const next = client(address, await testSession(registry, user))
      expect(await (await next('POST /files/resolve', { names: ['file.txt'] })).json()).toEqual([])
    })
  })
}, 40_000)
