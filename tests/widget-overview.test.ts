import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { expect, it, vi } from 'vitest'
import { db } from '../server/db'
import { messages, widgets } from '../server/db/schema'
import { changesByMessage } from '../server/assistant/feed'
import { changeLabel } from '../server/assistant/change-summary'
import { callTool, specs } from '../server/assistant/tools'
import * as queryEngine from '../server/engine/query'
import {
  applyPlan, changeWidgets, describeCatalog, listCharts, listWidgets, listWidgetTemplates,
  readOverview, removeChart, saveChart, undoGroup, undoMessage,
} from '../server/engine'
import { useTestChat, useTestDatabase } from './database'

const pool = useTestDatabase()
const chatId = useTestChat(pool)
const timeZone = 'Europe/Moscow'
const context = () => ({ pool, timeZone, source: 'Проверка обзора', clientId: randomUUID() })
const initial = (name: string) => [
  { op: 'createSection', name, ref: 's' },
  { op: 'createCollection', sectionId: '$s', name: 'Пробежки', ref: 'table' },
  { op: 'addField', collectionId: '$table', name: 'Путь', type: 'integer', unit: 'км', ref: 'field' },
]

async function turn() {
  const [message] = await db(pool).insert(messages).values({
    chatId, role: 'user', text: 'Настрой обзор', clientId: randomUUID(), status: 'done',
  }).returning()
  return { ...context(), scope: { chatId, sectionId: null }, now: new Date(), messageId: message!.id }
}

async function summary(id: string) {
  const data = (await changesByMessage(pool, [id], timeZone)).get(id)!
  return { label: changeLabel(data.entries), details: data.details.map(d => d.label) }
}

it('создаёт обзор агента вместе с разделом, пишет детали и отменяет весь ход', async () => {
  const ctx = await turn()
  await callTool({
    name: 'applyPlan', id: 'plan', arguments: JSON.stringify({ commands: initial('Бег') }),
  }, ctx)
  const sectionId = (await describeCatalog({ pool })).sections.find(s => s.name === 'Бег')!.id
  const created = await listWidgets({ pool, sectionId })
  expect(created).toHaveLength(2)
  expect(created.every(w => !w.automatic && !w.pinned && w.version === 1)).toBe(true)
  expect(await summary(ctx.messageId)).toMatchObject({
    label: 'Добавлены 1 раздел, 1 таблица, 1 столбец, 2 виджета',
    details: expect.arrayContaining(['Добавил виджет «Пробежки»', 'Добавил виджет «Последние записи»']),
  })
  const info = await callTool({
    name: 'describeWidgets', id: 'read', arguments: JSON.stringify({ sectionId }),
  }, ctx)
  expect(info).toMatchObject({ changed: false, result: { widgets: created, guide: { templates: { card: expect.any(String) } } } })
  expect(JSON.stringify(specs)).not.toContain('sizeAndBlockLimit')
  await undoMessage(ctx.messageId, context())
  expect((await describeCatalog({ pool })).sections.some(s => s.id === sectionId)).toBe(false)
  expect((await db(pool).select().from(widgets).where(eq(widgets.sectionId, sectionId))).every(w => w.archived)).toBe(true)
})

it('показывает старый раздел без записи при чтении, сохраняет настройку и восстанавливает подборку', async () => {
  const { refs } = await applyPlan(initial('Дорожки'), context())
  const sectionId = refs.s!
  const read = () => listWidgets({ pool, sectionId })
  const previous = await read()
  expect(previous).toHaveLength(2)
  expect(previous.every(w => w.automatic && w.version === 0)).toBe(true)
  expect(await read()).toEqual(previous)
  expect(await db(pool).select().from(widgets).where(eq(widgets.sectionId, sectionId))).toEqual([])
  const widgetId = previous[0]!.id
  const change = { op: 'pin', widgetId, sectionId, expectedVersion: 0, pinned: true }
  const action = await changeWidgets([change], context())
  expect((await readOverview({ pool })).items).toMatchObject([{ id: widgetId, pinned: true }])
  await expect(changeWidgets([change], context())).rejects.toMatchObject({ code: 'CONFLICT' })
  await undoGroup(action.groupId, context())
  expect(await read()).toEqual(previous)
  expect((await readOverview({ pool })).items).toEqual([])
  await changeWidgets([change], context())
  for (const w of await read()) {
    await changeWidgets([{ op: 'remove', sectionId, widgetId: w.id, expectedVersion: w.version }], context())
  }
  expect(await read()).toEqual([])
  expect((await readOverview({ pool })).items).toEqual([])
})

