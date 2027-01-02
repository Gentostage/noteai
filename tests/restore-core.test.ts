import { randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { eq, sql } from 'drizzle-orm'
import { expect, it } from 'vitest'
import { db } from '../server/db'
import { entries, sections } from '../server/db/schema'
import { applyPlan, changeEntries, describeCatalog, readReminders, undoGroup } from '../server/engine'
import { table } from '../server/engine/names'
import { replaceArchive } from '../server/restore'
import { availableBackups, currentGeneration } from '../server/restore/backups'
import { capture, context, pack, privateStore, replace, settings, signal } from './restore-fixture'
import { withTemporaryDatabase } from './temp-db'

const root = privateStore()

it.each([4, 5])('восстанавливает запись из формата %i с пустым списком вложений', formatVersion => withTemporaryDatabase(async (pool) => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Пробный', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Листы', ref: 'collection' },
    { op: 'createRecord', collectionId: '$collection', values: {}, ref: 'record' },
  ], context(pool))
  const { data, parts } = await capture(pool)
  await replace(pool, await pack({ ...data, formatVersion }, parts))
  expect((await db(pool).execute(sql`select id, file_ids from ${table(refs.collection!)}`)).rows)
    .toEqual([{ id: refs.record, file_ids: [] }])
  expect((await capture(pool)).data).toEqual({ ...data, exportedAt: expect.any(String) })
}))

it('читает прежний экспорт, сохраняет обязательность при следующем переносе и отвергает пустые значения', () =>
  withTemporaryDatabase(async (pool) => {
    // Подлинный noteai.json с вымышленными данными из версии 612c1b8 до появления признака.
    const old = JSON.parse(await readFile('tests/fixtures/export-0024.json', 'utf8'))
    await replace(pool, await pack(old))
    const [{ id, collectionId }] = old.fields
    expect((await describeCatalog({ pool })).fields).toMatchObject([{ id, required: false, inside: null }])
    await applyPlan([
      { op: 'updateRecord', collectionId, recordId: old.records[0].id, values: { [id]: 'Пурпурный' } },
      { op: 'setFieldRequired', fieldId: id, required: true },
    ], context(pool))
    const current = await capture(pool)
    expect(current.data.fields).toMatchObject([{ id, required: true }])
    await applyPlan([{ op: 'setFieldRequired', fieldId: id, required: false }], context(pool))
    await replace(pool, current.bytes)
    expect((await describeCatalog({ pool })).fields).toMatchObject([{ id, required: true }])
    current.data.records[0].values[id] = '   '
    await expect(replace(pool, await pack(current.data))).rejects.toThrow('Оттенок')
    expect((await capture(pool)).data.records[0].values[id]).toBe('Пурпурный')
  }))

it('восстанавливает пустую базу, отменяет замену и оставляет вход и настройки сервера на месте', () =>
  withTemporaryDatabase(async (pool) => {
    const archive = await capture(pool)
    await pool.query("insert into app.sessions (token_hash,expires_at) values ('check-session',now()+interval '1 day')")
    await pool.query("insert into app.credentials (password_hash) values ('test-only')")
    const { refs } = await applyPlan([
      { op: 'createSection', name: 'Пробный', ref: 's' },
      { op: 'createCollection', sectionId: '$s', name: 'Измерения', ref: 't' },
      { op: 'addField', collectionId: '$t', name: 'Длина', type: 'integer', ref: 'length' },
      { op: 'createRecord', collectionId: '$t', values: { $length: 6 } },
    ], context(pool))
    const previous = await capture(pool)
    const exists = async () => (await db(pool).select().from(sections).where(eq(sections.id, refs.s!))).length === 1
    const result = await replace(pool, archive.bytes)
    expect(await exists()).toBe(false)
    expect(await availableBackups(pool)).toEqual([result.backup])
    expect(await currentGeneration(pool)).toBe(result.generation)
    expect((await capture(pool)).data).toEqual({ ...archive.data, exportedAt: expect.any(String) })
    const reversed = await replaceArchive(settings(pool), result.backup.id, signal())
    expect(await exists()).toBe(true)
    expect((await capture(pool)).data).toEqual({ ...previous.data, exportedAt: expect.any(String) })
    expect((await pool.query('select * from app.journal')).rowCount).toBe(0)
    expect((await pool.query('select token_hash, password_hash from app.sessions, app.credentials')).rows)
      .toEqual([{ token_hash: 'check-session', password_hash: 'test-only' }])
    const copies = await availableBackups(pool)
    expect(copies).toEqual([reversed.backup, result.backup])
    expect(await availableBackups(pool, new Date(Date.parse(result.backup.expiresAt) - 1))).toHaveLength(2)
    expect(await availableBackups(pool, new Date(result.backup.expiresAt))).toEqual([reversed.backup])
    expect(await readdir(join(root(), '.restore'))).toEqual([reversed.backup.id + '.zip'])
    expect(await availableBackups(pool, new Date(reversed.backup.expiresAt))).toEqual([])
    expect(await readdir(join(root(), '.restore'))).toEqual([])
    expect(await currentGeneration(pool)).toBe(reversed.generation)
    await expect(replaceArchive(settings(pool), reversed.backup.id, signal())).rejects.toMatchObject({ code: 'NOT_FOUND' })
  }))

