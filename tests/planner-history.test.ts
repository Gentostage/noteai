import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { beforeAll, expect, it } from 'vitest'
import { changeLabel } from '../server/assistant/change-summary'
import { journalPage, messagePage, summarizeStep } from '../server/assistant/feed'
import { db } from '../server/db'
import { changeGroups, journal, messages, modelRequests, sections, type Change, type PlannerEntry } from '../server/db/schema'
import { useTestChat, useTestDatabase } from './database'

const pool = useTestDatabase()
const chatId = useTestChat(pool)
const database = db(pool)
const timeZone = 'Europe/Moscow'
const timestamp = '2026-04-04T22:15:00Z'
const now = new Date(timestamp)
let plannerId: string

beforeAll(async () => {
  const [planner] = await database.select({ id: sections.id }).from(sections).where(eq(sections.builtin, 'planner'))
  plannerId = planner!.id
})

function snapshot(title: string, fields: Partial<PlannerEntry> = {}): PlannerEntry {
  return {
    id: randomUUID(), area: 'planner', folder: false, title, body: '', parentId: null, labelSectionId: null, position: 1,
    done: null, doneAt: null, startDate: null, endDate: null, startAt: null, endAt: null,
    reminder: null, reminderVersion: 1, reminderSetAt: null,
    expiresAt: null, checkedLines: null, clearedAt: null, version: 1, archived: false,
    createdBy: 'user', createdAt: timestamp, updatedAt: timestamp, ...fields,
  }
}

async function addTurn(text: string) {
  const [user] = await database.insert(messages).values({
    chatId, clientId: randomUUID(), role: 'user', text, status: 'done', createdAt: now,
  }).returning({ id: messages.id })
  await database.insert(messages).values({ chatId, role: 'assistant', replyTo: user!.id, text: 'Готово', status: 'done', createdAt: now })
  return user!.id
}

async function log(changes: Pick<Change, 'before' | 'after'>[], messageId?: string, undoOf?: string) {
  return database.transaction(async (tx) => {
    const [group] = await tx.insert(changeGroups).values({
      clientId: randomUUID(), source: 'Тест истории ежедневника', schemaVersion: 0, refs: {},
      createdAt: now, messageId, undoOf,
    }).returning({ id: changeGroups.id })
    await tx.insert(journal).values(changes.map((change, position) => ({
      ...change, groupId: group!.id, kind: 'entry' as const, parentId: plannerId, position,
    })))
    return group!.id
  })
}

it('показывает две записи ежедневника под ответом, в ленте шагов и в журнале с ценой хода', async () => {
  const messageId = await addTurn('Добавь два поручения')
  const groupId = await log([
    { before: null, after: snapshot('Позвонить в ремонт', { body: 'Уточнить время выдачи' }) },
    { before: null, after: snapshot('Забрать ключи', { done: false, startAt: '2026-04-06T15:00:00Z', position: 2 }) },
  ], messageId)
  const step = { name: 'changeEntries', ok: true, result: { groupId } }
  const summary = await summarizeStep(pool, messageId, step, timeZone)
  expect(summary).toEqual({ ok: true, label: 'Добавлено 2 записи в ежедневнике' })
  await database.update(messages).set({ steps: [{ ...step, ...summary }] }).where(eq(messages.replyTo, messageId))
  await database.insert(modelRequests).values({
    messageId, model: 'test-model', outcome: 'success', startedAt: now, durationMs: 200,
    input: 100, cached: 30, output: 9, cost: '0.0007',
  })

  const { items } = await messagePage(pool, { chatId }, timeZone)
  const reply = items.find(row => row.replyTo === messageId)
  expect(reply).toMatchObject({
    undo: 'available', steps: [summary], changes: ['Добавлено 2 записи в ежедневнике'],
    outcome: {
      label: 'Добавлено 2 записи в ежедневнике',
      details: [
        { label: 'Добавил запись в ежедневнике «Позвонить в ремонт»', value: 'Уточнить время выдачи' },
        { label: 'Добавил запись в ежедневнике «Забрать ключи»', value: expect.stringContaining('18:00') },
      ],
      usage: { cost: '0.0007', input: 100, cached: 30, output: 9, durationMs: 200 },
    },
  })
  const page = await journalPage(pool, {}, timeZone, now)
  expect(page.items.find(row => row.messageId === messageId)?.outcome).toEqual(reply?.outcome)
  expect(page.days['2026-04-05']).toEqual({ cost: '0.0007', unknown: false })
  expect(await summarizeStep(pool, messageId, { name: 'changeEntries', ok: false }, timeZone))
    .toEqual({ ok: false, label: 'Не удалось изменить записи' })
})

