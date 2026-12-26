import { beforeAll, describe, expect, it } from 'vitest'
import { applyPlan } from '../server/engine'
import { runQuery } from '../server/engine/query'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const injection = "Пробная'); SELECT TRUE; --"
let ids: Record<string, string>

beforeAll(async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', ref: 'section', name: 'Спорт' },
    { op: 'createCollection', ref: 'subscriptions', sectionId: '$section', name: 'Абонементы' },
    { op: 'createCollection', ref: 'workouts', sectionId: '$section', name: 'Тренировки' },
    { op: 'addField', ref: 'title', collectionId: '$subscriptions', name: 'Название', type: 'text' },
    { op: 'addField', ref: 'price', collectionId: '$subscriptions', name: 'Цена', type: 'money' },
    { op: 'addField', ref: 'opened', collectionId: '$subscriptions', name: 'Дата покупки', type: 'date' },
    {
      op: 'addField', ref: 'subscription', collectionId: '$workouts', name: 'Абонемент',
      type: 'link', targetCollectionId: '$subscriptions',
    },
    { op: 'addField', ref: 'started', collectionId: '$workouts', name: 'Начало', type: 'datetime' },
    { op: 'addField', ref: 'note', collectionId: '$workouts', name: 'Заметка', type: 'text' },
    { op: 'addField', ref: 'volume', collectionId: '$workouts', name: 'Объём', type: 'decimal', unit: 'кг' },
    {
      op: 'addField', ref: 'weight', collectionId: '$workouts', name: 'Вес',
      type: 'decimal', unit: 'кг', aggregates: ['avg', 'max'],
    },
    {
      op: 'createRecord', ref: 'first', collectionId: '$subscriptions',
      values: { $title: 'Первый', $price: { amount: '15000.00', currency: 'RUB' }, $opened: '2026-03-01' },
    },
    {
      op: 'createRecord', ref: 'second', collectionId: '$subscriptions',
      values: { $title: 'Второй', $price: { amount: '15000.00', currency: 'RUB' }, $opened: '2026-03-02' },
    },
    {
      op: 'createRecord', ref: 'third', collectionId: '$subscriptions',
      values: { $title: 'Третий', $price: { amount: '200.00', currency: 'USD' }, $opened: '2026-03-15' },
    },
    {
      op: 'createRecord', ref: 'unused', collectionId: '$subscriptions',
      values: { $title: 'Свободный', $price: { amount: '42.00', currency: 'RUB' }, $opened: '2026-02-01' },
    },
    {
      op: 'createRecord', ref: 'early', collectionId: '$workouts',
      values: {
        $subscription: '$first', $started: '2026-03-01T04:30:00Z', $note: 'Техника', $volume: '9007199254740993.25',
      },
    },
    {
      op: 'createRecord', ref: 'march', collectionId: '$workouts',
      values: { $subscription: '$second', $started: '2026-03-01T05:30:00Z', $note: injection, $volume: '0.75' },
    },
    {
      op: 'createRecord', ref: 'beforeShift', collectionId: '$workouts',
      values: {
        $subscription: '$second', $started: '2026-03-08T06:59:59Z',
        $note: 'Перед переводом часов', $volume: '2.50', $weight: '2.00',
      },
    },
    {
      op: 'createRecord', ref: 'endOfDay', collectionId: '$workouts',
      values: {
        $subscription: '$second', $started: '2026-03-09T03:59:59Z',
        $note: 'Конец дня', $volume: '1.50', $weight: '4.00',
      },
    },
    {
      op: 'createRecord', ref: 'following', collectionId: '$workouts',
      values: { $started: '2026-03-09T04:00:00Z', $note: 'Следующий день' },
    },
    {
      op: 'createRecord', ref: 'deleted', collectionId: '$workouts',
      values: { $subscription: '$first', $started: '2026-03-08T21:00:00Z', $note: 'Удалена' },
    },
    { op: 'deleteRecord', collectionId: '$workouts', recordId: '$deleted' },
    {
      op: 'createRelation', ref: 'trainingRelation', name: 'Посещения',
      sourceCollectionId: '$subscriptions', targetCollectionId: '$workouts',
    },
    { op: 'linkRecords', relationId: '$trainingRelation', sourceId: '$first', targetId: '$early' },
    { op: 'linkRecords', relationId: '$trainingRelation', sourceId: '$second', targetId: '$march' },
    { op: 'linkRecords', relationId: '$trainingRelation', sourceId: '$second', targetId: '$beforeShift' },
    { op: 'linkRecords', relationId: '$trainingRelation', sourceId: '$second', targetId: '$endOfDay' },
    { op: 'linkRecords', relationId: '$trainingRelation', sourceId: '$first', targetId: '$following' },
    { op: 'unlinkRecords', relationId: '$trainingRelation', sourceId: '$first', targetId: '$following' },
  ], { pool, clientId: 'query-fixture', source: 'Тестовые тренировки и абонементы' })
  ids = refs
})

