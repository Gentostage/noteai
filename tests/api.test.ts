import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { and, eq } from 'drizzle-orm'
import { createApp, toNodeListener } from 'h3'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import type { ModelProvider } from '../server/assistant/provider'
import type { ChatTransition } from '../shared/chat'
import { createChat } from '../server/assistant/chat'
import { setPassword } from '../server/auth'
import { db } from '../server/db'
import { chats, messages, ruleSuggestions } from '../server/db/schema'
import { applyPlan, changeEntries } from '../server/engine'
import { createApi } from '../server/http/api'
import { useTestDatabase } from './database'
import { chatWav } from '../app/utils/chatWav'

const pool = useTestDatabase()
const timeZone = 'Europe/Moscow'
const release = Promise.withResolvers<undefined>()
const provider: ModelProvider = {
  start: ({ history }) => ({
    async step({ results, onText }) {
      if (history.at(-1)?.content !== 'Добавь раздел') return { reply: { kind: 'answer', text: 'Принято' }, calls: [] }
      if (!results.length) return {
        text: '', calls: [{
          id: 'one', name: 'applyPlan',
          arguments: JSON.stringify({ commands: [{ op: 'createSection', name: 'Раздел из чата' }] }),
        }],
      }
      onText('Записал')
      await release.promise
      onText(' раздел')
      return { reply: { kind: 'saved', text: 'Записал раздел' }, calls: [] }
    },
  }),
}
const chat = createChat({ pool, timeZone, provider })
const api = createApi(pool, chat, timeZone, 'RUB', {
  model: 'gpt-transcribe', transcribe: async () => 'Только черновик',
})
const app = createApp()
app.use(api.guard)
app.use(api.handler)
const server = createServer(toNodeListener(app))
let base: string
const password = randomUUID()
const auth = { authorization: '' }
const json = { 'content-type': 'application/json' }
const browser = { 'x-noteai': '1', ...json }

function login(mode: 'cookie' | 'bearer') {
  return fetch(base + '/api/auth/login', { method: 'POST', headers: browser, body: JSON.stringify({ password, mode }) })
}

beforeAll(async () => {
  await setPassword(pool, password)
  await chat.start()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Нет локального порта')
  base = `http://127.0.0.1:${address.port}`
  const response = await login('bearer')
  expect(response.status).toBe(200)
  auth.authorization = 'Bearer ' + (await response.json()).token
})

afterAll(async () => {
  release.resolve(undefined)
  api.disconnect()
  await chat.close()
  server.closeAllConnections()
  if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()))
})

async function request(path: string, input?: unknown, status = 200, method = input ? 'POST' : 'GET') {
  const response = await fetch(base + '/api/' + path, { method, headers: { ...auth, ...json }, body: JSON.stringify(input) })
  const result = await response.json()
  expect(response.status, JSON.stringify(result)).toBe(status)
  return result
}

it('переименование группы повторяется безопасно и не затирает более свежую правку другого окна', async () => {
  const rename = { id: 'notes', name: 'Материалы', expectedVersion: 1, clientId: randomUUID() }
  const saved = await request('sidebar', rename, 200, 'PATCH')
  expect(saved).toEqual({ id: 'notes', name: 'Материалы', version: 2 })
  expect(await request('sidebar', rename, 200, 'PATCH')).toEqual(saved)
  await request('sidebar', { ...rename, name: 'Второе окно', clientId: randomUUID() }, 409, 'PATCH')
  expect(await request('sidebar')).toContainEqual(saved)
})

async function seedMainTurn(text: string, reply: string, transitions: ChatTransition[] = []) {
  return db(pool).transaction(async (tx) => {
    const [main] = await tx.insert(chats).values({ sectionId: null, title: text }).returning({ id: chats.id })
    const chatId = main!.id
    const completedAt = new Date()
    const [user] = await tx.insert(messages).values({
      chatId, role: 'user', text, clientId: randomUUID(), status: 'done', completedAt,
    }).returning({ id: messages.id })
    const [assistant] = await tx.insert(messages).values({
      chatId, role: 'assistant', replyTo: user!.id, text: reply, status: 'done', completedAt,
      resultKind: transitions.length ? 'answer' : 'saved', transitions,
    }).returning({ id: messages.id })
    return { chatId, messageId: user!.id, replyId: assistant!.id }
  })
}

