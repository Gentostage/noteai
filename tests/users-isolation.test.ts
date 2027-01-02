import { randomUUID } from 'node:crypto'
import { globSync, readFileSync } from 'node:fs'
import { Pool } from 'pg'
import { expect, test } from 'vitest'
import { chatWav } from '../app/utils/chatWav'
import { digest, privateToken } from '../server/accounts/auth'
import type { ModelProvider } from '../server/assistant/provider'
import { db } from '../server/db'
import { chats, messageFiles, messages, photoPlans, ruleSuggestions } from '../server/db/schema'
import { changeEntries } from '../server/engine'
import { png } from './image-fixtures'
import { withAccounts } from './users-fixture'
import { client, createGuest, testSession, withHttp, type Client } from './users-http'

const publicRoutes = ['GET /health', 'POST /auth/login', 'POST /auth/invite', 'POST /auth/invite/preview']
const readers = [
  'GET /agents/calls', 'GET /agents/issues',
  'GET /auth/session', 'GET /account', 'GET /agents/keys', 'GET /push', 'GET /catalog', 'GET /sidebar', 'GET /charts', 'GET /home', 'GET /journal',
  'GET /overview', 'GET /boards', 'GET /planner/calendar', 'GET /planner/tags', 'GET /planner/entries', 'GET /planner/tree', 'GET /planner/reminders',
  'GET /planner/notes', 'GET /planner/links', 'GET /chats', 'GET /messages', 'GET /notes', 'GET /restore',
]
const admins = ['GET /users', 'POST /users', 'POST /users/invite', 'PATCH /users']
const endpoints = [
  ...readers, ...admins, 'GET /agents/call', 'GET /planner/versions', 'GET /planner/version', 'GET /events',
  'POST /auth/logout', 'DELETE /account', 'PATCH /account', 'POST /account/cleanup', 'POST /agents/keys', 'PATCH /agents/keys',
  'POST /push', 'DELETE /push', 'POST /files', 'GET /files/', 'POST /files/resolve', 'POST /export', 'GET /export/',
  'POST /restore/preview', 'POST /restore/cancel', 'POST /restore/apply', 'POST /restore/undo',
  'POST /messages', 'POST /proposals/confirm', 'POST /photo-plans', 'POST /transcriptions', 'PATCH /chats', 'PATCH /sidebar',
  'POST /formulas/records', 'POST /formulas/preview',
  'POST /widgets', 'POST /widgets/preview', 'POST /goals/detail', 'POST /query', 'POST /record-parts',
  'POST /fields/archive-check', 'POST /columns/preview', 'POST /records/selection', 'POST /records/batch', 'POST /search', 'POST /undo', 'POST /plan', 'POST /upcoming',
  'POST /planner/entries', 'POST /planner/tasks', 'POST /planner/reminders', 'POST /notes', 'POST /notes/suggestion', 'POST /charts', 'DELETE /charts',
]

