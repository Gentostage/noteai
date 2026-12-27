import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { expect, it } from 'vitest'
import type { Money } from '../shared/fields'
import { db } from '../server/db'
import { journal } from '../server/db/schema'
import { applyPlan, describeCatalog, runQuery, undoGroup } from '../server/engine'
import { table } from '../server/engine/names'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const timeZone = 'Europe/Moscow'
const now = new Date('2026-04-03T22:30:00Z')
const enteredAt = '2026-04-03T21:15:00.123456Z'
const afterFuture = new Date('2026-04-05T12:00:00Z')
const context = (at = now) => ({ pool, clientId: randomUUID(), source: 'Тест переноса вводимых значений', timeZone, now: at })

type Numeric = number | string | Money
type Case = {
  type: 'integer' | 'decimal' | 'money'
  dateType: 'date' | 'datetime'
  values: [Numeric, Numeric, Numeric]
}
const money = (amount: string, currency: string) => ({ amount, currency })
const cases: Case[] = [
  { type: 'integer', dateType: 'date', values: [2147483647, -2147483648, 0] },
  { type: 'decimal', dateType: 'datetime', values: ['9007199254740993.000000000000000003', '-0.000000000000000001', '0'] },
  { type: 'money', dateType: 'datetime', values: [money('9007199254740993.123456789012345678', 'RUB'), money('-0.000000000000000001', 'USD'), money('0', 'RUB')] },
]

function zero(value: Numeric) {
  if (typeof value === 'object') return money('0', value.currency)
  return typeof value === 'number' ? 0 : '0'
}