it('после удаления цели архивной ссылки копию можно вернуть, соседняя связь остаётся на месте', () =>
  withTemporaryDatabase(async (pool) => {
    const empty = await capture(pool)
    const { refs } = await applyPlan([
      { op: 'createSection', name: 'Порядок', ref: 's' },
      { op: 'createCollection', sectionId: '$s', name: 'Шаги', ref: 't' },
      { op: 'addField', collectionId: '$t', name: 'Номер', type: 'integer', ref: 'n' },
      { op: 'addField', collectionId: '$t', name: 'Дальше', type: 'link', targetCollectionId: '$t', ref: 'link' },
      { op: 'createRecord', collectionId: '$t', values: { $n: 3 }, ref: 'gone' },
      { op: 'createRecord', collectionId: '$t', values: { $n: 2, $link: '$gone' }, ref: 'next' },
      { op: 'createRecord', collectionId: '$t', values: { $n: 1, $link: '$next' }, ref: 'first' },
    ], context(pool))
    const hidden = await applyPlan([
      { op: 'deleteRecord', collectionId: refs.t, recordId: refs.first, expectedVersion: 1 },
      { op: 'deleteRecord', collectionId: refs.t, recordId: refs.next, expectedVersion: 1 },
    ], context(pool))
    await applyPlan([
      { op: 'archiveField', fieldId: refs.link },
      { op: 'deleteRecord', collectionId: refs.t, recordId: refs.gone, expectedVersion: 1 },
    ], context(pool))
    await undoGroup(hidden.groupId, context(pool))
    const { backup } = await replace(pool, empty.bytes)
    await replaceArchive(settings(pool), backup.id, signal())
    const { data } = await capture(pool)
    expect(data.records).toHaveLength(2)
    expect(data.records).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: refs.first, values: { [refs.n!]: 1, [refs.link!]: refs.next } }),
      expect.objectContaining({ id: refs.next, values: { [refs.n!]: 2, [refs.link!]: null } }),
    ]))
  }))

it('читает формат первого экспорта без последующих добавлений и не показывает просроченные напоминания', () =>
  withTemporaryDatabase(async (pool) => {
    const note = randomUUID()
    await changeEntries([{ op: 'create', title: 'Выступление', startAt: '2021-06-11T09:00:00Z' }],
      { ...context(pool), now: new Date('2021-06-09') })
    await db(pool).insert(entries).values({ id: note, title: 'Набор', body: 'Содержимое', area: 'notes' })
    const { data } = await capture(pool)
    data.formatVersion = 1
    delete data.reminders
    delete data.messageFiles
    delete data.photoPlans
    delete data.computed
    for (const item of data.entries) {
      delete item.reminder
      delete item.reminderVersion
      delete item.reminderSetAt
    }
    await replace(pool, await pack(data))
    expect((await readReminders(settings(pool))).items).toEqual([])
    expect((await capture(pool)).data.entries).toContainEqual(expect.objectContaining({
      id: note, body: 'Содержимое', reminder: null, reminderSetAt: null, reminderVersion: 1,
    }))
  }))

it('читает время напоминаний в записи первого формата', () => withTemporaryDatabase(async (pool) => {
  const { refs } = await changeEntries([{ op: 'create', title: 'Репетиция', startAt: '2021-06-11T09:00:00Z', ref: 'e' }],
    { ...context(pool), now: new Date('2021-06-09') })
  await pool.query(`insert into app.entry_reminders (entry_id, reminder_version, handled_at, snoozed_until)
    select id, reminder_version, '2021-06-10 08:15:30.123456+00', '2021-06-10 09:00:00+00' from app.entries where id = $1`, [refs.e])
  const { data } = await capture(pool)
  const expected = structuredClone(data.reminders)
  data.formatVersion = 1
  delete data.computed
  data.reminders = [{ entryId: refs.e, handledAt: '2021-06-10 08:15:30.123456+00', snoozedUntil: '2021-06-10 09:00:00+00' }]
  await replace(pool, await pack(data))
  expect((await capture(pool)).data.reminders).toEqual(expected)
  data.reminders[0].handledAt = '2021-06-10 08:15'
  await expect(replace(pool, await pack(data))).rejects.toThrow('reminders')
}))
