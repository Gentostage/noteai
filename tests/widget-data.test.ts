import { randomUUID } from 'node:crypto'
import { beforeAll, expect, it } from 'vitest'
import { querySchema } from '../shared/query'
import type { WidgetBlock, WidgetMeta } from '../shared/widgets'
import { withTransaction } from '../server/db'
import { applyPlan } from '../server/engine'
import { runQuery } from '../server/engine/query'
import { queryCalendar } from '../server/engine/query/filters'
import { resolveWidgetData } from '../server/engine/widget-data'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const calendar = queryCalendar('Europe/Moscow', new Date('2026-03-20T09:00:00Z'))
const context = () => ({ pool, clientId: randomUUID(), source: 'Данные виджетов' })
const money = (amount: string, currency: string) => ({ amount, currency })
let ids: Record<string, string>

beforeAll(async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Финансы', ref: 'section' },
    { op: 'createSection', name: 'Зал', ref: 'otherSection' },
    { op: 'createCollection', sectionId: '$section', name: 'Счета', ref: 'accounts' },
    { op: 'createCollection', sectionId: '$section', name: 'Операции', ref: 'events' },
    { op: 'createCollection', sectionId: '$otherSection', name: 'Тренировки', ref: 'other' },
    { op: 'addField', collectionId: '$accounts', name: 'Название', type: 'text', ref: 'title' },
    { op: 'setTitleField', collectionId: '$accounts', fieldId: '$title' },
    { op: 'addField', collectionId: '$accounts', name: 'Использовано', type: 'integer', ref: 'used' },
    { op: 'addField', collectionId: '$accounts', name: 'Лимит', type: 'integer', ref: 'limit' },
    { op: 'addField', collectionId: '$events', name: 'Дата', type: 'date', ref: 'day' },
    { op: 'addField', collectionId: '$events', name: 'Сумма', type: 'money', ref: 'amount' },
    { op: 'addField', collectionId: '$events', name: 'Вторая сумма', type: 'money', ref: 'alternate' },
    { op: 'addField', collectionId: '$events', name: 'Учтено', type: 'boolean', ref: 'posted' },
    { op: 'addField', collectionId: '$events', name: 'Отметка', type: 'boolean', ref: 'marker' },
    { op: 'addField', collectionId: '$events', name: 'Счёт', type: 'link', targetCollectionId: '$accounts', ref: 'account' },
    { op: 'createRecord', collectionId: '$accounts', values: { $title: 'Карта', $used: 3, $limit: 8 }, ref: 'card' },
    { op: 'createRecord', collectionId: '$accounts', values: { $title: 'Запасной' }, ref: 'spare' },
    { op: 'createRecord', collectionId: '$other', values: {}, ref: 'foreign' },
    { op: 'createRecord', collectionId: '$events', ref: 'old', values: {
      $account: '$card', $day: '2026-03-01', $posted: true, $amount: money('1000', 'RUB'),
    } },
    { op: 'createRecord', collectionId: '$events', ref: 'opening', values: {
      $account: '$card', $day: '2026-03-05', $posted: true, $marker: true, $amount: money('100', 'RUB'), $alternate: money('2', 'USD'),
    } },
    { op: 'createRecord', collectionId: '$events', ref: 'rub', values: {
      $account: '$card', $day: '2026-03-10', $posted: true, $amount: money('2', 'RUB'), $alternate: money('3', 'EUR'),
    } },
    { op: 'createRecord', collectionId: '$events', ref: 'usd', values: {
      $account: '$card', $day: '2026-03-12', $posted: true, $amount: money('9', 'USD'), $alternate: money('4', 'USD'),
    } },
    { op: 'createRecord', collectionId: '$events', ref: 'draft', values: {
      $account: '$card', $day: '2026-03-13', $posted: false, $amount: money('123', 'RUB'),
    } },
    { op: 'addComputedField', collectionId: '$accounts', name: 'Остаток', ref: 'balance', computed: {
      sourceCollectionId: '$events', linkFieldId: '$account', aggregate: 'sum', fieldId: '$amount',
      filters: [{ field: { fieldId: '$posted' }, op: 'eq', value: true }],
      sinceLast: { dateFieldId: '$day', partitionFieldId: '$account', markerFieldId: '$marker', markerValue: true },
    } },
  ], context())
  ids = refs
})

function widget(root: WidgetBlock, bindings: WidgetMeta['bindings']): WidgetMeta {
  return {
    id: randomUUID(), title: 'Показатели', sectionId: ids.section!, version: 1, position: 1, pinned: true,
    style: { background: 'surface', accent: 'blue', pattern: 'none', size: 'medium' }, root, bindings,
  }
}

