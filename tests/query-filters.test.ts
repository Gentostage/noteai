import { beforeAll, describe, expect, it } from 'vitest'
import { applyPlan } from '../server/engine'
import { runQuery } from '../server/engine/query'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const calendar = { pool, timeZone: 'Europe/Moscow', now: new Date('2026-03-08T23:30:00Z') }
const dates = [
  '2025-12-31', '2026-01-01', '2026-02-01', '2026-02-28',
  '2026-03-01', '2026-03-02', '2026-03-08', '2026-03-09',
  '2026-03-10', '2026-03-15', '2026-03-16', '2026-12-31', '2027-01-01',
]
let ids: Record<string, string>

beforeAll(async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', ref: 'section', name: 'Фильтры календаря' },
    { op: 'createCollection', ref: 'events', sectionId: '$section', name: 'События' },
    { op: 'addField', ref: 'date', collectionId: '$events', type: 'date', name: 'Дата' },
    { op: 'addField', ref: 'instant', collectionId: '$events', type: 'datetime', name: 'Момент' },
    { op: 'addField', ref: 'note', collectionId: '$events', type: 'text', name: 'Описание' },
    { op: 'addField', ref: 'price', collectionId: '$events', type: 'money', name: 'Стоимость' },
    ...dates.map(date => ({ op: 'createRecord', collectionId: '$events', values: { $date: date } })),
    {
      op: 'createRecord', ref: 'escaped', collectionId: '$events',
      values: { $note: 'Текст %_\\ на экране', $price: { amount: '2.30', currency: 'RUB' } },
    },
    {
      op: 'createRecord', ref: 'wild', collectionId: '$events',
      values: { $note: 'текст А\\ на экране', $price: { amount: '2.30', currency: 'USD' } },
    },
    {
      op: 'createRecord', ref: 'before', collectionId: '$events',
      values: { $instant: '2026-03-08T20:59:59Z', $price: { amount: '2.40', currency: 'RUB' } },
    },
    {
      op: 'createRecord', ref: 'start', collectionId: '$events',
      values: { $instant: '2026-03-08T21:00:00Z' },
    },
    {
      op: 'createRecord', ref: 'end', collectionId: '$events',
      values: { $instant: '2026-03-09T20:59:59Z' },
    },
    {
      op: 'createRecord', ref: 'after', collectionId: '$events',
      values: { $instant: '2026-03-09T21:00:00Z' },
    },
  ], { pool, clientId: 'query-filters-fixture', source: 'Тестовые даты и строки' })
  ids = refs
})

describe('фильтры запросов', () => {
  it('ищет подстроку без учёта регистра и воспринимает %, _ и обратную косую черту буквально', async () => {
    const result = await runQuery({
      collectionId: ids.events,
      select: [{ key: 'note', field: { fieldId: ids.note } }],
      filters: [{ field: { fieldId: ids.note }, op: 'contains', value: 'тЕкСТ %_\\' }],
    }, { pool })
    expect(result.rows).toEqual([{ id: ids.escaped, version: 1, note: 'Текст %_\\ на экране' }])
    await expect(runQuery({
      collectionId: ids.events,
      select: [{ key: 'note', field: { fieldId: ids.note } }],
      filters: [{ field: { fieldId: ids.date }, op: 'contains', value: '2026' }],
    }, { pool })).rejects.toMatchObject({ name: 'EngineError', code: 'VALIDATION' })
  })

  it('фильтрует массив значений, учитывает валюту и исключает все строки для пустого массива', async () => {
    const query = { collectionId: ids.events, aggregates: [{ key: 'count', op: 'count' }] }
    const values = ['2026-03-09', '2026-03-08', '2026-03-09']
    const matches = await runQuery({
      ...query, filters: [{ field: { fieldId: ids.date }, op: 'in', value: values }],
    }, { pool })
    const empty = await runQuery({
      ...query, filters: [{ field: { fieldId: ids.date }, op: 'in', value: [] }],
    }, { pool })
    const money = await runQuery({
      ...query,
      filters: [{
        field: { fieldId: ids.price }, op: 'in',
        value: [{ amount: '2.30', currency: 'USD' }, { amount: '2.40', currency: 'RUB' }],
      }],
    }, { pool })
    expect(matches.rows).toEqual([{ count: '2' }])
    expect(empty.rows).toEqual([{ count: '0' }])
    expect(money.rows).toEqual([{ count: '2' }])
    await expect(runQuery({
      ...query, filters: [{ field: { fieldId: ids.price }, op: 'in', value: ['2.30'] }],
    }, { pool })).rejects.toMatchObject({ name: 'EngineError', code: 'VALIDATION' })
  })

  it.each([
    [{ kind: 'today' }, ['2026-03-09']],
    [{ kind: 'thisWeek' }, ['2026-03-09', '2026-03-10', '2026-03-15']],
    [{ kind: 'lastWeek' }, ['2026-03-02', '2026-03-08']],
    [{ kind: 'lastMonth' }, ['2026-02-01', '2026-02-28']],
    [{ kind: 'thisYear' }, dates.filter(date => date.startsWith('2026-'))],
    [{ kind: 'nextDays', days: 2 }, ['2026-03-09', '2026-03-10']],
  ] as const)('возвращает даты локального периода %j', async (value, expected) => {
    const result = await runQuery({
      collectionId: ids.events,
      groupBy: [{ key: 'date', field: { fieldId: ids.date } }],
      filters: [{ field: { fieldId: ids.date }, op: 'inDateRange', value }],
    }, calendar)
    expect(result.rows).toEqual(expected.map(date => ({ date })))
  })

  it('ограничивает today по местному времени для datetime', async () => {
    const result = await runQuery({
      collectionId: ids.events,
      select: [{ key: 'instant', field: { fieldId: ids.instant } }],
      filters: [{ field: { fieldId: ids.instant }, op: 'inDateRange', value: { kind: 'today' } }],
      orderBy: [{ key: 'instant', direction: 'asc' }],
    }, calendar)
    expect(result.rows).toEqual([
      { id: ids.start, version: 1, instant: '2026-03-08T21:00:00.000000Z' },
      { id: ids.end, version: 1, instant: '2026-03-09T20:59:59.000000Z' },
    ])
  })
})
