import { randomUUID } from 'node:crypto'
import { IncomingMessage, ServerResponse, type IncomingHttpHeaders } from 'node:http'
import { Socket } from 'node:net'
import { createEvent } from 'h3'
import { expect, it, vi } from 'vitest'
import { createAgentKey, identifyAgent, listAgentKeys, revalidateAgent, updateAgentKey } from '../server/accounts/agent-keys'
import { digest, privateToken, type Identity } from '../server/accounts/auth'
import type { Account } from '../server/accounts/model'
import { hashPassword } from '../server/auth/password'
import { HttpError } from '../server/http/errors'
import { withAccounts } from './users-fixture'
import { client, createGuest, testSession, withHttp } from './users-http'

const peer = { address: '192.0.2.1', secure: true }
const input = { name: 'Чтение', access: 'read' }
const auth = (token: string) => ({ authorization: 'Bearer ' + token })

function identity(user: Account, token: string): Identity {
  return { user, tokenHash: digest(token), expiresAt: null }
}

function request(headers: IncomingHttpHeaders = {}, url = '/mcp') {
  const req = new IncomingMessage(new Socket())
  req.method = 'POST'
  req.headers = headers
  req.url = url
  return createEvent(req, new ServerResponse(req))
}

async function failure(promise: Promise<unknown>) {
  try { await promise }
  catch (error) {
    if (!(error instanceof HttpError)) throw error
    return { status: error.status, code: error.code }
  }
  return null
}

it('показывает секрет один раз, проверяет владельца, освежает отметку и сразу применяет доступ и отзыв', async () => {
  await withAccounts(async registry => {
    const { pool } = registry
    const owner = await registry.setAdminPassword('тестовый-хеш')
    const guest = await createGuest(registry, 'Другой владелец')
    const session = identity(owner, await testSession(registry, owner))
    const other = identity(guest, await testSession(registry, guest))
    const { token, key } = await createAgentKey(pool, session, { name: '  Работа с заметками  ', access: 'write' })
    expect(/^nai_[\w-]{43}$/.test(token)).toBe(true)
    expect(key.name).toBe('Работа с заметками')
    expect(key.suffix === token.slice(-4)).toBe(true)
    expect(key.lastUsedAt).toBeNull()
    const saved = (await pool.query('select * from agent_keys')).rows
    expect(saved).toHaveLength(1)
    expect(saved[0].token_hash === digest(token)).toBe(true)
    expect(JSON.stringify(saved).includes(token)).toBe(false)
    const list = await listAgentKeys(pool, owner.id)
    expect(JSON.stringify(list).includes(token)).toBe(false)
    expect(list).toEqual([key])
    expect(await listAgentKeys(pool, guest.id)).toEqual([])

    const identify = () => identifyAgent(pool, request(auth(token)), peer)
    const initial = await identify()
    expect(initial.user.id).toBe(owner.id)
    expect(initial.key).toEqual({ id: key.id, name: key.name, access: 'write' })
    expect(await failure(revalidateAgent(pool, guest.id, key.id))).toEqual({ status: 401, code: 'UNAUTHORIZED' })
    const [used] = await listAgentKeys(pool, owner.id)
    expect(used!.lastUsedAt).toEqual(expect.any(String))
    await Promise.all([identify(), identify()])
    expect((await listAgentKeys(pool, owner.id))[0]!.lastUsedAt).toBe(used!.lastUsedAt)
    const old = '2000-01-01T00:00:00.000Z'
    await pool.query('update agent_keys set last_used_at=$2 where id=$1', [key.id, old])
    await identify()
    expect((await listAgentKeys(pool, owner.id))[0]!.lastUsedAt).not.toBe(old)

    expect(await failure(updateAgentKey(pool, other, { id: key.id, revoke: true }))).toEqual({ status: 404, code: 'NOT_FOUND' })
    await updateAgentKey(pool, session, { id: key.id, access: 'read' })
    expect((await identify()).key.access).toBe('read')
    expect((await revalidateAgent(pool, owner.id, key.id)).access).toBe('read')
    await updateAgentKey(pool, session, { id: key.id, revoke: true })
    expect(await failure(identify())).toEqual({ status: 401, code: 'UNAUTHORIZED' })
    expect(await failure(revalidateAgent(pool, owner.id, key.id))).toEqual({ status: 401, code: 'UNAUTHORIZED' })
    expect(await failure(updateAgentKey(pool, session, { id: key.id, access: 'write' }))).toEqual({ status: 404, code: 'NOT_FOUND' })
    expect(await listAgentKeys(pool, owner.id)).toEqual([])
  })
})

