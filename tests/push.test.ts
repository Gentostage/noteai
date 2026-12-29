import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterEach, expect, it, vi } from 'vitest'
import type { EntryCommand, EntryResult } from '../shared/planner'
import type { ReminderPage } from '../shared/reminders'
import { digest } from '../server/accounts/auth'
import { databaseLocations, ensureRegistryDatabase, openPool } from '../server/accounts/databases'
import { openRegistry } from '../server/accounts/registry'
import { hashPassword } from '../server/auth/password'
import type { ModelInput, ModelProvider } from '../server/assistant/provider'
import { changeEntries, readReminders, respondToReminders } from '../server/engine'
import { vapidKeys } from '../server/push/subscriptions'
import { fakePush, phone } from './push-fixture'
import { withAccountDatabases, withAccounts } from './users-fixture'
import { client, createGuest, testSession, withHttp, type Client } from './users-http'

const wait = { timeout: 8000, interval: 35 }
const welcome = 'Уведомления включены'
const when = (ms: number) => new Date(ms).toISOString()
const titles = (device: ReturnType<typeof phone>) => device.received.map(item => item.title)
const send = async (api: Client, path: string, input?: unknown) => {
  const response = await api(path, input)
  expect(response.status).toBe(200)
  return response.json()
}
const entries = (api: Client, commands: EntryCommand[]): Promise<EntryResult> =>
  send(api, 'POST /planner/entries', { clientId: randomUUID(), commands })
const page = (api: Client): Promise<ReminderPage> => send(api, 'GET /planner/reminders')
afterEach(() => vi.useRealTimers())

it('переход с прежнего реестра сохраняет данные, ключ создаётся один раз и хранится зашифрованным', async () => {
  await withAccountDatabases(async config => {
    const locations = databaseLocations(config)
    const admin = openPool(locations.primaryUrl)
    const connection = await admin.connect()
    try { await ensureRegistryDatabase(connection, locations) }
    finally {
      connection.release()
      await admin.end()
    }
    const before = openPool(locations.registryUrl)
    const bucket = randomUUID()
    try {
      await before.query(await readFile(new URL('./fixtures/registry-before-push.sql', import.meta.url), 'utf8'))
      await before.query('insert into login_attempts(bucket,attempts) values($1, 4)', [bucket])
    }
    finally { await before.end() }
    const secret = randomUUID()
    let publicKey: string | undefined
    for (let i = 0; i < 2; i++) {
      const registry = await openRegistry(config)
      const { pool } = registry
      try {
        expect((await pool.query('select attempts from login_attempts where bucket=$1', [bucket])).rows).toEqual([{ attempts: 4 }])
        expect(await vapidKeys(pool, 'short')).toBeNull()
        const [keys, other] = await Promise.all([vapidKeys(pool, secret), vapidKeys(pool, secret)])
        expect(keys!.publicKey).toBe(other!.publicKey)
        publicKey ??= keys!.publicKey
        expect(keys!.publicKey).toBe(publicKey)
        const rows = (await pool.query('select * from push_vapid')).rows
        expect(rows).toHaveLength(1)
        expect(JSON.stringify(rows)).not.toContain(keys!.privateKey)
        await expect(vapidKeys(pool, randomUUID())).rejects.toThrow()
        for (const table of ['push_subscriptions', 'push_deliveries']) {
          expect((await pool.query('select * from ' + table)).rowCount).toBe(0)
        }
      }
      finally { await registry.close() }
    }
  })
})

