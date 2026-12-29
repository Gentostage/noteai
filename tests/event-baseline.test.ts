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

type Tracking = {
  type: 'integer' | 'decimal' | 'money'
  dateType: 'date' | 'datetime'
  initial: FieldValue
  unit?: string
  operation: 'add' | 'subtract'
  magnitude?: boolean
}
type Scenario = Tracking & {
  a: FieldValue
  b: FieldValue
  expected: FieldValue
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

async function fixture(suffix: string, scenario: Tracking) {
  const { type, dateType, initial, unit } = scenario
  const { refs, groupId } = await applyPlan([
    { op: 'createSection', name: `Отметка ${suffix}`, ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Объекты', ref: 'owners' },
    { op: 'createCollection', sectionId: '$section', name: 'События', ref: 'events' },
    { op: 'createCollection', sectionId: '$section', name: 'Строки со ссылкой', ref: 'linked' },
    { op: 'addField', collectionId: '$owners', type, unit, name: 'Величина', ref: 'value' },
    { op: 'addField', collectionId: '$events', type, unit, name: 'Изменение', ref: 'change' },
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
  const mark = (value: FieldValue, at = markedAt) => ({
    op: 'markValue', fieldId: refs.value, recordId: refs.first, value, at,
  })
  return { refs, track, event, read, mark }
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

const doubleCount = { code: 'VALIDATION', message: expect.stringMatching(/действие.*после отметки.*част/i) }
const stock: Tracking = { type: 'integer', unit: 'шт', dateType: 'date', initial: 42, operation: 'add' }
const hours: Tracking = { type: 'decimal', unit: 'ч', dateType: 'datetime', initial: '18.75', operation: 'subtract' }

it.each([
  { name: 'Запас листов', settings: stock, date: '2030-07-05', delta: 9, value: 51 },
  { name: 'Ресурс датчика', settings: hours, date: '2030-07-04T20:59:59.500001Z', delta: '2.25', value: '16.5' },
  { name: 'Бюджет поездки', settings: cases[2]!, date: '2030-07-05', delta: rub('-13.05'), value: rub('86.95') },
])('$name — отклоняет весь план с отметкой и новым действием после неё', async ({ name, settings, date, delta, value }) => {
  const { refs, track, event, mark, read } = await fixture(name, settings)
  await applyPlan([track], context())
  const before = await read()
  await expect(applyPlan([mark(value), event('extra', date, delta)], context())).rejects.toMatchObject(doubleCount)
  expect(await read()).toEqual(before)
  expect((await runQuery({ collectionId: refs.events }, clock)).rows).toEqual([])
})

it('учитывает прежнюю связь, дату и величину при правке и удалении действия', async () => {
  const { refs, track, event, mark, read } = await fixture('Правка расхода ресурса', hours)
  const { refs: rows } = await applyPlan([track, event('use', '2030-07-05T07:00:00Z', '2.75')], context())
  const before = await read()
  const target = { collectionId: refs.events, recordId: rows.use }
  for (const command of [
    { op: 'updateRecord', ...target, values: { [refs.change!]: '1.75' } },
    { op: 'updateRecord', ...target, values: { [refs.ownerLink!]: refs.empty } },
    { op: 'updateRecord', ...target, values: { [refs.date!]: markedAt } },
    { op: 'deleteRecord', ...target },
  ]) {
    await expect(applyPlan([command, mark('16')], context())).rejects.toMatchObject(doubleCount)
    expect(await read()).toEqual(before)
  }
  expect((await runQuery({ collectionId: refs.events }, clock)).rows).toEqual([
    expect.objectContaining({ id: rows.use, version: 1 }),
  ])
})

it('при разбивке сравнивает только ту часть, которая входит в свод', async () => {
  const { refs, track, event, mark, read } = await fixture('Материалы для выставки', cases[2]!)
  const { refs: parts } = await applyPlan([{ ...track, parts: { names: ['Доставка', 'Материалы'] } }], context())
  const split = (first: string, second: string) => ({
    [parts.pointFirst!]: rub(first), [parts.pointSecond!]: rub(second),
  })
  const action = event('parcel', '2030-07-05', rub('-12.60'))
  const { refs: rows } = await applyPlan([{
    ...action, values: { ...action.values, ...split('2.25', '10.35') },
  }], context())
  const change = { op: 'updateRecord', collectionId: refs.events, recordId: rows.parcel }
  await expect(applyPlan([mark(rub('80')), { ...change, values: split('2.26', '10.34') }], context()))
    .rejects.toMatchObject(doubleCount)
  await applyPlan([mark(rub('80')), {
    ...change, values: { [refs.change!]: rub('-13.60'), [parts.pointFirst!]: rub('3.25') },
  }], context())
  expect((await read()).rows.find(row => row.id === refs.first)?.value).toEqual(rub('69.65'))
})

it('для даты без времени сравнивает момент внесения в день отметки', async () => {
  const { refs, track, event, mark } = await fixture('Порядок внутри дня', stock)
  const { refs: rows } = await applyPlan([track, event('row', '2030-07-04', 3)], context())
  const change = { op: 'updateRecord', collectionId: refs.events, recordId: rows.row, values: { [refs.change!]: 4 } }
  await db(pool).execute(sql`update ${table(refs.events!)} set created_at = ${markedAt} where id = ${rows.row}`)
  await expect(applyPlan([mark(45, '2030-07-04T20:59:59.499999Z'), change], context())).rejects.toMatchObject(doubleCount)
  await applyPlan([mark(46), change], context())
})

it('сверяет итог плана с отметкой задним числом, сохраняя прежние действия, повтор и отмену', async () => {
  const { refs, track, event, mark, read } = await fixture('Сверка ресурса', hours)
  const { refs: rows } = await applyPlan([track, event('use', '2030-07-05T07:00:00Z', '2.75')], context())
  const current = async () => (await read()).rows.find(row => row.id === refs.first)!
  const before = await current()
  expect(before.value).toBe('16')
  const change = { op: 'updateRecord', collectionId: refs.events, recordId: rows.use }
  const plan = [
    { ...mark('20'), expectedVersion: before.version },
    event('past', '2030-07-04T20:59:59.499999Z', '3'),
    event('future', '2030-07-05T12:00:00.000001Z', '1'),
    event('other', '2030-07-05T08:00:00Z', '1', refs.empty),
    { ...change, values: { [refs.change!]: '1' } },
    { ...change, values: { [refs.change!]: '2.75' } },
  ]
  const request = context()
  const saved = await applyPlan(plan, request)
  expect((await current()).value).toBe('17.25')
  expect((await applyPlan(plan, request)).groupId).toBe(saved.groupId)
  await expect(applyPlan([plan[0]], context())).rejects.toMatchObject({ code: 'CONFLICT' })
  const next = await applyPlan([event('later', '2030-07-05T11:00:00Z', '2.5')], context())
  expect((await current()).value).toBe('14.75')
  await undoGroup(next.groupId, context())
  await undoGroup(saved.groupId, context())
  expect((await current()).value).toBe(before.value)
  expect((await runQuery({ collectionId: refs.events }, clock)).rows).toHaveLength(1)
})

it('проверяет выбранную ветвь firstOf после всех команд, даже при совпадении чисел', async () => {
  const { refs, track, mark, read } = await fixture('Источник ресурса', hours)
  const { refs: fields } = await applyPlan([
    track,
    { op: 'addField', collectionId: refs.owners, type: 'decimal', unit: 'ч', name: 'По измерению', ref: 'measured' },
    { op: 'setFormula', fieldId: refs.value, formula: { op: 'firstOf', items: [
      { op: 'round', scale: 2, value: { op: 'field', fieldId: '$measured' } }, { op: 'previous' },
    ] } },
  ], context())
  const measured = (value: string | null) => ({
    op: 'updateRecord', collectionId: refs.owners, recordId: refs.first, values: { [fields.measured!]: value },
  })
  const ignored = { code: 'VALIDATION', message: expect.stringMatching(/других данных.*действием/i) }
  const before = await read()
  await expect(applyPlan([mark('0'), measured('0')], context())).rejects.toMatchObject(ignored)
  expect(await read()).toEqual(before)
  await applyPlan([measured('12')], context())
  await expect(applyPlan([mark('7')], context())).rejects.toMatchObject(ignored)
  await applyPlan([mark('7'), measured(null)], context())
  expect((await read()).rows.find(row => row.id === refs.first)?.value).toBe('7')
})