it('ограничивает число ключей при параллельной выдаче и проверяет сессию до изменения', async () => {
  await withAccounts(async registry => {
    const { pool } = registry
    const user = await registry.setAdminPassword('тестовый-хеш')
    const session = identity(user, await testSession(registry, user))
    expect(await failure(createAgentKey(pool, session, { ...input, accountId: user.id }))).toEqual({ status: 400, code: 'VALIDATION' })
    const outcomes = await Promise.all(Array.from({ length: 11 }, () => failure(createAgentKey(pool, session, input))))
    expect(outcomes.filter(result => result === null)).toHaveLength(10)
    expect(outcomes.filter(result => result !== null)).toEqual([{ status: 409, code: 'AGENT_KEY_LIMIT' }])
    const keys = await listAgentKeys(pool, user.id)
    expect(keys).toHaveLength(10)

    const id = keys[0]!.id
    await updateAgentKey(pool, session, { id, revoke: true })
    const { key } = await createAgentKey(pool, session, input)
    await pool.query('delete from sessions where token_hash=$1', [session.tokenHash])
    expect(await failure(updateAgentKey(pool, session, { id: key.id, access: 'write' }))).toEqual({ status: 401, code: 'SESSION_EXPIRED' })
    expect(await failure(createAgentKey(pool, session, input))).toEqual({ status: 401, code: 'SESSION_EXPIRED' })
  })
})

it('разводит MCP и сеансы приложения, даже при наличии cookie или локального входа', async () => {
  vi.stubEnv('NOTEAI_LOCAL_ACCESS', '1')
  vi.stubEnv('NOTEAI_TRUSTED_PROXY', undefined)
  vi.stubEnv('NITRO_HOST', '127.0.0.1')
  vi.stubEnv('NITRO_UNIX_SOCKET', undefined)
  try {
    await withAccounts(async registry => {
      const { pool } = registry
      const owner = await registry.setAdminPassword('тестовый-хеш')
      const sessionToken = await testSession(registry, owner)
      const sessionCookie = 'noteai_session=' + sessionToken
      const { token } = await createAgentKey(pool, identity(owner, sessionToken), input)
      const unauthorized = { status: 401, code: 'UNAUTHORIZED' }
      expect(await failure(identifyAgent(pool, request(auth(sessionToken)), peer))).toEqual(unauthorized)
      expect(await failure(identifyAgent(pool, request({ cookie: sessionCookie }, '/mcp?token=' + token), peer))).toEqual(unauthorized)
      expect((await identifyAgent(pool, request({ cookie: sessionCookie, ...auth(token) }), peer)).user.id).toBe(owner.id)

      await withHttp(registry, async address => {
        const path = 'GET /auth/session'
        expect((await client(address)(path)).status).toBe(200)
        expect((await client(address, sessionCookie)(path)).status).toBe(200)
        expect((await client(address, sessionToken)(path)).status).toBe(200)
        expect((await client(address, token)(path)).status).toBe(401)
        expect((await client(address, token)(path, undefined, { cookie: sessionCookie })).status).toBe(401)
      })
    })
  }
  finally { vi.unstubAllEnvs() }
})