it('срок срабатывает на двух устройствах только своего владельца. Перенос, выполнение, отключение и удаление снимают старый срок', async () => {
  await withAccounts(async registry => {
    const owner = await registry.setAdminPassword(randomUUID())
    const guest = await createGuest(registry, 'Тестовый автор')
    const one = phone(), two = phone(), three = phone()
    const service = fakePush(one, two, three)
    await withHttp(registry, async address => {
      const a = client(address, await testSession(registry, owner))
      const b = client(address, await testSession(registry, owner))
      const c = client(address, await testSession(registry, guest))
      expect((await client(address)('GET /push')).status).toBe(401)
      expect((await c('POST /push', { ...three.input, endpoint: 'https://other.invalid/device' })).status).toBe(400)
      const first = await send(a, 'POST /push', one.input)
      expect(first).toEqual({
        subscriptionId: expect.any(String), publicKey: expect.any(String),
        subscriptionHash: digest([one.input.endpoint, one.input.keys.p256dh, one.input.keys.auth].join('\n')),
      })
      expect(await send(a, 'POST /push', one.input)).toEqual(first)
      expect((await b('POST /push', one.input)).status).toBe(409)
      await send(b, 'POST /push', two.input)
      const third = await send(c, 'POST /push', three.input)
      await send(c, 'DELETE /push', { subscriptionId: first.subscriptionId })
      expect(await send(a, 'GET /push')).toEqual(first)
      expect(await send(c, 'GET /push')).toEqual(third)
      await expect.poll(() => service.calls.length, wait).toBe(3)
      for (const target of [one, two, three]) expect(titles(target)).toEqual([welcome])
      const start = Date.now() + 2200
      const { refs } = await entries(a, ['signal', 'moved', 'done', 'silent', 'removed'].map(ref => ({
        op: 'create', title: 'Проба ' + ref, ref, startAt: when(start), done: false, reminder: 'start',
      })))
      const later = when(start + 60_000)
      await entries(a, [
        { op: 'update', id: refs.moved!, startAt: later }, { op: 'mark', id: refs.done!, done: true },
        { op: 'update', id: refs.silent!, reminder: 'off' }, { op: 'delete', id: refs.removed! },
      ])
      const other = await entries(c, [{ op: 'create', title: 'Другой сигнал', ref: 'guest', startAt: when(start), reminder: 'start' }])
      expect((await page(a)).items).toHaveLength(0)
      expect(service.calls).toHaveLength(3)
      await expect.poll(() => service.calls.length, wait).toBe(6)
      const open = await page(a)
      expect(open.nextAt).toBe(later)
      expect(open.items).toHaveLength(1)
      for (const target of [one, two]) {
        expect(titles(target)).toEqual([welcome, 'Проба signal'])
        expect(target.received[1]).toMatchObject({
          accountId: owner.id, entryId: refs.signal, clientId: open.items[0]!.clientId, body: expect.stringMatching(/\d\d:\d\d/),
        })
      }
      expect(one.received[1]).toEqual(two.received[1])
      expect(titles(three)).toEqual([welcome, 'Другой сигнал'])
      expect(three.received[1]).toMatchObject({ accountId: guest.id, entryId: other.refs.guest })
      vi.setSystemTime(start + 61_000)
      await entries(a, [{ op: 'update', id: refs.moved!, title: 'Перенесено' }])
      await expect.poll(() => service.calls.length, wait).toBe(8)
      for (const target of [one, two]) expect(titles(target)).toEqual([welcome, 'Проба signal', 'Перенесено'])
    }, service)
  })
})

it('после остановки догоняет только последний час. Закрытое молчит, отсрочка приходит в новый срок. Остановка ждёт подтверждения', async () => {
  await withAccounts(async registry => {
    const owner = await registry.setAdminPassword(randomUUID())
    const token = await testSession(registry, owner)
    const target = phone()
    const service = fakePush(target)
    await withHttp(registry, async origin => {
      await send(client(origin, token), 'POST /push', target.input)
      await expect.poll(() => titles(target), wait).toEqual([welcome])
    }, service)
    const now = Date.now()
    const minute = 60_000
    // Данные периода, в котором сервер не выполнял доставку.
    await registry.pool.query("update push_subscriptions set created_at=now()-interval '3 hours'")
    const pool = openPool(registry.connection(owner))
    const context = (back: number) => ({ pool, timeZone: owner.time_zone, now: new Date(now - back * minute) })
    try {
      await changeEntries([61, 58, 18, 12, 4].map(back => ({
        op: 'create', title: 'Этап ' + back, startAt: when(now - back * minute), reminder: 'start',
      })), { ...context(90), source: 'Тест перезапуска', clientId: randomUUID() })
      const { items } = await readReminders(context(3))
      for (const [back, action] of [[18, 'dismiss'], [12, '10m'], [4, '10m']] as const) {
        const item = items.find(row => row.title === 'Этап ' + back)!
        expect(await respondToReminders({ action, clientIds: [item.clientId] }, context(back - 1))).toEqual({ changed: true })
      }
    }
    finally { await pool.end() }
    const gate = Promise.withResolvers<undefined>()
    await withHttp(registry, async (_origin, api) => {
      try {
        await expect.poll(() => titles(target), wait).toEqual([welcome, 'Этап 58'])
        api.beginShutdown()
      }
      finally { gate.resolve(undefined) }
    }, { ...service, pushFetch: async (url, init) => {
      const reply = await service.pushFetch(url, init)
      await gate.promise
      return reply
    } })
    await withHttp(registry, async origin => {
      const a = client(origin, token)
      await expect.poll(() => titles(target), wait).toEqual([welcome, 'Этап 58', 'Этап 12'])
      // Просроченное по-прежнему видно в карточке внутри приложения.
      const current = await page(a)
      expect(current.items.map(i => i.title)).toEqual(['Этап 61', 'Этап 58', 'Этап 12'])
      expect(current.nextAt).toBe(when(now + 7 * minute))
      vi.setSystemTime(now + 8 * minute)
      await entries(a, [{ op: 'create', title: 'Без срока' }])
      await expect.poll(() => titles(target), wait).toEqual([welcome, 'Этап 58', 'Этап 12', 'Этап 4'])
    }, service)
  })
})

