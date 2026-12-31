import { randomUUID } from 'node:crypto'
import { Client, type QueryConfig } from 'pg'
import { expect, it, vi } from 'vitest'
import { widgetCell, type WidgetView } from '../shared/widgets'
import { db } from '../server/db'
import { changeGroups, chats, widgets } from '../server/db/schema'
import { applyPlan, changeWidgets, listWidgets, previewWidget, readHome, readOverview, undoGroup } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const now = new Date('2032-03-31T12:05:00Z')
const context = (date = now, timeZone = 'Europe/Moscow') => ({
  pool, timeZone, now: date, clientId: randomUUID(), source: 'Настройка карточки',
})
const read = async (sectionId: string, ctx = context()) => (await readOverview({ ...ctx, sectionId })).items
const value = (item: WidgetView) => widgetCell(item, 'value')?.value
const target = (item: WidgetView) => ({
  op: 'configure', sectionId: item.sectionId, widgetId: item.id, expectedVersion: item.version,
})
const initial = (name: string, type = 'date') => [
  { op: 'createSection', name, ref: 's' },
  { op: 'createCollection', sectionId: '$s', name: 'Замеры', ref: 't' },
  { op: 'addField', collectionId: '$t', name: 'Когда', type, ref: 'day' },
  { op: 'addField', collectionId: '$t', name: 'Значение', type: 'decimal', ref: 'n' },
]

it('предпросмотр версии 0 не создаёт обзор или журнал. Настройка учитывает область, повтор, конфликт и отмену', async () => {
  const { refs: r } = await applyPlan([
    ...initial('Черновик'),
    { op: 'createSection', name: 'Другой раздел', ref: 'other' },
    { op: 'createCollection', sectionId: '$other', name: 'Ещё замеры', ref: 'otherTable' },
    { op: 'addField', collectionId: '$otherTable', name: 'Итого', type: 'decimal', ref: 'foreign' },
    { op: 'createRecord', collectionId: '$t', values: { $day: '2032-02-01', $n: '9007199254740993.01' } },
    { op: 'createRecord', collectionId: '$t', values: { $day: '2032-03-02', $n: '9007199254740993.03' } },
    { op: 'createRecord', collectionId: '$t', values: { $day: '2032-03-02', $n: '1' } },
    { op: 'createRecord', collectionId: '$t', values: { $day: '2032-03-03' } },
  ], context())
  const original = await read(r.s!)
  const command = { ...target(original[0]!), title: 'Итог', fieldId: r.n, method: 'last', comparison: true, view: 'bar' }
  const counts = () => Promise.all([db(pool).$count(widgets), db(pool).$count(changeGroups)])
  const before = await counts()
  const draft = await previewWidget(command, context())
  expect(draft).toMatchObject({ title: 'Итог', version: 0, comparison: { difference: '0.02' },
    settings: { number: { fieldId: r.n, method: 'last', dayMethod: 'max', view: 'bar' } } })
  expect(value(draft)).toBe('9007199254740993.03')
  expect(draft.sparkline?.at(-1)?.date).toBe('2032-03-02')
  expect(await counts()).toEqual(before)
  expect(await read(r.s!)).toEqual(original)

  const [chat] = await db(pool).insert(chats).values({ sectionId: r.s, title: 'Здесь' }).returning()
  const local = { ...context(), scope: { chatId: chat!.id, sectionId: r.s! } }
  for (const foreign of [{ sectionId: r.other }, { fieldId: r.foreign }, { widgetId: randomUUID() }]) {
    const input = { ...command, ...foreign }
    await expect(previewWidget(input, local)).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
    await expect(changeWidgets([input], local)).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  }
  const ctx = context()
  const saved = await changeWidgets([command], ctx)
  expect((await changeWidgets([command], ctx)).groupId).toBe(saved.groupId)
  const [actual] = await read(r.s!)
  expect(actual).toMatchObject({ root: draft.root, bindings: draft.bindings, comparison: draft.comparison, sparkline: draft.sparkline })
  await expect(previewWidget(command, context())).rejects.toMatchObject({ code: 'CONFLICT' })
  await expect(changeWidgets([command], context())).rejects.toMatchObject({ code: 'CONFLICT' })
  await undoGroup(saved.groupId, context())
  expect(await read(r.s!)).toEqual(original)
})

