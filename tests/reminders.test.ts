import { randomUUID } from 'node:crypto'
import { eq, getTableColumns } from 'drizzle-orm'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { PgDialect, type PgSession } from 'drizzle-orm/pg-core'
import { beforeEach, expect, it } from 'vitest'
import type { DataChange } from '../shared/live'
import { db } from '../server/db'
import { chats, entries, journal, sections } from '../server/db/schema'
import { applyPlan, changeEntries, describeCatalog, readEntry, readReminders, respondToReminders, undoGroup } from '../server/engine'
import { useTestDatabase } from './database'
import { groupsBefore0031 } from './legacy-groups'
import { temporaryDatabase } from './temp-db'

const pool = useTestDatabase()
const timeZone = 'Europe/Berlin'
const context = (at = '2026-03-25T13:00Z') => ({
  pool, timeZone, now: new Date(at), source: 'Тест напоминаний', clientId: randomUUID(),
})
const get = (at: string) => readReminders(context(at))
const first = async (at: string) => (await get(at)).items[0]!

// У всего списка один ближайший срок. В каждом примере своя выборка.
beforeEach(async () => { await pool.query('update app.entries set archived = true where not archived') })

it('прошедшие сроки пропускает, а ещё предстоящее начало напоминает ровно в срок', async () => {
  const written = context('2026-03-25T11:56Z') // 12:56 в Берлине
  await changeEntries([
    { op: 'create', title: 'На сегодня', startDate: '2026-03-25', done: false },
    { op: 'create', title: 'Уже идёт', startAt: '2026-03-25T12:50', endAt: '2026-03-25T13:30' },
    { op: 'create', title: 'Начало сейчас', startAt: '2026-03-25T12:56', reminder: 'start' },
    { op: 'create', title: 'Через пять минут', startAt: '2026-03-25T13:01' },
    { op: 'create', title: 'Сигнал совпал с записью', startAt: '2026-03-25T13:11' },
    { op: 'create', title: 'Выбранный срок', startAt: '2026-03-25T13:30', reminder: '1h' },
    { op: 'create', title: 'Успеваем', startAt: '2026-03-25T13:12' },
  ], written)
  expect(await readReminders(written)).toMatchObject({ items: [], nextAt: '2026-03-25T11:57:00.000Z' })
  expect(await get('2026-03-25T12:00:59.999Z')).toMatchObject({
    items: [{ title: 'Успеваем' }], nextAt: '2026-03-25T12:01:00.000Z',
  })
  const { items, nextAt } = await get('2026-03-25T12:30Z')
  expect(items.map(item => [item.title, item.dueAt])).toEqual([
    ['Успеваем', '2026-03-25T11:57:00.000Z'], ['Через пять минут', '2026-03-25T12:01:00.000Z'],
    ['Сигнал совпал с записью', '2026-03-25T12:11:00.000Z'], ['Выбранный срок', '2026-03-25T12:30:00.000Z'],
  ])
  expect(nextAt).toBeNull()
})

it('вместо пропущенного вечера напоминает в 9:00 первого дня периода по местному времени', async () => {
  await changeEntries([
    { op: 'create', title: 'Начало периода', startDate: '2026-03-29', endDate: '2026-04-04', reminder: 'eve' },
  ], context('2026-03-29T06:30Z'))
  expect(await get('2026-03-29T06:59:59.999Z')).toMatchObject({ items: [], nextAt: '2026-03-29T07:00:00.000Z' })
  expect((await first('2026-03-29T07:00Z')).dueAt).toBe('2026-03-29T07:00:00.000Z')
})

