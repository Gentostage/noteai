import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { expect, it } from 'vitest'
import { db } from '../server/db'
import { applyPlan, runQuery, undoGroup } from '../server/engine'
import { column, currencyColumn, relationTable, table } from '../server/engine/names'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const context = () => ({ pool, clientId: randomUUID(), source: 'Тест коллекции' })

it('хранит деньги и дроби без потери точности, дату без времени и момент UTC', async () => {
  const { refs, groupId } = await applyPlan([
    { op: 'createSection', name: 'Студия', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Аренда', ref: 'c' },
    { op: 'addField', collectionId: '$c', name: 'Ставка', type: 'money', ref: 'amount' },
    { op: 'addField', collectionId: '$c', name: 'Доля', type: 'decimal', ref: 'share' },
    { op: 'addField', collectionId: '$c', name: 'День', type: 'date', ref: 'day' },
    { op: 'addField', collectionId: '$c', name: 'Начало', type: 'datetime', ref: 'start' },
    { op: 'addField', collectionId: '$c', name: 'Свет', type: 'boolean', ref: 'light' },
    { op: 'addField', collectionId: '$c', name: 'Часы', type: 'integer', ref: 'hours', unit: 'ч' },
    { op: 'createRecord', collectionId: '$c', ref: 'r', values: {
      $amount: { amount: '9007199254740993.09', currency: 'EUR' }, $share: '0.00000000000000001',
      $day: '2026-03-20', $start: '2026-03-20T01:15:00+03:00', $light: false, $hours: 0,
    } },
    { op: 'createRecord', collectionId: '$c', values: { $amount: { amount: '0.01', currency: 'EUR' } } },
  ], context())
  const { rows } = await runQuery({
    collectionId: refs.c,
    aggregates: [{ key: 'total', op: 'sum', field: { fieldId: refs.amount } }],
  }, { pool })
  expect(rows).toEqual([{ total: { amount: '9007199254740993.10', currency: 'EUR' } }])
  const journal = await pool.query('select after from app.journal where group_id = $1 and position = 8', [groupId])
  expect(journal.rows[0].after.values).toEqual({
    [refs.amount!]: { amount: '9007199254740993.09', currency: 'EUR' },
    [refs.share!]: '0.00000000000000001', [refs.day!]: '2026-03-20', [refs.start!]: '2026-03-19T22:15:00+00:00',
    [refs.light!]: false, [refs.hours!]: 0,
  })
  for (const [fieldId, invalid] of [
    [refs.amount!, { amount: 1.1, currency: 'EUR' }], [refs.share!, 1],
    [refs.start!, '2026-03-20T01:00:00'], [refs.day!, '2026-02-31'], [refs.hours!, '0'],
  ] as const) {
    await expect(applyPlan([{ op: 'createRecord', collectionId: refs.c, values: { [fieldId]: invalid } }], context()))
      .rejects.toMatchObject({ code: 'VALIDATION' })
  }
  await expect(db(pool).execute(sql`update ${table(refs.c!)} set ${currencyColumn(refs.amount!)} = null`))
    .rejects.toMatchObject({ cause: { code: '23514' } })
})

it('сохраняет сложные имена и текст буквально, переименование не меняет физическую схему', async () => {
  const name = 'Тест"; SELECT 42; --'
  const value = "строка '); SELECT 42; --"
  const { refs } = await applyPlan([
    { op: 'createSection', ref: 's', name },
    { op: 'createCollection', ref: 'c', sectionId: '$s', name },
    { op: 'addField', ref: 'f', collectionId: '$c', type: 'text', name },
    { op: 'createRecord', ref: 'r', collectionId: '$c', values: { $f: value } },
    { op: 'createRecord', collectionId: '$c', values: { $f: '$r' } },
  ], context())
  const fields = await pool.query('select name from app.fields where id = $1', [refs.f])
  expect(fields.rows).toEqual([{ name }])
  const read = () => db(pool).execute(sql`select tableoid, ${column(refs.f!)} as v from ${table(refs.c!)} order by v`)
  const before = await read()
  expect(before.rows.map(r => r.v)).toEqual(expect.arrayContaining([value, '$r']))
  await applyPlan([
    { op: 'renameSection', sectionId: refs.s, name: 'Раздел' },
    { op: 'renameCollection', collectionId: refs.c, name: 'Коллекция' },
    { op: 'renameField', fieldId: refs.f, name: 'Поле' },
  ], context())
  expect((await read()).rows).toEqual(before.rows)
  await expect(applyPlan([{ op: 'createRecord', collectionId: name, values: {} }], context()))
    .rejects.toMatchObject({ code: 'VALIDATION' })
})

it('проверяет FK в PostgreSQL, принадлежность выбора и активные зависимости при архивировании', async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Каталог', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Авторы', ref: 'authors' },
    { op: 'createRecord', collectionId: '$authors', values: {}, ref: 'author' },
    { op: 'createCollection', sectionId: '$s', name: 'Книги', ref: 'books' },
    { op: 'addField', collectionId: '$books', name: 'Автор', type: 'link', targetCollectionId: '$authors', ref: 'link' },
    { op: 'addField', collectionId: '$books', name: 'Язык', type: 'choice', ref: 'language' },
    { op: 'addOption', fieldId: '$language', name: 'Русский', ref: 'ru' },
    { op: 'addField', collectionId: '$books', name: 'Жанр', type: 'choice', ref: 'genre' },
    { op: 'addOption', fieldId: '$genre', name: 'Проза', ref: 'prose' },
    { op: 'createRecord', collectionId: '$books', values: { $link: '$author', $language: '$ru' }, ref: 'book' },
  ], context())
  await expect(db(pool).execute(sql`insert into ${table(refs.books!)} (${column(refs.link!)}) values (${randomUUID()})`))
    .rejects.toMatchObject({ cause: { code: '23503' } })
  await expect(applyPlan([{
    op: 'createRecord', collectionId: refs.books, values: { [refs.language!]: refs.prose },
  }], context())).rejects.toMatchObject({ code: 'NOT_FOUND' })
  for (const command of [
    { op: 'archiveField', fieldId: refs.link },
    { op: 'archiveCollection', collectionId: refs.authors },
    { op: 'deleteRecord', collectionId: refs.authors, recordId: refs.author },
  ]) {
    await expect(applyPlan([command], context())).rejects.toMatchObject({ code: 'DEPENDENCY' })
  }
  await applyPlan([
    { op: 'updateRecord', recordId: refs.book, collectionId: refs.books, values: { [refs.link!]: null } },
    { op: 'deleteRecord', collectionId: refs.authors, recordId: refs.author },
  ], context())
  await expect(applyPlan([{
    op: 'createRecord', collectionId: refs.books, values: { [refs.link!]: refs.author },
  }], context())).rejects.toMatchObject({ code: 'NOT_FOUND' })
})

