import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createApp, toNodeListener } from 'h3'
import { expect, vi } from 'vitest'
import { digest, privateToken } from '../server/accounts/auth'
import { userInstances, type ServerOptions, type UserInstances } from '../server/accounts/instances'
import type { Account } from '../server/accounts/model'
import type { Registry } from '../server/accounts/registry'
import { hashPassword } from '../server/auth/password'
import { usersApi } from '../server/http/accounts'
import { withAccounts } from './users-fixture'

export function client(origin: string, token?: string) {
  return (route: string, input?: unknown, headers: Record<string, string> = {}, signal?: AbortSignal) => {
    const [method, path] = route.split(' ')
    const body = input instanceof Uint8Array ? Buffer.from(input) : JSON.stringify(input)
    return fetch(origin + '/api' + path, {
      method, signal, body,
      headers: {
        ...token && (token.startsWith('noteai_session=') ? { cookie: token } : { Authorization: 'Bearer ' + token }),
        'Content-Type': 'application/json', 'X-NoteAI': '1', ...headers,
      },
    })
  }
}

export type Client = ReturnType<typeof client>

export function cookie(response: Response) {
  const value = response.headers.get('set-cookie')?.split(';')[0]
  if (!value) throw new Error('Вход не выдал cookie.')
  return value
}

export async function testSession(registry: Registry, user: Account) {
  const token = privateToken()
  await registry.pool.query(`insert into sessions(token_hash,account_id,expires_at) values ($1,$2,now()+interval '1 day')`,
    [digest(token), user.id])
  return token
}

export async function createGuest(registry: Registry, name: string, passwordHash = 'тестовый-хеш') {
  const user = await registry.create({ name, sharedKey: false, monthlyLimit: null, quotaMb: 500, inviteHash: digest(privateToken()) })
  const { rows } = await registry.pool.query<Account>(
    'update accounts set password_hash=$2,invite_hash=null,invite_expires_at=null where id=$1 returning *', [user.id, passwordHash])
  return rows[0]!
}

export async function withHttp<T>(
  registry: Registry,
  action: (origin: string, api: ReturnType<typeof usersApi>, instances: UserInstances) => Promise<T>,
  options: Partial<ServerOptions> = {},
) {
  const settings = { currency: 'RUB', ...options }
  const instances = userInstances(registry, settings)
  const api = usersApi(registry, settings, instances)
  const app = createApp()
  app.use(api.guard)
  app.use(api.handler)
  const server = createServer(toNodeListener(app))
  try {
    await api.start()
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (typeof address !== 'object' || !address) throw new Error('Сервер не запустился.')
    return await action(`http://127.0.0.1:${address.port}`, api, instances)
  }
  finally {
    api.beginShutdown()
    server.closeAllConnections()
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()))
    await api.close()
  }
}

export type AdminHttp = Pick<NonNullable<ReturnType<UserInstances['get']>>, 'pool' | 'chat' | 'api'> & {
  origin: string
  accountId: string
  filesDir: string
  cookie: string
  login: (mode?: 'bearer' | 'cookie') => Promise<Response>
}

// Тесты сверяют результат с базой и очередью именно того экземпляра, который открылся после входа.
export function withAdminHttp<T>(action: (admin: AdminHttp) => Promise<T>,
  { timeZone, ...options }: Partial<ServerOptions> & { timeZone?: string } = {}) {
  return withAccounts(async registry => {
    const password = randomUUID()
    const admin = await registry.setAdminPassword(await hashPassword(password))
    const { filesDir } = registry.config
    vi.stubEnv('NOTEAI_LOCAL_ACCESS', '0')
    vi.stubEnv('NOTEAI_FILES_DIR', filesDir)
    try {
      return await withHttp(registry, async (origin, _api, instances) => {
        const login = (mode: 'bearer' | 'cookie' = 'cookie') =>
          client(origin)('POST /auth/login', { name: admin.name, password, mode }, { Origin: origin })
        const response = await login()
        expect(response.status).toBe(200)
        const session = cookie(response)
        const current = await client(origin, session)('GET /auth/session')
        expect(current.status).toBe(200)
        expect(await current.json()).toMatchObject({ account: { id: admin.id, admin: true } })
        const { pool, chat, api } = instances.get(admin.id)!
        return action({ origin, accountId: admin.id, cookie: session, login, filesDir, pool, chat, api })
      }, { provider: () => ({ start() { throw new Error('Вызов модели не нужен') } }), ...options })
    }
    finally { vi.unstubAllEnvs() }
  }, timeZone)
}