it('признак в данных хода соответствует живым устройствам, а инструкции модели неизменны', async () => {
  await withAccounts(async registry => {
    const user = await registry.setAdminPassword(randomUUID())
    const device = phone()
    const inputs: ModelInput[] = []
    const provider = (): ModelProvider => ({ start(input) {
      inputs.push(input)
      return { step: async () => ({ reply: { kind: 'answer', text: 'Тестовый ответ.' }, calls: [] }) }
    } })
    await withHttp(registry, async origin => {
      const caller = client(origin, await testSession(registry, user))
      const other = client(origin, await testSession(registry, user))
      const ask = async (n: number) => {
        expect((await caller('POST /messages', { clientId: randomUUID(), text: 'Что запланировано?' })).status).toBe(202)
        await expect.poll(() => inputs.length, wait).toBe(n)
      }
      await ask(1)
      const { subscriptionId } = await send(other, 'POST /push', device.input)
      await ask(2)
      await send(other, 'DELETE /push', { subscriptionId })
      await ask(3)
      expect(inputs.map(i => JSON.parse(i.data).hasPush)).toEqual([false, true, false])
      expect(new Set(inputs.map(i => i.instructions)).size).toBe(1)
      expect(JSON.stringify(inputs)).not.toContain(device.input.endpoint)
    }, { ...fakePush(device), provider })
  })
})

it('выход, отзыв сеанса, смена пароля, выключение и удаление отключают только затронутые устройства', async () => {
  await withAccounts(async registry => {
    const owner = await registry.setAdminPassword(randomUUID())
    const password = randomUUID()
    const user = await createGuest(registry, 'Гость стенда', await hashPassword(password))
    const primary = phone(), other = phone(), desktop = phone()
    const service = fakePush(primary, other, desktop)
    const count = async () => (await registry.pool.query('select 1 from push_subscriptions')).rowCount
    await withHttp(registry, async address => {
      const admin = client(address, await testSession(registry, owner))
      const here = client(address, await testSession(registry, user))
      const newSession = async () => client(address, await testSession(registry, user))
      const there = await newSession()
      const stable = await send(admin, 'POST /push', desktop.input)
      await send(here, 'POST /push', primary.input)
      await send(there, 'POST /push', other.input)
      await expect.poll(() => service.calls.length, wait).toBe(3)
      await send(there, 'POST /auth/logout')
      expect(await count()).toBe(2)
      const second = await newSession()
      await send(second, 'POST /push', other.input)
      expect(await count()).toBe(3)
      const next = randomUUID()
      await send(here, 'PATCH /account', { currentPassword: password, newPassword: next })
      expect((await send(here, 'GET /push')).subscriptionId).toBeNull()
      expect((await second('GET /push')).status).toBe(401)
      expect(await count()).toBe(1)
      await send(here, 'POST /push', primary.input)
      await send(admin, 'PATCH /users', { id: user.id, enabled: false })
      expect(await count()).toBe(1)
      await send(admin, 'PATCH /users', { id: user.id, enabled: true })
      const restored = await newSession()
      expect((await send(restored, 'GET /push')).subscriptionId).toBeNull()
      await send(restored, 'POST /push', primary.input)
      await send(restored, 'DELETE /account', { password: next })
      expect(await count()).toBe(1)
      expect(await send(admin, 'GET /push')).toEqual(stable)
      await registry.pool.query('delete from sessions where account_id=$1', [owner.id])
      expect(await count()).toBe(0)
      expect((await registry.pool.query('select * from push_deliveries')).rowCount).toBe(0)
    }, service)
  })
})