function resolve(items: WidgetMeta[], validate: boolean | 'restore' = true) {
  return withTransaction(pool, tx => resolveWidgetData(tx, items, calendar, undefined, validate), 'read')
}

it('переиспользует запрос, считает каждую меру отдельно по валютам и сохраняет условия drill-down', async () => {
  const query = querySchema.parse({
    collectionId: ids.events, recordIds: [ids.opening, ids.rub, ids.usd, ids.old, ids.draft],
    filters: [{ field: { fieldId: ids.posted }, op: 'eq', value: true }],
    sinceLast: { dateFieldId: ids.day, partitionFieldId: ids.account, markerFieldId: ids.marker, markerValue: true },
    groupBy: [{ key: 'month', field: { fieldId: ids.day }, period: 'month' }],
    aggregates: [
      { key: 'total', op: 'sum', field: { fieldId: ids.amount } },
      { key: 'alt', op: 'sum', field: { fieldId: ids.alternate } },
      { key: 'count', op: 'count' },
    ],
    ratios: [{ key: 'average', numerator: 'total', denominator: 'count' }],
  })
  const [first, second] = await resolve([
    widget({ id: 'value', kind: 'value', slot: 'amount' }, { amount: { kind: 'query', query, key: 'total' } }),
    widget({ id: 'table', kind: 'chart', chartType: 'table', slot: 'table' }, { table: { kind: 'query', query } }),
  ])
  const result = first!.data.amount!
  expect(result).toBe(second!.data.table)
  expect(result.rows).toEqual([{
    month: '2026-03-01', count: '3', total: [money('102', 'RUB'), money('9', 'USD')],
    alt: [money('3', 'EUR'), money('6', 'USD')],
    average: [money(expect.stringMatching(/^34(?:\.0+)?$/), 'RUB'), money(expect.stringMatching(/^3(?:\.0+)?$/), 'USD')],
  }])
  expect(first!.sources.amount).toEqual({
    collectionId: ids.events, filters: query.filters, recordIds: query.recordIds, sinceLast: query.sinceLast,
  })
  await expect(runQuery(query, { pool })).rejects.toMatchObject({ code: 'MIXED_CURRENCIES' })
  const source = await runQuery(first!.sources.amount, { pool })
  expect(new Set(source.rows.map(row => row.id))).toEqual(new Set([ids.opening, ids.rub, ids.usd]))
  expect((await runQuery({ collectionId: ids.events, recordIds: [] }, { pool })).rows).toEqual([])
})

it('читает заголовок и вычисляемый остаток с источником сверки и переживает удаление соседней записи', async () => {
  const item = widget({ id: 'layout', kind: 'stack', children: [
    { id: 'title', kind: 'title', slot: 'title' },
    { id: 'balance', kind: 'value', slot: 'balance' },
    { id: 'spare', kind: 'caption', slot: 'spare' },
  ] }, {
    title: { kind: 'record', collectionId: ids.accounts!, recordId: ids.card! },
    balance: { kind: 'record', collectionId: ids.accounts!, recordId: ids.card!, fieldId: ids.balance! },
    spare: { kind: 'record', collectionId: ids.accounts!, recordId: ids.spare! },
  })
  const [initial] = await resolve([item])
  expect(initial!.data.title!.rows).toEqual([{ value: 'Карта' }])
  expect(initial!.sources.title).toEqual({ collectionId: ids.accounts, recordIds: [ids.card], filters: [] })
  expect(initial!.data.balance!.rows).toEqual([{ value: [money('102', 'RUB'), money('9', 'USD')] }])
  const source = await runQuery(initial!.sources.balance, { pool })
  expect(new Set(source.rows.map(row => row.id))).toEqual(new Set([ids.opening, ids.rub, ids.usd]))

  await applyPlan([{ op: 'deleteRecord', collectionId: ids.accounts, recordId: ids.spare }], context())
  const [refreshed] = await resolve([item], false)
  expect(refreshed!.errors).toEqual({})
  expect(refreshed!.data.spare!.rows).toEqual([])
  expect(refreshed!.data.title!.rows).toEqual([{ value: 'Карта' }])
  await expect(resolve([item])).rejects.toMatchObject({ code: 'NOT_FOUND', details: { slot: 'spare' } })
  const [restored] = await resolve([item], 'restore')
  expect(restored!.errors).toEqual({})
  expect(restored!.data.spare!.rows).toEqual([])
  expect(restored!.data.balance!.rows).toEqual(initial!.data.balance!.rows)
})