it('перенос и смена срока задают новую границу, отмена возвращает исходный показ, закрытие или отсрочку', async () => {
  const { refs: { a: id } } = await changeEntries([
    { op: 'create', ref: 'a', title: 'Пробный запуск', startAt: '2026-03-25T14:00', done: false },
  ], context('2026-03-25T11:30Z'))
  const original = await first('2026-03-25T12:49Z')
  const edit = (at: string, patch: object) => changeEntries([{ op: 'update', id, ...patch }], context(at))
  const changed = await edit('2026-03-25T12:50Z', { reminder: '1h' })
  expect(await get('2026-03-25T12:51Z')).toMatchObject({ items: [], nextAt: '2026-03-25T13:00:00.000Z' })
  await undoGroup(changed.groupId, context('2026-03-25T12:52Z'))
  expect((await first('2026-03-25T12:53Z')).clientId).toBe(original.clientId)
  await respondToReminders({ action: '10m', clientIds: [original.clientId] }, context('2026-03-25T12:53Z'))
  const moved = await edit('2026-03-25T12:54Z', { startAt: '2026-03-25T13:59' })
  expect(await get('2026-03-25T12:55Z')).toMatchObject({ items: [], nextAt: '2026-03-25T12:59:00.000Z' })
  await undoGroup(moved.groupId, context('2026-03-25T12:56Z'))
  expect((await get('2026-03-25T12:58Z')).nextAt).toBe('2026-03-25T13:03:00.000Z')
  const postponed = await first('2026-03-25T13:03Z')
  await respondToReminders({ action: 'dismiss', clientIds: [postponed.clientId] }, context('2026-03-25T13:03Z'))
  const again = await edit('2026-03-25T13:04Z', { startAt: '2026-03-25T14:08' })
  expect((await get('2026-03-25T13:05Z')).nextAt).toBe('2026-03-25T13:08:00.000Z')
  await undoGroup(again.groupId, context('2026-03-25T13:06Z'))
  expect(await get('2026-03-25T13:08Z')).toMatchObject({ items: [], nextAt: null })
  await edit('2026-03-25T13:09Z', { startAt: null, startDate: '2026-03-25' })
  expect(await get('2026-03-26T14:00Z')).toMatchObject({ items: [], nextAt: null })
})

it('сдвиг ветки пропускает прошлое и переносит близкий сигнал на начало. Текст и галочка его не гасят', async () => {
  const { refs } = await changeEntries([
    { op: 'create', ref: 'root', title: 'Программа', startAt: '2026-03-26T13:45', durationMinutes: 45 },
    { op: 'create', ref: 'part', parentId: '$root', title: 'Фрагмент', done: false, startAt: '2026-03-26T14:07' },
    { op: 'create', parentId: '$root', title: 'Завершение', startAt: '2026-03-26T14:25' },
  ], context('2026-03-24T10:00Z'))
  await changeEntries([{ op: 'update', id: refs.root, shiftDays: -1 }], context())
  expect(await readReminders(context())).toMatchObject({ items: [], nextAt: '2026-03-25T13:07:00.000Z' })
  const shown = await first('2026-03-25T13:07Z')
  expect(shown.id).toBe(refs.part)
  await changeEntries([{ op: 'update', id: refs.part, body: 'Новый текст' }], context('2026-03-25T13:08Z'))
  await changeEntries([{ op: 'mark', id: refs.part, done: true }], context('2026-03-25T13:09Z'))
  expect(await get('2026-03-25T13:09Z')).toMatchObject({ items: [], nextAt: '2026-03-25T13:10:00.000Z' })
  await changeEntries([{ op: 'mark', id: refs.part, done: false }], context('2026-03-25T13:11Z'))
  expect((await get('2026-03-25T13:12Z')).items).toMatchObject([
    { title: 'Фрагмент', clientId: shown.clientId }, { title: 'Завершение', dueAt: '2026-03-25T13:10:00.000Z' },
  ])
})

