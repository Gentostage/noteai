import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { beforeAll, expect, it } from 'vitest'
import type { ChatScope } from '../shared/chat'
import { db } from '../server/db'
import { chats, entries, journal, messages } from '../server/db/schema'
import { applyPlan, changeEntries, describeCatalog, findEntries, readEntry, undoGroup, undoMessage } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const database = db(pool)
const context = (scope?: ChatScope) => ({ pool, clientId: randomUUID(), source: 'Ежедневник', timeZone: 'Europe/Moscow', scope })
const denied = { code: 'SCOPE_VIOLATION' }
let one: ChatScope, two: ChatScope, main: ChatScope, planner: ChatScope
let local: string, foreign: string, global: string

async function chat(sectionId: string | null) {
  const [chat] = await database.insert(chats).values({ sectionId, title: 'Пробный чат' }).returning()
  return { sectionId, chatId: chat!.id }
}

beforeAll(async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Школа', ref: 'a' }, { op: 'createSection', name: 'Театр', ref: 'b' },
  ], context())
  const catalog = await describeCatalog({ pool })
  one = await chat(refs.a!)
  two = await chat(refs.b!)
  planner = await chat(catalog.planner!.id)
  main = await chat(null)
  const data = await changeEntries([
    { op: 'create', labelSectionId: refs.a, title: 'Редкие образы', ref: 'a' },
    { op: 'create', labelSectionId: refs.b, title: 'Редкие декорации', ref: 'b' },
    { op: 'create', title: 'Редкие детали', ref: 'c' },
  ], context(main))
  local = data.refs.a!
  foreign = data.refs.b!
  global = data.refs.c!
})

it('быстрая запись остаётся в своей области при подмене назначения, чужой метке и устаревшей версии', async () => {
  const { entries: [row] } = await changeEntries([{ op: 'create', quick: true, body: 'Короткий список' }], context(one))
  const id = row!.id
  await expect(changeEntries([{ op: 'keep', area: 'notes', id }], context(planner))).rejects.toMatchObject(denied)
  await expect(changeEntries([{ op: 'archiveQuick', id }], context(two))).rejects.toMatchObject(denied)
  await changeEntries([{ op: 'update', id, expectedVersion: row!.version, body: 'Исправленный список' }], context(one))
  await expect(changeEntries([{ op: 'keep', area: 'notes', id, expectedVersion: row!.version }], context(one)))
    .rejects.toMatchObject({ code: 'CONFLICT' })
  expect((await readEntry(id, context(one))).entry).toMatchObject({
    area: 'planner', body: 'Исправленный список', labelSectionId: one.sectionId, expiresAt: expect.any(String),
  })
})

it('создаёт дерево с локальными ссылками атомарно, считает только прямые дела и не отмечает потомков', async () => {
  const before = await describeCatalog({ pool })
  const commands = [
    { op: 'create', ref: 'root', title: 'Встреча редакции', done: false },
    { op: 'create', ref: 'first', parentId: '$root', title: 'Созвать авторов', done: true },
    { op: 'create', parentId: '$first', title: 'Разослать письма', done: true },
    { op: 'create', ref: 'second', parentId: '$root', title: 'Купить блокноты', done: false },
    { op: 'create', parentId: '$root', title: 'Чай', done: false },
    { op: 'create', parentId: '$root', title: 'Адрес', body: 'Лесной переулок' },
  ]
  const request = context(one)
  const saved = await changeEntries(commands, request)
  const { root, second } = saved.refs
  expect(await changeEntries(commands, request)).toEqual(saved)
  const detail = await readEntry(root!, context(main))
  expect(detail.entry).toMatchObject({ childCount: 4, taskCount: 3, doneCount: 1, labelSectionId: one.sectionId, version: 1 })
  expect(detail.children.map(c => c.title)).toEqual(['Созвать авторов', 'Купить блокноты', 'Чай', 'Адрес'])
  expect(detail.children.every(c => c.labelSectionId === one.sectionId)).toBe(true)
  expect((await readEntry(second!, context(planner))).path).toEqual([{ id: root, title: 'Встреча редакции' }])
  await changeEntries([{ op: 'mark', id: root, done: true, expectedVersion: 1 }], context(one))
  expect((await readEntry(root!, context(one))).entry).toMatchObject({ done: true, doneCount: 1 })
  expect((await readEntry(second!, context())).entry.done).toBe(false)
  expect((await describeCatalog({ pool })).schemaVersion).toBe(before.schemaVersion)
  await expect(changeEntries([
    { op: 'update', id: second, title: 'Нельзя сохранить' },
    { op: 'update', id: root, expectedVersion: 1, title: 'Старая версия' },
  ], context(one))).rejects.toMatchObject({ code: 'CONFLICT' })
  expect((await readEntry(second!, context())).entry.title).toBe('Купить блокноты')
})

