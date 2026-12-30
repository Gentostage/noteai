import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterEach, expect, it } from 'vitest'
import { createChat, type Chat } from '../server/assistant/chat'
import type { ModelInput, ModelProvider, ModelReply, ModelTarget } from '../server/assistant/provider'
import { db } from '../server/db'
import { messages } from '../server/db/schema'
import { applyPlan, changeEntries, describeCatalog, readEntry } from '../server/engine'
import type { ChatEvent } from '../shared/chat'
import type { EntryCommand } from '../shared/planner'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const context = () => ({ pool, clientId: randomUUID(), source: 'Тест переходов из чата' })
const windowId = randomUUID()
type Response = Awaited<ReturnType<ReturnType<ModelProvider['start']>['step']>>
const replyWith = (targets: ModelTarget[], text = 'Подходящие места.'): Response => ({
  calls: [], reply: { kind: 'answer', text, targets },
})
const target = (kind: ModelTarget['kind'], id: string, open = false): ModelTarget => ({ kind, id, open })
const change = (command: EntryCommand): Response => ({
  calls: [{ id: randomUUID(), name: 'changeEntries', arguments: JSON.stringify({ commands: [command] }) }],
})

let chat: Chat
afterEach(async () => { await chat?.close() })

function connect(...responses: Response[]) {
  const inputs: ModelInput[] = []
  const events: ChatEvent[] = []
  chat = createChat({ pool, timeZone: 'UTC', provider: { start(input) {
    inputs.push(input)
    return { async step() {
      const response = responses.shift()
      if (!response) throw new Error('В тесте отсутствует ответ модели.')
      return response
    } }
  } } })
  chat.subscribe(event => events.push(event))
  const done = () => events.filter(event => event.type === 'done')
  return { inputs, done }
}

async function send(text: string, sectionId: string | null, chatId: string | null = null, origin?: string) {
  const request = { text, clientId: randomUUID(), sectionId, chatId }
  const receipt = await chat.send(request, origin)
  await chat.idle()
  const page = await chat.list({ chatId: receipt.chatId })
  const reply = page.items.find(row => row.replyTo === receipt.id)!
  expect(reply.status).toBe('done')
  return { request, receipt, reply }
}

it('показывает ссылку при поиске, открывает только текущий ответ и сохраняет ссылку без признака открытия в истории', async () => {
  const { notes } = await describeCatalog({ pool })
  const { refs } = await changeEntries([
    { op: 'create', ref: 'note', area: 'notes', title: 'Пробный цвет' },
    { op: 'create', ref: 'folder', area: 'notes', title: 'Образцы', folder: true },
    { op: 'create', ref: 'planner', area: 'planner', title: 'Купить краску' },
  ], context())
  const found = target('entry', refs.note!)
  const checked = { kind: 'entry', id: found.id, label: 'Пробный цвет', sectionId: notes!.id, area: 'notes' }
  const { inputs, done } = connect(replyWith([
    found, target('entry', refs.folder!, true), target('entry', refs.planner!), target('entry', randomUUID()),
    { ...found, id: 'несуществующий' },
  ], 'Нашёл «Пробный цвет».'), replyWith([{ ...found, open: true }], 'Открываю.'))

  const search = await send('Найди заметку', notes!.id, null, windowId)
  expect(search.reply).toMatchObject({ text: 'Нашёл «Пробный цвет».', targets: [checked] })
  expect(done()[0]).not.toHaveProperty('target')
  const opening = await send('Открой её', notes!.id, search.receipt.chatId, windowId)
  expect(JSON.parse(inputs[1]!.data).lastTargets).toEqual([{ kind: 'entry', id: found.id, label: checked.label }])
  expect(done()[1]).toMatchObject({
    messageId: opening.receipt.id, clientId: opening.request.clientId, windowId, target: { ...checked, open: true },
  })
  expect(opening.reply.targets).toEqual([checked])
  const [recorded] = await db(pool).select({ targets: messages.targets }).from(messages).where(eq(messages.id, opening.reply.id))
  expect(recorded?.targets).toEqual([{ kind: 'entry', id: found.id, label: 'Пробный цвет', open: true }])

  const laterEvents: ChatEvent[] = []
  chat.subscribe(event => laterEvents.push(event))
  expect((await chat.send(opening.request, randomUUID())).id).toBe(opening.receipt.id)
  await chat.idle()
  expect(laterEvents).toEqual([])
  expect(inputs).toHaveLength(2)
})

