import { randomUUID } from 'node:crypto'
import { mkdir, truncate, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Pool } from 'pg'
import { expect, test } from 'vitest'
import type { AccountInfo } from '../shared/accounts'
import { privateToken } from '../server/accounts/auth'
import { accountFiles } from '../server/accounts/model'
import { monthlySpend } from '../server/accounts/spend'
import type { ModelProvider } from '../server/assistant/provider'
import { withAccounts } from './users-fixture'
import { client, createGuest, testSession, withHttp, type Client } from './users-http'

const answer = { reply: { kind: 'answer' as const, text: 'Принято.' }, calls: [] }

async function send(api: Client, text: string) {
  const res = await api('POST /messages', { text, clientId: randomUUID() })
  expect(res.status).toBe(202)
  return (await res.json()).chatId as string
}

test('пять пользователей параллельно читают и пишут, очереди независимы с общим FIFO на три хода', async () => {
  await withAccounts(async registry => {
    const people = [await registry.setAdminPassword(privateToken())]
    for (let i = 1; i < 5; i++) people.push(await createGuest(registry, 'Редактор ' + i))
    const running = new Set<string>()
    const started: string[] = []
    const gates = new Map(people.map(user => [user.id, Promise.withResolvers<undefined>()]))
    const release = (id: string) => gates.get(id)!.resolve(undefined)
    let simultaneous = 0
    const provider = (id: string): ModelProvider => ({
      start: () => ({ async step() {
        started.push(id)
        running.add(id)
        simultaneous = Math.max(simultaneous, running.size)
        await gates.get(id)!.promise
        running.delete(id)
        return answer
      } }),
    })
    await withHttp(registry, async address => {
      const clients = await Promise.all(people.map(async user => client(address, await testSession(registry, user))))
      const ids: string[] = []
      try {
        const responses = await Promise.all(clients.map(api => api('GET /auth/session')))
        expect(responses.map(r => r.status)).toEqual([200, 200, 200, 200, 200])
        for (const [i, api] of clients.entries()) {
          ids.push(await send(api, 'Фраза ' + i))
          if (i < 3) await expect.poll(() => started.length).toBe(i + 1)
        }
        await send(clients[0]!, 'Продолжение')
        const views = await Promise.all(clients.flatMap(api =>
          ['GET /catalog', 'GET /home', 'GET /notes', 'GET /planner/tree', 'GET /journal'].map(path => api(path))))
        expect(views.every(response => response.ok)).toBe(true)
        const { rows } = await registry.pool.query(`select datname, count(*)::int as count from pg_stat_activity
          where datname=any($1::text[]) group by datname`, [people.map(p => p.database_name)])
        expect(rows).toHaveLength(5)
        expect(rows.every(r => r.count <= 5)).toBe(true)
        expect(simultaneous).toBe(3)
        // Освобождаем места по одному. Порядок не зависит от скорости базы.
        for (const [i, user] of people.slice(0, 3).entries()) {
          release(user.id)
          await expect.poll(() => started.length, { timeout: 5000 }).toBe(4 + i)
        }
      }
      finally { for (const user of people) release(user.id) }
      await expect.poll(() => started.length, { timeout: 5000 }).toBe(6)
      expect(started.slice(0, 3)).toEqual(people.slice(0, 3).map(p => p.id))
      // Оба ожидавших пользователя получают ход раньше второго сообщения первого.
      expect(started.slice(3, 5).sort()).toEqual(people.slice(3).map(p => p.id).sort())
      expect(started.at(-1)).toBe(people[0]!.id)
      expect(simultaneous).toBe(3)
      for (const [i, api] of clients.entries()) {
        const history = await (await api('GET /messages?chatId=' + ids[i])).json()
        expect(history.items[0].text).toBe('Фраза ' + i)
        expect(history.items).toHaveLength(i === 0 ? 4 : 2)
      }
    }, { provider })
  })
}, 60_000)

