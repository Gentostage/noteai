import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { expect, it } from 'vitest'
import { db } from '../server/db'
import { applyPlan, readRecordParts, runQuery, undoGroup } from '../server/engine'
import { column, table } from '../server/engine/names'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const context = () => ({ pool, clientId: randomUUID(), source: 'Правка строк' })

async function fixture(name: string) {
  const { refs } = await applyPlan([
    { op: 'createSection', name, ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Листы', ref: 'sheets' },
    { op: 'addField', collectionId: '$sheets', type: 'text', name: 'Название', ref: 'title' },
    { op: 'createCollection', sectionId: '$s', name: 'Строки', ref: 'lines' },
    { op: 'addField', collectionId: '$lines', type: 'link', targetCollectionId: '$sheets', name: 'Лист', ref: 'owner', required: true },
    { op: 'addField', collectionId: '$lines', type: 'choice', name: 'Цвет', ref: 'color' },
    { op: 'addOption', fieldId: '$color', name: 'Синий', ref: 'blue' },
    { op: 'addOption', fieldId: '$color', name: 'Красный', ref: 'red' },
    { op: 'addField', collectionId: '$lines', type: 'integer', name: 'Номер', ref: 'number' },
    { op: 'addField', collectionId: '$lines', type: 'money', name: 'Цена', ref: 'price' },
    { op: 'setInside', fieldId: '$owner', inside: { groupFieldId: '$color', orderFieldId: '$number' } },
    { op: 'createCollection', sectionId: '$s', name: 'Пометки', ref: 'comments' },
    { op: 'addField', collectionId: '$comments', type: 'link', targetCollectionId: '$sheets', name: 'Лист', ref: 'sheet' },
    { op: 'setInside', fieldId: '$sheet', inside: {} },
  ], context())
  const commands = [
    { op: 'createRecord', collectionId: refs.sheets, ref: 'first', values: { [refs.title!]: 'Первый' } },
    { op: 'createRecord', collectionId: refs.sheets, ref: 'blank', values: {} },
    ...[null, refs.red, refs.blue, refs.red].map((id, i) => ({
      op: 'createRecord', collectionId: refs.lines, ref: 'line' + i, values: {
        [refs.owner!]: '$first', [refs.number!]: [0, 3, 1, 2][i], [refs.color!]: id,
        [refs.price!]: { amount: '9007199254740993.19', currency: 'EUR' },
      },
    })),
    { op: 'createRecord', collectionId: refs.comments, values: { [refs.sheet!]: '$first' } },
  ]
  const request = context()
  const created = await applyPlan(commands, request)
  expect(await applyPlan(commands, request)).toEqual(created)
  const target = { collectionId: refs.sheets!, recordId: created.refs.first! }
  const read = (offset = 0) => readRecordParts({ ...target, offset }, { pool })
  const remove = [{ op: 'deleteRecord', ...target, expectedVersion: 1 }]
  const guard = (revision: string) => ({ ...context(), expectedParts: { ...target, expectedVersion: 1, revision } })
  return { refs: { ...refs, ...created.refs }, target, read, remove, guard, created }
}

it('создаёт запись с двумя наборами строк, собирает всю страницу по порядку и отменяет создание', async () => {
  const { refs, target, read, created } = await fixture('Списки')
  const { rows, total } = await read()
  expect(total).toBe(5)
  expect(rows.slice(0, 4).map(({ row }) => row.id)).toEqual([refs.line2, refs.line3, refs.line1, refs.line0])
  expect(rows[0]!.row).toMatchObject({
    [refs.price!]: { amount: '9007199254740993.19', currency: 'EUR' },
    [refs.color!]: { id: refs.blue, label: 'Синий' }, version: 1,
  })
  const query = { collectionId: target.collectionId, includeParts: true }
  expect((await runQuery(query, { pool })).parts).toEqual(expect.arrayContaining([
    { recordId: target.recordId, fieldId: refs.owner, value: ['Синий', 'Красный', 'Без группы'] },
    { recordId: target.recordId, fieldId: refs.sheet, value: 1 },
  ]))
  expect((await runQuery({ ...query, recordIds: [refs.blank] }, { pool })).parts).toEqual([])
  await undoGroup(created.groupId, context())
  expect((await runQuery(query, { pool })).rows).toEqual([])
})

it('сверяет даже незагруженные строки, удаляет все страницы и отменяет их одной группой', async () => {
  const { refs, target, read, remove, guard } = await fixture('Страницы')
  await db(pool).execute(sql`INSERT INTO ${table(refs.lines!)} (${column(refs.owner!)}, ${column(refs.number!)}, ${column(refs.color!)})
    SELECT ${target.recordId}, i, ${refs.red!} FROM generate_series(4, 205) i`)
  const page = await read()
  const tail = await read(200)
  expect(page.total).toBe(207)
  expect(page.rows).toHaveLength(200)
  expect(tail.revision).toBe(page.revision)
  expect(new Set([...page.rows, ...tail.rows].map(item => item.row.id)).size).toBe(207)
  const last = tail.rows.find(item => item.row[refs.number!] === 205)!.row
  expect(page.groups).toContainEqual(expect.objectContaining({ groupId: refs.red, maximum: 205, lastId: last.id }))
  await applyPlan([{ op: 'updateRecord', collectionId: refs.lines, recordId: last.id, expectedVersion: 1,
    values: { [refs.number!]: 209 } }], context())
  await expect(applyPlan(remove, guard(page.revision))).rejects.toMatchObject({ code: 'CONFLICT' })
  const request = guard((await read()).revision)
  const result = await applyPlan(remove, request)
  expect(await applyPlan(remove, request)).toEqual(result)
  for (const collectionId of [refs.lines, refs.comments]) expect((await runQuery({ collectionId }, { pool })).rows).toEqual([])
  expect((await runQuery({ collectionId: refs.sheets }, { pool })).rows).toMatchObject([{ id: refs.blank }])
  await undoGroup(result.groupId, context())
  expect((await read()).total).toBe(207)
  expect((await read(200)).rows).toContainEqual(expect.objectContaining({ row: expect.objectContaining({ id: last.id, [refs.number!]: 209 }) }))
})

it('посторонняя ссылка останавливает удаление записи вместе со строками', async () => {
  const { refs, read, remove, guard } = await fixture('Проверка ссылок')
  await applyPlan([
    { op: 'addField', collectionId: refs.comments, type: 'link', targetCollectionId: refs.sheets, name: 'Другая ссылка', ref: 'other' },
    { op: 'createRecord', collectionId: refs.comments, values: { $other: refs.first } },
  ], context())
  const page = await read()
  await expect(applyPlan(remove, guard(page.revision))).rejects.toMatchObject({ code: 'DEPENDENCY' })
  expect(await read()).toEqual(page)
  await expect(applyPlan(remove, context())).rejects.toMatchObject({ code: 'DEPENDENCY' })
})