it('ограничивает неверные ключи по сети отдельной от входа корзиной', async () => {
  await withAccounts(async registry => {
    const { pool } = registry
    const password = randomUUID()
    const user = await registry.setAdminPassword(await hashPassword(password))
    const { token } = await createAgentKey(pool, identity(user, await testSession(registry, user)), input)
    const network = { address: '2001:db8:0:1::1', secure: true }
    const neighbor = { ...network, address: '2001:db8:0:1::2' }
    const invalid = () => request(auth('nai_' + privateToken()))
    const outcomes = await Promise.all(Array.from({ length: 20 }, () => failure(identifyAgent(pool, invalid(), network))))
    expect(outcomes).toEqual(Array.from({ length: 20 }, () => ({ status: 401, code: 'UNAUTHORIZED' })))
    const limited = invalid()
    expect(await failure(identifyAgent(pool, limited, neighbor))).toEqual({ status: 429, code: 'RATE_LIMITED' })
    expect(Number(limited.node.res.getHeader('retry-after'))).toBeGreaterThan(0)
    expect(await failure(identifyAgent(pool, invalid(), peer))).toEqual({ status: 401, code: 'UNAUTHORIZED' })
    expect((await identifyAgent(pool, request(auth(token)), neighbor)).user.id).toBe(user.id)

    await withHttp(registry, async address => {
      const response = await client(address)('POST /auth/login', { name: user.name, password }, { 'X-Forwarded-For': neighbor.address })
      expect(response.status).toBe(200)
    }, { trustedProxy: '127.0.0.1' })
    await pool.query("update login_attempts set window_start='2000-01-01' where bucket like 'agent-ip:%'")
    expect(await failure(identifyAgent(pool, invalid(), neighbor))).toEqual({ status: 401, code: 'UNAUTHORIZED' })
  })
})

it('учитывает отключение аккаунта, отзыв при сбросе пароля и удаление ключей вместе с аккаунтом', async () => {
  await withAccounts(async registry => {
    const { pool } = registry
    const owner = await registry.setAdminPassword('тестовый-хеш')
    const adminToken = await testSession(registry, owner)
    const admin = identity(owner, adminToken)
    const adminKey = await createAgentKey(pool, admin, input)
    const password = randomUUID()
    const guest = await createGuest(registry, 'Гость', await hashPassword(password))
    const guestToken = await testSession(registry, guest)
    const guestSession = identity(guest, guestToken)
    const { token, key } = await createAgentKey(pool, guestSession, input)
    const identify = () => identifyAgent(pool, request(auth(token)), peer)
    const denied = { status: 401, code: 'UNAUTHORIZED' }
    await withHttp(registry, async address => {
      const api = client(address, adminToken)
      expect((await api('PATCH /users', { id: guest.id, enabled: false })).status).toBe(200)
      expect(await failure(identify())).toEqual(denied)
      expect(await failure(revalidateAgent(pool, guest.id, key.id))).toEqual(denied)
      expect((await api('PATCH /users', { id: guest.id, enabled: true })).status).toBe(200)
      expect((await identify()).key.id).toBe(key.id)
      const next = await testSession(registry, guest)
      const change = await client(address, next)('PATCH /account', { currentPassword: password, newPassword: randomUUID() })
      expect(change.status).toBe(200)
      expect((await identify()).key.id).toBe(key.id)
      expect((await api('POST /users/invite', { id: guest.id })).status).toBe(200)
      expect(await failure(identify())).toEqual(denied)
      expect(await listAgentKeys(pool, guest.id)).toEqual([])
      expect((await pool.query('select 1 from agent_keys where id=$1 and revoked_at is not null', [key.id])).rowCount).toBe(1)
    })
    await registry.delete(guest)
    expect((await pool.query('select 1 from agent_keys where account_id=$1', [guest.id])).rowCount).toBe(0)
    const identifyAdmin = () => identifyAgent(pool, request(auth(adminKey.token)), peer)
    expect((await identifyAdmin()).key.id).toBe(adminKey.key.id)
    await registry.setAdminPassword('новый-тестовый-хеш')
    expect(await failure(identifyAdmin())).toEqual(denied)
    expect(await failure(createAgentKey(pool, admin, input))).toEqual({ status: 401, code: 'SESSION_EXPIRED' })
  })
})