it('называет закрепление, данные и шаблон в журнале, отменяет создание шаблона и закрепление одним сообщением', async () => {
  const { refs } = await applyPlan(initial('Стадион'), { ...context(), buildOverview: true })
  const sectionId = refs.s!
  const [first] = await listWidgets({ pool, sectionId })
  const widgetId = first!.id
  const ctx = await turn()
  await changeWidgets([
    { op: 'pin', widgetId, sectionId, pinned: true, expectedVersion: 1 },
    { op: 'saveTemplate', widgetId, sectionId, name: 'Статистика', expectedVersion: 2 },
  ], ctx)
  expect((await summary(ctx.messageId)).details).toEqual([
    'Закрепил виджет «Пробежки» на Главной', 'Добавил шаблон «Статистика»',
  ])
  expect(await listWidgetTemplates({ pool, sectionId })).toHaveLength(1)
  await undoMessage(ctx.messageId, context())
  expect(await listWidgetTemplates({ pool, sectionId })).toHaveLength(0)
  expect((await listWidgets({ pool, sectionId }))[0]).toMatchObject({ id: widgetId, pinned: false, version: 3 })
})

it('хранит один график для обоих API и не позволяет отменой восстановить потерянный источник', async () => {
  const { refs } = await applyPlan(initial('Тренировки'), context())
  const sectionId = refs.s!
  const chart = { sectionId, title: 'Путь', type: 'number', query: {
    collectionId: refs.table, aggregates: [{ op: 'sum', key: 'sum', field: { fieldId: refs.field } }],
  } }
  const { refs: { chart: widgetId } } = await saveChart(chart, context())
  await changeWidgets([{ op: 'resize', sectionId, widgetId, expectedVersion: 1, size: 'medium' }], context())
  expect((await listCharts({ pool })).filter(g => g.sectionId === sectionId)).toMatchObject([{ id: widgetId, version: 2 }])
  await saveChart({ ...chart, chartId: widgetId, title: 'Сумма', expectedVersion: 2 }, context())
  expect(await listWidgets({ pool, sectionId })).toMatchObject([{ id: widgetId, title: 'Сумма', style: { size: 'medium' } }])
  const removed = await removeChart({ chartId: widgetId, expectedVersion: 3 }, context())
  await applyPlan([{ op: 'archiveField', fieldId: refs.field }], context())
  await expect(undoGroup(removed.groupId, context())).rejects.toMatchObject({ code: 'NOT_FOUND' })
  expect(await listWidgets({ pool, sectionId })).toHaveLength(0)
})