async function events(headers: Record<string, string>) {
  const response = await fetch(base + '/api/events', { headers, signal: AbortSignal.timeout(8000) })
  expect(response.headers.get('content-type')).toContain('text/event-stream')
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  async function next() {
    while (!buffer.includes('\n\n')) {
      const { done, value } = await reader.read()
      if (done) return null
      buffer += decoder.decode(value, { stream: true })
    }
    const boundary = buffer.indexOf('\n\n')
    const block = buffer.slice(0, boundary)
    buffer = buffer.slice(boundary + 2)
    const [type, data] = block.split('\n')
    return { type: type!.slice(7), ...JSON.parse(data!.slice(6)) }
  }
  expect(await next()).toEqual({ type: 'ready' })
  return { next, close: () => reader.cancel() }
}

it('публична только проверка живости и вход, включая защиту ленты и SSE', async () => {
  const health = await fetch(base + '/api/health')
  expect(await health.json()).toEqual({ ok: true })
  for (const [method, routes] of Object.entries({
    GET: ['/', '/api/chats', '/api/messages', '/api/journal', '/api/events', '/api/auth/session', '/api/catalog', '/api/charts', '/api/overview', '/api/home', '/api/notes', '/api/planner/entries', '/api/planner/calendar', '/api/planner/tree', '/api/planner/reminders'],
    PATCH: ['/api/chats'],
    POST: ['/api/messages', '/api/transcriptions', '/api/photo-plans', '/api/proposals/confirm', '/api/query', '/api/plan', '/api/undo', '/api/charts', '/api/widgets', '/api/auth/logout', '/api/notes', '/api/notes/suggestion', '/api/planner/entries', '/api/planner/reminders'],
    DELETE: ['/api/charts'],
  })) {
    for (const path of routes) {
      const response = await fetch(base + path, { method, signal: AbortSignal.timeout(2000) })
      expect(response.status, method + ' ' + path).toBe(401)
      expect(await response.json()).toMatchObject({ error: { code: 'UNAUTHORIZED', message: expect.any(String) } })
    }
  }
  expect(await request('auth/session')).toMatchObject({ timeZone })
})

it('дерево заметок отдаётся за один запрос без текстов, фильтр папок не захватывает одноимённую заметку', async () => {
  const title = 'Коллекция листов'
  const body = 'Длинная выдержка, доступная только при чтении самой заметки.'
  const command = { clientId: randomUUID(), commands: [
    { op: 'create', folder: true, title, ref: 'folder' },
    { op: 'create', parentId: '$folder', title, body, ref: 'leaf' },
  ] }
  const result = await request('planner/entries', command)
  expect(await request('planner/entries', command)).toEqual(result)
  const { folder, leaf } = result.refs
  const tree = await request('planner/tree')
  expect(tree.items).toEqual(expect.arrayContaining([
    { id: folder, title, folder: true, parentId: null, version: 1 },
    { id: leaf, title, folder: false, parentId: folder, version: 1 },
  ]))
  expect(JSON.stringify(tree)).not.toContain(body)
  const query = 'planner/entries?area=notes&query=' + encodeURIComponent(title)
  expect((await request(query + '&folder=false')).items).toMatchObject([{ id: leaf }])
  expect((await request(query + '&folder=true')).items).toMatchObject([{ id: folder }])
  await request(query + '&folder=unknown', undefined, 400)
  await request('planner/entries', { clientId: randomUUID(), commands: [{ op: 'delete', id: folder, expectedVersion: 1 }] })
  expect((await request(query)).items).toEqual([])
})

it('проверяет cookie, источник и отзыв открытой подписки при выходе', async () => {
  const response = await login('cookie')
  const cookie = response.headers.get('set-cookie')!.split(';')[0]!
  expect(await response.json()).not.toHaveProperty('token')
  const stream = await events({ cookie })
  const url = base + '/api/auth/logout'
  for (const headers of [{ cookie }, { ...browser, cookie, origin: 'https://other.invalid' }]) {
    const blocked = await fetch(url, { method: 'POST', headers })
    expect(blocked.status).toBe(403)
  }
  const logout = await fetch(url, { method: 'POST', headers: { ...browser, cookie, origin: base } })
  expect(logout.status).toBe(200)
  expect(await stream.next()).toBeNull()
  expect((await fetch(base + '/api/messages', { headers: { cookie } })).status).toBe(401)
})