it('429 соблюдает Retry-After, 5xx увеличивает паузу, перенос и закрытие отменяют повтор, 410 и 404 удаляют подписку', async () => {
  await withAccounts(async registry => {
    const owner = await registry.setAdminPassword(randomUUID())
    const target = phone()
    const service = fakePush(target)
    let status = 201
    const receipt = async (tag: string) => (await registry.pool.query(
      'select attempts, retry_at from push_deliveries where topic=$1', [tag])).rows[0]
    await withHttp(registry, async origin => {
      const a = client(origin, await testSession(registry, owner))
      await send(a, 'POST /push', target.input)
      await expect.poll(() => titles(target), wait).toEqual([welcome])
      const now = Date.now()
      const advance = async (seconds: number) => {
        vi.setSystemTime(now + seconds * 1000)
        // Изменение в ежедневнике будит планировщик после перевода часов теста.
        await entries(a, [{ op: 'create', title: 'Без даты' }])
      }
      const { refs } = await entries(a, ['first', 'second', 'third'].map(ref => ({
        op: 'create', title: ref, ref, startAt: when(now + 60_000), reminder: 'start',
      })))
      status = 429
      await advance(61)
      await expect.poll(() => target.received.length, wait).toBe(4)
      const retryTag = target.received.find(r => r.entryId === refs.first)!.tag
      await expect.poll(() => receipt(retryTag), wait).toEqual({ attempts: 1, retry_at: new Date(now + 91_000) })
      const closed = (await page(a)).items.find(i => i.id === refs.second)!
      await send(a, 'POST /planner/reminders', { action: 'dismiss', clientIds: [closed.clientId] })
      await entries(a, [{ op: 'update', id: refs.third!, startAt: when(now + 600_000) }])
      status = 503
      await advance(92)
      await expect.poll(() => receipt(retryTag), wait).toEqual({ attempts: 2, retry_at: new Date(now + 152_000) })
      status = 201
      await advance(153)
      await expect.poll(() => receipt(retryTag), wait).toEqual({ attempts: 3, retry_at: null })
      expect(target.received.filter(i => i.entryId === refs.second)).toHaveLength(1)
      expect(target.received.filter(i => i.entryId === refs.third)).toHaveLength(1)
      expect(target.received.filter(i => i.tag === retryTag)).toHaveLength(3)
      status = 410
      await advance(601)
      const current = async () => (await send(a, 'GET /push')).subscriptionId
      await expect.poll(current, wait).toBeNull()
      expect(target.received.at(-1)).toMatchObject({ title: 'third' })
      status = 404
      await send(a, 'POST /push', target.input)
      await expect.poll(current, wait).toBeNull()
      expect(titles(target).at(-1)).toBe(welcome)
    }, { ...service, pushFetch: async (url, init) => {
      await service.pushFetch(url, init)
      return new Response(null, { status, headers: status === 429 ? { 'Retry-After': '30' } : undefined })
    } })
  })
})

it('без секрета реестр работает, подключить устройство нельзя', async () => {
  await withAccounts(async registry => {
    const owner = await registry.setAdminPassword(randomUUID())
    const target = phone()
    const service = fakePush(target)
    await withHttp(registry, async origin => {
      const a = client(origin, await testSession(registry, owner))
      expect(await send(a, 'GET /push')).toEqual({ publicKey: null, subscriptionId: null, subscriptionHash: null })
      expect((await a('POST /push', target.input)).status).toBe(503)
      expect(service.calls).toEqual([])
    }, { pushFetch: service.pushFetch })
  })
})

it('чтение в фоне не запирает каталог, восстановление меняет ближайший срок и сохраняет устройство', async () => {
  await withAccounts(async registry => {
    const owner = await registry.setAdminPassword(randomUUID())
    const target = phone()
    const service = fakePush(target)
    const start = Date.now() + 60_000
    const db = openPool(registry.connection(owner), 2)
    try {
      const locked = await db.connect()
      try {
        await locked.query('begin')
        await locked.query('select 1 from app.catalog_state for update nowait')
        expect((await readReminders({ pool: db, timeZone: owner.time_zone, since: new Date() })).items).toEqual([])
      }
      finally {
        await locked.query('rollback')
        locked.release()
      }
    }
    finally { await db.end() }
    await withHttp(registry, async address => {
      const a = client(address, await testSession(registry, owner))
      const status = await send(a, 'POST /push', target.input)
      await expect.poll(() => titles(target), wait).toEqual([welcome])
      const { refs } = await entries(a, [{ op: 'create', title: 'В архиве', ref: 'a', startAt: when(start), reminder: 'start' }])
      const zip = await send(a, 'POST /export', {})
      const bytes = Buffer.from(await (await a('GET /export/' + zip.id)).arrayBuffer())
      const preview = await a('POST /restore/preview', bytes, { 'Content-Type': 'application/zip' })
      expect(preview.status).toBe(200)
      await entries(a, [{ op: 'delete', id: refs.a! }, { op: 'create', title: 'После экспорта', startAt: when(start), reminder: 'start' }])
      await send(a, 'POST /restore/apply', { id: (await preview.json()).id })
      expect(await send(a, 'GET /push')).toEqual(status)
      const now = start + 1000
      vi.setSystemTime(now)
      await entries(a, [{ op: 'create', title: 'Пробуждение' }])
      await expect.poll(() => titles(target), wait).toEqual([welcome, 'В архиве'])
    }, service)
  })
})