it('различает версии, проверяет вложенность при переносе и не создаёт цикл', async () => {
  const rows = Array.from({ length: 5 }, (_, i) => ({
    op: 'create', ref: 'row' + i, title: 'Уровень ' + i, parentId: i ? '$row' + (i - 1) : null,
  }))
  const { refs } = await changeEntries(rows, context())
  expect((await readEntry(refs.row4!, context())).path).toHaveLength(4)
  await expect(changeEntries([{ op: 'create', title: 'Шестой', parentId: refs.row4 }], context()))
    .rejects.toMatchObject({ code: 'DEPENDENCY' })
  await expect(changeEntries([{ op: 'move', id: refs.row0, parentId: refs.row3 }], context()))
    .rejects.toMatchObject({ code: 'VALIDATION' })
  await expect(changeEntries([{ op: 'move', id: refs.row0, parentId: global }], context()))
    .rejects.toMatchObject({ code: 'DEPENDENCY' })
  await expect(changeEntries([{ op: 'create', title: 'Без родителя', parentId: '$notYet' }], context()))
    .rejects.toMatchObject({ code: 'VALIDATION' })
  await expect(changeEntries([{ op: 'create', ref: 'r', title: 'Проба' }, { op: 'create', ref: 'r', title: 'Проба' }], context()))
    .rejects.toMatchObject({ code: 'VALIDATION' })
  expect((await readEntry(refs.row0!, context())).entry).toMatchObject({ parentId: null, version: 1 })
})

it('порядок и метка меняются вместе с веткой, перемещение и удаление ветки отменяются', async () => {
  const { refs } = await changeEntries([
    { op: 'create', ref: 'a', title: 'Первая', parentId: local },
    { op: 'create', ref: 'b', title: 'Вторая', parentId: local },
    { op: 'create', ref: 'c', title: 'Часть', parentId: '$b' },
  ], context(one))
  const reordered = await changeEntries([{ op: 'move', id: refs.b, parentId: local, beforeId: refs.a }], context(one))
  expect((await readEntry(local, context())).children.map(c => c.id)).toEqual([refs.b, refs.a])
  await undoGroup(reordered.groupId, context())
  expect((await readEntry(local, context())).children.map(c => c.id)).toEqual([refs.a, refs.b])
  const moved = await changeEntries([{ op: 'move', id: refs.b, parentId: foreign }], context(planner))
  expect((await readEntry(refs.c!, context(two))).entry.labelSectionId).toBe(two.sectionId)
  await expect(readEntry(refs.c!, context(one))).rejects.toMatchObject(denied)
  await undoGroup(moved.groupId, context())
  const relabel = await changeEntries([{ op: 'update', id: local, labelSectionId: two.sectionId }], context(main))
  expect((await readEntry(refs.c!, context(two))).entry.labelSectionId).toBe(two.sectionId)
  await undoGroup(relabel.groupId, context())
  const deleted = await changeEntries([{ op: 'delete', id: refs.b }], context(one))
  for (const id of [refs.b, refs.c]) await expect(readEntry(id!, context())).rejects.toMatchObject({ code: 'NOT_FOUND' })
  await undoGroup(deleted.groupId, context())
  expect((await readEntry(refs.c!, context(one))).path.map(p => p.id)).toEqual([local, refs.b])
  expect((await readEntry(local, context())).children.map(c => c.id)).toEqual([refs.a, refs.b])
})

it('отмена не оставляет новую подзапись без родителя и не откатывает последующую правку', async () => {
  const first = await changeEntries([{ op: 'create', title: 'Уточнить этапы', ref: 'item' }], context())
  const id = first.refs.item!
  const child = await changeEntries([{ op: 'create', parentId: id, title: 'Уточнить объём' }], context())
  await expect(undoGroup(first.groupId, context())).rejects.toMatchObject({ code: 'DEPENDENCY' })
  await changeEntries([{ op: 'update', id: child.entries[0]!.id, title: 'Согласовать объём' }], context())
  await expect(undoGroup(child.groupId, context())).rejects.toMatchObject({ code: 'CONFLICT' })
  expect((await readEntry(id, context())).children[0]!.title).toBe('Согласовать объём')
})

it('поиск, чтение и вложенная ссылка никогда не открывают чужой раздел', async () => {
  expect((await findEntries({ query: 'редкий' }, context(one))).items.map(e => e.id)).toEqual([local])
  for (const scope of [main, planner]) expect((await findEntries({ query: 'редкий' }, context(scope))).items).toHaveLength(3)
  for (const id of [foreign, global, randomUUID()]) {
    await expect(readEntry(id, context(one))).rejects.toMatchObject(denied)
    await expect(findEntries({ parentId: id }, context(one))).rejects.toMatchObject(denied)
  }
  for (const labelSectionId of [two.sectionId, null]) await expect(findEntries({ labelSectionId }, context(one))).rejects.toMatchObject(denied)
})