it('сохраняет дневной расчёт, дату по ссылке, отборы и порядок блоков, берёт последние сто точек', async () => {
  const days = Array.from({ length: 103 }, (_, i) => new Date(Date.UTC(2031, 0, i + 1)).toISOString().slice(0, 10))
  const { refs: r } = await applyPlan([
    ...initial('Даты по ссылке'),
    { op: 'createCollection', sectionId: '$s', name: 'Строки', ref: 'rows' },
    { op: 'addField', collectionId: '$rows', name: 'Источник', type: 'link', targetCollectionId: '$t', ref: 'link' },
    { op: 'addField', collectionId: '$rows', name: 'Первая', type: 'integer', ref: 'one' },
    { op: 'addField', collectionId: '$rows', name: 'Вторая', type: 'integer', ref: 'two' },
    { op: 'addField', collectionId: '$rows', name: 'Видно', type: 'boolean', ref: 'ok' },
    ...days.flatMap((day, i) => [
      { op: 'createRecord', collectionId: '$t', ref: 'row' + i, values: { $day: day } },
      { op: 'createRecord', collectionId: '$rows', values: { $link: '$row' + i, $ok: true, $one: i, $two: i + 1 } },
    ]),
    { op: 'createRecord', collectionId: '$rows', values: { $link: '$row102', $ok: true, $one: 2, $two: 3 } },
    { op: 'createRecord', collectionId: '$rows', values: { $link: '$row102', $ok: false, $one: 350, $two: 350 } },
  ], context())
  const date = { fieldId: r.day, via: r.link }
  const filters = [{ field: { fieldId: r.ok }, op: 'eq', value: true }]
  const binding = (direction: string, limit: number) => ({
    kind: 'query', key: 'total', query: {
      collectionId: r.rows, groupBy: [{ key: 'd', field: date, period: 'day' }], filters, excludeMarked: false,
      aggregates: [{ key: 'total', op: 'sum', field: { fieldId: r.one } }], orderBy: [{ key: 'd', direction }], limit,
    },
  })
  const root = { id: 'card', kind: 'stack', gap: 'xs', children: [
    { id: 'label', kind: 'title' }, { id: 'metric', kind: 'value', slot: 'value', size: 'lg' },
    { id: 'row', kind: 'sparkline', slot: 'series' },
  ] }
  await changeWidgets([{ op: 'create', sectionId: r.s, title: 'Измерение', root,
    bindings: { value: binding('desc', 1), series: binding('asc', 100) } }], context())
  const [initialCard] = await read(r.s!)
  expect(initialCard!.sparkline).toHaveLength(100)
  expect(initialCard!.sparkline?.[0]?.date).toBe(days[3])
  expect(initialCard!.sparkline?.at(-1)).toEqual({ date: days.at(-1), value: '104' })
  await changeWidgets([{ ...target(initialCard!), fieldId: r.two, view: 'bar', comparison: true }], context())
  const [edited] = await read(r.s!)
  expect(value(edited!)).toBe('106')
  expect(edited!.comparison?.difference).toBe('4')
  expect(edited!.sparkline?.at(-1)?.value).toBe('106')
  expect(edited!.root).toEqual({ ...root, children: root.children.map(block => block.id === 'metric'
    ? { ...block, comparison: true, view: 'bar' } : block) })
  for (const b of Object.values(edited!.bindings)) {
    expect(b).toMatchObject({ query: { filters, excludeMarked: false, aggregates: [{ op: 'sum', field: { fieldId: r.two } }] } })
  }
  const month = await previewWidget({ ...target(edited!), period: 'month', method: 'min' }, context())
  expect(month.sources.value!.filters).toEqual(expect.arrayContaining([...filters,
    { op: 'inDateRange', field: date, value: { kind: 'thisMonth' } }]))
  expect(month.comparison).toBeUndefined()
})

it('сравнивает равные части текущего месяца в местном времени в начале и конце месяца', async () => {
  const { refs: r } = await applyPlan([
    ...initial('Часовые границы', 'datetime'),
    ...[
      ['2032-01-31T21:00:00Z', '10'], ['2032-02-01T00:00:00Z', '1'], ['2032-02-01T02:00:00Z', '8'],
      ['2032-02-29T12:05:00Z', '7'], ['2032-02-29T12:05:01Z', '2'], ['2032-02-29T21:00:00Z', '11'],
      ['2032-03-01T00:30:00Z', '8'], ['2032-03-31T12:05:00Z', '5'], ['2032-03-31T12:05:01Z', '2'],
    ].map(([$day, $n]) => ({ op: 'createRecord', collectionId: '$t', values: { $day, $n } })),
  ], context())
  const [initialCard] = await read(r.s!)
  await changeWidgets([{ ...target(initialCard!), fieldId: r.n, method: 'sum', period: 'month', comparison: true }], context())
  const first = new Date('2032-03-01T00:30:00Z')
  const page = await readOverview({ ...context(first), sectionId: r.s })
  expect(page.items[0]!.comparison?.difference).toBe('8')
  expect(page.nextChangeAt).toBe('2032-03-01T02:00:00.000Z')
  expect((await read(r.s!, context(first, 'UTC')))[0]!.comparison?.difference).toBe('7')
  expect((await read(r.s!))[0]!.comparison?.difference).toBe('-2')
  const home = await readHome(context())
  expect(home.sections.find(s => s.id === r.s)!.items[0]!.comparison?.difference).toBe('-2')
})

