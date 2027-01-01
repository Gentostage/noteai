import { randomUUID } from 'node:crypto'
import { beforeAll, expect, it } from 'vitest'
import { tableSource } from '../app/utils/widget-render'
import { widgetRows } from '../app/utils/widget-rows'
import { applyPlan, changeWidgets, describeCatalog, listWidgets, readHome, readOverview, runQuery } from '../server/engine'
import type { Catalog, QueryResult } from '../shared/model'
import type { Query } from '../shared/query'
import type { WidgetView } from '../shared/widgets'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const clock = { pool, timeZone: 'Europe/Moscow', now: new Date('2026-04-01T10:00:00Z') }
const context = () => ({ ...clock, clientId: randomUUID(), source: 'Тест детализации карточки' })
const money = (amount: string, currency = 'RUB') => ({ amount, currency })
const slot = 'data'
type Row = QueryResult['rows'][number]
let refs: Record<string, string>
let catalog: Catalog
let overview: WidgetView[]
let home: WidgetView[]

beforeAll(async () => {
  const setup = await applyPlan([
    { op: 'createSection', name: 'Проверка детализации', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Участки', ref: 'owners' },
    { op: 'addField', collectionId: '$owners', name: 'Название', type: 'text', ref: 'title' },
    { op: 'setTitleField', collectionId: '$owners', fieldId: '$title' },
    { op: 'addField', collectionId: '$owners', name: 'Зона', type: 'choice', ref: 'zone' },
    { op: 'addOption', fieldId: '$zone', name: 'Север', ref: 'northZone' },
    { op: 'addOption', fieldId: '$zone', name: 'Юг', ref: 'southZone' },
    { op: 'createRecord', collectionId: '$owners', ref: 'north', values: { $title: 'Явор', $zone: '$northZone' } },
    { op: 'createRecord', collectionId: '$owners', ref: 'south', values: { $title: 'Бук', $zone: '$southZone' } },
    { op: 'createCollection', sectionId: '$section', name: 'Замеры', ref: 'records' },
    { op: 'addField', collectionId: '$records', name: 'Момент', type: 'datetime', ref: 'at' },
    { op: 'addField', collectionId: '$records', name: 'Сумма', type: 'money', ref: 'amount' },
    { op: 'addField', collectionId: '$records', name: 'Отметка', type: 'boolean', ref: 'marker' },
    { op: 'addField', collectionId: '$records', name: 'Участок', type: 'link', targetCollectionId: '$owners', ref: 'owner' },
    { op: 'setEvent', collectionId: '$records', event: { dateFieldId: '$at', valueFieldId: '$amount' } },
    { op: 'addComputedField', collectionId: '$owners', name: 'Итог с отметки', computed: {
      aggregate: 'sum', sourceCollectionId: '$records', fieldId: '$amount', linkFieldId: '$owner',
      sinceLast: { dateFieldId: '$at', partitionFieldId: '$owner', markerFieldId: '$marker', markerValue: true },
    } },
    { op: 'createRecord', collectionId: '$records', ref: 'march', values: {
      $at: '2026-03-31T20:59:59.999999Z', $amount: money('800'), $owner: '$north',
    } },
    { op: 'createRecord', collectionId: '$records', ref: 'opening', values: {
      $at: '2026-03-31T21:00:00Z', $amount: money('1000'), $owner: '$north', $marker: true,
    } },
    { op: 'createRecord', collectionId: '$records', ref: 'aprilRub', values: {
      $at: '2026-03-31T21:00:01Z', $amount: money('12.125'), $owner: '$north',
    } },
    { op: 'createRecord', collectionId: '$records', ref: 'aprilUsd', values: {
      $at: '2026-04-01T04:30:00Z', $amount: money('7.25', 'USD'), $owner: '$north',
    } },
    { op: 'createRecord', collectionId: '$records', ref: 'noOwner', values: {
      $at: '2026-04-01T06:00:00Z', $amount: money('2.5'),
    } },
    { op: 'createRecord', collectionId: '$records', ref: 'southEvent', values: {
      $at: '2026-04-01T06:01:00Z', $amount: money('5'), $owner: '$south',
    } },
    { op: 'createRecord', collectionId: '$records', ref: 'noAmount', values: { $at: '2026-04-01T07:00:00Z', $owner: '$north' } },
    { op: 'createRecord', collectionId: '$records', ref: 'future', values: {
      $at: '2026-04-01T12:00:00Z', $amount: money('500'), $owner: '$north',
    } },
    { op: 'createRecord', collectionId: '$records', ref: 'undated', values: { $amount: money('3') } },
  ], context())
  refs = setup.refs
  const sectionId = refs.section!
  const collectionId = refs.records!
  const at = { fieldId: refs.at! }
  const amount = { fieldId: refs.amount! }
  const owner = { fieldId: refs.owner! }
  const zone = { fieldId: refs.zone!, via: refs.owner! }
  const title = { fieldId: refs.title!, via: refs.owner! }
  const sum = { op: 'sum', key: 'total', field: amount } as const
  const rowCount = { op: 'count', key: 'rows' } as const
  const paidCount = { op: 'count', key: 'total', field: amount } as const
  const april: Query['filters'] = [
    { op: 'inDateRange', field: at, value: { kind: 'thisMonth' } },
    { op: 'gte', field: at, value: '2026-03-31T21:00:00Z' },
  ]
  const chart = (title: string, query: Partial<Query>) => ({
    op: 'create', sectionId, title, template: 'chart', chartType: 'table',
    bindings: { data: { kind: 'query', query: { collectionId, ...query } } },
  })
  await changeWidgets([
    chart('По месяцам', {
      timeline: 'all', excludeMarked: false, groupBy: [{ key: 'month', field: at, period: 'month' }], aggregates: [sum],
      // Здесь отметки исключает сам запрос карточки.
      filters: [{ op: 'isNotNull', field: amount }, { op: 'isNull', field: { fieldId: refs.marker! } }],
    }),
    chart('По зоне участка', { groupBy: [{ key: 'zone', field: zone }], aggregates: [sum], filters: april }),
    chart('С отметки', {
      groupBy: [{ key: 'owner', field: owner }], aggregates: [sum], sinceLast: {
        dateFieldId: refs.at!, partitionFieldId: refs.owner!, markerFieldId: refs.marker!, markerValue: true,
      },
    }),
    chart('Суммы с заполненным значением', {
      groupBy: [{ key: 'zone', field: zone }], aggregates: [paidCount], filters: april,
    }),
    chart('Отношение', {
      groupBy: [{ key: 'zone', field: zone }], aggregates: [rowCount, paidCount], filters: april,
      ratios: [{ key: 'ratio', numerator: 'total', denominator: 'rows' }],
    }),
    chart('Сортировка строк', {
      select: [{ key: 'name', field: title }, { key: 'instant', field: at }],
      orderBy: [{ key: 'name', direction: 'desc' }, { key: 'instant', direction: 'asc' }],
    }),
    { op: 'create', sectionId, title: 'Два источника', template: 'card', bindings: { value: {
      kind: 'formula',
      inputs: {
        events: { kind: 'query', query: { collectionId, aggregates: [rowCount] } },
        owners: { kind: 'query', query: { collectionId: refs.owners, aggregates: [rowCount] } },
      },
      formula: { op: 'add', left: { op: 'input', name: 'events' }, right: { op: 'input', name: 'owners' } },
    } } },
  ], context())
  const cards = await listWidgets({ ...clock, sectionId })
  await changeWidgets(cards.filter(card => ['По месяцам', 'По зоне участка'].includes(card.title)).map(card => ({
    op: 'pin', pinned: true, sectionId, widgetId: card.id, expectedVersion: card.version,
  })), context())
  catalog = await describeCatalog(clock)
  overview = (await readOverview({ ...clock, sectionId })).items
  home = (await readHome(clock)).sections.find(section => section.id === sectionId)!.items
})

function card(title: string, items = overview) {
  const widget = items.find(item => item.title === title)
  expect(widget, title).toBeDefined()
  expect(widget!.errors).toEqual({})
  return widget!
}

function rows(widget: WidgetView): Row[] {
  return widget.data[slot]!.rows
}

function inRef(value: Row[string] | undefined, id?: string) {
  return !!id && value && typeof value === 'object' && 'id' in value && value.id === id
}

async function detail(widget: WidgetView, row: Row) {
  const drilldown = widgetRows(widget, slot, catalog, row)
  expect(drilldown).toBeDefined()
  const target = tableSource(widget, drilldown!, slot)
  expect(target).toBeDefined()
  const table = await runQuery({ ...target!.query, collectionId: drilldown!.collectionId, tableFilter: target!.tableFilter }, clock)
  return { target: target!, table }
}

function expectSameMoney(row: Row, table: QueryResult, names: string[]) {
  expect(table.rows.map(row => row.id).sort()).toEqual(names.map(name => refs[name]).sort())
  expect(table.totals?.count).toBe(names.length)
  expect(table.totals?.sums.map(({ amount, currency }) => ({ amount, currency })))
    .toEqual(Array.isArray(row.total) ? row.total : [row.total])
}

it('переходит из обзора и с Главной по местному месяцу и пустой группе', async () => {
  for (const page of [overview, home]) {
    const widget = card('По месяцам', page)
    const march = rows(widget).find(row => row.month === '2026-03-01')!
    const april = rows(widget).find(row => row.month === '2026-04-01')!
    const undated = rows(widget).find(row => row.month === null)!
    expect(march.total).toEqual(money('800'))
    expect(april.total).toEqual([money('519.625'), money('7.25', 'USD')])
    const { target, table } = await detail(widget, april)
    expect(target.tableFilter?.conditions).toContainEqual({
      op: 'dates', field: { fieldId: refs.at }, from: '2026-04-01', to: '2026-04-30',
    })
    expect(target.query).toMatchObject({ timeline: 'all', excludeMarked: false })
    expectSameMoney(april, table, ['aprilRub', 'aprilUsd', 'noOwner', 'southEvent', 'future'])
    expectSameMoney(march, (await detail(widget, march)).table, ['march'])
    const missing = await detail(widget, undated)
    expect(missing.target.tableFilter?.conditions).toContainEqual({ op: 'isNull', field: { fieldId: refs.at } })
    expectSameMoney(undated, missing.table, ['undated'])
  }
})

it('раскрывает группу по связанному полю и сохраняет ограничение текущим временем и валюты', async () => {
  for (const page of [overview, home]) {
    const widget = card('По зоне участка', page)
    const north = rows(widget).find(row => inRef(row.zone, refs.northZone))!
    const missing = rows(widget).find(row => row.zone === null)!
    expect(north.total).toEqual([money('1012.125'), money('7.25', 'USD')])
    const { table, target } = await detail(widget, north)
    expect(target.tableFilter?.conditions).toEqual([
      { op: 'in', field: { fieldId: refs.zone, via: refs.owner }, values: [refs.northZone] },
      { op: 'inDateRange', field: { fieldId: refs.at }, value: { kind: 'thisMonth' } },
    ])
    expect(target.query).toMatchObject({
      timeline: 'current', filters: [{ op: 'gte', field: { fieldId: refs.at }, value: '2026-03-31T21:00:00Z' }],
    })
    expectSameMoney(north, table, ['opening', 'aprilRub', 'aprilUsd'])
    expectSameMoney(missing, (await detail(widget, missing)).table, ['noOwner'])
  }
})

it('сохраняет границу sinceLast и считает только заполненные значения для count(field)', async () => {
  const since = card('С отметки')
  const north = rows(since).find(row => inRef(row.owner, refs.north))!
  const { table, target } = await detail(since, north)
  expect(target.query?.sinceLast).toMatchObject({ markerFieldId: refs.marker, markerValue: true })
  expectSameMoney(north, table, ['opening', 'aprilRub', 'aprilUsd'])

  const count = card('Суммы с заполненным значением')
  const counted = rows(count).find(row => inRef(row.zone, refs.northZone))!
  expect(counted.total).toBe('3')
  const countedTable = (await detail(count, counted)).table
  expect(countedTable.totals).toEqual({ count: Number(counted.total), sums: [] })
  expect(countedTable.rows.map(row => row.id).sort()).toEqual([refs.aprilRub, refs.aprilUsd, refs.opening].sort())
})

it('отношение и формула из разных таблиц не получают переход к строкам', () => {
  const ratio = card('Отношение')
  const north = rows(ratio).find(row => inRef(row.zone, refs.northZone))!
  expect(north.ratio).toBeDefined()
  expect(widgetRows(ratio, slot, catalog, north)).toBeUndefined()
  expect(widgetRows(ratio, slot, catalog, north, 'ratio')).toBeUndefined()

  const formula = card('Два источника')
  expect(formula.data.value?.rows[0]?.value).toBeDefined()
  expect(widgetRows(formula, 'value', catalog, formula.data.value!.rows[0]!)).toBeUndefined()
})

it('переход из карточки записей сохраняет порядок по связанному полю', async () => {
  const widget = card('Сортировка строк')
  const source = widget.sources[slot]!
  const target = tableSource(widget, source, slot)
  expect(target).toMatchObject({
    orderBy: [{ key: 'via0', direction: 'desc' }, { key: refs.at, direction: 'asc' }],
    extraSelect: [{ key: 'via0', field: { fieldId: refs.title, via: refs.owner } }],
  })
  const table = await runQuery({
    ...target?.query, collectionId: source.collectionId, orderBy: target?.orderBy,
    select: [...target?.extraSelect ?? [], { key: refs.at, field: { fieldId: refs.at } }],
  }, clock)
  const ids = table.rows.map(row => row.id)
  expect(ids).toEqual(rows(widget).map(row => row.id))
  expect(ids.slice(0, 3)).toEqual([refs.march, refs.opening, refs.aprilRub])
})