it('все сроки для точного времени, дня и начала периода. Ближайший срок и граница включения', async () => {
  const startAt = '2026-03-29T11:00'
  const startDate = '2026-03-29'
  await changeEntries([
    ...(['start', '5m', '15m', '30m', '1h', '1d', 'off'] as const).map(reminder =>
      ({ op: 'create', title: reminder, startAt, reminder, done: false })),
    { op: 'create', body: 'Событие\nПодробности', startAt },
    { op: 'create', title: 'Период', startDate, endDate: '2026-03-31', done: false },
    { op: 'create', title: 'Утро', startDate, reminder: 'morning' },
    { op: 'create', title: 'Вечер', startDate, reminder: 'eve' },
    { op: 'create', title: 'Без сигнала', startDate, reminder: 'off' },
    { op: 'create', title: 'Нет даты' },
    { op: 'create', title: 'Готово', startAt, done: true },
    { op: 'create', title: 'Материал', area: 'notes' },
  ], context())
  const dayBefore = '2026-03-28T10:00:00.000Z' // 11:00 в обоих днях, между ними 23 часа
  expect(await get('2026-03-28T09:59:59.999Z')).toMatchObject({ items: [], nextAt: dayBefore })
  expect(await get(dayBefore)).toMatchObject({
    items: [{ title: '1d', started: false, dueAt: dayBefore, done: false }], nextAt: '2026-03-28T17:00:00.000Z',
  })
  const { items, nextAt } = await get('2026-03-29T09:00Z')
  expect(nextAt).toBeNull()
  expect(items.map(row => [row.title, row.dueAt])).toEqual([
    ['1d', dayBefore], ['Вечер', '2026-03-28T17:00:00.000Z'],
    ['Период', '2026-03-29T07:00:00.000Z'], ['Утро', '2026-03-29T07:00:00.000Z'],
    ['1h', '2026-03-29T08:00:00.000Z'], ['30m', '2026-03-29T08:30:00.000Z'],
    ['15m', '2026-03-29T08:45:00.000Z'], ['Событие', '2026-03-29T08:45:00.000Z'],
    ['5m', '2026-03-29T08:55:00.000Z'], ['start', '2026-03-29T09:00:00.000Z'],
  ])
  expect(items.every(row => row.started)).toBe(true)
  expect(items.find(row => row.title === 'Событие')?.done).toBeNull()
  const west = await readReminders({ ...context('2026-03-29T12:59Z'), timeZone: 'America/New_York' })
  expect(west.nextAt).toBe('2026-03-29T13:00:00.000Z')
})

it('после перевода часов час до начала остаётся ровно часом. Завтра в 9:00 берётся по местной дате', async () => {
  await changeEntries([{ op: 'create', title: 'Подъём', startAt: '2026-10-25T02:25+01:00', reminder: '1h' }], context())
  const at = '2026-10-25T00:25Z'
  const row = await first(at)
  expect(row).toMatchObject({ started: false, dueAt: '2026-10-25T00:25:00.000Z' })
  await respondToReminders({ action: 'tomorrow', clientIds: [row.clientId] }, context(at))
  expect(await get(at)).toMatchObject({ nextAt: '2026-10-26T08:00:00.000Z', items: [] })
  expect(await first('2026-10-26T08:00Z')).toMatchObject({ id: row.id, started: true })
})

it('меняет дату и тип напоминания, сохраняет «Не напоминать», не принимает несовместимый срок', async () => {
  const { refs: { test: id } } = await changeEntries([
    { op: 'create', ref: 'test', title: 'Репетиция', startDate: '2026-03-26', reminder: 'eve' },
  ], context())
  const read = async () => (await readEntry(id!, context())).entry
  expect((await readReminders(context())).nextAt).toBe('2026-03-25T17:00:00.000Z')
  await changeEntries([{ op: 'update', id, startDate: null, startAt: '2026-03-26T12:00' }], context())
  expect((await read()).reminder).toBeNull()
  expect((await readReminders(context())).nextAt).toBe('2026-03-26T10:45:00.000Z')
  await expect(changeEntries([{ op: 'update', id, reminder: 'eve' }], context())).rejects.toMatchObject({ code: 'VALIDATION' })
  await changeEntries([{ op: 'update', id, reminder: '30m' }, { op: 'update', id, startAt: null, startDate: '2026-03-27' }], context())
  expect((await read()).reminder).toBeNull()
  expect((await readReminders(context())).nextAt).toBe('2026-03-27T08:00:00.000Z')
  await changeEntries([{ op: 'update', id, reminder: 'off' }, { op: 'update', id, startDate: null },
    { op: 'update', id, startAt: '2026-03-27T13:30' }], context())
  expect((await read()).reminder).toBe('off')
  expect((await readReminders(context())).nextAt).toBeNull()
  await changeEntries([{ op: 'update', id, reminder: null }], context())
  expect((await readReminders(context())).nextAt).toBe('2026-03-27T12:15:00.000Z')
  await expect(changeEntries([{ op: 'create', title: 'Нет дня', reminder: '1h' }], context()))
    .rejects.toMatchObject({ code: 'VALIDATION' })
})

