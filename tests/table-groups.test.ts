import { Client } from 'pg'
import { beforeAll, expect, it, vi } from 'vitest'
import { applyPlan, runQuery } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const calendar = { pool, timeZone: 'America/New_York', now: new Date('2026-03-18T18:00:00Z') }
const rub = (amount: string) => ({ amount, currency: 'RUB' })
const usd = (amount: string) => ({ amount, currency: 'USD' })
let ids: Record<string, string>

beforeAll(async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Проверка групп', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Площадки', ref: 'places' },
    { op: 'addField', collectionId: '$places', name: 'Название', type: 'text', ref: 'name' },
    { op: 'addField', collectionId: '$places', name: 'Вместимость', type: 'decimal', ref: 'capacity' },
    { op: 'setTitleField', collectionId: '$places', fieldId: '$name' },
    { op: 'createRecord', collectionId: '$places', values: { $name: 'Ива', $capacity: '2' }, ref: 'willow' },
    { op: 'createRecord', collectionId: '$places', values: { $name: 'Липа', $capacity: '3' }, ref: 'linden' },
    { op: 'createCollection', sectionId: '$section', name: 'Записи', ref: 'records' },
    { op: 'addField', collectionId: '$records', name: 'Отметка времени', type: 'datetime', ref: 'at' },
    { op: 'addField', collectionId: '$records', name: 'Площадка', type: 'link', targetCollectionId: '$places', ref: 'place' },
    { op: 'addField', collectionId: '$records', name: 'Вид', type: 'choice', ref: 'kind' },
    { op: 'addField', collectionId: '$records', name: 'Проверено', type: 'boolean', ref: 'checked' },
    { op: 'addField', collectionId: '$records', name: 'Сумма', type: 'money', ref: 'amount' },
    { op: 'addOption', fieldId: '$kind', name: 'Зета', ref: 'zeta' },
    { op: 'addOption', fieldId: '$kind', name: 'Альфа', ref: 'alpha' },
    { op: 'addOption', fieldId: '$kind', name: 'Бета', ref: 'beta' },
    { op: 'createRecord', collectionId: '$records', ref: 'a1', values: {
      $at: '2026-02-01T05:00:00Z', $place: '$willow', $kind: '$zeta', $checked: true, $amount: rub('-9'),
    } },
    { op: 'createRecord', collectionId: '$records', ref: 'a2', values: {
      $at: '2026-02-01T04:59:59.999999Z', $place: '$linden', $kind: '$zeta', $checked: false, $amount: rub('-3'),
    } },
    { op: 'createRecord', collectionId: '$records', ref: 'b1', values: {
      $at: '2026-03-01T05:00:00Z', $place: '$willow', $kind: '$alpha', $checked: false, $amount: rub('5'),
    } },
    { op: 'createRecord', collectionId: '$records', ref: 'b2', values: {
      $place: '$linden', $kind: '$alpha', $checked: true, $amount: rub('1'),
    } },
    { op: 'createRecord', collectionId: '$records', ref: 'c1', values: {
      $at: '2026-02-04T05:00:00Z', $place: '$willow', $kind: '$beta', $checked: true, $amount: usd('40'),
    } },
    { op: 'createRecord', collectionId: '$records', ref: 'empty', values: { $amount: rub('20') } },
  ], { ...calendar, clientId: 'table-groups-fixture', source: 'Тестовые группы записей' })
  ids = refs
})

function query() {
  return {
    collectionId: ids.records,
    select: [{ key: 'at', field: { fieldId: ids.at } }],
    orderBy: [{ key: 'at', direction: 'asc' }],
  }
}

function rubSelection() {
  return {
    ...query(), recordIds: [ids.a1, ids.a2, ids.b1, ids.b2, ids.empty],
    tableFilter: { groupBy: ids.kind },
  }
}