it.each(['create', 'update', 'move', 'mark', 'delete', 'keep', 'restore', 'parent', 'label', 'before', 'nested'])(
  'не даёт подставить чужой ID в %s', async (op) => {
    const commands: Record<string, object> = {
      create: { op: 'create', title: 'Скрытый пункт', labelSectionId: two.sectionId },
      update: { op: 'update', id: foreign, title: 'Переписано' },
      move: { op: 'move', id: local, parentId: foreign },
      mark: { op: 'mark', id: foreign, done: true },
      delete: { op: 'delete', id: foreign },
      keep: { op: 'keep', id: foreign },
      restore: { op: 'restore', id: foreign },
      parent: { op: 'create', title: 'Скрытый пункт', parentId: foreign },
      label: { op: 'update', id: local, labelSectionId: null },
      before: { op: 'move', id: local, parentId: null, beforeId: foreign },
      nested: { op: 'move', id: '$child', parentId: foreign },
    }
    await expect(changeEntries([
      { op: 'create', ref: 'child', title: 'Откатить целиком' }, commands[op],
    ], context(one))).rejects.toMatchObject(denied)
    expect((await findEntries({ query: 'Откатить целиком' }, context())).items).toEqual([])
    expect((await readEntry(foreign, context(two))).entry).toMatchObject({ title: 'Редкие декорации', done: null })
  },
)

it('проверяет метки заново при повторе запроса и при отмене сообщения из раздела', async () => {
  const [message] = await database.insert(messages).values({ chatId: one.chatId, clientId: randomUUID(), role: 'user', text: 'Эскиз', status: 'done' }).returning()
  const request = { ...context(one), messageId: message!.id }
  const commands = [{ op: 'create', ref: 'detail', title: 'Подпись к эскизу' }]
  const { refs } = await changeEntries(commands, request)
  await changeEntries([{ op: 'update', id: refs.detail, labelSectionId: two.sectionId }], context(main))
  await expect(changeEntries(commands, request)).rejects.toMatchObject(denied)
  await expect(undoMessage(message!.id, context(one))).rejects.toMatchObject(denied)
  expect((await readEntry(refs.detail!, context(two))).entry.title).toBe('Подпись к эскизу')
})

it('объединяет автосохранения, подтверждает повтор по clientId и распознаёт конкурирующую правку', async () => {
  const { entries: [row] } = await changeEntries([{ op: 'create', title: 'Черновик' }], context())
  const editId = randomUUID()
  const id = row!.id
  const draft = { ...context(), editId }
  const write = [{ op: 'update', id, expectedVersion: 1, body: 'Промежуточный текст' }]
  const first = await changeEntries(write, draft)
  const latest = await changeEntries([{ op: 'update', id, expectedVersion: 2, body: 'Готовый текст' }], { ...context(), editId })
  expect(latest.groupId).toBe(first.groupId)
  expect(latest.entries[0]!.version).toBe(3)
  expect(await changeEntries(write, draft)).toEqual(first)
  expect(await database.select().from(journal).where(eq(journal.groupId, first.groupId))).toMatchObject([
    { before: { body: '', version: 1 }, after: { body: 'Готовый текст', version: 3 } },
  ])
  await undoGroup(first.groupId, context())
  expect((await readEntry(id, context())).entry.body).toBe('')
  const concurrent = await Promise.allSettled(['Первая', 'Вторая'].map(body =>
    changeEntries([{ op: 'update', id, expectedVersion: 4, body }], context())))
  expect(concurrent.filter(r => r.status === 'fulfilled')).toHaveLength(1)
  expect(concurrent.find(r => r.status === 'rejected')).toMatchObject({ reason: { code: 'CONFLICT' } })
})

it('даты и моменты не смешиваются в команде и БД, поиск включает пересечение периодов', async () => {
  const { refs } = await changeEntries([
    { op: 'create', ref: 'm', title: 'Мастерская', startAt: '2027-01-03T00:30', endAt: '2027-01-04T08:30', done: false },
    { op: 'create', ref: 'a', title: 'Встреча', startDate: '2027-01-01', endDate: '2027-01-03' },
  ], context())
  expect((await readEntry(refs.m!, context())).entry.startAt).toBe('2027-01-02T21:30:00.000Z')
  const day = { from: '2027-01-03', to: '2027-01-03' }
  expect((await findEntries(day, context())).items.map(e => e.id)).toEqual([refs.m, refs.a])
  expect((await findEntries({ ...day, state: 'open' }, context())).items.map(e => e.id)).toEqual([refs.m])
  for (const data of [{ startDate: '2027-01-04', endDate: '2027-01-03' }, { endAt: '2027-01-04T10:00' },
    { startAt: '2027-01-04T10:00', startDate: '2027-01-04' }, { body: 'о'.repeat(100001) }]) {
    await expect(changeEntries([{ op: 'create', title: 'Одна дата', ...data }], context())).rejects.toMatchObject({ code: 'VALIDATION' })
  }
  await expect(database.insert(entries).values({ title: 'Два начала', startDate: '2027-01-03', startAt: new Date().toISOString() }))
    .rejects.toMatchObject({ cause: { code: '23514' } })
})