it('проверяет формат и фактический размер тела в том числе без Content-Length', async () => {
  const large = 'я'.repeat(65537)
  for (const [body, status, code] of [
    ['{', 400, 'INVALID_JSON'],
    [large, 413, 'BODY_TOO_LARGE'],
    [new Blob([large]).stream(), 413, 'BODY_TOO_LARGE'],
  ] as const) {
    const init = { headers: { ...auth, ...json }, method: 'POST', body, duplex: 'half' }
    const response = await fetch(base + '/api/messages', init)
    expect(response.status).toBe(status)
    expect(await response.json()).toMatchObject({ error: { code, message: expect.any(String) } })
  }
  const invalid = await fetch(base + '/api/messages', { headers: auth, method: 'POST', body: 'abc' })
  expect(invalid.status).toBe(415)
  expect(await request('query', {}, 400)).toMatchObject({ error: { code: 'VALIDATION' } })
  expect(await request('unknown', undefined, 404)).toMatchObject({ error: { code: 'NOT_FOUND' } })
})

it('проводит ручной план, запрос, сохранение, правку, удаление графика и отмену через HTTP', async () => {
  const { refs } = await request('plan', {
    clientId: randomUUID(), commands: [
      { op: 'createSection', ref: 's', name: 'Дневник' },
      { op: 'createCollection', ref: 'c', sectionId: '$s', name: 'Записи' },
      { op: 'addField', ref: 'f', collectionId: '$c', name: 'Заголовок', type: 'text' },
      { op: 'createRecord', ref: 'r', collectionId: '$c', values: { $f: 'Текст' } },
    ],
  })
  const catalog = await request('catalog')
  expect(catalog.fields).toContainEqual(expect.objectContaining({ id: refs.f }))
  const home = await request('home')
  expect(home.catalog).toEqual(catalog)
  expect(home.sections).toContainEqual(expect.objectContaining({ id: refs.s, latest: expect.objectContaining({ text: 'Текст' }) }))
  const query = { collectionId: refs.c, select: [{ key: 'title', field: { fieldId: refs.f } }] }
  expect(await request('query', query)).toMatchObject({ rows: [{ id: refs.r, version: 1, title: 'Текст' }] })
  const spec = { title: 'Все записи', sectionId: refs.s, type: 'table', query }
  const { refs: { chart: chartId } } = await request('charts', { clientId: randomUUID(), ...spec })
  await request('charts', { clientId: randomUUID(), ...spec, chartId, title: 'Новые записи', expectedVersion: 1 })
  const conflict = await request('charts', { clientId: randomUUID(), chartId, expectedVersion: 1 }, 409, 'DELETE')
  expect(conflict.error.code).toBe('CONFLICT')
  const { groupId } = await request('charts', { clientId: randomUUID(), chartId, expectedVersion: 2 }, 200, 'DELETE')
  expect(await request('charts')).toEqual([])
  await request('undo', { clientId: randomUUID(), groupId })
  expect(await request('charts')).toMatchObject([{ id: chartId, title: 'Новые записи' }])
  expect((await request('home')).sections).toContainEqual(expect.objectContaining({
    id: refs.s, items: [expect.objectContaining({ id: chartId, title: 'Новые записи' })],
  }))
})

it('отдаёт шаги, текст и завершение, сохраняет результат после разрыва SSE, подавляет повтор и отменяет сообщение', async () => {
  const phone = await events(auth)
  const desktop = await events(auth)
  const input = { text: 'Добавь раздел', clientId: randomUUID() }
  const { id } = await request('messages', input, 202)
  try {
    expect(await phone.next()).toMatchObject({ type: 'accepted', messageId: id })
    expect(await phone.next()).toMatchObject({ type: 'step', messageId: id, step: { label: 'Добавил раздел «Раздел из чата»', ok: true } })
    expect(await phone.next()).toMatchObject({ type: 'data_changed', messageId: id, change: { targets: ['catalog'] } })
    // Провайдер ответа всё ещё ждёт release. Диктовка обходит очередь и не начинает новый ход.
    const transcription = await fetch(base + '/api/transcriptions', {
      method: 'POST', signal: AbortSignal.timeout(3000), body: chatWav([new Int16Array(16000)], 16000),
      headers: { ...auth, 'Content-Type': 'audio/wav', 'X-NoteAI-Draft': randomUUID() },
    })
    expect(await transcription.json()).toEqual({ text: 'Только черновик' })
    expect((await request('messages')).items).toMatchObject([{ id }, { status: 'processing', text: '' }])
    await phone.close()
  }
  finally { release.resolve(undefined) }
  let update
  do { update = await desktop.next() } while (update && update.type !== 'text')
  expect(update).toMatchObject({ type: 'text', messageId: id, delta: 'Записал раздел', offset: 0 })
  update = await desktop.next()
  expect(update).toMatchObject({ type: 'done', messageId: id, status: 'done', text: 'Записал раздел' })
  await desktop.close()
  expect(await request('messages', input)).toMatchObject({ id, status: 'done' })
  expect((await request('messages')).items).toMatchObject([
    { id, status: 'done' }, { replyTo: id, status: 'done', text: 'Записал раздел', steps: [{ ok: true }] },
  ])
  expect((await request('journal?limit=1')).items).toMatchObject([
    { messageId: id, text: input.text, outcome: { label: 'Добавлен 1 раздел', details: [{ label: 'Добавил раздел «Раздел из чата»' }] } },
  ])
  await request('undo', { clientId: randomUUID(), messageId: id })
  expect((await request('journal?limit=1')).items[0].outcome.label).toBe('Отменено')
  expect((await request('catalog')).sections).not.toContainEqual(expect.objectContaining({ name: 'Раздел из чата' }))
})