describe('исполнение запросов', () => {
  it.each(['sum', 'avg'])('отклоняет %s поля из другой коллекции и предлагает relatedCount', async (op) => {
    await expect(runQuery({
      collectionId: ids.workouts,
      aggregates: [{ key: 'price', op, field: { fieldId: ids.price, via: ids.subscription } }],
    }, { pool })).rejects.toMatchObject({
      name: 'EngineError',
      code: 'INVALID_AGGREGATE',
      message: expect.stringMatching(/коллекции-владельца.*relatedCount/),
    })
  })

  it('суммирует цены двух абонементов с одинаковой ценой и считает только активные тренировки', async () => {
    const result = await runQuery({
      collectionId: ids.subscriptions,
      filters: [
        { field: { fieldId: ids.opened }, op: 'gte', value: '2026-03-01' },
        { field: { fieldId: ids.price }, op: 'gte', value: { amount: '0', currency: 'RUB' } },
      ],
      aggregates: [
        { key: 'price', op: 'sum', field: { fieldId: ids.price } },
        { key: 'visits', op: 'relatedCount', linkFieldId: ids.subscription },
        { key: 'linked', op: 'relatedCount', relationId: ids.trainingRelation },
      ],
      ratios: [{ key: 'costPerVisit', numerator: 'price', denominator: 'visits' }],
    }, { pool })

    expect(result.columns).toEqual([
      { key: 'price', type: 'money' },
      { key: 'visits', type: 'decimal' },
      { key: 'linked', type: 'decimal' },
      { key: 'costPerVisit', type: 'money' },
    ])
    expect(result.rows).toEqual([{
      price: { amount: '30000.00', currency: 'RUB' },
      visits: '4',
      linked: '4',
      costPerVisit: { amount: expect.stringMatching(/^7500(?:\.0+)?$/), currency: 'RUB' },
    }])
  })

  it('возвращает null при нулевом знаменателе и поддерживает обратный подсчёт M:N', async () => {
    const result = await runQuery({
      collectionId: ids.subscriptions,
      filters: [{ field: { fieldId: ids.title }, op: 'eq', value: 'Свободный' }],
      aggregates: [
        { key: 'price', op: 'sum', field: { fieldId: ids.price } },
        { key: 'count', op: 'relatedCount', linkFieldId: ids.subscription },
      ],
      ratios: [{ key: 'cost', numerator: 'price', denominator: 'count' }],
    }, { pool })
    expect(result.rows).toEqual([{ price: { amount: '42.00', currency: 'RUB' }, count: '0', cost: null }])

    const reverse = await runQuery({
      collectionId: ids.workouts,
      filters: [{ field: { fieldId: ids.subscription }, op: 'isNotNull' }],
      aggregates: [{ key: 'count', op: 'relatedCount', relationId: ids.trainingRelation }],
    }, { pool })
    expect(reverse.rows).toEqual([{ count: '4' }])
  })

  it('проверяет валюту во всех группах до применения сортировки и пагинации', async () => {
    await expect(runQuery({
      collectionId: ids.subscriptions,
      groupBy: [{ key: 'month', field: { fieldId: ids.opened }, period: 'month' }],
      aggregates: [{ key: 'total', op: 'sum', field: { fieldId: ids.price } }],
      orderBy: [{ key: 'month', direction: 'asc' }],
      limit: 1,
      offset: 2,
    }, { pool })).rejects.toMatchObject({ name: 'EngineError', code: 'MIXED_CURRENCIES' })

    const result = await runQuery({
      collectionId: ids.subscriptions,
      filters: [{ field: { fieldId: ids.price }, op: 'gte', value: { amount: '0', currency: 'RUB' } }],
      groupBy: [{ key: 'month', field: { fieldId: ids.opened }, period: 'month' }],
      aggregates: [{ key: 'total', op: 'sum', field: { fieldId: ids.price } }],
      orderBy: [{ key: 'total', direction: 'desc' }],
      limit: 1,
    }, { pool })
    expect(result.rows).toEqual([{ month: '2026-03-01', total: { amount: '30000.00', currency: 'RUB' } }])
  })

  it('фильтрует этот месяц для date и группирует datetime по календарю пользователя', async () => {
    const calendar = { pool, timeZone: 'America/New_York', now: new Date('2026-03-01T02:00:00Z') }
    const current = await runQuery({
      collectionId: ids.subscriptions,
      select: [{ key: 'title', field: { fieldId: ids.title } }],
      filters: [{ field: { fieldId: ids.opened }, op: 'inDateRange', value: { kind: 'thisMonth' } }],
    }, calendar)
    expect(current.rows).toEqual([{ id: ids.unused, version: 1, title: 'Свободный' }])

    const grouped = await runQuery({
      collectionId: ids.workouts,
      groupBy: [{ key: 'month', field: { fieldId: ids.started }, period: 'month' }],
      aggregates: [{ key: 'count', op: 'count' }, { key: 'total', op: 'sum', field: { fieldId: ids.volume } }],
    }, calendar)
    expect(grouped.columns).toEqual([
      { key: 'month', type: 'date' }, { key: 'count', type: 'decimal' }, { key: 'total', type: 'decimal', unit: 'кг' },
    ])
    expect(grouped.rows).toEqual([
      { month: '2026-02-01', count: '1', total: '9007199254740993.25' },
      { month: '2026-03-01', count: '4', total: '4.75' },
    ])
  })

  it('учитывает границы дня при переходе на летнее время', async () => {
    const result = await runQuery({
      collectionId: ids.workouts,
      select: [{ key: 'note', field: { fieldId: ids.note } }],
      filters: [{ field: { fieldId: ids.started }, op: 'inDateRange', value: { kind: 'lastDays', days: 1 } }],
      orderBy: [{ key: 'note', direction: 'asc' }],
    }, { pool, timeZone: 'America/New_York', now: new Date('2026-03-08T20:00:00Z') })
    expect(result.rows).toEqual([
      { id: ids.endOfDay, version: 1, note: 'Конец дня' },
      { id: ids.beforeShift, version: 1, note: 'Перед переводом часов' },
    ])
  })

  it('подставляет строки параметрами и разрешает ровно один переход по FK', async () => {
    const result = await runQuery({
      collectionId: ids.workouts,
      select: [{ key: "Абонемент'; --", field: { fieldId: ids.title, via: ids.subscription } }],
      filters: [{ field: { fieldId: ids.note }, op: 'eq', value: injection }],
    }, { pool })
    expect(result.rows).toEqual([{ id: ids.march, version: 1, "Абонемент'; --": 'Второй' }])

    const missing = await runQuery({
      collectionId: ids.workouts,
      select: [{ key: 'subscription', field: { fieldId: ids.title, via: ids.subscription } }],
      filters: [{ field: { fieldId: ids.subscription }, op: 'isNull' }],
    }, { pool })
    expect(missing.rows).toEqual([{ id: ids.following, version: 1, subscription: null }])

    const linkedFilter = await runQuery({
      collectionId: ids.workouts,
      filters: [{ field: { fieldId: ids.title, via: ids.subscription }, op: 'eq', value: 'Второй' }],
      aggregates: [{ key: 'count', op: 'count' }],
    }, { pool })
    expect(linkedFilter.rows).toEqual([{ count: '3' }])

    await expect(runQuery({
      collectionId: ids.workouts,
      select: [{ key: 'result', field: { fieldId: ids.title, via: [ids.subscription, ids.title] } }],
    }, { pool })).rejects.toMatchObject({ name: 'EngineError', code: 'VALIDATION' })
    await expect(runQuery({
      collectionId: ids.workouts,
      select: [{ key: 'result', field: { fieldId: injection } }],
    }, { pool })).rejects.toMatchObject({ name: 'EngineError', code: 'VALIDATION' })
  })

  it('использует список агрегатов поля и сохраняет точность среднего и максимума', async () => {
    await expect(runQuery({
      collectionId: ids.workouts,
      aggregates: [{ key: 'weight', op: 'sum', field: { fieldId: ids.weight } }],
    }, { pool })).rejects.toMatchObject({ name: 'EngineError', code: 'INVALID_AGGREGATE' })
    const result = await runQuery({
      collectionId: ids.workouts,
      aggregates: [
        { key: 'average', op: 'avg', field: { fieldId: ids.weight } },
        { key: 'maximum', op: 'max', field: { fieldId: ids.weight } },
      ],
      ratios: [{ key: 'ratio', numerator: 'average', denominator: 'maximum' }],
    }, { pool })
    expect(result.rows).toEqual([{
      average: expect.stringMatching(/^3(?:\.0+)?$/),
      maximum: '4.00',
      ratio: expect.stringMatching(/^0\.750*$/),
    }])
  })

  it('включает обе части повторившегося часа около местной полуночи', async () => {
    const { refs } = await applyPlan([
      { op: 'createCollection', ref: 'logs', sectionId: ids.section, name: 'Отметки времени' },
      { op: 'addField', ref: 'instant', collectionId: '$logs', name: 'Момент', type: 'datetime' },
      { op: 'createRecord', collectionId: '$logs', values: { $instant: '2024-11-03T03:59:59Z' } },
      { op: 'createRecord', ref: 'earlier', collectionId: '$logs', values: { $instant: '2024-11-03T04:30:00Z' } },
      { op: 'createRecord', ref: 'later', collectionId: '$logs', values: { $instant: '2024-11-03T05:30:00Z' } },
    ], { pool, clientId: 'query-repeated-hour', source: 'Отметки вокруг смены часового пояса' })
    const result = await runQuery({
      collectionId: refs.logs,
      select: [{ key: 'instant', field: { fieldId: refs.instant } }],
      filters: [{ field: { fieldId: refs.instant }, op: 'inDateRange', value: { kind: 'lastDays', days: 1 } }],
      orderBy: [{ key: 'instant', direction: 'asc' }],
    }, { pool, timeZone: 'America/Havana', now: new Date('2024-11-03T18:00:00Z') })
    expect(result.rows).toEqual([
      { id: refs.earlier, version: 1, instant: '2024-11-03T04:30:00.000000Z' },
      { id: refs.later, version: 1, instant: '2024-11-03T05:30:00.000000Z' },
    ])
  })
})
