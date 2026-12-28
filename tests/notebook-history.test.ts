import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { beforeAll, expect, it } from 'vitest'
import { journalPage, messagePage, summarizeStep } from '../server/assistant/feed'
import { db } from '../server/db'
import { changeGroups, journal, messages, sections, type Change, type PlannerEntry } from '../server/db/schema'
import { useTestChat, useTestDatabase } from './database'

const pool = useTestDatabase()
const chatId = useTestChat(pool)
const database = db(pool)
const timeZone = 'Europe/Moscow'
const timestamp = '2026-04-04T22:15:00Z'
const now = new Date(timestamp)
let notesId: string
let plannerId: string

beforeAll(async () => {
  const rows = await database.select().from(sections)
  notesId = rows.find(row => row.builtin === 'notes')!.id
  plannerId = rows.find(row => row.builtin === 'planner')!.id
})

function snapshot(title: string, fields: Partial<PlannerEntry> = {}): PlannerEntry {
  return {
    id: randomUUID(), area: 'notes', folder: false, title, body: '', parentId: null, labelSectionId: null, position: 1,
    done: null, doneAt: null, startDate: null, endDate: null, startAt: null, endAt: null,
    reminder: null, reminderVersion: 1, reminderSetAt: null,
    expiresAt: null, checkedLines: null, clearedAt: null, version: 1, archived: false,
    createdBy: 'user', createdAt: timestamp, updatedAt: timestamp, ...fields,
  }
}

function entryChange(before: PlannerEntry | null, after: PlannerEntry): Change {
  return { kind: 'entry', parentId: after.area === 'notes' ? notesId : plannerId, before, after }
}

async function log(changes: Change[], messageId?: string) {
  return database.transaction(async (tx) => {
    const [group] = await tx.insert(changeGroups).values({
      clientId: randomUUID(), source: 'Тест истории заметок', schemaVersion: 0, refs: {}, createdAt: now, messageId,
    }).returning({ id: changeGroups.id })
    await tx.insert(journal).values(changes.map((change, position) => ({ ...change, groupId: group!.id, position })))
    return group!.id
  })
}

it('показывает итог хода с заметками, записью ежедневника и записью в памяти', async () => {
  const [user] = await database.insert(messages).values({
    chatId, clientId: randomUUID(), role: 'user', text: 'Сохрани материалы и поручение', status: 'done', createdAt: now,
  }).returning({ id: messages.id })
  const messageId = user!.id
  const first = snapshot('Эскиз экспозиции', { body: 'Синий фон и тёплый свет' })
  const second = snapshot('Каталог материалов')
  const task = snapshot('Заказать бумагу', { area: 'planner', done: false })
  const groupId = await log([entryChange(null, first), entryChange(null, second)], messageId)
  await log([entryChange(null, task)], messageId)
  await log([{
    kind: 'rule', parentId: null, before: null,
    after: { id: randomUUID(), title: 'Оформление', text: 'Указывать формат листа', archived: false, version: 1, position: 1 },
  }], messageId)

  const step = { name: 'changeEntries', ok: true, result: { groupId } }
  const summary = await summarizeStep(pool, messageId, step, timeZone)
  expect(summary).toEqual({ ok: true, label: 'Добавлено 2 заметки' })
  await database.insert(messages).values({
    chatId, replyTo: messageId, role: 'assistant', text: 'Готово', status: 'done', createdAt: now, steps: [{ ...step, ...summary }],
  })

  const { items } = await messagePage(pool, { chatId }, timeZone)
  const reply = items.find(row => row.replyTo === messageId)
  expect(reply).toMatchObject({
    steps: [summary], undo: 'available',
    outcome: {
      label: 'Добавлены 2 заметки, 1 запись в ежедневнике, 1 запись в памяти',
      details: [
        { label: 'Добавил заметку «Эскиз экспозиции»', value: 'Синий фон и тёплый свет' },
        { label: 'Добавил заметку «Каталог материалов»' },
        { label: 'Добавил запись в ежедневнике «Заказать бумагу»', value: 'Не выполнено' },
        { label: 'Добавил запись в памяти «Оформление» · Профиль', value: 'Указывать формат листа' },
      ],
    },
  })
  expect(reply?.changes).toContain('Добавлены 2 заметки, 1 запись в ежедневнике')
  const page = await journalPage(pool, {}, timeZone, now)
  expect(page.items.find(row => row.messageId === messageId)?.outcome).toEqual(reply?.outcome)
})