it('через POST /api/undo отменяет запись, ранее сделанную из Главной', async () => {
  const context = (source: string) => ({ pool, clientId: randomUUID(), source })
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Архив наблюдений', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Наблюдения', ref: 'collection' },
    { op: 'addField', collectionId: '$collection', name: 'Описание', type: 'text', ref: 'field' },
  ], context('Подготовка структуры'))
  const text = 'Запиши, что сирень зацвела'
  const { chatId, messageId, replyId } = await seedMainTurn(text, 'Записал наблюдение о сирени')
  const { refs: written } = await applyPlan([{
    op: 'createRecord', collectionId: refs.collection, ref: 'record', values: { [refs.field!]: 'Сирень зацвела' },
  }], { ...context(text), messageId })

  const query = { collectionId: refs.collection, select: [{ key: 'description', field: { fieldId: refs.field } }] }
  expect(await request('query', query)).toMatchObject({ rows: [{ id: written.record, description: 'Сирень зацвела' }] })
  const path = `messages?chatId=${chatId}`
  const available = await request(path)
  expect(available.chat.sectionId).toBeNull()
  expect(available.items).toContainEqual(expect.objectContaining({ id: replyId, undo: 'available' }))

  await request('undo', { clientId: randomUUID(), messageId })

  expect(await request('query', query)).toMatchObject({ rows: [] })
  expect((await request(path)).items).toContainEqual(expect.objectContaining({ id: replyId, undo: 'undone' }))
})

it('подтверждает предложение по его UUID с cookie и bearer и один раз отправляет draft в последний чат раздела', async () => {
  const { refs } = await applyPlan([{ op: 'createSection', name: 'Прогулки', ref: 'walks' }], {
    pool, clientId: randomUUID(), source: 'Подготовка раздела для предложения',
  })
  const sectionId = refs.walks!
  const lastChatId = randomUUID()
  await db(pool).insert(chats).values([
    { sectionId, title: 'Предыдущий чат', updatedAt: new Date('2026-03-01T10:00:00Z') },
    { id: lastChatId, sectionId, title: 'Последний чат', updatedAt: new Date('2026-03-02T10:00:00Z') },
  ])
  const draft = 'Запиши прогулку 2 марта на 5 км'
  const { replyId: proposalId } = await seedMainTurn('Я прошёл 5 км 2 марта', 'Предлагаю записать прогулку', [{ sectionId, draft }])
  const forwarded = () => db(pool).select({ chatId: messages.chatId, text: messages.text }).from(messages)
    .innerJoin(chats, eq(chats.id, messages.chatId)).where(and(eq(messages.role, 'user'), eq(chats.sectionId, sectionId)))
  const input = { proposalId }
  const path = 'proposals/confirm'
  const url = `${base}/api/${path}`
  const unauthorized = await fetch(url, { method: 'POST', headers: json, body: JSON.stringify(input) })
  expect(unauthorized.status).toBe(401)
  expect(await unauthorized.json()).toMatchObject({ error: { code: 'UNAUTHORIZED' } })

  for (const invalid of [{ proposalId: 'invalid' }, { ...input, text: 'Подменённый текст' }, { ...input, sectionId }]) {
    expect(await request(path, invalid, 400)).toMatchObject({ error: { code: 'VALIDATION' } })
  }

  const loginResponse = await login('cookie')
  const cookie = loginResponse.headers.get('set-cookie')!.split(';')[0]!
  for (const headers of [{ ...json, cookie }, { ...browser, cookie, origin: 'https://other.invalid' }]) {
    expect((await fetch(url, { method: 'POST', headers, body: JSON.stringify(input) })).status).toBe(403)
  }
  expect(await forwarded()).toEqual([])
  const confirm = await fetch(url, {
    method: 'POST', headers: { ...browser, cookie, origin: base }, body: JSON.stringify(input),
  })
  expect(confirm.status).toBe(200)
  expect(await confirm.json()).toEqual({ ok: true })
  expect(await request(path, input)).toEqual({ ok: true })
  await chat.idle()

  expect(await forwarded()).toEqual([{ chatId: lastChatId, text: draft }])
})