it('различает старые кнопки, смену срока и обычную правку, отмена учитывает прежнее закрытие', async () => {
  const at = '2026-03-25T13:45Z'
  const { refs: { a: id } } = await changeEntries([
    { op: 'create', ref: 'a', title: 'Показ', startAt: '2026-03-25T15:00' },
  ], context())
  const close = { action: 'dismiss', clientIds: [(await first(at)).clientId] }
  await respondToReminders(close, context(at))
  await changeEntries([{ op: 'update', id, title: 'Генеральный показ', expectedVersion: 1 }], context(at))
  expect((await get(at)).items).toEqual([])
  const switched = await changeEntries([{ op: 'update', id, reminder: '5m', expectedVersion: 2 }], context('2026-03-25T13:47Z'))
  const later = '2026-03-25T13:55Z'
  const next = await first(later)
  expect(next.clientId).not.toEqual(close.clientIds[0])
  expect(next.dueAt).toBe('2026-03-25T13:55:00.000Z')
  await respondToReminders(close, context(later))
  expect(await first(later)).toEqual(next)
  await undoGroup(switched.groupId, context(later))
  expect((await get(later)).items).toEqual([])
  expect((await readEntry(id!, context(later))).entry).toMatchObject({ reminder: null, version: 4 })
  await changeEntries([{ op: 'update', id, shiftDays: 1 }], context(later))
  expect((await get(later)).nextAt).toBe('2026-03-26T13:45:00.000Z')
  await changeEntries([{ op: 'update', id, shiftDays: -1 }], context(later))
  const restored = await first('2026-03-25T14:00Z')
  expect(restored.dueAt).toBe('2026-03-25T14:00:00.000Z')
  expect(restored.clientId).not.toBe(close.clientIds[0])
})

it('одновременные отсрочки, повтор и запоздалое закрытие из другого окна не создают новую правку и не гасят следующий показ', async () => {
  const at = '2026-03-25T13:00Z'
  const { entries } = await changeEntries([{ op: 'create', title: 'Чтение', startAt: '2026-03-25T14:05' }], context('2026-03-25T12:30Z'))
  const original = await db(pool).select().from(journal)
  const { clientId } = await first(at)
  const events: DataChange[] = []
  const ctx = { ...context(at), onCommit: (event: DataChange) => events.push(event) }
  const action = { action: '10m', clientIds: [clientId] }
  await Promise.all([respondToReminders(action, ctx), respondToReminders(action, ctx)])
  expect(events).toEqual([{ targets: ['reminders'] }])
  expect(await get(at)).toMatchObject({ items: [], nextAt: '2026-03-25T13:10:00.000Z' })
  const later = '2026-03-25T13:10Z'
  const newId = (await first(later)).clientId
  await respondToReminders(action, context(later))
  await respondToReminders({ action: 'dismiss', clientIds: [clientId] }, context(later))
  expect(newId).not.toEqual(clientId)
  expect((await first(later)).clientId).toBe(newId)
  const answer = (mode: string) => respondToReminders({ action: mode, clientIds: [newId] }, context(later))
  await Promise.all([answer('1h'), answer('tomorrow')])
  const result = await get(later)
  expect(result.items).toEqual([])
  expect(['2026-03-25T14:10:00.000Z', '2026-03-26T08:00:00.000Z']).toContain(result.nextAt)
  expect((await readEntry(entries[0]!.id, context())).entry.version).toBe(1)
  expect(await db(pool).select().from(journal)).toEqual(original)
})