it('показывает изменения заметки и папки в ручном журнале', async () => {
  const folder = snapshot('Выставка', { folder: true })
  const note = snapshot('План', { body: 'Печать на матовой бумаге' })
  const edited = { ...note, title: 'План печати', body: 'Печать на плотной бумаге', version: 2 }
  const moved = { ...edited, parentId: folder.id, version: 3 }
  const created = await log([entryChange(null, note)])
  const createdFolder = await log([entryChange(null, folder)])
  const edit = await log([entryChange(note, edited)])
  const move = await log([entryChange(edited, moved)])
  const remove = await log([entryChange(moved, { ...moved, version: 4, archived: true })])
  const renamedFolder = await log([entryChange(folder, { ...folder, title: 'Новый проект', version: 2 })])
  const unknownParent = await log([entryChange(null, snapshot('План хранения', { parentId: randomUUID() }))])

  const page = await journalPage(pool, {}, timeZone, now)
  const action = (id: string) => page.items.find(row => row.messageId === id)
  expect(action(created)).toMatchObject({ sectionName: 'Заметки', outcome: { label: 'Добавлена 1 заметка' } })
  expect(action(createdFolder)).toMatchObject({ sectionName: 'Заметки', outcome: { label: 'Добавлена 1 папка' } })
  expect(action(renamedFolder)?.outcome).toMatchObject({
    label: 'Изменена 1 папка', details: [{ label: 'Название папки', value: 'Выставка → Новый проект' }],
  })
  expect(action(unknownParent)?.outcome).toMatchObject({
    details: [{ label: 'Добавил заметку «План хранения»', value: 'В папке' }],
  })
  expect(action(edit)).toMatchObject({
    manualGroupId: edit, sectionName: 'Заметки', text: 'План печати',
    outcome: { label: 'Изменена 1 заметка', details: [
      { label: 'Название заметки', value: 'План → План печати' },
      { label: 'Текст заметки «План печати»', value: 'Печать на матовой бумаге → Печать на плотной бумаге' },
    ] },
  })
  expect(action(move)?.outcome).toMatchObject({
    label: 'Перемещена 1 заметка', details: [{ label: 'Переместил заметку «План печати»', value: 'В корне заметок → Выставка' }],
  })
  expect(action(remove)?.outcome).toMatchObject({
    label: 'Удалена 1 заметка', details: [{ label: 'Удалил заметку «План печати»', value: 'Печать на плотной бумаге · В папке «Выставка»' }],
  })
})

it('показывает оба направления переноса и скрывает служебные папки и перемещения детей', async () => {
  const root = snapshot('Чертежи', { area: 'planner' })
  const child = snapshot('Деталь', { area: 'planner', parentId: root.id })
  const folder = Object.assign(snapshot(root.title, { folder: true }), { setupStep: true })
  const rootNote = { ...root, area: 'notes' as const, parentId: folder.id, version: 2 }
  const childNote = { ...child, area: 'notes' as const, parentId: folder.id, version: 2 }
  const legacy = await log([entryChange(null, root), entryChange(null, child)])
  await database.update(journal).set({ after: sql`${journal.after} - 'area' - 'folder'` }).where(eq(journal.groupId, legacy))
  const toNotes = await log([
    entryChange(root, rootNote), entryChange(null, folder), entryChange(child, Object.assign({}, childNote, { setupStep: true })),
  ])
  await database.update(journal).set({ before: sql`${journal.before} - 'area' - 'folder'` }).where(eq(journal.groupId, toNotes))
  const toPlanner = await log([
    entryChange(rootNote, { ...root, version: 3 }),
    entryChange(childNote, Object.assign({}, child, { version: 3, setupStep: true })),
  ])

  const page = await journalPage(pool, {}, timeZone, now)
  const action = (id: string) => page.items.find(row => row.messageId === id)
  expect(action(legacy)).toMatchObject({ sectionName: 'Ежедневник', outcome: { label: 'Добавлено 2 записи в ежедневнике' } })
  expect(action(toNotes)).toMatchObject({
    sectionName: 'Заметки', outcome: { label: 'Перемещена 1 запись из ежедневника в заметки', details: [
      { label: 'Переместил запись «Чертежи»', value: 'Ежедневник → Заметки' },
    ] },
  })
  expect(action(toPlanner)).toMatchObject({
    sectionName: 'Ежедневник', outcome: { label: 'Перемещена 1 запись из заметок в ежедневник', details: [
      { label: 'Переместил запись «Чертежи»', value: 'Заметки → Ежедневник' },
    ] },
  })
})

it('различает шаги чтения заметок, ежедневника и памяти', async () => {
  const messageId = randomUUID()
  const note = snapshot('Раскладка')
  const task = snapshot('Забрать материалы', { area: 'planner' })
  const step = (name: string, result?: unknown, ok = true) => summarizeStep(pool, messageId, { name, ok, result }, timeZone)
  expect(await step('findEntries', { items: [note] })).toMatchObject({ label: 'Проверил заметки' })
  expect(await step('findEntries', { items: [task] })).toMatchObject({ label: 'Проверил ежедневник' })
  expect(await step('findEntries', { items: [] })).toMatchObject({ label: 'Проверил записи' })
  expect(await step('readEntry', { entry: note })).toMatchObject({ label: 'Прочитал заметку' })
  expect(await step('readEntry', { entry: task })).toMatchObject({ label: 'Прочитал запись в ежедневнике' })
  expect(await step('readEntry', undefined, false)).toMatchObject({ label: 'Не удалось прочитать запись' })
  expect(await step('readNote')).toMatchObject({ label: 'Прочитал запись в памяти' })
})