it('пересчитывает виджет БД после новой операции, ручной правки и отмены без вызова модели', async () => {
  const calls = vi.spyOn(provider, 'start')
  try {
    const plan = (commands: unknown[]) => request('plan', { clientId: randomUUID(), commands })
    const { refs } = await plan([
      { op: 'createSection', name: 'Проект мастерской', ref: 's' },
      { op: 'createCollection', sectionId: '$s', name: 'Заказы', ref: 'orders' },
      { op: 'addField', collectionId: '$orders', name: 'Название', type: 'text', ref: 'name' },
      { op: 'createCollection', sectionId: '$s', name: 'Операции', ref: 'payments' },
      { op: 'addField', collectionId: '$payments', name: 'Заказ', type: 'link', targetCollectionId: '$orders', ref: 'link' },
      { op: 'addField', collectionId: '$payments', name: 'Платёж', type: 'money', ref: 'price' },
      { op: 'addComputedField', collectionId: '$orders', name: 'Оплачено', ref: 'total', computed: {
        sourceCollectionId: '$payments', linkFieldId: '$link', aggregate: 'sum', fieldId: '$price',
      } },
      { op: 'createRecord', collectionId: '$orders', ref: 'one', values: { $name: 'Блокнот' } },
    ])
    const create = { clientId: randomUUID(), commands: [{
      op: 'create', template: 'card', title: 'Оплачено', sectionId: refs.s,
      bindings: { value: { kind: 'record', collectionId: refs.orders, recordId: refs.one, fieldId: refs.total } },
    }] }
    const saved = await request('widgets', create)
    expect(await request('widgets', create)).toEqual(saved)
    async function read(amount: string | null) {
      const overview = await request('overview?sectionId=' + refs.s)
      expect(overview.items).toMatchObject([{
        id: saved.refs.widget, version: 1, data: { value: { rows: [{ value: amount ? { amount, currency: 'RUB' } : null }] } },
      }])
    }
    await read(null)
    const created = await plan([{
      op: 'createRecord', collectionId: refs.payments, ref: 'paid',
      values: { [refs.link]: refs.one, [refs.price]: { amount: '9876543210.12', currency: 'RUB' } },
    }])
    await read('9876543210.12')
    const edit = await plan([{
      op: 'updateRecord', collectionId: refs.payments, recordId: created.refs.paid, expectedVersion: 1,
      values: { [refs.price]: { amount: '50.07', currency: 'RUB' } },
    }])
    await read('50.07')
    await request('undo', { clientId: randomUUID(), groupId: edit.groupId })
    await read('9876543210.12')
    expect(calls).not.toHaveBeenCalled()
  }
  finally { calls.mockRestore() }
})