test('остановка закрывает SSE, но даёт завершить активный ход, отложенный стартует при перезапуске ровно раз', async () => {
  await withAccounts(async registry => {
    const owner = await registry.setAdminPassword(privateToken())
    const token = await testSession(registry, owner)
    const release = Promise.withResolvers<undefined>()
    const started: string[] = []
    const provider = (): ModelProvider => ({
      start: ({ history }) => ({ async step({ signal }) {
        started.push(history.at(-1)!.content)
        await release.promise
        signal.throwIfAborted()
        return answer
      } }),
    })
    await withHttp(registry, async (address, api) => {
      try {
        const user = client(address, token)
        const events = (await user('GET /events')).body!.getReader()
        await events.read()
        await send(user, 'Первый')
        await expect.poll(() => started).toEqual(['Первый'])
        await send(user, 'Второй')
        api.beginShutdown()
        expect((await user('GET /health')).status).toBe(503)
        while (!(await events.read()).done) { /* пропускаем уже переданные события */ }
      }
      finally { release.resolve(undefined) }
    }, { provider })
    expect(started).toEqual(['Первый'])
    const pool = new Pool({ connectionString: registry.connection(owner), max: 1 })
    try {
      const state = () => pool.query("select status, started_at is not null as began from app.messages where role='user' order by position")
        .then(result => result.rows)
      expect(await state()).toEqual([{ status: 'done', began: true }, { status: 'processing', began: false }])
      await withHttp(registry, async () => {
        await expect.poll(state, { timeout: 5000 }).toEqual([{ status: 'done', began: true }, { status: 'done', began: true }])
        expect(started).toEqual(['Первый', 'Второй'])
      }, { provider })
    }
    finally { await pool.end() }
  })
}, 30_000)

test('при потере места доступны чтение, удаление и экспорт, счётчик общего ключа переживает архив и удаление чата', async () => {
  await withAccounts(async registry => {
    await registry.setAdminPassword(privateToken())
    const user = await createGuest(registry, 'Мастерская')
    await registry.pool.query('update accounts set quota_mb=10, shared_key=true, monthly_limit=1 where id=$1', [user.id])
    const dir = accountFiles(registry.config, user)
    await mkdir(dir, { recursive: true })
    const extra = join(dir, randomUUID())
    await writeFile(extra, '')
    await withHttp(registry, async address => {
      const api = client(address, await testSession(registry, user))
      const readUsage = async (): Promise<AccountInfo> => (await api('GET /account')).json()
      const upload = () => api('POST /files', Buffer.from('текст'), { 'X-NoteAI-Client-Id': randomUUID(), 'X-NoteAI-File-Name': 'test.txt' })
      const add = () => api('POST /planner/entries', { clientId: randomUUID(), commands: [{ op: 'create', title: 'Проба' }] })
      const mib = 1024 * 1024
      await truncate(extra, 8 * mib)
      const warning = await readUsage()
      expect(warning.usedBytes / (warning.quotaMb! * mib)).toBeGreaterThanOrEqual(0.8)
      expect(warning.usedBytes).toBeLessThan(10 * mib)
      const chatId = await send(api, 'Начать')
      await expect.poll(async () => (await (await api('GET /messages?chatId=' + chatId)).json()).items.at(-1).status).toBe('done')
      await registry.pool.query('insert into spend(account_id,shared,cost) values ($1,true,1.05)', [user.id])
      await truncate(extra, 10 * mib)
      expect((await upload()).status).toBe(507)
      const saved = await add()
      expect(saved.status).toBe(200)
      const id = (await saved.json()).entries[0].id
      await truncate(extra, 60 * mib)
      expect((await add()).status).toBe(507)
      expect((await api('POST /messages', { text: 'Вопрос', clientId: randomUUID() })).status).toBe(507)
      expect((await api('GET /planner/entries?id=' + id)).status).toBe(200)
      const commands = [{ op: 'delete', id, expectedVersion: 1 }]
      expect((await api('POST /planner/entries', { commands, clientId: randomUUID() })).status).toBe(200)
      expect((await api('PATCH /chats', { chatId, archived: true })).status).toBe(200)
      expect((await monthlySpend(registry.pool, user.id)).spent).toBe('1.05')
      const prepared = await api('POST /export', {})
      expect(prepared.status).toBe(200)
      const zip = await api('GET /export/' + (await prepared.json()).id)
      expect(zip.status).toBe(200)
      const bytes = Buffer.from(await zip.arrayBuffer())
      const cleared = await api('POST /account/cleanup', {})
      expect(cleared.status).toBe(200)
      expect((await cleared.json()).usedBytes).toBeLessThan(8 * mib)
      expect((await upload()).status).toBe(200)
      const selection = await api('POST /restore/preview', bytes, { 'Content-Type': 'application/zip' })
      expect(selection.status).toBe(200)
      expect((await api('POST /restore/apply', { id: (await selection.json()).id })).status).toBe(200)
      expect((await readUsage()).spent).toBe('1.05')
    }, { provider: () => ({ start: () => ({ step: async () => answer }) }) })
  })
}, 45_000)