it('за 30 дней учитывает ноль, исключает отметки и не сравнивает разные валюты или пустые периоды', async () => {
  const { refs: r } = await applyPlan([
    ...initial('Сравнение'),
    { op: 'createCollection', sectionId: '$s', name: 'Группы', ref: 'groups' },
    { op: 'addField', collectionId: '$t', name: 'Группа', type: 'link', targetCollectionId: '$groups', ref: 'link' },
    { op: 'addField', collectionId: '$t', name: 'Отметка', type: 'boolean', ref: 'marker' },
    { op: 'addField', collectionId: '$t', name: 'Сумма', type: 'money', ref: 'money' },
    { op: 'addField', collectionId: '$t', name: 'Новое', type: 'integer', ref: 'fresh' },
    { op: 'addComputedField', collectionId: '$groups', name: 'Всего', computed: {
      aggregate: 'count', sourceCollectionId: '$t', linkFieldId: '$link',
      sinceLast: { dateFieldId: '$day', markerFieldId: '$marker', markerValue: true, partitionFieldId: '$link' },
    } },
    { op: 'createRecord', collectionId: '$t', values: { $day: '2032-01-31', $n: '600' } },
    { op: 'createRecord', collectionId: '$t', values: { $day: '2032-02-01', $n: '0', $money: { amount: '1', currency: 'USD' } } },
    { op: 'createRecord', collectionId: '$t', values: { $day: '2032-03-01', $marker: true, $n: '800' } },
    { op: 'createRecord', collectionId: '$t', values: { $day: '2032-03-02', $n: '0', $money: { amount: '2', currency: 'EUR' }, $fresh: 5 } },
    { op: 'createRecord', collectionId: '$t', values: { $day: '2032-03-31', $marker: true, $n: '700' } },
  ], context())
  const setup = { ...target((await read(r.s!))[0]!), method: 'sum', period: '30', comparison: true }
  const zero = await previewWidget({ ...setup, fieldId: r.n }, context())
  expect(value(zero)).toBe('0')
  expect(zero.comparison).toEqual({ difference: '0', label: 'к прошлым 30 дням' })
  expect(zero.sources.value?.excludeMarkers).toBe(true)
  for (const fieldId of [r.money, r.fresh]) {
    const draft = await previewWidget({ ...setup, fieldId }, context())
    expect(draft.comparison).toBeUndefined()
  }
})

it('сохраняет нестандартный период и ограничивает настройку сложных карточек и неоднозначных дат', async () => {
  const { refs: r } = await applyPlan([
    ...initial('Разные виды'), { op: 'addField', collectionId: '$t', name: 'Конец', type: 'date', ref: 'other' },
    { op: 'createRecord', collectionId: '$t', values: { $day: '2032-03-30', $n: '5' } },
    { op: 'createRecord', collectionId: '$t', values: { $other: '2032-03-29', $n: '7' } },
  ], context())
  const filter = { field: { fieldId: r.day }, op: 'inDateRange', value: { kind: 'thisWeek' } }
  const item = { op: 'create', sectionId: r.s, title: 'Всего', template: 'number' }
  const total = (filters: object[]) => ({ kind: 'query', query: {
    collectionId: r.t, filters, aggregates: [{ key: 'a', op: 'sum', field: { fieldId: r.n } }],
  } })
  await changeWidgets([
    { ...item, bindings: { value: total([filter]) } },
    { ...item, title: 'Две даты', bindings: { value: total([]) } },
    { ...item, title: 'Две величины', template: 'progress', bindings: { value: total([]), limit: total([filter]) } },
    { ...item, title: 'С осями', template: 'chart', chartType: 'table', bindings: { data: total([]) } },
  ], context())
  const [weekly, ambiguous, custom, chart] = await read(r.s!)
  expect(weekly!.settings!.number).toMatchObject({ period: 'custom', customPeriod: 'Эта неделя' })
  const draft = await previewWidget({ ...target(weekly!), method: 'max', view: 'line' }, context())
  expect(draft.bindings.value).toMatchObject({ query: { filters: [filter] } })
  const page = await readOverview({ ...context(), sectionId: r.s! })
  expect(page.nextChangeAt).toBe('2032-03-31T21:00:00.000Z')
  const all = { ...target(weekly!), period: 'all', view: 'bar' }
  const whole = await previewWidget(all, context())
  expect(whole.sparkline).toEqual([{ date: '2032-03-30', value: '5' }])
  expect(value(whole)).toBe('12')
  await changeWidgets([all], context())
  const [stored] = await read(r.s!)
  expect(stored!.settings?.number).toMatchObject({ dated: true, period: 'all', view: 'bar' })
  expect(stored!.sparkline).toEqual(whole.sparkline)
  for (const view of ['number', 'line']) {
    const next = await previewWidget({ ...target(stored!), view }, context())
    expect(value(next)).toBe('12')
    expect(next.sources.value).toEqual(stored!.sources.value)
  }
  expect(ambiguous!.settings!.number?.dated).toBe(false)
  expect(custom!.settings).toEqual({ color: true })
  expect(chart!.settings).toEqual({ color: false })
  for (const [widget, change] of [[ambiguous!, { method: 'last' }], [custom!, { view: 'bar' }], [chart!, { background: 'blue' }]] as const) {
    await expect(previewWidget({ ...target(widget), ...change }, context())).rejects.toMatchObject({ code: 'VALIDATION' })
  }
  const renamed = await previewWidget({ ...target(custom!), title: 'Шкала', background: 'blue' }, context())
  expect(renamed).toMatchObject({ title: 'Шкала', root: custom!.root, bindings: custom!.bindings })
  expect((await listWidgets({ ...context(), sectionId: r.s! }))[2]!.title).toBe('Две величины')
})

