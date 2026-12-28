import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { querySchema, type Query } from '../shared/query'
import { applyPlan, changeWidgets, listWidgets, readHome, readOverview, runQuery } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const now = new Date('2030-04-04T22:30:00Z')
const context = () => ({ pool, now, timeZone: 'Europe/Moscow', clientId: randomUUID(), source: 'Тест списка записей' })

async function setup(name: string, dated = true) {
  const record = (ref: string, title: string, day: string, values: Record<string, boolean> = {}) => ({
    op: 'createRecord', collectionId: '$events', ref,
    values: { $title: title, $day: day, $owner: '$station', $visible: true, ...values },
  })
  const { refs: r } = await applyPlan([
    { op: 'createSection', name, ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Пункты', ref: 'owners' },
    { op: 'createCollection', sectionId: '$section', name: 'Наблюдения', ref: 'events' },
    { op: 'createRecord', collectionId: '$owners', ref: 'station', values: {} },
    { op: 'addField', collectionId: '$events', name: 'Название', type: 'text', ref: 'title' },
    { op: 'setTitleField', collectionId: '$events', fieldId: '$title' },
    { op: 'addField', collectionId: '$events', name: 'День', type: 'date', ref: 'day' },
    { op: 'addField', collectionId: '$events', name: 'Пункт', type: 'link', targetCollectionId: '$owners', ref: 'owner' },
    { op: 'addField', collectionId: '$events', name: 'Отметка', type: 'boolean', ref: 'marker' },
    { op: 'addField', collectionId: '$events', name: 'Показывать', type: 'boolean', ref: 'visible' },
    ...(dated ? [{ op: 'setEvent', collectionId: '$events', event: { dateFieldId: '$day' } }] : []),
    { op: 'addComputedField', collectionId: '$owners', name: 'Серия', computed: {
      aggregate: 'count', sourceCollectionId: '$events', linkFieldId: '$owner',
      sinceLast: { dateFieldId: '$day', markerFieldId: '$marker', markerValue: true, partitionFieldId: '$owner' },
    } },
    record('older', 'Первый обход', '2030-04-02'),
    record('hidden', 'Повторный обход', '2030-04-03', { $visible: false }),
    record('middle', 'Замер у входа', '2030-04-04', { $marker: false }),
    record('today', 'Замер у ворот', '2030-04-05'),
    record('opening', 'Начало серии', '2030-04-05', { $marker: true }),
    record('future', 'Сверка', '2030-04-06'),
    record('futureMarker', 'Новая серия', '2030-04-07', { $marker: true }),
  ], context())
  const sectionId = r.section!
  const query = querySchema.parse({
    collectionId: r.events,
    select: [{ key: 'name', field: { fieldId: r.title } }, { key: 'day', field: { fieldId: r.day } }],
    orderBy: [{ key: 'day', direction: 'desc' }, { key: 'createdAt', direction: 'desc' }], limit: 3,
  })
  const create = (title: string, query: Query) => ({
    op: 'create', sectionId, title, template: 'list', bindings: { data: { kind: 'query', query } },
  })
  const overview = () => readOverview({ ...context(), sectionId })
  const home = async () => (await readHome(context())).sections.find(section => section.id === sectionId)
  return { r, sectionId, query, create, overview, home }
}

it('показывает факты без отметок в автоматическом и сохранённом списке до применения лимита', async () => {
  const { r, sectionId, query, create, overview, home } = await setup('Проверки на месте')
  const automatic = (await overview()).items[1]!
  expect(automatic.automatic).toBe(true)
  expect(automatic.sources.data).toMatchObject({ timeline: 'current', excludeMarkers: true })
  expect(automatic.data.data?.rows.map(row => row.id)).toEqual([r.today, r.middle, r.hidden, r.older])
  expect((await home())?.latest).toEqual({ id: r.today, version: 1, date: '2030-04-05', text: 'Замер у ворот' })

  const savedQuery = querySchema.parse({
    ...query, filters: [{ field: { fieldId: r.visible }, op: 'eq', value: true }], excludeMarked: false,
  })
  const { refs } = await changeWidgets([{
    ...create('Сводка', savedQuery), style: { background: 'forest', size: 'wide' },
  }], context())
  await changeWidgets([{ op: 'pin', sectionId, widgetId: refs.widget, expectedVersion: 1, pinned: true }], context())
  const before = await listWidgets({ ...context(), sectionId })
  const [saved] = (await overview()).items
  expect(saved).toMatchObject({ ...before[0], style: { background: 'forest', size: 'wide' }, pinned: true })
  expect(saved?.bindings.data).toEqual({ kind: 'query', query: savedQuery })
  expect(saved?.data.data?.rows.map(row => row.id)).toEqual([r.today, r.middle, r.older])
  const source = saved?.sources.data
  expect(source).toEqual({
    collectionId: r.events, filters: savedQuery.filters, excludeMarked: false, excludeMarkers: true, timeline: 'current',
  })
  const details = await runQuery({ ...source, select: savedQuery.select, orderBy: savedQuery.orderBy }, context())
  expect(details.rows).toEqual(saved?.data.data?.rows)
  expect((await home())?.items[0]).toEqual(saved)
  expect(await listWidgets({ ...context(), sectionId })).toEqual(before)
})

it('сохраняет явные планы, весь период и обычный список без ограничения по времени', async () => {
  const { r, query, create, overview } = await setup('Календарь наблюдений')
  const day = { fieldId: r.day! }
  const source = { collectionId: query.collectionId, select: query.select }
  const variations = [
    { title: 'Весь период', timeline: 'all', ids: [r.futureMarker, r.future, r.opening] },
    { title: 'По плану', timeline: 'future', ids: [r.futureMarker, r.future] },
    { title: 'Ближайший период', filters: [{ field: day, op: 'inDateRange', value: { kind: 'nextDays', days: 3 } }],
      ids: [r.futureMarker, r.future, r.opening] },
    { title: 'По дате', filters: [{ field: day, op: 'gt', value: '2030-04-05' }], ids: [r.futureMarker, r.future] },
  ]
  await changeWidgets([
    ...variations.map(({ title, timeline, filters }) => create(title, querySchema.parse({ ...query, timeline, filters }))),
    create('Полный список', querySchema.parse(source)),
    create('По текущий день', querySchema.parse({ ...source, timeline: 'current' })),
  ], context())
  const { items } = await overview()
  for (const [index, { timeline, ids }] of variations.entries()) {
    const item = items[index]!
    expect(item.data.data?.rows.map(row => row.id)).toEqual(ids)
    expect(item.sources.data?.timeline).toBe(timeline)
    expect(item.sources.data?.excludeMarkers).toBeUndefined()
  }
  const [full, current] = items.slice(variations.length)
  expect(full?.data.data?.rows).toHaveLength(7)
  expect(full?.sources.data?.excludeMarkers).toBeUndefined()
  expect(current?.data.data?.rows.map(row => row.id)).toEqual([r.today, r.middle, r.hidden, r.older])
  expect(current?.sources.data).toMatchObject({ timeline: 'current', excludeMarkers: true })
})

it('отличает ограничение по последним созданным записям от обычного списка без заданной даты действия', async () => {
  const { r, query, create, overview } = await setup('История наблюдений', false)
  const source = { collectionId: query.collectionId, select: query.select }
  await changeWidgets([
    create('Малая выборка', querySchema.parse({ ...source, limit: 2 })),
    create('Полный список', querySchema.parse(source)),
  ], context())
  const { items: [short, full] } = await overview()
  expect(short?.sources.data).toEqual({ collectionId: r.events, filters: [], excludeMarkers: true })
  expect(short?.data.data?.rows.map(row => row.id)).toEqual([r.future, r.today])
  expect(full?.sources.data?.excludeMarkers).toBeUndefined()
  expect(full?.data.data?.rows).toHaveLength(7)
})

it('использует время сортировки без роли события и обновляет список при наступлении этого времени', async () => {
  const soon = '2030-04-04T22:35:00.000Z'
  const { refs: r } = await applyPlan([
    { op: 'createSection', name: 'Порядок сеансов', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Сеансы', ref: 'events' },
    { op: 'addField', collectionId: '$events', name: 'Начало', type: 'datetime', ref: 'at' },
    { op: 'createRecord', collectionId: '$events', ref: 'current', values: { $at: now.toISOString() } },
    { op: 'createRecord', collectionId: '$events', ref: 'future', values: { $at: soon } },
  ], context())
  const sectionId = r.section!
  const field = { fieldId: r.at! }
  const query = querySchema.parse({
    collectionId: r.events, select: [{ key: 'at', field }], orderBy: [{ key: 'at', direction: 'desc' }],
  })
  const future = [{ field, op: 'gt', value: now.toISOString() }]
  await changeWidgets([
    { op: 'create', sectionId, title: 'Сеансы', template: 'list', bindings: { data: { kind: 'query', query } } },
    { op: 'create', sectionId, title: 'Расписание', template: 'list', bindings: {
      data: { kind: 'query', query: { ...query, filters: future } },
    } },
  ], context())
  const { items: [latest, scheduled], nextChangeAt } = await readOverview({ ...context(), sectionId })
  expect(nextChangeAt).toBe(soon)
  expect(latest?.bindings.data).toEqual({ kind: 'query', query })
  expect(latest?.sources.data).toEqual({
    collectionId: r.events, excludeMarkers: true, filters: [{ field, op: 'lte', value: now.toISOString() }],
  })
  expect(latest?.data.data?.rows.map(row => row.id)).toEqual([r.current])
  const details = await runQuery({ ...latest?.sources.data, select: query.select, orderBy: query.orderBy }, context())
  expect(details.rows).toEqual(latest?.data.data?.rows)
  expect(scheduled?.sources.data).toEqual({ collectionId: r.events, filters: future })
  expect(scheduled?.data.data?.rows.map(row => row.id)).toEqual([r.future])
  const refreshed = await readOverview({ ...context(), sectionId, now: new Date(soon) })
  expect(refreshed.items[0]?.data.data?.rows.map(row => row.id)).toEqual([r.future, r.current])
})