it('показывает полные суммы групп до пагинации и сортирует по модулю общей валюты', async () => {
  const selection = rubSelection()
  const first = await runQuery({ ...selection, limit: 1 }, calendar)
  expect(first.rows.map(row => row.id)).toEqual([ids.a2])
  expect(first.groups).toEqual([
    { key: ids.zeta, label: 'Зета', offset: 0, count: 2, sums: [{ amount: '-12', currency: 'RUB', fieldId: ids.amount }] },
    { key: ids.alpha, label: 'Альфа', offset: 2, count: 2, sums: [{ amount: '6', currency: 'RUB', fieldId: ids.amount }] },
    { key: '', label: 'Пусто', offset: 4, count: 1, sums: [{ amount: '20', currency: 'RUB', fieldId: ids.amount }] },
  ])
  expect(first.totals).toEqual({ count: 5, sums: [{ amount: '14', currency: 'RUB', fieldId: ids.amount }] })
  const second = await runQuery({ ...selection, limit: 2, offset: 1 }, calendar)
  const third = await runQuery({ ...selection, limit: 2, offset: 3 }, calendar)
  const last = await runQuery({ ...selection, limit: 2, offset: 5 }, calendar)
  expect([...first.rows, ...second.rows, ...third.rows].map(row => row.id)).toEqual([ids.a2, ids.a1, ids.b1, ids.b2, ids.empty])
  expect(last).toMatchObject({ rows: [], totals: first.totals, groups: first.groups })
})

it('пропускает свёрнутые группы при пагинации и сохраняет их полные итоги', async () => {
  const selection = rubSelection()
  const full = await runQuery(selection, calendar)
  const collapsed = [ids.zeta]
  const read = { ...selection, tableFilter: { ...selection.tableFilter, collapsed } }
  const first = await runQuery({ ...read, limit: 1 }, calendar)
  const rest = await runQuery({ ...read, offset: 1, limit: 2 }, calendar)
  expect([...first.rows, ...rest.rows].map(row => row.id)).toEqual([ids.b1, ids.b2, ids.empty])
  expect(first.groups).toEqual(full.groups?.map((group, i) => ({ ...group, offset: i === 2 ? 2 : 0 })))
  const allCollapsed = [ids.zeta, ids.alpha, '']
  const none = await runQuery({ ...read, tableFilter: { ...read.tableFilter, collapsed: allCollapsed } }, calendar)
  expect(none).toMatchObject({
    rows: [], totals: full.totals, groups: full.groups?.map(group => ({ ...group, offset: 0 })),
  })
  const empty = await runQuery({ ...selection, recordIds: [] }, calendar)
  expect(empty).toMatchObject({ rows: [], groups: [], totals: { count: 0, sums: [] } })
})

it('при смешанных валютах сортирует по названию и использует подписи ссылок, да и нет', async () => {
  const result = await runQuery({ ...query(), tableFilter: { groupBy: ids.kind } }, calendar)
  expect(result.groups?.map(group => group.key)).toEqual([ids.alpha, ids.beta, ids.zeta, ''])
  expect(result.totals?.sums).toEqual([
    { fieldId: ids.amount, currency: 'RUB', amount: '14' }, { fieldId: ids.amount, currency: 'USD', amount: '40' },
  ])
  const links = await runQuery({ ...query(), tableFilter: { groupBy: ids.place } }, calendar)
  expect(links.groups).toMatchObject([
    { key: ids.willow, label: 'Ива', count: 3, offset: 0 }, { key: ids.linden, label: 'Липа', count: 2, offset: 3 },
    { key: '', label: 'Пусто', count: 1, offset: 5 },
  ])
  const booleans = await runQuery({ ...query(), tableFilter: { groupBy: ids.checked, metric: { op: 'count' } } }, calendar)
  expect(booleans.groups).toMatchObject([
    { key: 'true', label: 'Да', count: 3, offset: 0, sums: [] }, { key: 'false', label: 'Нет', count: 2, offset: 3, sums: [] },
    { key: '', count: 1, offset: 5, sums: [] },
  ])
})

it('группирует по местным месяцам от новых к старым', async () => {
  const result = await runQuery({ ...query(), tableFilter: { groupBy: ids.at } }, calendar)
  expect(result.groups).toMatchObject([
    { key: '2026-03-01', count: 1, offset: 0 }, { key: '2026-02-01', count: 2, offset: 1 },
    { key: '2026-01-01', count: 1, offset: 3 }, { key: '', count: 2, offset: 4 },
  ])
  expect(result.rows.slice(0, 4).map(row => row.id)).toEqual([ids.b1, ids.a1, ids.c1, ids.a2])
})

it('вычисляет выбранный агрегат по точным исходным значениям указанной валюты', async () => {
  const field = { fieldId: ids.amount }
  for (const op of ['avg', 'min', 'max'] as const) {
    const widget = await runQuery({
      collectionId: ids.records, recordIds: rubSelection().recordIds,
      aggregates: [{ key: 'amount', field, op }],
    }, calendar)
    const result = await runQuery({
      ...query(), limit: 1, tableFilter: { metric: { op, field, currency: 'RUB' } },
    }, calendar)
    expect(result.rows).toHaveLength(1)
    expect(result.totals).toMatchObject({ count: 5, sums: [{ fieldId: ids.amount }] })
    const sum = result.totals?.sums[0]
    expect({ amount: sum?.amount, currency: sum?.currency }).toEqual(widget.rows[0]?.amount)
  }
})