it('фильтрует ссылки на чужие разделы, таблицы и метки, в том числе из сохранённого ответа', async () => {
  const { notes } = await describeCatalog({ pool })
  const catalog = await applyPlan([
    { op: 'createSection', name: 'Студия', ref: 'own' },
    { op: 'createSection', name: 'Лаборатория', ref: 'other' },
    { op: 'createCollection', sectionId: '$own', name: 'Материалы', ref: 'table' },
    { op: 'createCollection', sectionId: '$other', name: 'Реактивы', ref: 'foreignTable' },
  ], context())
  const { refs } = await changeEntries([
    { op: 'create', area: 'notes', title: 'Глина', ref: 'own', labelSectionId: catalog.refs.own },
    { op: 'create', area: 'notes', title: 'Стекло', ref: 'other', labelSectionId: catalog.refs.other },
    { op: 'create', area: 'notes', title: 'Песок', ref: 'unlabeled' },
  ], context())
  const found = target('entry', refs.own!, true)
  const { inputs, done } = connect(replyWith([
    found, target('section', catalog.refs.other!), target('collection', catalog.refs.foreignTable!),
    target('entry', refs.other!), target('entry', refs.unlabeled!), target('section', notes!.id),
  ], 'Нашёл «Глина».'), replyWith([]))
  const first = await send('Открой запись о материале', catalog.refs.own!, null, windowId)
  expect(first.reply.targets).toEqual([{
    kind: 'entry', id: refs.own, label: 'Глина', area: 'notes', sectionId: notes!.id,
  }])
  expect(done()[0]).not.toHaveProperty('target')
  await changeEntries([{ op: 'move', id: refs.own, parentId: null, labelSectionId: catalog.refs.other, expectedVersion: 1 }], context())
  const reloaded = await chat.list({ chatId: first.receipt.chatId })
  expect(reloaded.items.find(row => row.id === first.reply.id)?.targets).toBeUndefined()
  await send('Есть ещё варианты?', catalog.refs.own!, first.receipt.chatId)
  expect(JSON.parse(inputs[1]!.data)).not.toHaveProperty('lastTargets')
})

it('разрешает цели раздела и таблицы с Главной, уточняет спорный выбор и привязывает открытие к окну', async () => {
  const { planner } = await describeCatalog({ pool })
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Городские прогулки', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Маршруты', ref: 'table' },
  ], context())
  const table = target('collection', refs.table!, true)
  const { inputs, done } = connect(replyWith([
    table, target('section', refs.section!, true), target('section', planner!.id),
  ]), replyWith([table]), replyWith([table]))
  const options = await send('Открой подходящую страницу', null, null, windowId)
  expect(options.reply.targets).toEqual([
    { kind: 'collection', id: refs.table, label: 'Маршруты', sectionId: refs.section },
    { kind: 'section', id: refs.section, label: 'Городские прогулки' },
    { kind: 'section', id: planner!.id, label: planner!.name },
  ])
  expect(done()[0]).not.toHaveProperty('target')
  expect(JSON.parse(inputs[0]!.data).catalog.planner).toEqual({ id: planner!.id, name: planner!.name })
  await send('Открой Маршруты', null, options.receipt.chatId)
  expect(done()[1]).not.toHaveProperty('target')
  await send('Открой Маршруты', null, options.receipt.chatId, windowId)
  expect(done()[2]?.target).toEqual({ kind: 'collection', id: refs.table, label: 'Маршруты', sectionId: refs.section, open: true })
})

it('связывает созданную, изменённую и закреплённую заметку по журналу хода, а при удалении оставляет старую подпись', async () => {
  const { notes } = await describeCatalog({ pool })
  const saved = (text: string): Response => ({ calls: [], reply: { kind: 'saved', text } satisfies ModelReply })
  const { done } = connect(
    change({ op: 'create', area: 'notes', title: 'Карта стенда', body: 'Сверить расположение модулей.' }),
    saved('Записал «Карта стенда».'),
  )
  const created = await send('Запиши заметку «Карта стенда»', notes!.id, null, windowId)
  const [initial] = created.reply.targets ?? []
  expect(initial).toMatchObject({ kind: 'entry', label: 'Карта стенда', area: 'notes', sectionId: notes!.id })
  expect(done()[0]).not.toHaveProperty('target')
  await chat.close()
  const id = initial!.id
  connect(
    change({ op: 'update', id, expectedVersion: 1, title: 'Чертёж стенда' }), saved('Переименовал.'),
    change({ op: 'pin', id, expectedVersion: 2, pinned: true }), saved('Закрепил заметку.'),
  )
  const updated = await send('Переименуй заметку в «Чертёж стенда»', notes!.id, created.receipt.chatId, windowId)
  expect(updated.reply.targets).toMatchObject([{ ...initial, label: 'Чертёж стенда' }])
  const reloaded = await chat.list({ chatId: created.receipt.chatId })
  expect(reloaded.items.find(row => row.id === created.reply.id)).toMatchObject({
    text: 'Записал «Карта стенда».', targets: [{ ...initial, label: 'Чертёж стенда', originalLabel: 'Карта стенда' }],
  })
  const pinned = await send('Закрепи заметку', notes!.id, created.receipt.chatId)
  expect(pinned.reply.outcome?.details).toContainEqual({ label: 'Закрепил заметку «Чертёж стенда»' })
  expect((await readEntry(id, { pool })).entry).toMatchObject({ version: 3 })
  expect(pinned.reply.targets).toMatchObject([{ ...initial, label: 'Чертёж стенда' }])
  await changeEntries([{ op: 'delete', id, expectedVersion: 3 }], context())
  const after = await chat.list({ chatId: created.receipt.chatId })
  expect(after.items.find(row => row.id === created.reply.id)?.targets).toEqual([
    { kind: 'entry', id, label: 'Карта стенда', unavailable: true },
  ])
})