test('у каждого маршрута есть проверка области, в том числе у скачиваний и потока', () => {
  expect(globSync('server/api/**/*.ts')).toEqual(['server/api/[...].ts'])
  const actual = new Set<string>()
  for (const file of globSync('server/http/**/*.ts')) {
    for (const [, method, path] of readFileSync(file, 'utf8').matchAll(/['"`]([A-Z]+) \/api(\/[^'"`\s]*)['"`]/g)) {
      if (path !== '/restore/') actual.add(`${method} ${path}`)
    }
  }
  expect([...actual].sort()).toEqual([...publicRoutes, ...endpoints].sort())
})

async function ok(api: Client, route: string, input?: unknown, headers?: Record<string, string>) {
  const response = await api(route, input, headers)
  const data = await response.json()
  expect(response.ok, route + ' ' + data.error?.code).toBe(true)
  return data
}

const scope = 'Скрытый указатель'
const clientId = randomUUID
const apiFile = (name: string) => ({ 'X-NoteAI-Client-Id': clientId(), 'X-NoteAI-File-Name': encodeURIComponent(name) })

async function examples(b: Client, pool: Pool) {
  const file = await ok(b, 'POST /files', png(), apiFile('проба.png'))
  const plan = await ok(b, 'POST /plan', { clientId: clientId(), commands: [
    { op: 'createSection', name: scope, ref: 's' },
    { op: 'createCollection', name: 'Пункты', sectionId: '$s', ref: 'c' },
    { op: 'addField', name: 'Метка', collectionId: '$c', type: 'text', ref: 'f' },
    { op: 'createRecord', collectionId: '$c', values: { $f: scope }, ref: 'r', fileIds: [file.id] },
    { op: 'createGoal', name: 'Ориентир', period: 'all', direction: 'atLeast', target: '2', ref: 'goal',
      query: { collectionId: '$c', aggregate: 'count' } },
  ] })
  const { s, c, f, r, goal } = plan.refs
  const query = { collectionId: c, select: [{ key: 'title', field: { fieldId: f } }] }
  const spec = { sectionId: s, query, title: 'Отображение', type: 'table' }
  const { refs: { chart } } = await ok(b, 'POST /charts', { clientId: clientId(), ...spec })
  const memory = await ok(b, 'POST /notes', { clientId: clientId(), note: { sectionId: null, title: scope, text: scope, enabled: true } })
  const { entries: [entry, due], refs: { board, card } } = await changeEntries([
    { op: 'create', title: scope, area: 'notes', ref: 'note', body: '## ' + scope + '\n![[' + file.name + ']]' },
    { op: 'create', title: scope, startAt: '2021-08-01T10:00Z', important: true, addTags: [scope] },
    { op: 'create', area: 'boards', folder: true, title: scope, ref: 'board' },
    { op: 'create', parentId: '$board', folder: true, title: 'Проба', ref: 'column' },
    { op: 'create', parentId: '$column', title: scope, ref: 'card', relate: ['$note'] },
  ], { pool, timeZone: 'Europe/Moscow', source: 'Тест', clientId: clientId(), now: new Date('2021-08-01T09:00Z') })
  const reminder = (await ok(b, 'GET /planner/reminders')).items[0]
  expect(reminder.id).toBe(due!.id)
  const database = db(pool)
  const [chat] = await database.insert(chats).values({ title: scope }).returning()
  const chatId = chat!.id
  const [user] = await database.insert(messages).values({ role: 'user', text: scope, status: 'done', chatId, clientId: clientId() }).returning()
  const [reply] = await database.insert(messages).values({
    role: 'assistant', text: scope, status: 'done', chatId, replyTo: user!.id, transitions: [{ sectionId: s, draft: scope }],
  }).returning()
  await database.insert(messageFiles).values({ messageId: user!.id, position: 0, fileId: file.id })
  const [photo] = await database.insert(photoPlans).values({
    messageId: user!.id, sourceId: user!.id, schemaVersion: 1,
    commands: [{ op: 'createRecord', collectionId: c, values: { [f]: scope } }], details: [], fingerprint: digest(scope),
  }).returning()
  await database.insert(ruleSuggestions).values({ messageId: reply!.id, title: scope, text: scope })
  return { s, c, f, r, goal, query, chart, spec, memory, file, entry: entry!, board, card, chatId, replyId: reply!.id,
    photoId: photo!.id, reminder, groupId: plan.groupId }
}

test('чужие ID не дают доступа к данным в HTTP, командах модели, файлах, пересылке и SSE', async () => {
  await withAccounts(async registry => {
    await registry.setAdminPassword(privateToken())
    const userA = await createGuest(registry, 'Левый')
    const userB = await createGuest(registry, 'Правый')
    const bPool = new Pool({ connectionString: registry.connection(userB), max: 1 })
    const modelReads: string[] = []
    let foreignId = ''
    const provider: ModelProvider = {
      start(input) {
        modelReads.push(input.data, JSON.stringify(input.history))
        let called = false
        return { async step({ results }) {
          if (!called) {
            called = true
            return { calls: [
              { name: 'readEntry', id: 'foreign', arguments: JSON.stringify({ id: foreignId }) },
              { name: 'changeEntries', id: 'edit', arguments: JSON.stringify({
                commands: [{ op: 'update', id: foreignId, expectedVersion: 1, body: 'Подмена' }],
              }) },
            ] }
          }
          modelReads.push(JSON.stringify(results))
          return { reply: { kind: 'answer', text: 'Не нашёл.' }, calls: [] }
        } }
      },
    }
    try {
      await withHttp(registry, async address => {
        const a = client(address, await testSession(registry, userA))
        const b = client(address, await testSession(registry, userB))
        const stream = (await a('GET /events')).body!.pipeThrough(new TextDecoderStream()).getReader()
        expect((await stream.read()).value).toContain('event: ready')
        const other = await examples(b, bPool)
        const { s, c, f, r, goal, query, chart, spec, memory, file, entry, chatId, replyId, photoId, reminder, groupId } = other
        foreignId = entry.id
        const localWindow = randomUUID()
        await ok(a, 'PATCH /sidebar', { id: 'tables', expectedVersion: 1, name: 'Мои пункты', clientId: clientId() },
          { 'X-NoteAI-Window': localWindow })
        const firstUpdate = (await stream.read()).value
        expect(firstUpdate).toContain(localWindow)
        expect(firstUpdate).not.toContain(s)
        await stream.cancel()
        expect(JSON.stringify(await ok(b, 'GET /sidebar'))).not.toContain('Мои пункты')

        const download = await ok(b, 'POST /export', {})
        for (const path of endpoints) {
          const real = path === 'GET /export/' ? path + download.id : path === 'GET /files/' ? path + file.id : path
          expect((await client(address)(real)).status, real).toBe(401)
          const tamper = await a(real, undefined, { 'X-NoteAI-Account': userB.id })
          expect(tamper.status, real).toBe(409)
          expect((await a(real + '?account=' + userB.id)).status, real).toBe(409)
        }
        for (const path of admins) expect((await a(path)).status, path).toBe(403)
        const remote = await ok(b, 'POST /agents/keys', { name: scope, access: 'write' })
        expect((await a('PATCH /agents/keys', { id: remote.key.id, revoke: true })).status).toBe(404)
        expect((await client(address, remote.token)('GET /account')).status).toBe(401)
        const local = await ok(a, 'POST /agents/keys', { name: 'Пробный', access: 'read' })
        const mcp = (key: string, name: string, args: unknown) => fetch(address + '/mcp', {
          method: 'POST', headers: {
            'Content-Type': 'application/json', 'MCP-Protocol-Version': '2025-11-25', 'Authorization': 'Bearer ' + key,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
        }).then(response => response.json())
        expect((await mcp(local.token, 'readEntry', { id: entry.id })).result.isError).toBe(true)
        expect((await mcp(local.token, 'runQuery', query)).result.isError).toBe(true)
        const names = (await mcp(remote.token, 'runQuery', query)).result.content[0].text
        expect(names).toContain(scope)
        expect(names).toContain(file.name)
        expect(names).not.toContain(file.id)
        expect((await mcp(remote.token, 'runQuery', { ...query, includeFiles: true })).result.isError).toBe(true)
        expect((await mcp(remote.token, 'applyPlan', { clientId: clientId(), commands: [
          { op: 'updateRecord', collectionId: c, recordId: r, expectedVersion: 1, values: {}, fileIds: [] },
        ] })).result.isError).toBe(true)
        const remoteCalls = await ok(b, 'GET /agents/calls')
        expect((await a('GET /agents/call?id=' + remoteCalls.items[0].id)).status).toBe(404)
        expect((await mcp(remote.token, 'reportGap', { wanted: scope, workaround: 'По одному' })).result.isError).toBeFalsy()
        const issues = await ok(b, 'GET /agents/issues')
        const gap = issues.items.find((item: { kind: string }) => item.kind === 'gap')
        expect(await ok(a, 'GET /agents/calls?issue=' + gap.id)).toMatchObject({ items: [] })
        const clean = (data: unknown) => {
          const json = JSON.stringify(data)
          for (const value of [scope, s, r, file.id, entry.id, other.board, other.card, replyId, photoId, download.id, memory.id]) {
            expect(json).not.toContain(value)
          }
        }
        clean(await mcp(local.token, 'readIssues', {}))
        for (const path of readers) {
          const suffix = path.endsWith('calendar') ? '?from=2021-08-01&to=2021-08-05' : ''
          clean(await ok(a, path + suffix))
        }
        clean(await ok(a, 'POST /planner/tasks', { query: scope.slice(0, 5) }))
        clean(await ok(a, 'POST /planner/tasks', { expanded: { [entry.id]: {} } }))
        expect((await a('POST /planner/tasks', { accountId: userB.id })).status).toBe(400)
        expect(await ok(b, 'GET /planner/tags')).toMatchObject([{ name: scope, taskCount: 1, cardCount: 0 }])
        const search = { query: scope }
        const empty = { items: [], more: false }
        expect(await ok(a, 'POST /search', search)).toEqual({ notes: empty, planner: empty, cards: empty, records: empty, help: empty })
        expect(await ok(b, 'POST /search', search)).toMatchObject({
          notes: { items: [{ id: entry.id, title: scope }], more: false },
          planner: { items: [{ title: scope }], more: false },
          cards: { items: [{ id: other.card, boardId: other.board, boardTitle: scope }], more: false },
          records: { items: [{ id: r, title: scope, collectionId: c }], more: false },
        })
        expect((await a('POST /search', { ...search, accountId: userB.id })).status).toBe(400)
        async function reject(path: string, body?: unknown, headers?: Record<string, string>) {
          const result = await a(path, body, headers)
          const payload = await result.json()
          expect([400, 403, 404, 409, 410], path + ' ' + payload.error?.code).toContain(result.status)
          expect(payload.error.code, path).not.toBe('VALIDATION')
          expect(JSON.stringify(payload)).not.toContain(scope)
        }
        await reject('GET /files/' + file.id)
        await reject('POST /plan', { clientId: clientId(), commands: [
          { op: 'createSection', name: 'Пробный', ref: 'section' },
          { op: 'createCollection', name: 'Листы', sectionId: '$section', ref: 'table' },
          { op: 'createRecord', collectionId: '$table', values: {}, fileIds: [file.id] },
        ] })
        expect(await ok(b, 'POST /query', { ...query, includeFiles: true })).toMatchObject({ files: { [r]: [file] } })
        await reject('GET /export/' + download.id)
        expect(await ok(a, 'POST /files/resolve', { names: [file.name] })).toEqual([])
        expect((await b('GET /files/' + file.id)).status).toBe(200)
        await reject('GET /notes?id=' + memory.id)
        await reject('GET /boards?id=' + other.board)
        expect(await ok(b, 'GET /boards?id=' + other.board)).toMatchObject({
          columns: [{ cards: [{ id: other.card, related: [{ id: entry.id, title: scope }] }] }],
        })
        await reject('GET /planner/entries?id=' + entry.id)
        await reject('GET /planner/versions?id=' + entry.id)
        await reject('GET /planner/version?id=' + entry.id + '&version=1')
        clean(await ok(a, 'GET /planner/links?sourceId=' + entry.id + '&version=1'))
        const links = 'GET /planner/links?id=' + entry.id
        const previewLink = links + '&preview=1&heading=' + encodeURIComponent(scope)
        for (const path of [links, links + '&preview=1', previewLink]) {
          const response = await a(path)
          expect(response.status, path).toBe(404)
          clean(await response.json())
        }
        expect(await ok(b, links)).toEqual({ title: scope, headings: [scope] })
        expect(await ok(b, previewLink)).toEqual({ title: scope, text: scope + '\n' + file.name })
        const resolve = 'GET /planner/links?resolve=1&query=' + encodeURIComponent(scope + '#' + scope)
        expect(await ok(a, resolve)).toEqual({ items: [], more: false })
        expect(await ok(b, resolve)).toMatchObject({
          items: [{ id: entry.id, title: scope }, { id: reminder.id, title: scope }], headingAt: scope.length, more: false,
        })
        await reject('POST /planner/entries', { clientId: clientId(), commands: [{ op: 'delete', id: entry.id, expectedVersion: 1 }] })
        await reject('POST /planner/entries', { clientId: clientId(), commands: [{ op: 'pin', id: entry.id, expectedVersion: 1, pinned: true }] })
        await reject('POST /planner/entries', { clientId: clientId(), commands: [{ op: 'update', id: entry.id, expectedVersion: 1, restoreVersion: 1 }] })
        await reject('POST /notes', { clientId: clientId(), note: { id: memory.id, expectedVersion: 1, remove: true } })
        await reject('POST /notes/suggestion', { messageId: replyId, decision: 'accept' })
        expect(await ok(a, 'POST /planner/reminders', { action: 'dismiss', clientIds: [reminder.clientId] })).toEqual({ changed: false })
        await reject('POST /plan', { clientId: clientId(), commands: [
          { op: 'updateRecord', collectionId: c, recordId: r, expectedVersion: 1, values: { [f]: 'Подмена' } },
        ] })
        await reject('POST /query', query)
        await reject('POST /query', { ...query, includeFiles: true })
        await reject('POST /fields/archive-check', { fieldId: f })
        await reject('POST /columns/preview', { sectionId: s, collectionId: c, fieldId: f, type: 'text' })
        await reject('POST /records/selection', { collectionId: c, recordIds: [r] })
        await reject('POST /records/batch', { clientId: clientId(), batch: {
          op: 'update', collectionId: c, records: [{ id: r, expectedVersion: 1 }], fieldId: f, value: 'Подмена',
        } })
        await reject('POST /record-parts', { collectionId: c, recordId: r })
        expect(await ok(b, 'POST /record-parts', { collectionId: c, recordId: r })).toMatchObject({ rows: [], total: 0 })
        await reject('POST /goals/detail', { goalId: goal })
        await reject('POST /charts', { ...spec, chartId: chart, expectedVersion: 1, clientId: clientId() })
        await reject('DELETE /charts', { chartId: chart, expectedVersion: 1, clientId: clientId() })
        const settings = { op: 'configure', sectionId: s, widgetId: chart, expectedVersion: 1, title: 'Пробный вид' }
        await reject('POST /formulas/records', { sectionId: s, collectionId: c, term: '' })
        await reject('POST /formulas/preview', { sectionId: s, document: { text: '1', refs: [] } })
        await reject('POST /widgets/preview', settings)
        await reject('POST /widgets', { commands: [settings], clientId: clientId() })
        await reject('POST /widgets', { commands: [{ op: 'remove', sectionId: s, widgetId: chart, expectedVersion: 1 }], clientId: clientId() })
        await reject('POST /undo', { groupId, clientId: clientId() })
        await reject('PATCH /chats', { chatId, archived: true })
        await reject('POST /messages', { chatId, clientId: clientId(), text: 'Новое' })
        await reject('POST /messages', { clientId: clientId(), fileIds: [file.id] })
        await reject('POST /proposals/confirm', { proposalId: replyId })
        await reject('POST /photo-plans', { id: photoId, decision: 'decline' })
        const voice = await chatWav([new Int16Array(1600)], 1600).arrayBuffer()
        await reject('POST /transcriptions', new Uint8Array(voice), {
          'Content-Type': 'audio/wav', 'X-NoteAI-Draft': randomUUID(), 'X-NoteAI-Chat': chatId,
        })
        for (const [path, input] of [['GET /overview?sectionId=' + s], ['GET /chats?sectionId=' + s],
          ['GET /messages?chatId=' + chatId], ['POST /upcoming', { sectionId: s }]] as const) {
          const response = await a(path, input)
          expect([200, 404], path).toContain(response.status)
          const result = await response.json()
          if (response.ok) clean(result)
          else {
            expect(result.error.code).toBe('NOT_FOUND')
            expect(JSON.stringify(result)).not.toContain(scope)
          }
        }
        const sent = await ok(a, 'POST /messages', { clientId: clientId(), text: 'Проверка прав' })
        await expect.poll(async () => (await ok(a, 'GET /messages?chatId=' + sent.chatId)).items.at(-1)?.status,
          { timeout: 5000 }).not.toBe('processing')
        expect(modelReads.join('')).toContain('foreign')
        expect(modelReads.join('')).toContain('NOT_FOUND')
        expect(modelReads.join('')).not.toContain(scope)
        expect(await ok(b, 'GET /planner/entries?id=' + entry.id)).toMatchObject({ entry: { title: scope, version: 1 }, files: [file] })
        expect(await ok(b, 'GET /planner/notes?limit=1')).toMatchObject({ pinned: [], recent: [{ id: entry.id, title: scope }], more: false })
        expect(await ok(b, 'GET /planner/versions?id=' + entry.id)).toEqual({
          entryVersion: 1, items: [{ version: 1, at: '2021-08-01T09:00:00.000Z', chat: false }], more: false,
        })
        expect(await ok(b, 'GET /planner/version?id=' + entry.id + '&version=1')).toEqual({
          version: 1, title: scope, body: '## ' + scope + '\n![[' + file.name + ']]', previous: null,
        })
        expect((await b('GET /planner/version?id=' + entry.id + '&version=0')).status).toBe(400)
        expect((await b('GET /planner/versions?id=' + entry.id + '&before=0')).status).toBe(400)
        expect((await b('GET /planner/notes?limit=0')).status).toBe(400)
        const { entries: [updated] } = await ok(b, 'POST /planner/entries', {
          clientId: clientId(), commands: [{ op: 'update', id: entry.id, expectedVersion: 1, title: 'Другой заголовок' }],
        })
        const restoreVersion = {
          clientId: clientId(), commands: [{ op: 'update', id: entry.id, expectedVersion: updated.version, restoreVersion: 1 }],
        }
        const restoredVersion = await ok(b, 'POST /planner/entries', restoreVersion)
        expect(restoredVersion.entries).toEqual([{ id: entry.id, version: 3 }])
        expect(await ok(b, 'POST /planner/entries', restoreVersion)).toEqual(restoredVersion)
        expect(await ok(b, 'GET /planner/version?id=' + entry.id + '&version=3')).toMatchObject({
          title: scope, previous: { title: 'Другой заголовок' },
        })
        expect((await ok(b, 'POST /query', query)).rows).toMatchObject([{ title: scope, version: 1 }])
        expect((await bPool.query("select status from app.photo_plans where id=$1", [photoId])).rows[0].status).toBe('pending')
        expect((await bPool.query('select 1 from app.proposal_deliveries')).rowCount).toBe(0)

        const bytes = Buffer.from(await (await b('GET /export/' + download.id)).arrayBuffer())
        const preview = await ok(b, 'POST /restore/preview', bytes, { 'Content-Type': 'application/zip' })
        expect((await ok(a, 'POST /restore/cancel', { id: preview.id })).ok).toBe(true)
        await reject('POST /restore/apply', { id: preview.id })
        const { backup } = await ok(b, 'POST /restore/apply', { id: preview.id })
        await reject('POST /restore/undo', { id: backup.id })
        expect((await ok(a, 'GET /restore')).backups).toEqual([])
        expect((await ok(b, 'GET /restore')).backups).toHaveLength(1)
      }, { provider: () => provider })
    }
    finally { await bPool.end() }
  })
}, 65_000)