async function fixture(suffix: string, { type, dateType, values }: Case) {
  const [first, second, zeroValue] = values
  const future = dateType === 'date' ? '2026-04-05' : '2026-04-03T23:00:00Z'
  const { groupId, refs } = await applyPlan([
    { op: 'createSection', name: `Перенос ${suffix}`, ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Объекты', ref: 'items' },
    { op: 'createCollection', sectionId: '$section', name: 'История', ref: 'events' },
    { op: 'addField', collectionId: '$items', name: 'Значение', type, ref: 'value' },
    { op: 'addField', collectionId: '$events', name: 'Контрольное значение', type, ref: 'measured' },
    { op: 'addField', collectionId: '$events', name: 'Величина изменения', type, ref: 'delta' },
    { op: 'addField', collectionId: '$events', name: 'Объект', type: 'link', targetCollectionId: '$items', ref: 'owner' },
    { op: 'addField', collectionId: '$events', name: 'Отметка', type: 'boolean', ref: 'marker' },
    { op: 'addField', collectionId: '$events', name: 'Дата события', type: dateType, ref: 'date' },
    { op: 'setEvent', collectionId: '$events', event: { dateFieldId: '$date' } },
    { op: 'createRecord', collectionId: '$items', values: { $value: first }, ref: 'first' },
    { op: 'createRecord', collectionId: '$items', values: { $value: second }, ref: 'second' },
    { op: 'createRecord', collectionId: '$items', values: { $value: zeroValue }, ref: 'zero' },
    { op: 'createRecord', collectionId: '$items', values: {}, ref: 'empty' },
    {
      op: 'createRecord', collectionId: '$events', ref: 'future',
      values: { $owner: '$first', $date: future, $marker: true, $measured: zero(first), $delta: zero(first) },
    },
  ], context())
  await pool.query('update app.change_groups set created_at = $1 where id = $2', [enteredAt, groupId])

  const rollup = (ref: string, fieldId?: string) => ({
    op: 'addComputedField', collectionId: refs.items, name: ref, ref,
    computed: {
      sourceCollectionId: refs.events, linkFieldId: refs.owner, aggregate: 'sum', fieldId, timeline: 'current',
      sinceLast: { dateFieldId: refs.date, partitionFieldId: refs.owner, markerFieldId: refs.marker, markerValue: true, orderWithinDate: true },
    },
  })
  const convert = [rollup('snapshot', refs.measured), rollup('updates', refs.delta), {
    op: 'setFormula', fieldId: refs.value, seedMarkers: true,
    formula: { op: 'subtract', left: { op: 'field', fieldId: '$snapshot' }, right: { op: 'field', fieldId: '$updates' } },
  }]
  const readValues = async (at = now) => (await runQuery({
    collectionId: refs.items, select: [{ key: 'value', field: { fieldId: refs.value } }],
  }, { pool, timeZone, now: at })).rows
  const readEvents = async () => (await runQuery({
    collectionId: refs.events,
    select: ['date', 'owner', 'marker', 'measured', 'delta'].map(key => ({ key, field: { fieldId: refs[key] } })),
  }, { pool, timeZone, now })).rows
  return { refs, convert, readValues, readEvents }
}

it.each(cases)('сохраняет тип $type, все значения и время отметки при переносе', async (scenario) => {
  const { refs, convert, readValues, readEvents } = await fixture(scenario.type, scenario)
  const before = await readValues()
  const events = await readEvents()
  const { groupId } = await applyPlan(convert, context())

  expect(await readValues()).toEqual(before)
  expect(before).toEqual(expect.arrayContaining([
    { id: refs.first, version: 1, value: scenario.values[0] }, { id: refs.second, version: 1, value: scenario.values[1] },
    { id: refs.zero, version: 1, value: scenario.values[2] }, { id: refs.empty, version: 1, value: null },
  ]))
  const date = scenario.dateType === 'date' ? '2026-04-04' : enteredAt
  const marks = (await readEvents()).filter(row => row.id !== refs.future)
  expect(marks).toHaveLength(3)
  for (const [i, owner] of [refs.first, refs.second, refs.zero].entries()) {
    const value = scenario.values[i]!
    expect(marks).toContainEqual(expect.objectContaining({
      date, owner: expect.objectContaining({ id: owner }), marker: true, measured: value, delta: zero(value),
    }))
  }
  expect((await describeCatalog({ pool })).fields.find(field => field.id === refs.value)).toMatchObject({
    type: scenario.type, version: 2, computed: { op: 'subtract' },
  })
  expect((await readValues(afterFuture)).find(row => row.id === refs.first)?.value).toEqual(zero(scenario.values[0]))
  await expect(undoGroup(groupId, context(afterFuture))).rejects.toMatchObject({ code: 'CONFLICT' })

  await undoGroup(groupId, context())
  expect(await readValues()).toEqual(before)
  expect(await readEvents()).toEqual(events)
})

it.each([
  { scenario: cases[0]!, difference: -1, code: 'CONSTRAINT' },
  { scenario: cases[1]!, difference: '0.000000000000000001', code: 'CONFLICT' },
  { scenario: cases[2]!, difference: money('0.000000000000000001', 'RUB'), code: 'CONFLICT' },
])('откатывает перенос поля $scenario.type при переполнении или расхождении значения', async ({ scenario, difference, code }) => {
  const { refs, convert, readValues, readEvents } = await fixture(`с конфликтом ${scenario.type}`, scenario)
  const { refs: movement } = await applyPlan([{
    op: 'createRecord', collectionId: refs.events, ref: 'record',
    values: {
      [refs.owner!]: refs.first, [refs.date!]: scenario.dateType === 'date' ? '2026-04-04' : '2026-04-03T22:00:00Z',
      [refs.marker!]: false, [refs.delta!]: difference,
    },
  }], context())
  await db(pool).execute(sql`update ${table(refs.events!)} set created_at = '2026-04-03T22:00:00Z' where id = ${movement.record}`)
  const before = await readValues()
  const events = await readEvents()
  const catalog = await describeCatalog({ pool })
  await expect(applyPlan(convert, context())).rejects.toMatchObject({ code, details: { op: 'setFormula' } })
  expect(await readValues()).toEqual(before)
  expect(await readEvents()).toEqual(events)
  expect(await describeCatalog({ pool })).toEqual(catalog)
  const entries = await db(pool).select().from(journal).where(eq(journal.parentId, refs.events!))
  expect(entries).toHaveLength(events.length)
})

it('при переносе в таблицу с разбивкой отметка даёт ноль для целого и каждой части', async () => {
  const { refs, convert, readValues } = await fixture('в разбивку', cases[2]!)
  const before = await readValues()
  const { groupId } = await applyPlan([
    { op: 'addField', collectionId: refs.events, type: 'money', name: 'Целое', ref: 'total' },
    { op: 'addField', collectionId: refs.events, type: 'money', name: 'Остальное', ref: 'other' },
    { op: 'updateRecord', collectionId: refs.events, recordId: refs.future, values: { $total: money('0', 'RUB'), $other: money('0', 'RUB') } },
    { op: 'setEvent', collectionId: refs.events, event: {
      dateFieldId: refs.date, valueFieldId: '$total', parts: { fieldIds: [refs.delta, '$other'] },
    } },
    ...convert,
  ], context())
  expect(await readValues()).toEqual(before)
  await undoGroup(groupId, context())
  expect(await readValues()).toEqual(before)
})
