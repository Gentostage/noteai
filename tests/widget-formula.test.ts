import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import type { ArithmeticOp } from '../shared/fields'
import { widgetCell, widgetCommandSchema, widgetDefinitionSchema } from '../shared/widgets'
import { applyPlan, changeWidgets, describeCatalog, listWidgets, readHome, readOverview, runQuery, undoGroup } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const context = () => ({ pool, clientId: randomUUID(), source: 'Тест расчёта карточки' })
const input = (name: string) => ({ op: 'input', name })
const value = (value: unknown, unit?: string) => ({ op: 'value', value, unit })
const binary = (op: ArithmeticOp, left: unknown, right: unknown) => ({ op, left, right })
const round = (value: unknown) => ({ op: 'round', scale: 2, value })
const first = (...items: unknown[]) => ({ op: 'firstOf', items })
const formula = (inputs: object, formula: unknown) => ({ kind: 'formula', inputs, formula })
const record = (collectionId: string, recordId: string, fieldId?: string) => ({ kind: 'record', collectionId, recordId, fieldId })
const metric = (collectionId: string, fieldId: string, extra = {}) => ({
  kind: 'query', query: { collectionId, aggregates: [{ op: 'sum', key: 'total', field: { fieldId } }], ...extra },
})
const create = (sectionId: string, value: unknown, title = 'Расчёт') => ({
  op: 'create', sectionId, title, template: 'card', bindings: { value },
})
const overview = async (sectionId: string) => (await readOverview({ pool, sectionId })).items
const money = (amount: string, currency = 'EUR') => ({ amount, currency })

it('ограничивает дерево до разбора и отвергает лишние, вложенные и нечисловые источники', () => {
  const section = randomUUID()
  const table = randomUUID()
  const fieldId = randomUUID()
  const direct = record(table, randomUUID(), fieldId)
  const x = input('x')
  const parse = (item: unknown) => widgetCommandSchema.safeParse(create(section, item))
  const valid = formula({ x: direct }, x)
  expect(parse(valid).success).toBe(true)
  expect(parse(formula({ x: direct }, first(...Array(29).fill(x)))).success).toBe(true)
  let deep: unknown = x
  for (let i = 0; i < 5; i++) deep = round(deep)
  expect(parse(formula({ x: direct }, deep)).success).toBe(true)
  for (let i = 0; i < 5000; i++) deep = round(deep)
  for (const bad of [
    formula({ x: direct }, deep),
    formula({ x: direct }, first(...Array(28).fill(x), round(x))),
    formula({ x: direct }, input('y')),
    formula({ x: direct, unused: direct }, x),
    formula({ x: valid }, x),
    formula({ x: record(table, randomUUID()) }, x),
    formula({ x: direct }, { op: 'field', fieldId }),
    formula({}, { op: 'previous' }),
    formula({ x: { kind: 'query', query: { collectionId: table, select: [{ key: 'x', field: { fieldId } }], limit: 1 } } }, x),
    formula({ x: metric(table, fieldId, { groupBy: [{ key: 'group', field: { fieldId } }], limit: 1 }) }, x),
    formula({ x: metric(table, fieldId, { offset: 1 }) }, x),
    formula({ x: metric(table, fieldId, { aggregates: [{ op: 'count', key: 'a' }, { op: 'count', key: 'b' }] }) }, x),
  ]) expect(parse(bad).success).toBe(false)

  const style = { background: 'surface', accent: 'blue', pattern: 'none', size: 'full' }
  for (const kind of ['chart', 'sparkline', 'list']) {
    const root = { kind, id: 'data', slot: 'value', ...(kind === 'chart' && { chartType: 'number' }) }
    expect(widgetDefinitionSchema.safeParse({ root, style, bindings: { value: valid } }).success).toBe(false)
  }
})