it('в общей памяти доступен полный Markdown, а в списке только начало и ни одной записи раздела', async () => {
  const { refs } = await applyPlan([{ op: 'createSection', name: 'Полевой архив', ref: 'a' }],
    { pool, clientId: randomUUID(), source: 'Тест областей заметок' })
  const title = 'Местоположение образцов'
  const text = '# На верхней полке\n\n' + 'Белые образцы. '.repeat(5100) + '\n- [ ] Сверить маркировку'
  const add = { clientId: randomUUID(), editId: randomUUID(), note: { sectionId: null, title, text, enabled: false } }
  const created = await request('notes', add)
  expect(await request('notes', add)).toEqual(created)
  const section = await request('notes', {
    clientId: randomUUID(), note: { sectionId: refs.a, title, text: 'Снаружи', enabled: false },
  })
  const profile = await request('notes?q=' + encodeURIComponent('маркировка'))
  expect(profile.items).toMatchObject([{ id: created.id, preview: text.slice(0, 160), title, createdBy: 'user', enabled: false }])
  expect(profile.items[0]).not.toHaveProperty('text')
  expect((await request('notes?sectionId=' + refs.a)).items).toMatchObject([{ id: section.id, title, sectionId: refs.a }])
  expect(await request('notes?id=' + created.id)).toMatchObject({ text, title, sectionId: null, version: 1 })
  await request('notes', { clientId: randomUUID(), note: { id: created.id, expectedVersion: 1, enabled: true } }, 400)
  await request('notes', { clientId: randomUUID(), note: { id: created.id, expectedVersion: 1 } }, 400)
  await request('notes', { clientId: randomUUID(), note: { id: created.id, expectedVersion: 1, text: 'Вторая версия' } })
  await request('notes', { clientId: randomUUID(), note: { id: created.id, expectedVersion: 1, text: 'Параллельная правка' } }, 409)
  expect(await request('notes?id=' + created.id)).toMatchObject({ text: 'Вторая версия', version: 2 })
  const { items } = await request('journal')
  expect(items.find((entry: { manualGroupId: string }) => entry.manualGroupId === created.groupId).outcome.details[0].value)
    .toBe(text.slice(0, 240) + '…')
  await request('undo', { clientId: randomUUID(), groupId: items[0].manualGroupId })
  expect(await request('notes?id=' + created.id)).toMatchObject({ text, title })
})

it('по обе стороны страницы журнала ручные правки и вопросы идут по времени, автосохранения имеют общую отмену', async () => {
  const original = 'Срок проверки'
  const title = 'Подготовка чертежей'
  const { id, groupId: creation } = await request('notes', {
    clientId: randomUUID(), note: { sectionId: null, title, text: original, enabled: false },
  })
  const { messageId } = await seedMainTurn('Есть ли поручения?', 'Нет')
  const editId = randomUUID()
  const edit = (text: string, expectedVersion: number) => request('notes', {
    clientId: randomUUID(), editId, note: { id, text, expectedVersion },
  })
  const first = await edit('Промежуточный текст', 1)
  const final = await edit('В конце недели', 2)
  expect(first.groupId).toBe(final.groupId)
  const head = await request('journal?limit=1')
  const next = await request('journal?limit=2&before=' + head.nextBefore)
  expect(head.items).toMatchObject([{
    manualGroupId: first.groupId, sectionName: 'Профиль', text: title,
    outcome: { label: 'Изменена 1 запись в памяти', details: [{ value: original + ' → В конце недели' }] },
  }])
  expect(head.items[0].outcome.usage).toBeUndefined()
  expect(next.items).toMatchObject([{ messageId }, { manualGroupId: creation, outcome: { label: 'Добавлена 1 запись в памяти' } }])
  await request('undo', { clientId: randomUUID(), groupId: first.groupId })
  expect((await request('notes?id=' + id)).text).toBe(original)
  const undone = (await request('journal?limit=1')).items[0]
  expect(undone).not.toHaveProperty('manualGroupId')
  expect(undone.outcome.label).toBe('Отменено')
})

it('решение по подсказке нельзя подменить, повтор принятия не дублирует запись в памяти и не вызывает провайдера', async () => {
  const { replyId, messageId, chatId } = await seedMainTurn('Предпочитаю короткие ответы', 'Понял')
  const proposal = { title: 'Длина ответа', text: 'Пиши коротко.', sectionId: null, enabled: true }
  await db(pool).insert(ruleSuggestions).values({ ...proposal, messageId: replyId })
  const spy = vi.spyOn(provider, 'start')
  try {
    const accept = { messageId: replyId, decision: 'accept' }
    await request('notes/suggestion', { ...accept, text: 'Подмена' }, 400)
    await request('notes/suggestion', { ...accept, sectionId: randomUUID() }, 400)
    const endpoint = 'messages?chatId=' + chatId
    expect((await request(endpoint)).items.at(-1)).toMatchObject({ ruleSuggestion: { ...proposal, status: 'pending' } })
    expect(await Promise.all([request('notes/suggestion', accept), request('notes/suggestion', accept)])).toEqual([{ ok: true }, { ok: true }])
    await request('notes/suggestion', { ...accept, decision: 'decline' }, 409)
    const accepted = (await request(endpoint)).items.at(-1)
    expect(accepted).toMatchObject({ ruleSuggestion: { status: 'accepted' }, outcome: { label: 'Добавлена 1 запись в памяти' } })
    await request('undo', { clientId: randomUUID(), messageId })
    expect((await request(endpoint)).items.at(-1).ruleSuggestion).toBeUndefined()
    expect(spy).not.toHaveBeenCalled()
  }
  finally { spy.mockRestore() }
})

