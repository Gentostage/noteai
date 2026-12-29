import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { expect, it } from 'vitest'
import type { FieldValue } from '../shared/fields'
import { db } from '../server/db'
import { applyPlan, describeCatalog, runQuery, undoGroup } from '../server/engine'
import { table } from '../server/engine/names'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const timeZone = 'Europe/Moscow'
const now = new Date('2030-07-05T12:00:00Z')
const markedAt = '2030-07-04T20:59:59.500000Z'
const clock = { pool, timeZone, now }
const context = () => ({ ...clock, clientId: randomUUID(), source: 'Тест отметки объекта' })
const rub = (amount: string) => ({ amount, currency: 'RUB' })

type Scenario = {
  type: 'integer' | 'decimal' | 'money'
  dateType: 'date' | 'datetime'
  initial: FieldValue
  a: FieldValue
  b: FieldValue
  expected: FieldValue
  operation: 'add' | 'subtract'
  magnitude?: boolean
}
const cases: Scenario[] = [
  { type: 'integer', dateType: 'date', initial: 2147483640, a: 3, b: 1, expected: 2147483644, operation: 'add' },
  {
    type: 'decimal', dateType: 'datetime', initial: '9007199254740993.000000000000000001',
    a: '0.000000000000000004', b: '-0.000000000000000001',
    expected: '9007199254740993.000000000000000004', operation: 'add',
  },
  { type: 'money', dateType: 'date', initial: rub('100'), a: rub('-7'), b: rub('3'), expected: rub('90'), operation: 'subtract', magnitude: true },
]

async function fixture(suffix: string, scenario: Scenario) {
  const { type, dateType, initial } = scenario
  const { refs, groupId } = await applyPlan([
    { op: 'createSection', name: `Отметка ${suffix}`, ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Объекты', ref: 'owners' },
    { op: 'createCollection', sectionId: '$section', name: 'События', ref: 'events' },
    { op: 'createCollection', sectionId: '$section', name: 'Строки со ссылкой', ref: 'linked' },
    { op: 'addField', collectionId: '$owners', type, name: 'Величина', ref: 'value' },
    { op: 'addField', collectionId: '$events', type, name: 'Изменение', ref: 'change' },
    { op: 'addField', collectionId: '$events', type: dateType, name: 'Дата события', ref: 'date' },
    { op: 'addField', collectionId: '$events', type: 'link', targetCollectionId: '$owners', name: 'Объект', ref: 'ownerLink' },
    { op: 'setEvent', collectionId: '$events', event: { dateFieldId: '$date', valueFieldId: '$change' } },
    { op: 'addField', collectionId: '$linked', type: 'link', targetCollectionId: '$owners', name: 'Объект', ref: 'via' },
    { op: 'createRecord', collectionId: '$owners', ref: 'first', values: { $value: initial } },
    { op: 'createRecord', collectionId: '$owners', ref: 'empty', values: {} },
    { op: 'createRecord', collectionId: '$linked', ref: 'view', values: { $via: '$first' } },
  ], context())
  await pool.query('update app.change_groups set created_at = $1 where id = $2', [markedAt, groupId])
  const track = {
    op: 'trackValue', fieldId: refs.value, sourceCollectionId: refs.events, linkFieldId: refs.ownerLink,
    operation: scenario.operation, magnitude: scenario.magnitude, ref: 'point',
  }
  const event = (ref: string, date: string, value: FieldValue, ownerId = refs.first) => ({
    op: 'createRecord', collectionId: refs.events, ref,
    values: { [refs.ownerLink!]: ownerId, [refs.date!]: date, [refs.change!]: value },
  })
  const read = () => runQuery({ collectionId: refs.owners, select: [{ key: 'value', field: { fieldId: refs.value } }] }, clock)
  return { refs, track, event, read }
}

it('не разрешает требовать значение и момент служебной отметки', async () => {
  const { track } = await fixture('обязательность', cases[0]!)
  const { refs } = await applyPlan([track], context())
  for (const fieldId of [refs.pointValue, refs.pointAt]) {
    await expect(applyPlan([{ op: 'setFieldRequired', fieldId, required: true }], context()))
      .rejects.toMatchObject({ code: 'VALIDATION', message: expect.stringMatching(/вводим/), details: { fieldId } })
  }
})

it.each(cases)('сохраняет поле $type и считает события после точного момента отметки', async (scenario) => {
  const { refs, track, event, read } = await fixture(scenario.type, scenario)
  const initial = await read()
  const tracked = await applyPlan([track], context())
  expect((await read()).rows.map(({ id, value }) => ({ id, value }))).toEqual(initial.rows.map(({ id, value }) => ({ id, value })))
  expect((await read()).columns).toEqual(initial.columns)
  const { pointValue, pointAt } = tracked.refs
  const baseline = await runQuery({
    collectionId: refs.owners, recordIds: [refs.first],
    select: [{ key: 'base', field: { fieldId: pointValue } }, { key: 'at', field: { fieldId: pointAt } }],
  }, clock)
  expect(baseline.rows[0]).toMatchObject({ base: scenario.initial, at: markedAt })
  expect((await runQuery({ collectionId: refs.events }, clock)).rows).toEqual([])

  const dateOnly = scenario.dateType === 'date'
  const { refs: rows } = await applyPlan([
    event('past', dateOnly ? '2030-07-03' : '2030-07-04T20:59:59.499999Z', scenario.a),
    event('equal', dateOnly ? '2030-07-04' : markedAt, scenario.a),
    event('a', dateOnly ? '2030-07-04' : '2030-07-04T20:59:59.500001Z', scenario.a),
    event('b', dateOnly ? '2030-07-05' : '2030-07-05T09:00:00Z', scenario.b),
    event('future', dateOnly ? '2030-07-06' : '2030-07-05T12:00:00.000001Z', scenario.a),
    event('noBaseline', dateOnly ? '2030-07-05' : '2030-07-05T09:00:00Z', scenario.a, refs.empty),
  ], context())
  const times = { past: '2030-07-05T00:00:00Z', equal: markedAt, a: '2030-07-04T20:59:59.500001Z', b: '2030-07-01T10:00:00Z' }
  for (const [ref, at] of Object.entries(times)) {
    await db(pool).execute(sql`update ${table(refs.events!)} set created_at = ${at} where id = ${rows[ref]}`)
  }

  expect((await read()).rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: refs.first, value: scenario.expected }), expect.objectContaining({ id: refs.empty, value: null }),
  ]))
  const via = await runQuery({
    collectionId: refs.linked, select: [{ key: 'value', field: { fieldId: refs.value, via: refs.via } }],
  }, clock)
  expect(via.rows).toEqual([{ id: refs.view, version: 1, value: scenario.expected }])

  const mark = await applyPlan([{ op: 'markValue', fieldId: refs.value, recordId: refs.first, value: scenario.initial }], context())
  expect((await read()).rows.find(row => row.id === refs.first)?.value).toEqual(scenario.initial)
  await undoGroup(mark.groupId, context())
  expect((await read()).rows.find(row => row.id === refs.first)?.value).toEqual(scenario.expected)

  for (const fieldId of [pointValue, pointAt, refs.date]) {
    await expect(applyPlan([{ op: 'archiveField', fieldId }], context())).rejects.toMatchObject({ code: 'DEPENDENCY' })
  }
  if (scenario.type === 'money') {
    const mixed = await applyPlan([event('otherCurrency', '2030-07-05', { amount: '-1', currency: 'USD' })], context())
    expect((await read()).rows.find(row => row.id === refs.first)?.value).toEqual({ error: 'MIXED_CURRENCIES' })
    await undoGroup(mixed.groupId, context())
    expect((await read()).rows.find(row => row.id === refs.first)?.value).toEqual(scenario.expected)
  }
})