it('отложенный сигнал вложенного дела остаётся при правке текста, смена времени ветки и отмена меняют срок всей ветки', async () => {
  const { refs } = await changeEntries([
    { op: 'create', title: 'Смена', startDate: '2026-03-25', ref: 'root', reminder: 'off' },
    { op: 'create', parentId: '$root', title: 'Сборка', startAt: '2026-03-25T14:00', ref: 'child', done: false },
  ], context('2026-03-25T12:30Z'))
  const { clientId } = (await readReminders(context())).items[0]!
  await respondToReminders({ action: '1h', clientIds: [clientId] }, context())
  await changeEntries([{ op: 'update', id: refs.child, body: 'Вторая часть' }], context())
  const { groupId } = await changeEntries([{ op: 'update', id: refs.root, shiftDays: 1 }], context())
  expect((await readReminders(context())).nextAt).toBe('2026-03-26T12:45:00.000Z')
  expect(await db(pool).select().from(journal).where(eq(journal.groupId, groupId))).toHaveLength(2)
  await undoGroup(groupId, context())
  expect((await readReminders(context())).nextAt).toBe('2026-03-25T14:00:00.000Z')
  await changeEntries([{ op: 'mark', id: refs.child, done: true }], context())
  expect(await get('2026-03-25T14:20Z')).toMatchObject({ items: [], nextAt: null })
  await changeEntries([{ op: 'mark', id: refs.child, done: false }], context())
  const when = '2026-03-25T14:21Z'
  const due = await first(when)
  expect(due.id).toBe(refs.child)
  const deleted = await changeEntries([{ op: 'delete', id: refs.root }], context())
  expect(await get(when)).toMatchObject({ items: [], nextAt: null })
  await undoGroup(deleted.groupId, context())
  expect((await first(when)).clientId).toBe(due.clientId)
})

it('при переносе в заметки удаляется срок, отмена возвращает его. Заметкам срок запрещён и в базе', async () => {
  const { refs } = await changeEntries([
    { op: 'create', title: 'Ветка', reminder: 'off', ref: 'top' },
    { op: 'create', title: 'Лист', parentId: '$top', startDate: '2026-03-26', reminder: 'eve', ref: 'child' },
  ], context())
  const move = { op: 'move', id: refs.top, parentId: null, area: 'notes' }
  await expect(changeEntries([move], context())).rejects.toMatchObject({ code: 'VALIDATION' })
  const result = await changeEntries([{ op: 'update', id: refs.child, startDate: null }, move], context())
  for (const id of Object.values(refs)) {
    expect((await readEntry(id, context())).entry).toMatchObject({ area: 'notes', reminder: null })
    await expect(changeEntries([{ op: 'update', id, reminder: 'off' }], context())).rejects.toMatchObject({ code: 'VALIDATION' })
    await expect(pool.query("update app.entries set reminder = 'off' where id = $1", [id])).rejects.toMatchObject({ code: '23514' })
  }
  expect((await readReminders(context())).nextAt).toBeNull()
  await undoGroup(result.groupId, context())
  expect((await readEntry(refs.top!, context())).entry).toMatchObject({ area: 'planner', reminder: 'off' })
  expect((await readReminders(context())).nextAt).toBe('2026-03-25T17:00:00.000Z')
})

it('чат раздела меняет срок только у своих записей, чужой ID отклоняет весь план', async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Проект А', ref: 'a' }, { op: 'createSection', name: 'Проект Б', ref: 'b' },
  ], context())
  const { notes } = await describeCatalog({ pool })
  const [chat, other] = await db(pool).insert(chats).values([
    { sectionId: refs.a, title: 'Черновик' }, { sectionId: notes!.id, title: 'Дерево' },
  ]).returning()
  const { refs: ids } = await changeEntries([
    { op: 'create', ref: 'a', labelSectionId: refs.a, startDate: '2026-03-27', title: 'Первая' },
    { op: 'create', ref: 'b', labelSectionId: refs.b, startDate: '2026-03-28', title: 'Вторая' },
  ], context())
  const scope = { chatId: chat!.id, sectionId: refs.a! }
  const due = await first('2026-03-29T12:00Z')
  await expect(readReminders({ ...context(), scope })).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  await expect(respondToReminders({ action: 'dismiss', clientIds: [due.clientId] }, { ...context(), scope }))
    .rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  const foreign = { op: 'update', id: ids.b, reminder: 'off' }
  const own = { op: 'update', id: ids.a, reminder: 'eve' }
  await expect(changeEntries([own, foreign], { ...context(), scope })).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  await expect(changeEntries([own], { ...context(), scope: { chatId: other!.id, sectionId: notes!.id } }))
    .rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  expect((await readEntry(ids.a!, context())).entry.version).toBe(1)
  await changeEntries([own], { ...context(), scope })
  expect((await readEntry(ids.b!, context())).entry).toMatchObject({ reminder: null, version: 1 })
  expect((await readReminders(context())).nextAt).toBe('2026-03-26T17:00:00.000Z')
})