it('SSE передаёт только область и ID зафиксированной правки, пропускает повторы и откаты', async () => {
  const stream = await events(auth)
  const windowId = randomUUID()
  const editId = randomUUID()
  async function save(input: unknown, status = 200) {
    const response = await fetch(base + '/api/planner/entries', {
      method: 'POST', headers: { ...auth, ...json, 'X-NoteAI-Window': windowId }, body: JSON.stringify(input),
    })
    const output = await response.json()
    expect(response.status, JSON.stringify(output)).toBe(status)
    return output
  }
  try {
    const title = 'Набор эскизов'
    const created = await save({ clientId: randomUUID(), editId, commands: [{ op: 'create', area: 'notes', title }] })
    const { id } = created.entries[0]
    const change = { targets: ['notes'], entryIds: [id] }
    expect(await stream.next()).toEqual({ type: 'data_changed', windowId, change })
    const input = {
      clientId: randomUUID(), editId, commands: [{ op: 'update', id, expectedVersion: 1, body: 'Текст только для редактора' }],
    }
    const first = await save(input)
    expect(await stream.next()).toEqual({ type: 'data_changed', windowId, change })
    expect((await request('planner/entries?id=' + id)).entry.body).toBe(input.commands[0]!.body)
    expect(await save(input)).toEqual(first)
    await save({ clientId: randomUUID(), commands: [
      { op: 'update', id, expectedVersion: 2, title: 'Отменённый текст' },
      { op: 'update', id, expectedVersion: 1, title: 'Конфликт' },
    ] }, 409)
    const another = await save({
      clientId: randomUUID(), editId: randomUUID(), commands: [{ op: 'update', id, expectedVersion: 2, body: 'Последняя версия' }],
    })
    expect(another.groupId).toBe(first.groupId)
    expect(await stream.next()).toEqual({ type: 'data_changed', windowId, change })
    await request('undo', { clientId: randomUUID(), groupId: first.groupId })
    expect(await stream.next()).toEqual({ type: 'data_changed', change })
    expect((await request('planner/entries?id=' + id)).entry).toMatchObject({ body: '', title, version: 4 })
    await request('notes', { clientId: randomUUID(), note: { sectionId: null, title: 'Направление', text: 'Только текст', enabled: false } })
    expect(await stream.next()).toEqual({ type: 'data_changed', change: { targets: ['memory'], sectionIds: [null] } })
  }
  finally { await stream.close() }
})

it('два окна видят один и тот же показ, после закрытия получают только сигнал SSE без содержимого', async () => {
  const { entries: [entry] } = await changeEntries([
    { op: 'create', title: 'Пробный сигнал', startAt: '2021-08-01T10:00Z' },
  ], { pool, timeZone, source: 'Тест двух окон', clientId: randomUUID(), now: new Date('2021-08-01T09:00Z') })
  const row = entry!
  const stream = await events(auth)
  try {
    const path = 'planner/reminders'
    const due = (await request(path)).items.find((item: { id: string }) => item.id === row.id)
    const body = { action: 'dismiss', clientIds: [due.clientId] }
    await request(path, { ...body, snoozedUntil: '2034-01-10' }, 400)
    const replies = await Promise.all([request(path, body), request(path, body)])
    expect(replies.map(result => result.changed).sort()).toEqual([false, true])
    expect(await stream.next()).toEqual({ type: 'data_changed', change: { targets: ['reminders'] } })
    expect((await request(path)).items).not.toContainEqual(expect.objectContaining({ id: row.id }))
    await request('planner/entries', {
      clientId: randomUUID(), commands: [{ op: 'update', id: row.id, expectedVersion: row.version, reminder: 'off' }],
    })
    expect(await stream.next()).toMatchObject({ change: { targets: ['planner'] } })
    expect((await request('journal?limit=1')).items[0].outcome.details).toContainEqual(
      { label: expect.stringContaining('Напоминание'), value: 'За 15 минут → Не напоминать' })
  }
  finally {
    await stream.close()
    await request('planner/entries', { clientId: randomUUID(), commands: [{ op: 'delete', id: row.id }] })
  }
})

