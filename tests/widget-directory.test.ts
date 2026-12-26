import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { callTool } from '../server/assistant/tools'
import { changesByMessage } from '../server/assistant/feed'
import { db } from '../server/db'
import { chats, messages } from '../server/db/schema'
import { applyPlan, changeWidgets, describeCatalog, readOverview, runQuery, undoGroup, undoMessage } from '../server/engine'
import * as queryEngine from '../server/engine/query'
import { useTestChat, useTestDatabase } from './database'

const pool = useTestDatabase()
const home = useTestChat(pool)
const timeZone = 'Europe/Moscow'
const now = new Date('2026-02-20T08:30:00Z')
const context = () => ({ pool, timeZone, now, source: 'Тест фильтра по справочнику', clientId: randomUUID() })
const rub = (amount: string) => ({ amount, currency: 'RUB' })

async function sectionChat(sectionId: string) {
  const [chat] = await db(pool).insert(chats).values({ sectionId, title: 'Проверка обзора' }).returning()
  return { sectionId, chatId: chat!.id }
}

async function setup(name: string) {
  const { refs: r } = await applyPlan([
    { op: 'createSection', name, ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Кошельки', ref: 'accounts' },
    { op: 'createCollection', sectionId: '$s', name: 'Виды', ref: 'types' },
    { op: 'createCollection', sectionId: '$s', name: 'Движения', ref: 'events' },
    { op: 'addField', collectionId: '$accounts', name: 'Имя', type: 'text', ref: 'accountName' },
    { op: 'setTitleField', collectionId: '$accounts', fieldId: '$accountName' },
    { op: 'addField', collectionId: '$types', name: 'Вид', type: 'text', ref: 'typeName' },
    { op: 'setTitleField', collectionId: '$types', fieldId: '$typeName' },
    { op: 'addField', collectionId: '$types', name: 'Служебное', type: 'boolean', ref: 'skip' },
    { op: 'addField', collectionId: '$events', name: 'Вид', type: 'link', targetCollectionId: '$types', ref: 'type' },
    { op: 'addField', collectionId: '$events', name: 'Кошелёк', type: 'link', targetCollectionId: '$accounts', ref: 'owner' },
    { op: 'addField', collectionId: '$events', name: 'Дата', type: 'date', ref: 'date' },
    { op: 'addField', collectionId: '$events', name: 'Сколько', type: 'money', ref: 'money' },
    { op: 'createRecord', collectionId: '$accounts', ref: 'card', values: { $accountName: 'Кошелёк' } },
    { op: 'createRecord', collectionId: '$types', ref: 'start', values: { $typeName: 'Точка отсчёта' } },
    { op: 'createRecord', collectionId: '$types', ref: 'internal', values: { $typeName: 'Сейф', $skip: true } },
    { op: 'createRecord', collectionId: '$types', ref: 'exchange', values: { $typeName: 'Покупка валюты', $skip: true } },
    { op: 'createRecord', collectionId: '$types', ref: 'ordinary', values: { $typeName: 'Обмен валют', $skip: false } },
    { op: 'createRecord', collectionId: '$types', ref: 'other', values: { $typeName: 'Разное' } },
    { op: 'addComputedField', collectionId: '$accounts', name: 'Всего', ref: 'balance', computed: {
      aggregate: 'sum', sourceCollectionId: '$events', fieldId: '$money', linkFieldId: '$owner',
      sinceLast: { dateFieldId: '$date', partitionFieldId: '$owner', markerFieldId: '$type', markerValue: '$start' },
    } },
    ...[
      ['start', '5000'], ['internal', '-1600'], ['exchange', '-350'], ['internal', '200'],
      ['ordinary', '-5'], ['other', '-30'], ['other', '80'],
    ].map(([ref, amount], i) => ({
      op: 'createRecord', collectionId: '$events', ref: 'row' + i,
      values: { $owner: '$card', $type: '$' + ref, $date: '2026-02-10', $money: rub(amount!) },
    })),
  ], context())
  const scope = await sectionChat(r.s!)
  const expense = { collectionId: r.events, filters: [{ field: { fieldId: r.money }, op: 'lt', value: '0' }],
    aggregates: [{ field: { fieldId: r.money }, key: 'total', op: 'sum' }] }
  const assign = { op: 'setExclusionField', collectionId: r.types, fieldId: r.skip }
  const overview = () => readOverview({ pool, sectionId: r.s, timeZone, now })
  const tool = async (name: string, args: unknown) =>
    (await callTool({ id: randomUUID(), name, arguments: JSON.stringify(args) }, { ...context(), scope })).result
  return { r, scope, tool, assign, expense, overview }
}

it('исключает отмеченные строки по ID, включая старые запросы, и оставляет их в движениях и остатке', async () => {
  const { r, scope, assign, expense, overview, tool } = await setup('Обзор движений')
  const before = await overview()
  expect(before.items[1]!.data.data!.rows).toHaveLength(4)
  expect(await tool('runQuery', expense)).toMatchObject({ rows: [{ total: rub('-1985') }] })
  const [entry] = await db(pool).insert(messages).values({
    chatId: scope.chatId, role: 'user', text: 'Подключи флажок', clientId: randomUUID(), status: 'done',
  }).returning()
  await applyPlan([assign], { ...context(), messageId: entry!.id, scope })
  const history = (await changesByMessage(pool, [entry!.id], timeZone)).get(entry!.id)!
  expect(history.details).toContainEqual({ label: 'Флажок исключения из итогов в «Виды»', value: '— → Служебное' })
  const { items } = await overview()
  expect(items[0]!.data.value!.rows).toEqual([{ value: rub('3295') }])
  expect(items[1]!.data.data!.rows).toMatchObject([
    { category: { label: 'Разное' }, amount: rub('-30') },
    { category: { label: 'Обмен валют' }, amount: rub('-5') },
  ])
  expect(items[1]!.sources.data?.excludeMarked).toBe(true)
  expect((await runQuery(items[1]!.sources.data, context())).rows.map(row => row.id).sort()).toEqual([r.row4, r.row5].sort())
  expect(items[2]!.data.data!.rows.some(row => row.id === r.row2)).toBe(true)
  expect((await runQuery({ collectionId: r.events }, context())).rows).toHaveLength(7)
  expect(await tool('runQuery', expense)).toMatchObject({ rows: [{ total: rub('-35') }] })
  expect(await tool('runQuery', { ...expense, excludeMarked: false })).toMatchObject({ rows: [{ total: rub('-1985') }] })
  expect(await tool('runQuery', { ...expense, filters: [
    { field: { fieldId: r.money }, op: 'gt', value: rub('0.00') },
    { field: { fieldId: r.type }, op: 'ne', value: r.start },
  ] })).toMatchObject({ rows: [{ total: rub('80') }] })
  expect(await tool('describeCatalog', {})).toMatchObject({
    directories: { [r.types!]: expect.arrayContaining([
      { id: r.exchange, label: 'Покупка валюты', excludedFromTotals: true },
      { id: r.ordinary, label: 'Обмен валют' },
    ]) },
  })
  await undoMessage(entry!.id, context())
  expect((await overview()).items).toEqual(before.items)
})

it('применяет настройку к сохранённому списку и своду, учитывает правку и отмену без перепривязки', async () => {
  const { r, expense, assign, overview } = await setup('Старый список')
  const query = { ...expense, groupBy: [{ key: 'title', field: { fieldId: r.type } }] }
  await changeWidgets([{
    op: 'create', sectionId: r.s, title: 'Списания', template: 'list',
    bindings: { data: { kind: 'query', query } },
  }], context())
  const read = async () => (await overview()).items[0]!
  const old = await read()
  expect(old.data.data!.rows).toHaveLength(4)
  const { refs } = await applyPlan([
    assign,
    { op: 'addComputedField', collectionId: r.accounts, ref: 'spent', name: 'Списано', computed: {
      sourceCollectionId: r.events, aggregate: 'sum', fieldId: r.money, linkFieldId: r.owner,
      filters: expense.filters, excludeMarked: true,
    } },
    { op: 'createRecord', collectionId: r.events, values: { [r.money!]: rub('-3'), [r.owner!]: r.card } },
  ], context())
  const totals = () => runQuery({ collectionId: r.accounts, select: [
    { key: 'total', field: { fieldId: refs.spent } },
  ] }, context())
  const filtered = await read()
  expect(filtered.bindings).toEqual(old.bindings)
  expect(filtered.data.data!.rows).toHaveLength(3)
  expect((await runQuery(filtered.sources.data, context())).rows).toHaveLength(3)
  expect((await totals()).rows[0]?.total).toEqual(rub('-38'))
  const update = await applyPlan([{ op: 'updateRecord', collectionId: r.types, recordId: r.exchange,
    expectedVersion: 1, values: { [r.skip!]: false, [r.typeName!]: 'Внутреннее движение' } }], context())
  expect((await totals()).rows[0]?.total).toEqual(rub('-388'))
  expect((await read()).data.data!.rows).toHaveLength(4)
  await undoGroup(update.groupId, context())
  expect((await read()).data).toEqual(filtered.data)
})

it('связывает флажок с нужной таблицей, защищает его от архива и не даёт Главной менять значения', async () => {
  const { r, scope, assign } = await setup('Настройка')
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Чужой справочник', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Группы', ref: 'other' },
    { op: 'addField', collectionId: '$other', name: 'Пропуск', type: 'boolean', ref: 'foreign' },
    { op: 'setExclusionField', collectionId: '$other', fieldId: '$foreign' },
    { op: 'createRecord', collectionId: '$other', values: { $foreign: true }, ref: 'item' },
    { op: 'addField', collectionId: r.events, name: 'Внешняя группа', type: 'link', targetCollectionId: '$other', ref: 'link' },
    { op: 'updateRecord', collectionId: r.events, recordId: r.row5, values: { $link: '$item' } },
    { op: 'addField', collectionId: r.events, name: 'Флажок', type: 'boolean', ref: 'different' },
  ], context())
  const local = { ...context(), scope }
  const main = { ...context(), scope: { chatId: home, sectionId: null } }
  for (const fieldId of [r.typeName, refs.different]) {
    await expect(applyPlan([{ ...assign, fieldId }], local)).rejects.toMatchObject({ code: 'VALIDATION' })
  }
  await expect(applyPlan([{ ...assign, fieldId: refs.foreign }], local)).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  await expect(applyPlan([{ ...assign, collectionId: refs.other, fieldId: null }], local)).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  await expect(applyPlan([{ op: 'updateRecord', collectionId: r.types, recordId: r.ordinary,
    values: { [r.skip!]: true } }], main)).rejects.toMatchObject({ code: 'SECTION_REQUIRED' })
  await applyPlan([assign], main)
  expect((await runQuery({ collectionId: r.events, excludeMarked: true, recordIds: [r.row5] }, local)).rows)
    .toMatchObject([{ id: r.row5 }])
  await expect(applyPlan([{ op: 'archiveField', fieldId: r.skip }], local)).rejects.toMatchObject({ code: 'DEPENDENCY' })
  const { groupId } = await applyPlan([{ ...assign, fieldId: null }, { op: 'archiveField', fieldId: r.skip }], local)
  await undoGroup(groupId, context())
  const catalog = await describeCatalog(local)
  expect(catalog.collections.find(c => c.id === r.types)?.excludeFromTotalsFieldId).toBe(r.skip)
  expect(catalog.fields.find(f => f.id === r.skip)?.archived).toBe(false)
})