it('проверяет валюту одного и того же последнего отрезка линии при просмотре и сохранении', async () => {
  const { refs: r } = await applyPlan([
    ...initial('Дневные значения'),
    { op: 'addField', collectionId: '$t', name: 'Сумма', type: 'money', ref: 'money' },
  ], context())
  const binding = (direction: string, limit: number) => ({
    kind: 'query', key: 'total', query: {
      collectionId: r.t, groupBy: [{ key: 'day', field: { fieldId: r.day }, period: 'day' }],
      aggregates: [{ op: 'max', key: 'total', field: { fieldId: r.money } }], orderBy: [{ key: 'day', direction }], limit,
    },
  })
  await changeWidgets([{
    op: 'create', sectionId: r.s, title: 'Два дня',
    root: { id: 'root', kind: 'stack', children: [
      { id: 'number', kind: 'value', slot: 'value' }, { id: 'line', kind: 'sparkline', slot: 'series' },
    ] },
    bindings: { value: binding('desc', 1), series: binding('asc', 2) },
  }], context())
  await applyPlan(['USD', 'EUR', 'EUR'].map((currency, i) => ({
    op: 'createRecord', collectionId: r.t, values: {
      [r.day!]: '2032-03-0' + (i + 1), [r.money!]: { amount: String(i + 1), currency },
    },
  })), context())
  const command = { ...target((await read(r.s!))[0]!), view: 'bar', comparison: true }
  const draft = await previewWidget(command, context())
  expect(draft.comparison?.difference).toBe('1')
  expect(draft.sparkline?.map(point => point.value)).toEqual(['2', '3'])
  await changeWidgets([command], context())
  const [card] = await read(r.s!)
  expect(card!.sparkline).toEqual(draft.sparkline)
  expect(card!.errors).toEqual({})
})

it('считает дневные ряды и разницы разных карточек пакетами', async () => {
  const { refs: r } = await applyPlan([
    ...initial('Общий запрос'),
    ...['2032-02-20', '2032-03-03'].map($day => ({ op: 'createRecord', collectionId: '$t', values: { $day, $n: '9' } })),
  ], context())
  await changeWidgets(Array.from({ length: 8 }, (_, i) => ({
    op: 'create', sectionId: r.s, title: 'Показатель ' + i,
    root: { id: 'number', kind: 'value', slot: 'value', view: 'bar', comparison: true },
    bindings: { value: { kind: 'query', query: {
      collectionId: r.t, aggregates: [{ op: 'sum', key: 'total', field: { fieldId: r.n } }],
      filters: [{ field: { fieldId: r.day }, op: 'inDateRange', value: { kind: 'thisMonth' } },
        { field: { fieldId: r.n }, op: 'gt', value: String(i) }],
    } } },
  })), context())
  const spy = vi.spyOn(Client.prototype, 'query')
  try {
    const items = await read(r.s!)
    expect(items).toHaveLength(8)
    expect(items.every(w => w.comparison?.difference === '0' && w.sparkline?.length === 1)).toBe(true)
    const statements = spy.mock.calls.map(([q]: [string | QueryConfig, ...unknown[]]) => typeof q === 'string' ? q : q.text)
    expect(statements.filter(s => s.includes('source_rows') && s.includes(r.t!.replaceAll('-', '')))).toHaveLength(2)
    expect(statements.filter(s => s.includes('as cells('))).toHaveLength(1)
  }
  finally { spy.mockRestore() }
})