it('проверяет доступность столбца при восстановлении виджета', async () => {
  const { refs } = await applyPlan([
    { op: 'addField', collectionId: ids.accounts, name: 'Порог', type: 'integer', ref: 'threshold' },
  ], context())
  const item = widget({ id: 'value', kind: 'value', slot: 'value' }, { value: {
    kind: 'record', collectionId: ids.accounts!, recordId: ids.card!, fieldId: refs.threshold!,
  } })
  await expect(resolve([item], 'restore')).resolves.toMatchObject([{ errors: {} }])
  await applyPlan([{ op: 'archiveField', fieldId: refs.threshold }], context())
  await expect(resolve([item], 'restore')).rejects.toMatchObject({ code: 'NOT_FOUND', details: { slot: 'value' } })
})

it('отклоняет чужую таблицу, чужую запись, неверный ключ и несовместимый тип с указанием привязки', async () => {
  const rec = { kind: 'record' as const, collectionId: ids.accounts!, recordId: ids.card! }
  const cases: { binding: WidgetMeta['bindings'][string], code: string }[] = [
    { binding: { ...rec, recordId: ids.foreign! }, code: 'SCOPE_VIOLATION' },
    { binding: { ...rec, collectionId: ids.other!, recordId: ids.foreign! }, code: 'SCOPE_VIOLATION' },
    { binding: { ...rec, fieldId: ids.amount! }, code: 'NOT_FOUND' },
    { binding: { ...rec, fieldId: ids.title! }, code: 'VALIDATION' },
    { binding: { kind: 'query', query: querySchema.parse({ collectionId: ids.accounts }), key: 'missing' }, code: 'VALIDATION' },
    { binding: { kind: 'query', query: querySchema.parse({ collectionId: ids.accounts, recordIds: [ids.foreign] }) }, code: 'SCOPE_VIOLATION' },
  ]
  for (const { binding, code } of cases) {
    const item = widget({ id: 'value', kind: 'value', slot: 'value' }, { value: binding })
    await expect(resolve([item])).rejects.toMatchObject({ code, details: { slot: 'value' } })
  }
  const foreign = widget({ id: 'value', kind: 'value', slot: 'value' }, { value: cases[0]!.binding })
  await expect(resolve([foreign], 'restore')).rejects.toMatchObject({ code: 'SCOPE_VIOLATION', details: { slot: 'value' } })
  const [invalid] = await resolve([widget({ id: 'value', kind: 'value', slot: 'value' }, { value: cases[1]!.binding })], false)
  expect(invalid!.data.value).toBeUndefined()
  expect(invalid!.sources.value).toBeUndefined()
  expect(invalid!.errors.value).toBeTruthy()
})

it('проверяет живой лимит точек и запрещает графику сравнивать разные валюты', async () => {
  const record = { kind: 'record' as const, collectionId: ids.accounts!, recordId: ids.card! }
  const dots = widget({ id: 'dots', kind: 'dots', slot: 'used', limit: 'limit' }, {
    used: { ...record, fieldId: ids.used! }, limit: { ...record, fieldId: ids.limit! },
  })
  await expect(resolve([dots])).resolves.toMatchObject([{ errors: {} }])
  await applyPlan([{ op: 'updateRecord', collectionId: ids.accounts, recordId: ids.card, values: { [ids.limit!]: 33 } }], context())
  await expect(resolve([dots])).rejects.toMatchObject({ code: 'VALIDATION', message: expect.stringContaining('progress') })
  // Сохранённая ранее карточка может без потери данных перейти на полосу.
  const [live] = await resolve([dots], false)
  expect(live!.errors).toEqual({})
  expect(live!.data.limit!.rows).toEqual([{ value: 33 }])

  const chart = widget({ id: 'chart', kind: 'chart', chartType: 'bar', slot: 'chart' }, { chart: {
    kind: 'query', query: querySchema.parse({
      collectionId: ids.events, select: [{ key: 'amount', field: { fieldId: ids.amount } }],
    }),
  } })
  await expect(resolve([chart])).rejects.toMatchObject({ code: 'MIXED_CURRENCIES', details: { slot: 'chart' } })
})

it('отбирает отрицательные суммы по разным валютам и открывает те же строки', async () => {
  const { refs } = await applyPlan([
    { op: 'createRecord', collectionId: ids.events, values: { [ids.amount!]: money('-15', 'RUB') }, ref: 'rub' },
    { op: 'createRecord', collectionId: ids.events, values: { [ids.amount!]: money('-4', 'USD') }, ref: 'usd' },
    { op: 'createRecord', collectionId: ids.events, values: { [ids.amount!]: money('0', 'USD') } },
  ], context())
  const query = querySchema.parse({
    collectionId: ids.events,
    filters: [{ field: { fieldId: ids.amount }, op: 'lt', value: '0' }],
    aggregates: [{ key: 'spending', op: 'sum', field: { fieldId: ids.amount } }],
  })
  const [result] = await resolve([widget({ id: 'value', kind: 'value', slot: 'value' }, { value: { kind: 'query', query } })])
  expect(result!.data.value!.rows).toEqual([{ spending: [money('-15', 'RUB'), money('-4', 'USD')] }])
  const source = await runQuery(result!.sources.value, { pool })
  expect(new Set(source.rows.map(row => row.id))).toEqual(new Set([refs.rub, refs.usd]))
  await expect(runQuery({ ...query, filters: [{ field: { fieldId: ids.amount }, op: 'lt', value: '1' }] }, { pool }))
    .rejects.toMatchObject({ code: 'VALIDATION' })
})