it('миграция с 0021 не поднимает старые сигналы, сохраняет будущие, версии и прежние снимки', async () => {
  const temp = temporaryDatabase()
  const config = { migrationsFolder: './drizzle' }
  const files = readMigrationFiles(config)
  try {
    await temp.create()
    const database = db(temp.pool)
    const session = database._.session as PgSession
    const dialect = new PgDialect()
    await dialect.migrate(files.slice(0, 22), session, config)
    await temp.pool.query(`insert into app.entries (title, start_date, done, version)
      select 'Ранее ' || i, current_date - i, false, 4 from generate_series(1, 200) i`)
    await temp.pool.query(`insert into app.entries (title, start_at) values
      ('Срок пока в будущем', now() + interval '2 hours'),
      ('Срок уже прошёл, начало ещё впереди', now() + interval '5 minutes')`)
    const {
      reminder: _setting, reminderSetAt: _setAt, reminderVersion: _rev, pinned: _pinned, template: _template, editedAt: _editedAt, related: _related,
      important: _important, tags: _tags, dueDate: _dueDate, shelvedAt: _shelvedAt, color: _color, ...legacy
    } = getTableColumns(entries)
    const [old] = await database.select(legacy).from(entries).where(eq(entries.title, 'Ранее 2'))
    const [planner] = await database.select().from(sections).where(eq(sections.builtin, 'planner'))
    const [edit] = await database.insert(groupsBefore0031).values({
      clientId: randomUUID(), source: 'Прежняя правка', schemaVersion: 0, refs: {},
    }).returning()
    await temp.pool.query(`insert into app.journal (group_id, position, kind, parent_id, before, after)
      values ($1, 0, 'entry', $2, $3, $4)`, [edit!.id, planner!.id, { ...old, version: 3, title: 'До правки' }, old])
    await dialect.migrate(files, session, config)
    const clock = { pool: temp.pool, timeZone: 'Pacific/Kiritimati', now: new Date() }
    const current = await readReminders(clock)
    expect(current.items).toEqual([])
    expect(Date.parse(current.nextAt!) - clock.now.getTime()).toBeGreaterThan(100 * 60_000)
    const next = await readReminders({ ...clock, now: new Date(clock.now.getTime() + 3 * 3600_000) })
    expect(next.items.map(item => item.title)).toEqual(['Срок пока в будущем'])
    await undoGroup(edit!.id, { ...context(), ...clock })
    expect((await readEntry(old!.id, clock)).entry).toMatchObject({ title: 'До правки', reminder: null, version: 5 })
    expect((await readReminders(clock)).items).toEqual([])
    const { rows } = await temp.pool.query("select id, version from app.entries where title = 'Ранее 1'")
    expect(rows[0].version).toBe(4)
    await changeEntries([{ op: 'update', id: rows[0].id, startAt: clock.now.toISOString(), startDate: null }], { ...context(), ...clock })
    expect((await readReminders(clock)).items).toEqual([])
    const future = new Date(clock.now.getTime() + 5 * 60_000)
    await changeEntries([{ op: 'update', id: rows[0].id, startAt: future.toISOString() }], { ...context(), ...clock })
    expect((await readReminders(clock)).nextAt).toBe(future.toISOString())
    expect((await readReminders({ ...clock, now: future })).items.map(item => item.id)).toEqual([rows[0].id])
  }
  finally { await temp.close() }
})