it('сравнивает подписи всего списка одной дополнительной выборкой без изменения слота', async () => {
  const { refs: r } = await applyPlan([
    { op: 'createSection', name: 'Читательский клуб', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Встречи', ref: 'events' },
    { op: 'createCollection', sectionId: '$s', name: 'Места', ref: 'places' },
    { op: 'addField', collectionId: '$places', name: 'Место', type: 'text', ref: 'placeName' },
    { op: 'setTitleField', collectionId: '$places', fieldId: '$placeName' },
    { op: 'createRecord', collectionId: '$places', values: { $placeName: 'Читальный зал' }, ref: 'hall' },
    { op: 'addField', collectionId: '$events', name: 'Заметка', type: 'text', ref: 'title' },
    { op: 'addField', collectionId: '$events', name: 'Где', type: 'link', targetCollectionId: '$places', ref: 'place' },
    { op: 'addField', collectionId: '$events', name: 'Жанр', type: 'choice', ref: 'genre' },
    { op: 'addOption', fieldId: '$genre', name: 'Поэзия', ref: 'poetry' },
    { op: 'createRecord', collectionId: '$events', values: { $place: '$hall', $genre: '$poetry' }, ref: 'both' },
    { op: 'createRecord', collectionId: '$events', values: { $genre: '$poetry', $title: '   ' }, ref: 'choice' },
    { op: 'createRecord', collectionId: '$events', values: { $place: '$hall', $title: 'Суббота' }, ref: 'named' },
    { op: 'createRecord', collectionId: '$events', values: {}, ref: 'empty' },
  ], context())
  const sectionId = r.s!
  const query = { collectionId: r.events, select: [{ key: 'name', field: { fieldId: r.title } }] }
  await changeWidgets(['Наши встречи', 'Тоже встречи'].map(title => ({
    op: 'create', sectionId, title, template: 'list', bindings: { data: { kind: 'query', query } },
  })), context())
  const execute = vi.spyOn(queryEngine, 'executeQuery')
  try {
    const { items } = await readOverview({ pool, sectionId })
    expect(items).toHaveLength(2)
    for (const item of items) {
      expect(item.listLabels).toEqual({ [r.both!]: 'Читальный зал', [r.choice!]: 'Поэзия' })
      expect(item.data.data!.columns).toEqual([{ key: 'name', type: 'text' }])
      expect(item.data.data!.rows.find(row => row.id === r.both)?.name).toBeNull()
      expect(item.data.data!.rows.find(row => row.id === r.named)?.name).toBe('Суббота')
    }
    expect(execute).toHaveBeenCalledTimes(2)
    expect(execute.mock.calls[1]![1].recordIds?.sort()).toEqual([r.both, r.choice, r.named, r.empty].sort())
  } finally { execute.mockRestore() }

  // Ключ агрегата совпал с именем служебной колонки обычных записей.
  await changeWidgets([{
    op: 'create', sectionId, title: 'Встреч по названию', template: 'list',
    bindings: { data: { kind: 'query', query: {
      collectionId: r.events, groupBy: [{ key: 'name', field: { fieldId: r.title } }],
      aggregates: [{ key: 'id', op: 'count' }],
    } } },
  }], context())
  const group = (await readOverview({ pool, sectionId })).items[2]!
  expect(group.listLabels).toBeUndefined()
  expect(group.data.data!.rows).toContainEqual({ name: null, id: '2' })
})