it('многие-ко-многим используют два FK, не дублируют пару и отменяются с проверкой обеих сторон', async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Группы', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Занятия', ref: 'a' },
    { op: 'createCollection', sectionId: '$s', name: 'Участники', ref: 'b' },
    { op: 'createRelation', sourceCollectionId: '$a', targetCollectionId: '$b', name: 'Состав', ref: 'rel' },
    { op: 'createRecord', collectionId: '$a', ref: 'first', values: {} },
    { op: 'createRecord', collectionId: '$b', ref: 'second', values: {} },
  ], context())
  const edge = { relationId: refs.rel, sourceId: refs.first, targetId: refs.second }
  for (const [a, b] of [[refs.first, randomUUID()], [randomUUID(), refs.second]]) {
    await expect(db(pool).execute(sql`insert into ${relationTable(refs.rel!)} (source_id, target_id) values (${a}, ${b})`))
      .rejects.toMatchObject({ cause: { code: '23503' } })
  }
  await applyPlan([{ op: 'linkRecords', ...edge }], context())
  await expect(applyPlan([{ op: 'linkRecords', ...edge }], context())).rejects.toMatchObject({ code: 'CONFLICT' })
  const unlink = await applyPlan([{ op: 'unlinkRecords', ...edge }], context())
  await undoGroup(unlink.groupId, context())
  await expect(applyPlan([{ op: 'deleteRecord', collectionId: refs.b, recordId: refs.second }], context()))
    .rejects.toMatchObject({ code: 'DEPENDENCY' })
  await applyPlan([{ op: 'unlinkRecords', ...edge }, { op: 'deleteRecord', collectionId: refs.b, recordId: refs.second }], context())
})
