import { randomUUID } from 'node:crypto'
import { Client, type QueryConfig } from 'pg'
import { expect, it, vi } from 'vitest'
import { widgetCell } from '../shared/widgets'
import { applyPlan, changeWidgets, listWidgets, readHome, readOverview, runQuery } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const now = new Date('2032-05-09T14:00:00Z')
const context = () => ({ pool, now, timeZone: 'Europe/Moscow', clientId: randomUUID(), source: 'Тест истории расчёта' })
const input = (name: string) => ({ op: 'input', name })
const constant = (value: string) => ({ op: 'value', value, unit: 'мл' })
const value = (inputs: object, formula: unknown) => ({ kind: 'formula', inputs, formula })
const create = (sectionId: string, title: string, source: object) => ({
  op: 'create', sectionId, title, template: 'card', bindings: { value: source },
})

async function instruments(name: string) {
  const { refs: r } = await applyPlan([
    { op: 'createSection', name, ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Ёмкости', ref: 'base' },
    { op: 'addField', collectionId: '$base', name: 'Объём', type: 'decimal', unit: 'мл', ref: 'manual' },
    { op: 'createRecord', collectionId: '$base', ref: 'owner', values: { $manual: '50' } },
    { op: 'createCollection', sectionId: '$s', name: 'Замеры', ref: 'first' },
    { op: 'addField', collectionId: '$first', name: 'Дата', type: 'date', ref: 'day' },
    { op: 'addField', collectionId: '$first', name: 'Количество', type: 'decimal', unit: 'мл', ref: 'amount' },
    { op: 'addField', collectionId: '$first', name: 'Ёмкость', type: 'link', targetCollectionId: '$base', ref: 'link' },
    { op: 'addField', collectionId: '$first', name: 'Контроль', type: 'boolean', ref: 'mark' },
    { op: 'setEvent', collectionId: '$first', event: { dateFieldId: '$day', valueFieldId: '$amount' } },
    { op: 'addComputedField', collectionId: '$base', name: 'Первый датчик', ref: 'total', computed: {
      sourceCollectionId: '$first', aggregate: 'sum', fieldId: '$amount', linkFieldId: '$link', timeline: 'current',
      sinceLast: { dateFieldId: '$day', markerFieldId: '$mark', markerValue: true, partitionFieldId: '$link' },
    } },
    ...[['03', '28', false], ['05', '17', true], ['07', '3.02', false], ['09', '4.5', false], ['10', '7', true]]
      .map(([day, $amount, $mark]) => ({
        op: 'createRecord', collectionId: '$first', values: { $day: '2032-05-' + day, $amount, $mark, $link: '$owner' },
      })),
    { op: 'createCollection', sectionId: '$s', name: 'Образцы', ref: 'second' },
    { op: 'addField', collectionId: '$second', name: 'Момент', type: 'datetime', ref: 'at' },
    { op: 'addField', collectionId: '$second', name: 'Объём', type: 'decimal', unit: 'мл', ref: 'quantity' },
    { op: 'setEvent', collectionId: '$second', event: { dateFieldId: '$at', valueFieldId: '$quantity' } },
    ...[['02T11:00', '31'], ['03T11:00', '1.27'], ['06T10:00', '3'], ['09T03:00', '4'], ['09T17:00', '7']]
      .map(([at, $quantity]) => ({
        op: 'createRecord', collectionId: '$second', values: { $at: '2032-05-' + at + ':00Z', $quantity },
      })),
  ], context())
  const a = { kind: 'record', collectionId: r.base!, recordId: r.owner!, fieldId: r.total! }
  const b = { kind: 'query', query: {
    collectionId: r.second!,
    filters: [{ field: { fieldId: r.at }, op: 'inDateRange', value: { kind: 'lastDays', days: 7 } }],
    aggregates: [{ op: 'sum', key: 'total', field: { fieldId: r.quantity } }],
  } }
  return { r, a, b }
}

it('начинает ряд с первой общей известной точки, отбор и последняя точка совпадают с текущими', async () => {
  const { r, a, b } = await instruments('Лаборатория')
  const s = r.s!
  const difference = {
    op: 'subtract', left: { op: 'firstOf', items: [input('a'), constant('0')] }, right: input('b'),
  }
  const first = create(s, 'Разность', value({ a, b }, difference))
  const manual = create(s, 'Ручное значение', value({ a: { ...a, fieldId: r.manual }, b }, difference))
  const forecast = create(s, 'Все даты', value({ a, b: { ...b, query: { ...b.query, timeline: 'all' } } }, difference))
  const divisor = create(s, 'Нулевая точка', value({ a, b }, {
    op: 'divide', left: input('a'), right: { op: 'subtract', left: input('b'), right: constant('4.27') },
  }))
  const same = create(s, 'Постоянное число', value({ b }, { op: 'subtract', left: input('b'), right: input('b') }))
  await changeWidgets([first, manual, forecast, divisor, same], context())
  const [known, unavailable, different, invalid, flat] = (await readOverview({ ...context(), sectionId: s })).items
  expect(known!.sparkline).toEqual([
    { date: '2032-05-05', value: '15.73' },
    { date: '2032-05-06', value: '12.73' },
    { date: '2032-05-07', value: '15.75' },
    { date: '2032-05-08', value: '15.75' },
    { date: '2032-05-09', value: '16.25' },
  ])
  expect(known!.sparkline!.at(-1)?.value).toBe(widgetCell(known!, 'value')?.value)
  const detail = known!.calculations!.value!
  expect(detail.rows[0]!.source).toMatchObject({ collectionId: r.first, sinceLast: { markerFieldId: r.mark } })
  expect(detail.rows[1]!.source).toMatchObject({ collectionId: r.second, filters: b.query.filters, timeline: 'current' })
  for (const row of detail.rows) expect((await runQuery(row.source, context())).rows).toHaveLength(3)
  expect((await readHome(context())).sections.find(section => section.id === s)?.items[0]?.sparkline).toEqual(known!.sparkline)
  for (const item of [unavailable, different, invalid, flat]) expect(item!.sparkline).toBeUndefined()
})

it('считает разные деревья и общие даты одним пакетом, не повторяет чтение источников', async () => {
  const { r, a, b } = await instruments('Контроль среды')
  const sectionId = r.s!
  const commands = Array.from({ length: 8 }, (_, i) => {
    const base = { op: i % 2 ? 'subtract' : 'add', left: input('a'), right: input('b') }
    const term = { op: 'multiply', left: base, right: { op: 'value', value: i + 1 } }
    return create(sectionId, 'Показатель ' + i, value({ a, b }, i % 3 ? term : { op: 'round', scale: 2, value: term }))
  })
  await changeWidgets(commands, context())
  const items = await listWidgets({ ...context(), sectionId })
  await changeWidgets(items.map(w => ({ op: 'pin', pinned: true, sectionId, widgetId: w.id, expectedVersion: w.version })), context())
  for (const page of ['home', 'overview']) {
    const query = vi.spyOn(Client.prototype, 'query')
    try {
      const shown = page === 'home'
        ? (await readHome(context())).sections.find(section => section.id === sectionId)!.items
        : (await readOverview({ ...context(), sectionId })).items
      expect(shown).toHaveLength(8)
      for (const widget of shown) {
        expect(widget.sparkline).toHaveLength(5)
        expect(widget.sparkline!.at(-1)!.value).toEqual(widgetCell(widget, 'value')?.value)
      }
      expect(shown.map(w => widgetCell(w, 'value')?.value)).toEqual([
        '32.79', '32.5', '98.37', '65', '163.95', '97.5', '229.53', '130',
      ])
      const sqls = query.mock.calls.map(([statement]: [string | QueryConfig, ...unknown[]]) =>
        typeof statement === 'string' ? statement : statement.text)
      expect(sqls.filter(sql => sql.includes('jsonb_to_recordset') && sql.includes('as cells('))).toHaveLength(1)
      for (const id of [r.first!, r.second!, r.base!]) {
        const statements = sqls.filter(sql => sql.includes(id.replaceAll('-', '')) && sql.includes('source_rows'))
        // Одно чтение текущих данных и одно чтение сразу для всех границ.
        expect(statements, page + ' ' + id).toHaveLength(2)
      }
    }
    finally { query.mockRestore() }
  }
})

it('проверяет разные записи в отборах одним пакетом для всей страницы', async () => {
  const { r } = await instruments('Контроль объёма')
  const sectionId = r.s!
  const ids = Array.from({ length: 8 }, (_, i) => 'row' + i)
  const { refs } = await applyPlan(ids.flatMap((id, i) => [
    { op: 'createRecord', collectionId: r.base, ref: id, values: { [r.manual!]: '90' } },
    { op: 'createRecord', collectionId: r.first, ref: 'detail' + id, values: {
      [r.link!]: '$' + id, [r.amount!]: String(i + 1), [r.day!]: '2032-05-04',
    } },
  ]), context())
  const commands = ids.map(id => create(sectionId, id, value({
    a: { kind: 'record', collectionId: r.base, recordId: refs[id], fieldId: r.manual },
    b: { kind: 'query', query: {
      collectionId: r.first, recordIds: [refs['detail' + id]], excludeMarked: true,
      filters: [{ field: { fieldId: r.link }, op: 'eq', value: refs[id] }],
      sinceLast: { dateFieldId: r.day, partitionFieldId: r.link, markerFieldId: r.link, markerValue: refs[id] },
      aggregates: [{ op: 'sum', key: 'total', field: { fieldId: r.amount } }],
    } },
  }, { op: 'subtract', left: input('a'), right: input('b') })))
  async function measure() {
    const query = vi.spyOn(Client.prototype, 'query')
    try {
      const { items } = await readOverview({ ...context(), sectionId })
      return { values: items.map(w => widgetCell(w, 'value')?.value), requests: query.mock.calls.length }
    }
    finally { query.mockRestore() }
  }
  await changeWidgets(commands.slice(0, 1), context())
  const first = await measure()
  expect(first.values).toEqual(['89'])
  await changeWidgets(commands.slice(1), context())
  const all = await measure()
  expect(all.values).toEqual(['89', '88', '87', '86', '85', '84', '83', '82'])
  expect(all.requests).toBe(first.requests)
})