it('считает точно, объясняет действия в порядке дерева, правит только привязку и открывает исходные строки', async () => {
  const { refs: r } = await applyPlan([
    { op: 'createSection', name: 'Прокат оборудования', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Комплекты', ref: 'table' },
    { op: 'addField', collectionId: '$table', name: 'Наименование', type: 'text', ref: 'title' },
    { op: 'setTitleField', collectionId: '$table', fieldId: '$title' },
    { op: 'addField', collectionId: '$table', name: 'Стоимость', type: 'money', ref: 'price' },
    { op: 'createRecord', collectionId: '$table', ref: 'a', values: { $title: 'Проектор', $price: money('9007199254740993.23') } },
    { op: 'createRecord', collectionId: '$table', ref: 'b', values: { $title: 'Штатив', $price: money('3.01') } },
    { op: 'createRecord', collectionId: '$table', ref: 'c', values: { $title: 'Экран', $price: money('6.13') } },
  ], context())
  const a = record(r.table!, r.a!, r.price!)
  const b = record(r.table!, r.b!, r.price!)
  const c = record(r.table!, r.c!, r.price!)
  const initial = { ...create(r.s!, a), style: { background: 'plum', pattern: 'waves' } }
  await changeWidgets([initial], context())
  const [before] = await listWidgets({ pool, sectionId: r.s! })
  const catalog = await describeCatalog({ pool })
  const edited = await changeWidgets([{
    op: 'edit', sectionId: r.s, widgetId: before!.id, expectedVersion: 1,
    bindings: { value: formula({ y: c, z: a, x: b }, binary('add', binary('subtract', input('z'), input('x')), input('y'))) },
  }], context())
  const [item] = await overview(r.s!)
  expect(item).toMatchObject({ version: 2, style: before!.style, root: before!.root })
  expect(widgetCell(item!, 'value')?.value).toEqual(money('9007199254740996.35'))
  const details = item!.calculations!.value!
  expect(details.expression).toBeUndefined()
  expect(details.rows.map(({ input, label, sign, field, cell }) => [input, label, sign, field, cell.value])).toEqual([
    ['z', 'Проектор', undefined, 'Стоимость', money('9007199254740993.23')],
    ['x', 'Штатив', '−', 'Стоимость', money('3.01')],
    ['y', 'Экран', '+', 'Стоимость', money('6.13')],
  ])
  expect(details.total).toEqual(widgetCell(item!, 'value'))
  expect((await runQuery(details.rows[1]!.source, { pool })).rows.map(row => row.id)).toEqual([r.b])
  expect((await readHome({ pool })).sections.find(s => s.id === r.s)?.items[0]?.calculations).toEqual(item!.calculations)
  expect((await describeCatalog({ pool })).fields).toEqual(catalog.fields)
  await undoGroup(edited.groupId, context())
  const [old] = await overview(r.s!)
  expect(widgetCell(old!, 'value')?.value).toEqual(money('9007199254740993.23'))
  expect(old!.calculations).toBeUndefined()
})

it('оставляет пустоту, подставляет первое непустое, отличает ошибку от пустоты и сохраняет соседний блок', async () => {
  const { refs: r } = await applyPlan([
    { op: 'createSection', name: 'Экспедиция', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Маршруты', ref: 'table' },
    { op: 'addField', collectionId: '$table', name: 'Расстояние', type: 'decimal', unit: 'км', ref: 'n' },
    { op: 'addField', collectionId: '$table', name: 'Поправка', type: 'decimal', ref: 'k' },
    { op: 'createRecord', collectionId: '$table', ref: 'line', values: { $n: '7.125', $k: '0' } },
    { op: 'createRecord', collectionId: '$table', ref: 'empty', values: {} },
    { op: 'setFormula', collectionId: '$table', name: 'Результат', ref: 'f', formula: {
      op: 'divide', left: { op: 'field', fieldId: '$n' }, right: { op: 'field', fieldId: '$k' },
    } },
  ], context())
  const n = record(r.table!, r.line!, r.n!)
  const k = record(r.table!, r.line!, r.k!)
  const missing = record(r.table!, r.empty!, r.n!)
  const empty = formula({ missing, n }, binary('subtract', input('n'), input('missing')))
  const complex = formula({ missing, n }, round(binary('multiply', first(input('missing'), input('n')), value(3))))
  const fallback = value('5', 'км')
  const divide = binary('divide', input('n'), input('k'))
  const zero = formula({ n, k }, first(divide, fallback))
  const error = formula({ f: record(r.table!, r.line!, r.f!) }, first(input('f'), fallback))
  const combined = formula({ n, k, missing }, first(binary('add', divide, input('missing')), fallback))
  await changeWidgets([empty, complex, zero, error, combined].map((item, i) => ({
    ...create(r.s!, item, 'Измерение ' + i), bindings: { value: item, caption: n },
  })), context())
  const items = await overview(r.s!)
  expect(items.map(item => widgetCell(item, 'value')?.value)).toEqual([
    null, '21.38', ...Array(3).fill({ error: 'DIVISION_BY_ZERO' }),
  ])
  expect(items[1]!.calculations!.value!.rows).toHaveLength(2)
  expect(items[1]!.calculations!.value!.expression).toContain('Округлить')
  expect(items[1]!.calculations!.value!.expression).toContain('если пусто')
  expect(items[1]!.calculations!.value!.total.column.unit).toBe('км')
  for (const item of items) expect(widgetCell(item, 'caption')?.value).toBe('7.125')
})

it('проверяет типы, единицы и каждую валюту до записи, при последующей ошибке остальные данные доступны', async () => {
  const { refs: r } = await applyPlan([
    { op: 'createSection', name: 'Печать', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Тиражи', ref: 't' },
    { op: 'addField', collectionId: '$t', name: 'Заголовок', type: 'text', ref: 'text' },
    { op: 'addField', collectionId: '$t', name: 'Листы', type: 'integer', unit: 'листов', ref: 'pages' },
    { op: 'addField', collectionId: '$t', name: 'Длина', type: 'integer', unit: 'м', ref: 'length' },
    { op: 'addField', collectionId: '$t', name: 'Цена', type: 'money', ref: 'n' },
    { op: 'createRecord', collectionId: '$t', ref: 'a', values: { $n: money('2.16'), $pages: 16, $length: 1 } },
    { op: 'createRecord', collectionId: '$t', ref: 'b', values: { $n: money('4.72') } },
    { op: 'createRecord', collectionId: '$t', ref: 'c', values: { $n: money('1', 'CHF') } },
  ], context())
  const ref = (id: string, field = r.n!) => record(r.t!, id, field)
  const a = ref(r.a!)
  const b = ref(r.b!)
  const c = ref(r.c!)
  const pages = ref(r.a!, r.pages!)
  const add = (a: unknown, b: unknown) => formula({ a, b }, binary('add', input('a'), input('b')))
  for (const invalid of [add(a, pages), add(pages, ref(r.a!, r.length!)), formula({ a: ref(r.a!, r.text!) }, input('a'))]) {
    await expect(changeWidgets([create(r.s!, invalid)], context())).rejects.toMatchObject({ code: 'VALIDATION' })
  }
  for (const invalid of [
    add(a, c), formula({ a, c }, first(input('a'), input('c'))),
    formula({ a }, binary('subtract', input('a'), value(money('1', 'CHF')))),
    formula({ x: metric(r.t!, r.n!, { limit: 1 }) }, input('x')),
  ]) {
    await expect(changeWidgets([create(r.s!, invalid)], context()))
      .rejects.toMatchObject({ code: 'MIXED_CURRENCIES', message: expect.stringMatching(/валют/) })
  }
  expect((await listWidgets({ pool, sectionId: r.s! })).every(w => w.automatic)).toBe(true)
  const root = { id: 'root', kind: 'stack', children: [
    { id: 'value', kind: 'value', slot: 'value' }, { id: 'pair', kind: 'pair', slot: 'total', label: 'Вместе' },
  ] }
  await changeWidgets([{ op: 'create', sectionId: r.s!, title: 'Итоги', root, bindings: { value: pages, total: add(a, b) } }], context())
  const [before] = await overview(r.s!)
  expect(widgetCell(before!, 'total')?.value).toEqual(money('6.88'))
  await applyPlan([{ op: 'updateRecord', collectionId: r.t, recordId: r.b, values: { [r.n!]: money('4', 'CHF') } }], context())
  const [after] = await overview(r.s!)
  expect(after!.errors.total).toMatch(/валют/)
  expect(widgetCell(after!, 'value')?.value).toBe(16)
})

it('использует числовой результат как значение и предел шкал, учитывает единицу количества', async () => {
  const { refs: r } = await applyPlan([
    { op: 'createSection', name: 'Мастерская', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Кассеты', ref: 't' },
    { op: 'addField', collectionId: '$t', name: 'Ячейки', type: 'integer', unit: 'шт', ref: 'n' },
    { op: 'createRecord', collectionId: '$t', ref: 'row', values: { $n: 7 } },
  ], context())
  const count = { kind: 'query', query: { collectionId: r.t, aggregates: [{ op: 'count', key: 'n' }] } }
  const bindings = {
    value: formula({ n: record(r.t!, r.row!, r.n!), count }, binary('subtract', input('n'), input('count'))),
    limit: formula({}, value(10, 'шт')),
  }
  const scales = ['dots', 'progress'].map(kind => ({
    op: 'create', sectionId: r.s, title: kind, bindings, root: { id: 'scale', kind, slot: 'value', limit: 'limit' },
  }))
  await changeWidgets(scales, context())
  for (const item of await overview(r.s!)) {
    expect(item.errors).toEqual({})
    expect(widgetCell(item, 'value')).toMatchObject({ value: '6', column: { unit: 'шт' } })
    expect(widgetCell(item, 'limit')?.value).toBe(10)
    const [constant] = item.calculations!.limit!.rows
    expect(constant!.cell).toMatchObject({ value: 10, column: { unit: 'шт' } })
    expect(constant!.source).toBeUndefined()
  }
  await expect(changeWidgets([{ ...scales[0], bindings: { ...bindings, limit: formula({}, value(8, 'м')) } }], context()))
    .rejects.toMatchObject({ code: 'VALIDATION', message: expect.stringContaining('единиц') })
})

it('проверяет валюты в том же местном дне, для которого чат читает результат', async () => {
  const { refs: r } = await applyPlan([
    { op: 'createSection', name: 'Каталог изданий', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Заказы', ref: 't' },
    { op: 'addField', collectionId: '$t', name: 'Дата', type: 'date', ref: 'day' },
    { op: 'addField', collectionId: '$t', name: 'Цена', type: 'money', ref: 'n' },
    { op: 'createRecord', collectionId: '$t', values: { $day: '2034-05-23', $n: money('2.34') } },
    { op: 'createRecord', collectionId: '$t', values: { $day: '2034-05-24', $n: money('4.53') } },
    { op: 'createRecord', collectionId: '$t', values: { $day: '2034-05-24', $n: money('1.5', 'CHF') } },
  ], context())
  const today = metric(r.t!, r.n!, { filters: [
    { field: { fieldId: r.day }, op: 'inDateRange', value: { kind: 'today' } },
  ] })
  const command = create(r.s!, formula({ today }, input('today')))
  const at = (time: string) => ({ ...context(), timeZone: 'Europe/Moscow', now: new Date('2034-05-23T' + time + 'Z') })
  await expect(changeWidgets([command], at('21:05:00'))).rejects.toMatchObject({ code: 'MIXED_CURRENCIES' })
  await changeWidgets([command], at('20:55:00'))
  const [widget] = (await readOverview({ ...at('20:55:00'), sectionId: r.s })).items
  expect(widgetCell(widget!, 'value')?.value).toEqual(money('2.34'))
})