it('требует считать сумму и среднее в исходной таблице связанного столбца', async () => {
  const field = { fieldId: ids.capacity, via: ids.place }
  for (const op of ['sum', 'avg'] as const) {
    await expect(runQuery({ ...query(), tableFilter: { metric: { op, field } } }, calendar))
      .rejects.toMatchObject({ code: 'INVALID_AGGREGATE' })
  }
  const max = await runQuery({ ...query(), tableFilter: { metric: { op: 'max', field } } }, calendar)
  expect(max.totals).toEqual({ count: 5, sums: [{ fieldId: ids.capacity, amount: '3' }] })
})

it('разделяет величины по единице исходного объекта в общих итогах и в группах', async () => {
  const { refs } = await applyPlan([
    { op: 'createCollection', sectionId: ids.section, name: 'Резервуары', ref: 'owners' },
    { op: 'addField', collectionId: '$owners', name: 'Единица', type: 'text', ref: 'unit' },
    { op: 'createRecord', collectionId: '$owners', values: { $unit: 'кг' }, ref: 'kilogram' },
    { op: 'createRecord', collectionId: '$owners', values: { $unit: 'л' }, ref: 'litre' },
    { op: 'createCollection', sectionId: ids.section, name: 'Поступления', ref: 'flows' },
    { op: 'addField', collectionId: '$flows', name: 'Источник', type: 'link', targetCollectionId: '$owners', ref: 'from' },
    { op: 'addField', collectionId: '$flows', name: 'Назначение', type: 'link', targetCollectionId: '$owners', ref: 'to' },
    { op: 'addField', collectionId: '$flows', name: 'Величина', type: 'decimal', ref: 'volume' },
    { op: 'addField', collectionId: '$flows', name: 'Группа', type: 'choice', ref: 'group' },
    { op: 'addOption', fieldId: '$group', name: 'Альфа', ref: 'alpha' },
    { op: 'addOption', fieldId: '$group', name: 'Зета', ref: 'zeta' },
    { op: 'setEvent', collectionId: '$flows', event: {
      valueFieldId: '$volume', transfer: { fromFieldId: '$from', toFieldId: '$to', unitFieldId: '$unit' },
    } },
    { op: 'createRecord', collectionId: '$flows', values: { $from: '$kilogram', $volume: '1', $group: '$alpha' } },
    { op: 'createRecord', collectionId: '$flows', values: { $from: '$kilogram', $volume: '2', $group: '$zeta' } },
    { op: 'createRecord', collectionId: '$flows', values: { $from: '$litre', $volume: '3', $group: '$zeta' } },
  ], { ...calendar, clientId: 'table-group-units', source: 'Тест единиц исходных объектов' })
  const measure = (amount: string, unit: string) => ({ fieldId: refs.volume, amount, unit })
  const totals = { count: 3, sums: [measure('3', 'кг'), measure('3', 'л')] }
  const grouped = await runQuery({ collectionId: refs.flows, tableFilter: { groupBy: refs.group } }, calendar)
  expect(grouped.totals).toEqual(totals)
  expect(grouped.groups).toEqual([
    { key: refs.alpha, label: 'Альфа', count: 1, offset: 0, sums: [measure('1', 'кг')] },
    { key: refs.zeta, label: 'Зета', count: 2, offset: 1, sums: [measure('2', 'кг'), measure('3', 'л')] },
  ])
  const plain = await runQuery({ collectionId: refs.flows, tableFilter: {
    conditions: [{ field: { fieldId: refs.group }, op: 'in', values: [refs.alpha, refs.zeta] }],
  } }, calendar)
  expect(plain.totals).toEqual(totals)
})

it('число SQL-запросов не растёт с числом групп', async () => {
  const driver = vi.spyOn(Client.prototype, 'query')
  try {
    const filter = { ...query(), tableFilter: { groupBy: ids.kind } }
    const single = await runQuery({ ...filter, recordIds: [ids.a1], limit: 1 }, calendar)
    const calls = driver.mock.calls.length
    driver.mockClear()
    const multiple = await runQuery({ ...filter, limit: 1 }, calendar)
    expect(single.groups).toHaveLength(1)
    expect(multiple.groups).toHaveLength(4)
    expect(driver.mock.calls).toHaveLength(calls)
  } finally { driver.mockRestore() }
})