it('откатывает перенос, если уже сохранённое событие изменило бы исходное значение', async () => {
  const { refs, track, event, read } = await fixture('с конфликтом', cases[0]!)
  await applyPlan([event('previous', '2030-07-05', 1)], context())
  const before = await describeCatalog({ pool })
  const values = await read()
  await expect(applyPlan([track], context())).rejects.toMatchObject({ code: 'CONFLICT' })
  expect(await describeCatalog({ pool })).toEqual(before)
  expect(await read()).toEqual(values)
  expect((await runQuery({ collectionId: refs.events }, clock)).rows).toHaveLength(1)
})

it('учитывает предыдущую оценку после отметки и повторяет расчёт при новой отметке', async () => {
  const { refs, track, event, read } = await fixture('с оценочными частями', {
    ...cases[1]!, dateType: 'date', initial: '800', operation: 'subtract', magnitude: true,
  })
  const { refs: parts } = await applyPlan([
    { op: 'addField', collectionId: refs.owners, type: 'integer', name: 'Коэффициент', ref: 'rate' },
    { op: 'updateRecord', collectionId: refs.owners, recordId: refs.first, values: { $rate: 10 } },
    { ...track, parts: { names: ['Первая часть', 'Вторая часть'], rateFieldId: '$rate', divisor: '100', scale: 2 } },
  ], context())
  const { refs: plan } = await applyPlan([
    event('firstPlan', '2030-07-06', '-100'), event('secondPlan', '2030-07-07', '-100'),
  ].map(item => ({ ...item, values: { ...item.values, [parts.pointEstimate!]: true } })), context())

  const expectParts = async (value: string, first: [string, string], second: [string, string]) => {
    expect((await read()).rows.find(row => row.id === refs.first)?.value).toBe(value)
    const { rows } = await runQuery({
      collectionId: refs.events,
      select: [{ key: 'first', field: { fieldId: parts.pointFirst } }, { key: 'second', field: { fieldId: parts.pointSecond } }],
    }, clock)
    expect(rows.find(row => row.id === plan.firstPlan)).toMatchObject({ first: first[0], second: first[1] })
    expect(rows.find(row => row.id === plan.secondPlan)).toMatchObject({ first: second[0], second: second[1] })
  }
  await expectParts('800', ['80.00', '20.00'], ['78.00', '22.00'])
  const mark = await applyPlan([{ op: 'markValue', fieldId: refs.value, recordId: refs.first, value: '720' }], context())
  await expectParts('720', ['72.00', '28.00'], ['69.20', '30.80'])
  await undoGroup(mark.groupId, context())
  await expectParts('800', ['80.00', '20.00'], ['78.00', '22.00'])
})