it('проверяет длинные динамические значения в узких блоках только при сохранении', async () => {
  const name = 'Основной счёт для операций '.repeat(8).slice(0, 200)
  const amount = money('9007199254740993.19', 'RUB')
  const { refs } = await applyPlan([
    { op: 'createRecord', collectionId: ids.accounts, values: { [ids.title!]: name }, ref: 'named' },
    { op: 'createRecord', collectionId: ids.events, values: { [ids.amount!]: amount }, ref: 'large' },
  ], context())
  const bindings: WidgetMeta['bindings'] = {
    name: { kind: 'record', collectionId: ids.accounts!, recordId: refs.named! },
    amount: { kind: 'record', collectionId: ids.events!, recordId: refs.large!, fieldId: ids.amount! },
    total: { kind: 'query', query: querySchema.parse({
      collectionId: ids.events, recordIds: [ids.rub, ids.usd],
      aggregates: [{ key: 'total', op: 'sum', field: { fieldId: ids.amount } }],
    }) },
  }
  const cases = [
    { block: { id: 'name', kind: 'caption', slot: 'name' }, layout: 'columns', row: { value: name } },
    { block: { id: 'amount', kind: 'value', slot: 'amount' }, layout: 'row', row: { value: amount } },
    { block: { id: 'total', kind: 'value', slot: 'total' }, layout: 'columns', row: { total: [money('2', 'RUB'), money('9', 'USD')] } },
  ] as const
  const [whole] = await resolve([widget({ id: 'card', kind: 'stack', children: cases.map(({ block }) => block) }, bindings)])
  expect(whole!.errors).toEqual({})
  for (const { block, layout, row } of cases) {
    const item = widget({ id: 'narrow', kind: layout, children: [
      { id: 'inner', kind: 'stack', children: [block] },
      { id: 'icon', kind: 'icon', name: 'card' },
    ] }, { [block.slot]: bindings[block.slot]! })
    await expect(resolve([item])).rejects.toMatchObject({
      code: 'VALIDATION', details: { slot: block.slot }, message: expect.stringContaining('Перенесите блок в stack'),
    })
    const [opened] = await resolve([item], false)
    expect(opened!.errors).toEqual({})
    expect(opened!.data[block.slot]!.rows).toEqual([row])
  }
})

it('переиспользует локальный запрос графика и изолирует ручное чтение старого внешнего графика', async () => {
  const local = querySchema.parse({ collectionId: ids.accounts, aggregates: [{ key: 'total', op: 'count' }] })
  const foreign = querySchema.parse({ collectionId: ids.other, aggregates: [{ key: 'total', op: 'count' }] })
  const chart = (query: typeof local) => widget({ id: 'chart', kind: 'chart', chartType: 'number', slot: 'data' }, {
    data: { kind: 'query', query },
  })
  const list = (query: typeof local) => widget({ id: 'list', kind: 'list', slot: 'data' }, { data: { kind: 'query', query } })
  const [localChart, localList, oldChart, foreignList] = await resolve([
    chart(local), list(local), chart(foreign), list(foreign),
  ], false)
  expect(localChart!.data.data).toBe(localList!.data.data)
  expect(oldChart!.data.data!.rows).toEqual([{ total: '1' }])
  expect(foreignList!.data.data).toBeUndefined()
  expect(foreignList!.errors.data).toBeTruthy()
  await expect(resolve([chart(foreign)])).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
})

it('просит источник kind:query для списка и графиков', async () => {
  const blocks: WidgetBlock[] = [
    { id: 'list', kind: 'list', slot: 'data' },
    { id: 'sparkline', kind: 'sparkline', slot: 'data' },
    { id: 'chart', kind: 'chart', chartType: 'number', slot: 'data' },
  ]
  for (const block of blocks) {
    const item = widget(block, { data: { kind: 'record', collectionId: ids.accounts!, recordId: ids.card!, fieldId: ids.used! } })
    await expect(resolve([item])).rejects.toMatchObject({ code: 'VALIDATION', message: expect.stringContaining('kind:query') })
  }
})