it('после вставки [[…]] отдаёт только цели ссылок из запрошенной версии без повторной загрузки текста', async () => {
  const { refs } = await request('planner/entries', { clientId: randomUUID(), commands: [
    { op: 'create', area: 'notes', ref: 'a', title: 'Пробный оттиск' },
    { op: 'create', area: 'planner', ref: 'b', body: 'См. [[Пробный оттиск]]' },
  ] })
  const path = 'planner/links?sourceId=' + refs.b + '&version=1'
  expect(await request(path)).toEqual({ links: [{ at: 4, title: 'Пробный оттиск', targetId: refs.a, area: 'notes' }] })
  await request('planner/entries', { clientId: randomUUID(), commands: [{ op: 'update', id: refs.b, body: 'Ссылка убрана' }] })
  expect(await request(path)).toEqual({ links: null })
  expect(await request('planner/links?sourceId=' + refs.b + '&version=2')).toEqual({ links: [] })
  await request('planner/links?sourceId=' + refs.b, undefined, 400)
  await request('planner/entries', { clientId: randomUUID(), commands: [
    { op: 'delete', id: refs.b, expectedVersion: 2 }, { op: 'delete', id: refs.a, expectedVersion: 1 },
  ] })
  expect(await request('planner/links?sourceId=' + refs.b + '&version=3')).toEqual({ links: null })
})

it('ежедневник через HTTP сохраняет длинный Markdown и открывает дерево, поиск, календарь и одну отмену', async () => {
  const calls = vi.spyOn(provider, 'start')
  try {
    const body = 'Щ'.repeat(100000)
    const add = { clientId: randomUUID(), commands: [
      { op: 'create', title: 'Пробный проект', ref: 'a', body },
      { op: 'create', title: 'Черновой рисунок', ref: 'b', parentId: '$a', startDate: '2034-05-04' },
    ] }
    const result = await request('planner/entries', add)
    expect(await request('planner/entries', add)).toEqual(result)
    expect((await request('planner/entries?id=' + result.refs.a)).entry.body).toBe(body)
    const roots = await request('planner/entries?list=tree&parentId=root&limit=1')
    expect(roots.items[0]).not.toHaveProperty('body')
    expect(roots.items[0]).toMatchObject({ childCount: 1, id: result.refs.a })
    const found = await request('planner/entries?query=' + encodeURIComponent('рисунок'))
    expect(found.items).toMatchObject([{ id: result.refs.b }])
    await request('plan', { clientId: randomUUID(), commands: [
      { op: 'createSection', name: 'Экскурсии', ref: 'section' },
      { op: 'createCollection', sectionId: '$section', name: 'Поездки', ref: 'trips' },
      { op: 'addField', collectionId: '$trips', name: 'Дата', type: 'date', ref: 'day' },
      { op: 'setEvent', collectionId: '$trips', event: { dateFieldId: '$day' } },
      { op: 'createRecord', collectionId: '$trips', values: { $day: '2034-05-04' } },
    ] })
    const calendar = await request('planner/calendar?from=2034-05-01&to=2034-05-31')
    expect(calendar.days).toMatchObject([
      { date: '2034-05-04', items: [{ kind: 'entry', entry: { id: result.refs.b } }] },
    ])
    await request('planner/calendar?from=2034-05-01&to=2020-05-31', undefined, 400)
    await request('planner/entries', { clientId: randomUUID(), commands: [{ op: 'update', id: result.refs.a, expectedVersion: 2, title: 'Смена' }] }, 409)
    await request('undo', { clientId: randomUUID(), groupId: result.groupId })
    await request('planner/entries?id=' + result.refs.b, undefined, 404)
    expect(calls).not.toHaveBeenCalled()
  }
  finally { calls.mockRestore() }
})

it('ежедневник в каталоге не допускает перестройки через HTTP даже при совпадении имени', async () => {
  const { planner } = await request('catalog')
  expect(planner).toMatchObject({ builtin: 'planner', name: 'Ежедневник' })
  for (const cmd of [
    { op: 'createCollection', sectionId: planner.id, name: 'Строки' },
    { op: 'renameSection', sectionId: planner.id, name: 'Новый раздел' },
    { op: 'archiveSection', sectionId: planner.id },
  ]) {
    const result = await request('plan', { clientId: randomUUID(), commands: [cmd] }, 400)
    expect(result.error.message).toMatch(/Ежедневник/)
  }
})