it('отдельно считает записи ежедневника, таблицы и памяти в одном итоге', () => {
  const creation = { groupPosition: 1, position: 0, parentId: null, before: null, undoOf: null, undone: false }
  expect(changeLabel([
    { ...creation, kind: 'entry', after: snapshot('Позвонить в ремонт') },
    { ...creation, kind: 'entry', after: snapshot('Забрать ключи') },
    { ...creation, kind: 'record', after: { id: randomUUID(), version: 1, deleted: false, values: {} } },
    { ...creation, kind: 'rule', after: { id: randomUUID(), position: 1, version: 1, archived: false, text: 'Учитывай расписание' } },
  ])).toBe('Добавлены 2 записи в ежедневнике, 1 запись, 1 запись в памяти')
})

it('показывает ручные отметки, перенос, удаление и восстановление с названиями из истории', async () => {
  const parent = snapshot('Домашние дела')
  const task = snapshot('Починить кран', { done: false })
  const marked = { ...task, done: true, doneAt: timestamp, version: 2 }
  const moved = { ...marked, parentId: parent.id, position: 2, version: 3 }
  const deleted = { ...moved, version: 4, archived: true }
  await log([{ before: null, after: parent }, { before: null, after: task }])
  const mark = await log([{ before: task, after: marked }])
  const move = await log([{ before: marked, after: moved }])
  const remove = await log([{ before: moved, after: deleted }])
  const restore = await log([{ before: deleted, after: { ...deleted, version: 5, archived: false } }])
  await log([{ before: parent, after: { ...parent, title: 'Переименованный список', version: 2 } }])

  const page = await journalPage(pool, {}, timeZone, now)
  const action = (id: string) => page.items.find(row => row.messageId === id)
  for (const id of [mark, move, remove, restore]) {
    expect(action(id)).toMatchObject({ manualGroupId: id, sectionName: 'Ежедневник', text: 'Починить кран' })
    expect(action(id)?.outcome.usage).toBeUndefined()
    expect(JSON.stringify(action(id)?.outcome.details)).not.toContain(parent.id)
  }
  expect(action(mark)?.outcome).toMatchObject({
    label: 'Отмечена 1 запись в ежедневнике', details: [{ value: 'Не выполнено → Выполнено' }],
  })
  expect(action(move)?.outcome).toMatchObject({
    label: 'Перемещена 1 запись в ежедневнике', details: [{ value: 'В корне ежедневника → Домашние дела' }],
  })
  expect(action(remove)?.outcome.label).toBe('Удалена 1 запись в ежедневнике')
  expect(action(restore)?.outcome.label).toBe('Восстановлена 1 запись в ежедневнике')
})

it('показывает текст отмеченного пункта и различает возвращённую и очищенную быструю заметку', async () => {
  const quick = snapshot('Покупки', { body: 'Груши\n\nРис', checkedLines: [], expiresAt: '2026-04-02T00:00:00Z' })
  const restored = { ...quick, version: 2, expiresAt: '2026-04-11T22:15:00Z' }
  const restore = await log([{ before: quick, after: restored }])
  const mark = await log([{ before: restored, after: { ...restored, version: 3, checkedLines: [1] } }])
  const cleared = snapshot('', { expiresAt: quick.expiresAt, clearedAt: '2026-05-02T00:00:00Z' })
  const archived = await log([{ before: null, after: cleared }])
  const edit = await log([{ before: cleared, after: { ...cleared, version: 2 } }])

  const page = await journalPage(pool, {}, timeZone, now)
  expect(page.items.find(row => row.messageId === restore)?.outcome.label).toBe('Восстановлена 1 запись в ежедневнике')
  expect(page.items.find(row => row.messageId === mark)?.outcome).toMatchObject({
    label: 'Отмечена 1 запись в ежедневнике', details: [{ label: 'Отметил пункты записи в ежедневнике «Покупки»', value: 'Рис' }],
  })
  expect(page.items.find(row => row.messageId === archived)).toMatchObject({
    text: 'Быстрая заметка', outcome: {
      label: 'Добавлена 1 запись в ежедневнике',
      details: [{ label: 'Добавил запись в ежедневнике', value: 'Текст быстрой заметки очищен' }],
    },
  })
  expect(page.items.find(row => row.messageId === edit)?.outcome).toMatchObject({
    label: 'Изменена 1 запись в ежедневнике', details: [{ value: 'Текст быстрой заметки очищен' }],
  })
})

it('оставляет ручное изменение в журнале после отмены и скрывает технические шаги', async () => {
  const visible = snapshot('Подготовка маршрута')
  const technical = Object.assign(snapshot('Расположение соседней записи'), { setupStep: true })
  const groupId = await log([{ before: null, after: visible }, { before: null, after: technical }])
  await log([{ before: visible, after: { ...visible, archived: true, version: 2 } }], undefined, groupId)

  const page = await journalPage(pool, {}, timeZone, now)
  expect(page.items.find(row => row.messageId === groupId)).toMatchObject({
    text: visible.title, outcome: { label: 'Отменено', details: [{ label: 'Добавил запись в ежедневнике «Подготовка маршрута»' }] },
  })
  expect(page.items.find(row => row.messageId === groupId)).not.toHaveProperty('manualGroupId')
})