it('собирает карты по фактическим счетам, показывает расходы месяца в местном времени и не подставляет лимиты', async () => {
  const operations = [
    ['openingRub', '$rub', '$marker', '2026-03-01', '20000', 'RUB'],
    ['marchAction', '$rub', '$food', '2026-03-31', '-500', 'RUB'],
    ['aprilRub', '$rub', '$food', '2026-04-01', '-750', 'RUB'],
    ['openingUsd', '$usd', '$marker', '2026-04-01', '120', 'USD'],
    ['aprilUsd', '$usd', '$food', '2026-04-01', '-10', 'USD'],
  ]
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Путешествие', ref: 's' },
    { op: 'createCollection', name: 'Счета', sectionId: '$s', ref: 'a' },
    { op: 'createCollection', name: 'Категории', sectionId: '$s', ref: 'c' },
    { op: 'createCollection', name: 'Платежи', sectionId: '$s', ref: 'ops' },
    { op: 'addField', collectionId: '$a', name: 'Карта', type: 'text', ref: 'name' },
    { op: 'addField', collectionId: '$c', name: 'Статья', type: 'text', ref: 'label' },
    { op: 'setTitleField', collectionId: '$c', fieldId: '$label' },
    { op: 'addField', collectionId: '$ops', name: 'Кошелёк', type: 'link', targetCollectionId: '$a', ref: 'owner' },
    { op: 'addField', collectionId: '$ops', name: 'Статья', type: 'link', targetCollectionId: '$c', ref: 'category' },
    { op: 'addField', collectionId: '$ops', name: 'Когда', type: 'date', ref: 'date' },
    { op: 'addField', collectionId: '$ops', name: 'Стоимость', type: 'money', ref: 'amount' },
    { op: 'createRecord', collectionId: '$a', values: { $name: 'Банк' }, ref: 'rub' },
    { op: 'createRecord', collectionId: '$a', values: { $name: 'Наличные' }, ref: 'usd' },
    { op: 'createRecord', collectionId: '$c', values: { $label: 'Начало' }, ref: 'marker' },
    { op: 'createRecord', collectionId: '$c', values: { $label: 'Еда' }, ref: 'food' },
    { op: 'addComputedField', collectionId: '$a', name: 'Доступно', ref: 'balance', computed: {
      aggregate: 'sum', sourceCollectionId: '$ops', fieldId: '$amount', linkFieldId: '$owner',
      sinceLast: { dateFieldId: '$date', partitionFieldId: '$owner', markerFieldId: '$category', markerValue: '$marker' },
    } },
    ...operations.map(([ref, owner, category, date, amount, currency]) => ({
      op: 'createRecord', collectionId: '$ops', ref,
      values: { $owner: owner, $category: category, $date: date, $amount: { amount, currency } },
    })),
  ], { ...context(), buildOverview: true })
  const read = (hour: number) => readOverview({ pool, sectionId: refs.s, timeZone, now: new Date(Date.UTC(2026, 2, 31, hour)) })
  const march = await read(20)
  const april = await read(21)
  expect(april.items).toHaveLength(4)
  expect(april.items.every(w => !w.pinned && !w.automatic && !Object.keys(w.errors).length)).toBe(true)
  expect(april.items.flatMap(w => w.data.value?.rows.map(r => r.value) ?? [])).toEqual([
    { amount: '18750', currency: 'RUB' }, { amount: '110', currency: 'USD' },
  ])
  expect(march.items[2]!.data.data!.rows).toMatchObject([{ category: { label: 'Еда' }, amount: { amount: '-500', currency: 'RUB' } }])
  expect(april.items[2]!.data.data!.rows).toMatchObject([{ category: { label: 'Еда' },
    amount: [{ amount: '-750', currency: 'RUB' }, { amount: '-10', currency: 'USD' }] }])
  expect(march.items[3]!.data.data!.rows.map(row => row.id)).toEqual([refs.marchAction])
  expect(april.items[3]!.data.data!.rows.map(row => row.id)).toEqual([refs.aprilUsd, refs.aprilRub, refs.marchAction])
  expect(march.items[3]!.sources.data).toMatchObject({
    excludeMarkers: true, filters: [{ field: { fieldId: refs.date }, op: 'lte', value: '2026-03-31' }],
  })
  expect(march.items[2]!.sources.data?.timeline).toBeUndefined()
  expect(march.nextChangeAt).toBe('2026-03-31T21:00:00.000Z')
  expect(JSON.stringify(april.items.map(w => w.root))).not.toContain('"limit"')
  const added = await applyPlan([{
    op: 'createRecord', collectionId: refs.a, values: { [refs.name!]: 'В поездке' }, ref: 'newAccount',
  }], context())
  const expanded = await read(21)
  expect(expanded.items).toHaveLength(5)
  const account = expanded.items.find(w => w.data.name?.rows[0]?.value === 'В поездке')
  expect(account).toMatchObject({
    pinned: false, bindings: { value: { recordId: added.refs.newAccount, fieldId: refs.balance } },
    data: { value: { rows: [{ value: null }] } },
  })
  await undoGroup(added.groupId, context())
  expect((await read(21)).items).toEqual(april.items)
})

it('для двенадцати карточек выполняет один общий запрос и одну пакетную выборку строк', async () => {
  const values = Array.from({ length: 12 }, (_, i) => i + 1)
  const { refs } = await applyPlan([
    ...initial('Соревнования'),
    ...values.map(distance => ({
      op: 'createRecord', collectionId: '$table', ref: 'race' + distance, values: { $field: distance },
    })),
  ], context())
  const sectionId = refs.s!
  const commands = values.map(distance => ({
    op: 'create', sectionId, title: 'Пробежка ' + distance, template: 'card',
    bindings: {
      value: { kind: 'record', collectionId: refs.table, fieldId: refs.field, recordId: refs['race' + distance] },
      caption: { kind: 'query', query: { collectionId: refs.table, aggregates: [{ op: 'count', key: 'n' }] } },
    },
  }))
  await changeWidgets(commands, context())
  const execute = vi.spyOn(queryEngine, 'executeQuery')
  try {
    const { items } = await readOverview({ pool, sectionId })
    expect(items).toHaveLength(12)
    expect(items.map(w => w.data.value!.rows[0]!.value)).toEqual(values)
    expect(items.every(w => w.data.caption!.rows[0]!.n === '12')).toBe(true)
    expect(execute).toHaveBeenCalledTimes(2)
    expect(execute.mock.calls.find(([, query]) => query.recordIds)?.[1].recordIds).toHaveLength(12)
  }
  finally { execute.mockRestore() }
})
