import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { expect, it } from 'vitest'
import type { ChatScope } from '../shared/chat'
import { messagePage } from '../server/assistant/feed'
import { callTool, specs } from '../server/assistant/tools'
import { db } from '../server/db'
import { changeGroups, chats, journal, messages } from '../server/db/schema'
import {
  applyPlan, changeEntries, changeNote, changeRule, changeWidgets, describeCatalog, listCharts, listRules, listWidgets, readNote, readOverview, removeChart, runQuery, saveChart,
  undoGroup, undoMessage,
} from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const context = (scope?: ChatScope, messageId?: string) =>
  ({ pool, clientId: randomUUID(), source: 'Тест области чата', scope, messageId })
const denied = { code: 'SCOPE_VIOLATION', details: {} }
const redirect = (sectionId: string) => ({ code: 'SECTION_REQUIRED', details: { sectionId } })

async function newChat(sectionId: string | null): Promise<ChatScope> {
  const [chat] = await db(pool).insert(chats).values({ sectionId, title: 'Тестовый чат' }).returning()
  return { chatId: chat!.id, sectionId }
}

async function message(scope: ChatScope, replyTo?: string) {
  const [row] = await db(pool).insert(messages).values({
    chatId: scope.chatId, role: replyTo ? 'assistant' : 'user', clientId: replyTo ? null : randomUUID(),
    text: 'Тестовое сообщение', status: 'done', replyTo,
  }).returning()
  return row!.id
}

async function fixture(suffix: string) {
  const { refs } = await applyPlan([
    { op: 'createSection', name: `Сад ${suffix}`, ref: 'a' },
    { op: 'createSection', name: `Музей ${suffix}`, ref: 'b' },
    { op: 'createCollection', sectionId: '$a', name: 'Растения', ref: 'plants' },
    { op: 'createCollection', sectionId: '$a', name: 'Наблюдения', ref: 'visits' },
    { op: 'createCollection', sectionId: '$b', name: 'Экспонаты', ref: 'objects' },
    { op: 'addField', collectionId: '$plants', name: 'Имя растения', type: 'text', ref: 'plantName' },
    { op: 'addField', collectionId: '$objects', name: 'Имя экспоната', type: 'text', ref: 'objectName' },
    { op: 'addField', collectionId: '$plants', name: 'Экспонат', type: 'link', targetCollectionId: '$objects', ref: 'foreignLink' },
    { op: 'addField', collectionId: '$objects', name: 'Растение экспозиции', type: 'link', targetCollectionId: '$plants', ref: 'foreignBacklink' },
    { op: 'addField', collectionId: '$visits', name: 'Растение наблюдения', type: 'link', targetCollectionId: '$plants', ref: 'visitPlant' },
    { op: 'addField', collectionId: '$visits', name: 'Дата наблюдения', type: 'date', ref: 'visitDate' },
    { op: 'addField', collectionId: '$visits', name: 'Сезон', type: 'choice', ref: 'visitType' },
    { op: 'addOption', fieldId: '$visitType', name: 'Весна', ref: 'spring' },
    { op: 'addField', collectionId: '$objects', name: 'Материал', type: 'choice', ref: 'objectType' },
    { op: 'addOption', fieldId: '$objectType', name: 'Керамика', ref: 'ceramics' },
    { op: 'setTitleField', collectionId: '$objects', fieldId: '$objectName' },
    { op: 'createRecord', collectionId: '$plants', values: { $plantName: 'Клён' }, ref: 'plant' },
    { op: 'createRecord', collectionId: '$objects', values: { $objectName: 'Чаша', $foreignBacklink: '$plant' }, ref: 'object' },
    { op: 'updateRecord', collectionId: '$plants', recordId: '$plant', values: { $foreignLink: '$object' } },
    {
      op: 'createRecord', collectionId: '$visits',
      values: { $visitDate: '2026-03-05', $visitPlant: '$plant', $visitType: '$spring' }, ref: 'visit',
    },
    { op: 'createRelation', sourceCollectionId: '$plants', targetCollectionId: '$objects', name: 'Связь с музеем', ref: 'crossEdge' },
    { op: 'createRelation', sourceCollectionId: '$plants', targetCollectionId: '$visits', name: 'Места наблюдения', ref: 'localEdge' },
    { op: 'linkRecords', relationId: '$crossEdge', sourceId: '$plant', targetId: '$object' },
    {
      op: 'addComputedField', collectionId: '$plants', ref: 'localCount', name: 'Число наблюдений',
      computed: { sourceCollectionId: '$visits', linkFieldId: '$visitPlant', aggregate: 'count' },
    },
    {
      op: 'addComputedField', collectionId: '$plants', ref: 'foreignCount', name: 'Число экспонатов',
      computed: { sourceCollectionId: '$objects', linkFieldId: '$foreignBacklink', aggregate: 'count' },
    },
  ], context())
  const ids = refs
  const main = await newChat(null)
  const garden = await newChat(ids.a!)
  const museum = await newChat(ids.b!)
  return { ids, main, garden, museum }
}

it('не раскрывает через арифметику свод по чужому разделу, даже если его столбец в своей таблице', async () => {
  const { ids, garden, main } = await fixture('арифметика')
  const command = {
    op: 'setFormula', collectionId: ids.plants, name: 'Разница', ref: 'diff',
    formula: { op: 'subtract', left: { op: 'field', fieldId: ids.localCount }, right: { op: 'field', fieldId: ids.foreignCount } },
  }
  await expect(applyPlan([command], context(garden))).rejects.toMatchObject(denied)
  const { refs } = await applyPlan([command, {
    ...command, name: 'Сумма', ref: 'total', formula: { ...command.formula, op: 'add', right: { op: 'field', fieldId: '$diff' } },
  }], context())
  const query = { collectionId: ids.plants, select: [{ key: 'total', field: { fieldId: refs.total } }] }
  expect((await runQuery(query, { pool, scope: main })).rows).toMatchObject([{ total: '1' }])
  await expect(runQuery(query, { pool, scope: garden })).rejects.toMatchObject(denied)
  const catalog = await describeCatalog({ pool, scope: garden })
  expect(catalog.fields.filter(f => [refs.total, refs.diff].includes(f.id))).toHaveLength(0)
})

it('describeCatalog ограничивает каталог чатом и скрывает цель внешней ссылки и чужой расчёт', async () => {
  const { ids, main, garden } = await fixture('каталог')
  const catalog = await describeCatalog({ pool, scope: garden })
  expect(catalog.sections.map(({ id }) => id)).toEqual([ids.a])
  expect(catalog.fields.find(({ id }) => id === ids.foreignLink)?.targetCollectionId).toBeNull()
  expect(catalog.fields.map(({ id }) => id)).toContain(ids.localCount)
  expect(catalog.relations.map(({ id }) => id)).toEqual([ids.localEdge])
  for (const id of [ids.b, ids.objects, ids.objectName, ids.foreignBacklink, ids.foreignCount, ids.ceramics, ids.crossEdge]) {
    expect(JSON.stringify(catalog)).not.toContain(id)
  }
  await expect(describeCatalog({ pool, scope: garden, sectionId: ids.b })).rejects.toMatchObject(denied)
  await expect(describeCatalog({ pool, scope: { ...garden, sectionId: ids.b! } })).rejects.toMatchObject(denied)
  expect((await describeCatalog({ pool, scope: garden, sectionId: ids.a })).sections).toEqual(catalog.sections)
  expect((await describeCatalog({ pool, scope: main, sectionId: ids.b })).sections.map(({ id }) => id)).toEqual([ids.b])
})

it('runQuery возвращает подпись внешней ссылки и допускает локальные переходы и расчёты', async () => {
  const { ids, main, garden } = await fixture('чтение')
  const input = {
    collectionId: ids.plants,
    select: [
      { key: 'внешняя', field: { fieldId: ids.foreignLink } },
      { key: 'расчёт', field: { fieldId: ids.localCount } },
    ],
  }
  const local = await runQuery(input, { pool, scope: garden })
  expect(local.columns).toContainEqual({ key: 'внешняя', type: 'text' })
  expect(local.rows).toEqual([{ id: ids.plant, version: 2, внешняя: 'Чаша', расчёт: '1' }])
  expect(JSON.stringify(local)).not.toContain(ids.object)
  expect((await runQuery(input, { pool, scope: main })).rows[0]?.внешняя).toEqual({ id: ids.object, label: 'Чаша' })
  await expect(runQuery({
    collectionId: ids.visits,
    select: [{ key: 'растение', field: { via: ids.visitPlant, fieldId: ids.plantName } }],
    sinceLast: { dateFieldId: ids.visitDate, markerFieldId: ids.visitPlant, markerValue: ids.plant, partitionFieldId: ids.visitType },
  }, { pool, scope: garden })).resolves.toMatchObject({ rows: [{ растение: 'Клён' }] })
})

it('runQuery отклоняет чужие поля, ссылки, relatedCount, значения фильтров и sinceLast', async () => {
  const { ids, garden } = await fixture('границы запроса')
  const via = { via: ids.foreignLink, fieldId: ids.objectName }
  const groupBy = [{ key: 'группа', field: { fieldId: ids.foreignLink } }]
  const dateFieldId = ids.visitDate
  for (const input of [
    { collectionId: ids.objects },
    { select: [{ key: 'текст', field: { fieldId: ids.objectName } }] },
    { select: [{ key: 'чужой расчёт', field: { fieldId: ids.foreignCount } }] },
    { select: [{ key: 'переход', field: via }] },
    { filters: [{ field: via, op: 'isNotNull' }] },
    { filters: [{ field: { fieldId: ids.foreignLink }, op: 'eq', value: ids.object }] },
    { groupBy },
    { aggregates: [{ key: 'счёт', op: 'relatedCount', linkFieldId: ids.foreignBacklink }] },
    { aggregates: [{ key: 'счёт', op: 'relatedCount', relationId: ids.crossEdge }] },
    { aggregates: [{ key: 'счёт', op: 'count', field: { fieldId: ids.foreignLink } }] },
    { collectionId: ids.visits, filters: [{ field: { fieldId: ids.visitType }, op: 'in', value: [ids.spring, ids.ceramics] }] },
    { collectionId: ids.visits, filters: [{ field: { fieldId: ids.visitPlant }, op: 'eq', value: ids.object }] },
    {
      collectionId: ids.visits,
      sinceLast: { dateFieldId, partitionFieldId: ids.visitType, markerFieldId: ids.visitPlant, markerValue: ids.object },
    },
    {
      collectionId: ids.visits,
      sinceLast: { dateFieldId, partitionFieldId: ids.visitPlant, markerFieldId: ids.visitType, markerValue: ids.ceramics },
    },
  ]) {
    await expect(runQuery({ collectionId: ids.plants, ...input }, { pool, scope: garden })).rejects.toMatchObject(denied)
  }
})

it('applyPlan в чате раздела допускает локальные ссылки плана и отклоняет чужие команды атомарно', async () => {
  const { ids, garden } = await fixture('команды')
  const ctx = () => context(garden)
  await saveChart({
    sectionId: ids.b, type: 'table', title: 'Закрытый график',
    query: { collectionId: ids.plants, select: [{ key: 'растение', field: { fieldId: ids.plantName } }] },
  }, context())
  await expect(applyPlan([
    { op: 'addOption', fieldId: ids.visitType, name: 'Лето', ref: 'summer' },
    {
      op: 'createRecord', collectionId: ids.visits, ref: 'newVisit',
      values: { [ids.visitPlant!]: ids.plant, [ids.visitType!]: '$summer' },
    },
    { op: 'linkRecords', relationId: ids.localEdge, sourceId: ids.plant, targetId: '$newVisit' },
    {
      op: 'addComputedField', name: 'Летние наблюдения', collectionId: ids.plants,
      computed: {
        sourceCollectionId: ids.visits, linkFieldId: ids.visitPlant, aggregate: 'count',
        filters: [{ field: { fieldId: ids.visitType }, op: 'eq', value: '$summer' }],
      },
    },
  ], ctx())).resolves.toMatchObject({ refs: { summer: expect.any(String), newVisit: expect.any(String) } })
  for (const command of [
    { op: 'createSection', name: 'Чужой раздел' },
    { op: 'renameSection', sectionId: ids.b, name: 'Выставка' },
    { op: 'createCollection', sectionId: ids.b, name: 'Гравюры' },
    { op: 'setTitleField', collectionId: ids.plants, fieldId: ids.objectName },
    { op: 'renameField', fieldId: ids.objectName, name: 'Экспонат' },
    { op: 'archiveField', fieldId: ids.plantName },
    { op: 'addOption', fieldId: ids.objectType, name: 'Фарфор' },
    { op: 'renameOption', optionId: ids.ceramics, name: 'Глина' },
    { op: 'addField', collectionId: ids.plants, name: 'Новый экспонат', type: 'link', targetCollectionId: ids.objects },
    { op: 'createRelation', sourceCollectionId: ids.plants, targetCollectionId: ids.objects, name: 'Копия связи' },
    { op: 'archiveRelation', relationId: ids.crossEdge },
    { op: 'unlinkRecords', relationId: ids.crossEdge, sourceId: ids.plant, targetId: ids.object },
    { op: 'linkRecords', relationId: ids.localEdge, sourceId: ids.plant, targetId: ids.object },
    { op: 'createRecord', collectionId: ids.objects, values: {} },
    { op: 'createRecord', collectionId: ids.plants, values: { [ids.objectName!]: 'Рама' } },
    { op: 'createRecord', collectionId: ids.visits, values: { [ids.visitType!]: ids.ceramics } },
    { op: 'createRecord', collectionId: ids.visits, values: { [ids.visitPlant!]: '$localField' } },
    { op: 'updateRecord', collectionId: ids.plants, recordId: ids.plant, values: { [ids.foreignLink!]: ids.object } },
    { op: 'deleteRecord', collectionId: ids.plants, recordId: ids.object },
    { op: 'deleteRecord', collectionId: ids.plants, recordId: ids.plant },
    {
      op: 'addComputedField', name: 'Чужой расчёт', collectionId: ids.plants,
      computed: { sourceCollectionId: ids.objects, linkFieldId: ids.foreignBacklink, aggregate: 'count' },
    },
    {
      op: 'addComputedField', name: 'Фильтр по чужому варианту', collectionId: ids.plants,
      computed: {
        sourceCollectionId: ids.visits, linkFieldId: ids.visitPlant, aggregate: 'count',
        filters: [{ field: { fieldId: ids.visitType }, op: 'eq', value: ids.ceramics }],
      },
    },
  ]) {
    await expect(applyPlan([
      { op: 'addField', collectionId: ids.plants, type: 'text', name: 'Откатить', ref: 'localField' },
      command,
    ], ctx())).rejects.toMatchObject(denied)
  }
  expect((await describeCatalog({ pool, scope: garden })).fields.map(({ name }) => name)).not.toContain('Откатить')
})

it.each(['createRecord', 'updateRecord', 'deleteRecord', 'linkRecords', 'unlinkRecords'])(
  'Главная не может выполнить %s, весь план откатывается', async (op) => {
    const { ids, main } = await fixture('запрет ' + op)
    const commands: Record<string, unknown> = {
      createRecord: { op, collectionId: ids.plants, values: { [ids.plantName!]: 'Ель' } },
      updateRecord: { op, collectionId: ids.plants, recordId: ids.plant, values: { [ids.plantName!]: 'Ель' } },
      deleteRecord: { op, collectionId: ids.visits, recordId: ids.visit },
      linkRecords: { op, relationId: ids.localEdge, sourceId: ids.plant, targetId: ids.visit },
      unlinkRecords: { op, relationId: ids.crossEdge, sourceId: ids.plant, targetId: ids.object },
    }
    const before = await describeCatalog({ pool })
    await expect(applyPlan([
      { op: 'createCollection', sectionId: ids.a, name: 'Новое' }, commands[op],
    ], context(main))).rejects.toMatchObject(redirect(ids.a!))
    expect(await describeCatalog({ pool })).toEqual(before)
    expect((await runQuery({ collectionId: ids.plants, select: [{ key: 'name', field: { fieldId: ids.plantName } }] },
      { pool })).rows).toMatchObject([{ id: ids.plant, version: 2, name: 'Клён' }])
  },
)

it('Главная перестраивает заполненный раздел, сохраняя данные и доступ к вычислениям', async () => {
  const { ids, main, garden } = await fixture('структура')
  const { refs } = await applyPlan([
    { op: 'renameSection', sectionId: ids.a, name: 'Питомник' },
    { op: 'createCollection', sectionId: ids.a, name: 'Саженцы' },
    { op: 'setTitleField', collectionId: ids.plants, fieldId: ids.plantName },
    { op: 'addField', collectionId: ids.plants, name: 'Возраст', type: 'integer', ref: 'age' },
    { op: 'renameField', fieldId: ids.plantName, name: 'Вид' },
    { op: 'setFormula', collectionId: ids.plants, name: 'Прогноз', ref: 'estimate', formula: {
      op: 'add', left: { op: 'field', fieldId: ids.localCount }, right: { op: 'field', fieldId: ids.localCount },
    } },
    { op: 'renameRelation', relationId: ids.localEdge, name: 'Сезонные наблюдения' },
    { op: 'createSection', name: 'Черновой раздел', ref: 'new' },
    { op: 'archiveSection', sectionId: '$new' },
  ], context(main))
  const catalog = await describeCatalog({ pool, scope: garden })
  expect(catalog.sections[0]?.name).toBe('Питомник')
  expect(catalog.fields.find(f => f.id === ids.plantName)?.name).toBe('Вид')
  expect((await runQuery({
    collectionId: ids.plants,
    select: [{ key: 'title', field: { fieldId: ids.plantName } }, { key: 'age', field: { fieldId: refs.age } },
      { key: 'estimate', field: { fieldId: refs.estimate } }],
  }, { pool, scope: garden })).rows).toEqual([{ id: ids.plant, version: 2, title: 'Клён', age: null, estimate: '2' }])
  for (const command of [
    { op: 'addField', collectionId: ids.plants, type: 'link', targetCollectionId: ids.objects, name: 'Экспонат музея' },
    { op: 'createRelation', sourceCollectionId: ids.plants, targetCollectionId: ids.objects, name: 'Выставки' },
    { op: 'setFormula', collectionId: ids.plants, name: 'Итого', formula: {
      op: 'add', left: { op: 'field', fieldId: ids.localCount }, right: { op: 'field', fieldId: ids.foreignCount },
    } },
  ]) await expect(applyPlan([command], context(main))).rejects.toMatchObject(denied)
})

it('Главная создаёт в одном плане начальные имена справочника и использует маркер, затем может отменить настройку', async () => {
  const main = await newChat(null)
  const source = await message(main)
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Склад', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Материалы', ref: 'items' },
    { op: 'createCollection', sectionId: '$section', name: 'Виды операций', ref: 'kinds' },
    { op: 'addField', collectionId: '$kinds', type: 'text', name: 'Вид', ref: 'title' },
    { op: 'setTitleField', collectionId: '$kinds', fieldId: '$title' },
    { op: 'createRecord', collectionId: '$kinds', values: { $title: 'Инвентаризация' }, ref: 'marker' },
    { op: 'createRecord', collectionId: '$kinds', values: { $title: 'Поставка' } },
    { op: 'createCollection', sectionId: '$section', name: 'Операции', ref: 'events' },
    { op: 'addField', collectionId: '$events', type: 'date', name: 'Дата', ref: 'date' },
    { op: 'addField', collectionId: '$events', type: 'link', name: 'Материал', targetCollectionId: '$items', ref: 'item' },
    { op: 'addField', collectionId: '$events', type: 'link', name: 'Вид', targetCollectionId: '$kinds', ref: 'kind' },
    { op: 'addField', collectionId: '$events', type: 'integer', name: 'Изменение', ref: 'amount' },
    { op: 'addComputedField', collectionId: '$items', name: 'Остаток', ref: 'balance', computed: {
      aggregate: 'sum', sourceCollectionId: '$events', linkFieldId: '$item', fieldId: '$amount',
      sinceLast: { dateFieldId: '$date', partitionFieldId: '$item', markerFieldId: '$kind', markerValue: '$marker' },
    } },
  ], context(main, source))
  expect((await runQuery({ collectionId: refs.kinds }, { pool })).rows).toHaveLength(2)
  expect((await describeCatalog({ pool })).fields.find(f => f.id === refs.balance)?.computed)
    .toMatchObject({ sinceLast: { markerValue: refs.marker } })
  await expect(applyPlan([
    { op: 'createRecord', collectionId: refs.kinds, values: { [refs.title!]: 'Другой маркер' }, ref: 'another' },
    { op: 'addComputedField', collectionId: refs.items, name: 'Ещё остаток', computed: {
      aggregate: 'sum', sourceCollectionId: refs.events, linkFieldId: refs.item, fieldId: refs.amount,
      sinceLast: { dateFieldId: refs.date, partitionFieldId: refs.item, markerFieldId: refs.kind, markerValue: '$another' },
    } },
  ], context(main))).rejects.toMatchObject(redirect(refs.section!))
  await expect(applyPlan([{ op: 'createRecord', collectionId: refs.events, values: { [refs.amount!]: 5 } }], context(main)))
    .rejects.toMatchObject(redirect(refs.section!))
  await undoMessage(source, context(main))
  expect((await describeCatalog({ pool })).sections.map(s => s.id)).not.toContain(refs.section)
})

it('защищает от маскировки события под начальное название даже в новой таблице', async () => {
  const { main, ids } = await fixture('начальные имена')
  const setup = [
    { op: 'createCollection', sectionId: ids.a, name: 'Метки', ref: 'dict' },
    { op: 'addField', collectionId: '$dict', type: 'text', name: 'Метка', ref: 'title' },
    { op: 'setTitleField', collectionId: '$dict', fieldId: '$title' },
    { op: 'addField', collectionId: '$dict', type: 'money', name: 'Расход', ref: 'amount' },
    { op: 'addField', collectionId: ids.plants, type: 'link', targetCollectionId: '$dict', name: 'Группа', ref: 'link' },
  ]
  const seed = (values: unknown) => ({ op: 'createRecord', collectionId: '$dict', values })
  for (const commands of [
    [...setup, seed({ $amount: { amount: '120', currency: 'RUB' } })],
    [...setup, seed({ $title: 'Розы', $amount: { amount: '120', currency: 'RUB' } })],
    [...setup, seed({ $title: 'Обед 450' })],
    [...setup, seed({})],
    [...setup.slice(0, -1), seed({ $title: 'Метка' })],
    [...setup, seed({ $title: 'Метка' }), { op: 'archiveField', fieldId: '$link' }],
    [...setup, seed({ $title: 'Метка' }), { op: 'setTitleField', collectionId: '$dict', fieldId: null }],
  ]) await expect(applyPlan(commands, context(main))).rejects.toMatchObject({ code: 'SECTION_REQUIRED' })
  expect((await describeCatalog({ pool })).collections.map(c => c.name)).not.toContain('Метки')
})

it('модель не отменяет старые записи Главной даже через последнюю группу или переход между чатами', async () => {
  const { main, ids } = await fixture('старое сообщение')
  const old = await message(main)
  const oldReply = await message(main, old)
  const { refs } = await applyPlan([{ op: 'createRecord', collectionId: ids.plants, ref: 'row',
    values: { [ids.plantName!]: 'Бук' } }], context(undefined, old))
  await applyPlan([{ op: 'addField', collectionId: ids.plants, name: 'Участок', ref: 'place', type: 'text' }], context(main, old))
  for (const id of [undefined, old, oldReply]) {
    await expect(undoMessage(id, context(main))).rejects.toMatchObject({
      code: 'SCOPE_VIOLATION', message: expect.stringContaining('только настройки'),
    })
  }
  await expect(undoMessage(old, context(await newChat(null)))).rejects.toMatchObject(denied)
  expect((await describeCatalog({ pool })).fields.some(f => f.collectionId === ids.plants && f.name === 'Участок')).toBe(true)
  expect((await runQuery({ collectionId: ids.plants }, { pool })).rows.map(row => row.id)).toContain(refs.row)
  await undoMessage(old, context())
  expect((await runQuery({ collectionId: ids.plants }, { pool })).rows.map(row => row.id)).not.toContain(refs.row)
})

it('listCharts исключает графики других разделов и старые графики с чужим запросом', async () => {
  const { ids, main, garden } = await fixture('список графиков')
  const { refs: local } = await saveChart({
    sectionId: ids.a, type: 'table', title: 'Растения и подпись',
    query: { collectionId: ids.plants, select: [{ key: 'экспонат', field: { fieldId: ids.foreignLink } }] },
  }, context())
  const { refs: foreign } = await saveChart({
    sectionId: ids.b, type: 'table', title: 'Экспонаты', query: { collectionId: ids.objects },
  }, context())
  const { refs: cross } = await saveChart({
    sectionId: ids.a, type: 'table', title: 'Чужой запрос',
    query: { collectionId: ids.objects, aggregates: [{ op: 'count', key: 'total' }] },
  }, context())
  const visible = await listCharts({ pool, scope: garden })
  expect(visible.map(c => c.id)).toEqual([local.chart])
  expect(JSON.stringify(visible)).not.toContain(ids.objects)
  expect((await listCharts({ pool, scope: main })).map(c => c.id)).toEqual(expect.arrayContaining([foreign.chart, cross.chart]))
  const sectionId = ids.a!
  const scoped = { pool, scope: garden, sectionId }
  expect((await listWidgets(scoped)).map(w => w.id)).toEqual([local.chart])
  expect((await readOverview(scoped)).items.map(w => w.id)).toEqual([local.chart])
  expect((await readOverview({ pool, sectionId })).items.find(w => w.id === cross.chart))
    .toMatchObject({ errors: {}, data: { data: { rows: [{ total: expect.any(String) }] } } })
  await expect(changeWidgets([{
    op: 'pin', sectionId, widgetId: cross.chart, expectedVersion: 1, pinned: true,
  }], context(garden))).rejects.toMatchObject(denied)
  await expect(changeWidgets([{
    op: 'move', sectionId, widgetId: local.chart, expectedVersion: 1, beforeId: cross.chart,
  }], context(garden))).rejects.toMatchObject(denied)
  const removed = await changeWidgets([{
    op: 'remove', sectionId, widgetId: cross.chart, expectedVersion: 1,
  }], context())
  await undoGroup(removed.groupId, context())
  expect((await readOverview({ pool, sectionId })).items.find(w => w.id === cross.chart))
    .toMatchObject({ errors: {}, version: 3 })
  expect((await listWidgets(scoped)).map(w => w.id)).toEqual([local.chart])
})

it('не даёт заменить или убрать скрытый график с данными другого раздела по известному ID', async () => {
  const { ids, garden } = await fixture('изменение внешнего графика')
  const graph = { sectionId: ids.a, type: 'table', title: 'Внешняя таблица' }
  const { refs } = await saveChart({ ...graph, query: { collectionId: ids.objects } }, context())
  await expect(saveChart({ ...graph, chartId: refs.chart, query: { collectionId: ids.plants } }, context(garden)))
    .rejects.toMatchObject(denied)
  await expect(removeChart({ chartId: refs.chart }, context(garden))).rejects.toMatchObject(denied)
})

it('не меняет скрытый расчёт из другого раздела по известному ID', async () => {
  const { ids, garden } = await fixture('изменение внешнего расчёта')
  await expect(applyPlan([{ op: 'renameField', fieldId: ids.foreignCount, name: 'Показы' }], context(garden)))
    .rejects.toMatchObject(denied)
  await expect(applyPlan([{ op: 'archiveField', fieldId: ids.foreignCount }], context(garden)))
    .rejects.toMatchObject(denied)
})

it('saveChart проверяет оба раздела изменения и запрос до сохранения', async () => {
  const { ids, main, garden, museum } = await fixture('сохранение графика')
  const chart = { sectionId: ids.a, type: 'table', title: 'Растения', query: { collectionId: ids.plants } }
  const { refs: settings } = await saveChart(chart, context(main))
  await expect(saveChart({ ...chart, chartId: settings.chart, title: 'Вид с Главной' }, context(main)))
    .resolves.toMatchObject({ refs: settings })
  await expect(saveChart({ ...chart, sectionId: ids.b }, context(garden))).rejects.toMatchObject(denied)
  await expect(saveChart({ ...chart, query: { collectionId: ids.objects } }, context(garden))).rejects.toMatchObject(denied)
  await expect(saveChart({
    ...chart, query: { collectionId: ids.plants, aggregates: [{ key: 'экспонаты', op: 'relatedCount', relationId: ids.crossEdge }] },
  }, context(garden))).rejects.toMatchObject(denied)
  const { refs } = await saveChart(chart, context(garden))
  const moved = { ...chart, chartId: refs.chart, sectionId: ids.b, query: { collectionId: ids.objects } }
  await expect(saveChart(moved, context(museum))).rejects.toMatchObject(denied)
  await expect(saveChart(moved, context(garden))).rejects.toMatchObject(denied)
  await expect(saveChart({ ...chart, chartId: refs.chart, title: 'Обновлённый график', expectedVersion: 1 }, context(garden)))
    .resolves.toMatchObject({ refs })
  const { refs: empty } = await applyPlan([
    { op: 'createSection', name: 'Выставочный зал', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Расписание', ref: 'c' },
  ], context(main))
  await expect(saveChart({ ...chart, sectionId: empty.s }, context(main))).rejects.toMatchObject(denied)
  await expect(saveChart({ ...chart, sectionId: empty.s, query: { collectionId: empty.c } }, context(main)))
    .resolves.toMatchObject({ refs: { chart: expect.any(String) } })
})

it('removeChart разрешён владельцу области или ручному вызову', async () => {
  const { ids, main, garden, museum } = await fixture('удаление графика')
  const chart = { sectionId: ids.a, type: 'table', title: 'Растения', query: { collectionId: ids.plants } }
  const { refs } = await saveChart(chart, context(garden))
  const remove = { chartId: refs.chart }
  await expect(removeChart(remove, context(museum))).rejects.toMatchObject(denied)
  const { refs: fromHome } = await saveChart(chart, context(garden))
  await expect(removeChart({ chartId: fromHome.chart }, context(main))).resolves.toMatchObject({ refs: fromHome })
  await expect(removeChart(remove, context(garden))).resolves.toMatchObject({ refs })
  const { refs: manual } = await saveChart(chart, context())
  await expect(removeChart({ chartId: manual.chart }, context())).resolves.toMatchObject({ refs: manual })
})

it('listRules показывает правила всех разделов на Главной и скрывает чужие правила в чате раздела', async () => {
  const { main, garden, museum } = await fixture('список правил')
  const text = 'Подписывать источник наблюдения'
  const { refs: shared } = await changeRule({ text }, context(main))
  const { refs: local } = await changeRule({ text }, context(garden))
  const { refs: foreign } = await changeRule({ text: 'Указывать материал' }, context(museum))
  const general = { ruleId: shared.rule, title: text, text, sectionId: null, enabled: true, version: 1, createdBy: 'ai' }
  const inGarden = { ...general, ruleId: local.rule, sectionId: garden.sectionId }
  const inMuseum = { ...general, ruleId: foreign.rule, sectionId: museum.sectionId, title: 'Указывать материал', text: 'Указывать материал' }
  expect(await listRules({ pool, scope: main })).toEqual([general, inGarden, inMuseum])
  expect(await listRules({ pool, scope: garden })).toEqual([general, inGarden])
  expect(await listRules({ pool, scope: museum })).toEqual([general, inMuseum])
})

it('чат раздела меняет свои правила, а Главная меняет правила профиля', async () => {
  const { main, garden, museum } = await fixture('изменение правил')
  const { refs: shared } = await changeRule({ text: 'Пример общего правила' }, context(main))
  const { refs: local } = await changeRule({ text: 'Пример локального правила' }, context(garden))
  const { refs: foreign } = await changeRule({ text: 'Пример правила музея', sectionId: museum.sectionId }, context(museum))
  await expect(changeRule({ ruleId: shared.rule }, context(garden))).rejects.toMatchObject(denied)
  await expect(changeRule({ ruleId: local.rule }, context(museum))).rejects.toMatchObject(denied)
  await expect(changeRule({ ruleId: randomUUID(), expectedVersion: 1, enabled: false }, context(garden))).rejects.toMatchObject(denied)
  await expect(changeRule({ text: 'Новое правило', sectionId: null }, context(garden))).rejects.toMatchObject(denied)
  await expect(changeRule({ ruleId: local.rule, expectedVersion: 1, enabled: false }, context(main))).rejects.toMatchObject(denied)
  await expect(changeRule({ ruleId: foreign.rule }, context(main))).rejects.toMatchObject(denied)
  await expect(changeRule({ text: 'Пример чужого правила', sectionId: museum.sectionId }, context(main))).rejects.toMatchObject(denied)
  await expect(changeRule({ ruleId: shared.rule }, context(main))).resolves.toMatchObject({ refs: shared })
  await expect(changeRule({ ruleId: local.rule, expectedVersion: 1, enabled: false }, context(garden))).resolves.toMatchObject({ refs: local })
  await expect(changeRule({ ruleId: local.rule, expectedVersion: 2 }, context(garden))).resolves.toMatchObject({ refs: local })
})

it('сохраняет инструкции к новому разделу в одной группе на Главной и отменяет их через инструмент', async () => {
  const main = await newChat(null)
  const source = await message(main)
  const reply = await message(main, source)
  const sectionName = 'Мастерская бумажных моделей'
  const title = 'Оформление эскизов'
  const text = 'Указывать для каждого эскиза номер листа.'
  const plan = [
    { op: 'createSection', name: sectionName, ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Эскизы' },
    { op: 'rememberRule', sectionId: '$section', title, text, ref: 'first' },
    { op: 'rememberRule', sectionId: '$section', title: 'Проверка', text: 'Проверять лист без спешки.', ref: 'second' },
    { op: 'rememberRule', sectionId: '$section', title: 'Разметка', text: 'я'.repeat(500), ref: 'third' },
    { op: 'createSection', name: 'Кабинет образцов', ref: 'other' },
    { op: 'rememberRule', sectionId: '$other', title: 'Подпись', text: 'Подписывать образцы.' },
  ]
  const request = context(main, source)
  const saved = await applyPlan(plan, request)
  const section = saved.refs.section!
  expect(await applyPlan(plan, request)).toEqual(saved)
  expect(await db(pool).select({ id: changeGroups.id }).from(changeGroups).where(eq(changeGroups.messageId, source)))
    .toEqual([{ id: saved.groupId }])
  const entries = await db(pool).select().from(journal).where(eq(journal.groupId, saved.groupId)).orderBy(journal.position)
  expect(entries.filter(entry => entry.kind === 'rule' && entry.parentId === section)).toMatchObject([
    { before: null, after: { id: saved.refs.first, sectionId: section, title, text, createdBy: 'ai', enabled: true, version: 1 } },
    { before: null, after: { id: saved.refs.second, sectionId: section, createdBy: 'ai', enabled: true, version: 1 } },
    { before: null, after: { id: saved.refs.third, sectionId: section, createdBy: 'ai', enabled: true, version: 1 } },
  ])
  const sectionChat = await newChat(section)
  await expect(readNote({ pool, scope: sectionChat, id: saved.refs.first! })).resolves.toMatchObject({ text, enabled: true })
  await expect(undoMessage(source, context(sectionChat))).rejects.toMatchObject(denied)
  const history = () => messagePage(pool, { chatId: main.chatId }, 'Europe/Moscow')
  expect((await history()).items.find(item => item.id === reply)).toMatchObject({
    undo: 'available',
    outcome: { details: expect.arrayContaining([{
      label: expect.stringContaining(`«${title}» · ${sectionName}`), value: text,
    }]) },
  })

  const undo = { id: 'undo-setup', name: 'undo', arguments: JSON.stringify({ messageId: reply }) }
  const undoRequest = { ...context(main, await message(main)), scope: main, now: new Date() }
  const undone = await callTool(undo, undoRequest)
  expect(undone).toMatchObject({ changed: true, result: { groupId: expect.any(String) } })
  expect(await callTool(undo, undoRequest)).toEqual(undone)
  expect((await describeCatalog({ pool })).sections.map(item => item.id)).not.toContain(section)
  await expect(readNote({ pool, id: saved.refs.first! })).rejects.toMatchObject({ code: 'NOT_FOUND' })
  expect((await history()).items.find(item => item.id === reply)?.undo).toBe('undone')
})

it('не даёт использовать настройку для старого раздела, разовой записи или прямого сохранения заметки', async () => {
  const main = await newChat(null)
  const source = await message(main)
  const request = context(main, source)
  const { refs: old } = await applyPlan([{ op: 'createSection', name: 'Существующая мастерская', ref: 'old' }], context())
  const create = { op: 'createSection', name: 'Черновой проект', ref: 'section' }
  const rule = { op: 'rememberRule', sectionId: '$section', title: 'Порядок правок', text: 'Сначала согласовать название.' }
  for (const invalid of [{ ...rule, enabled: false }, { ...rule, createdBy: 'user' }, { ...rule, text: 'я'.repeat(501) }]) {
    await expect(applyPlan([create, invalid], context(main))).rejects.toMatchObject({ code: 'VALIDATION' })
  }
  await expect(applyPlan([create, ...Array.from({ length: 4 }, (_, i) => ({
    ...rule, title: 'Порядок ' + i, text: 'Текст ' + i,
  }))], context(main))).rejects.toMatchObject({ code: 'VALIDATION' })
  await expect(applyPlan([create, { ...rule, sectionId: old.old }], context(main))).rejects.toMatchObject(denied)
  await expect(applyPlan([create,
    { op: 'createCollection', sectionId: '$section', name: 'Формы', ref: 'forms' },
    { ...rule, sectionId: '$forms' },
  ], context(main))).rejects.toMatchObject(denied)
  await expect(applyPlan([create, rule,
    { op: 'createCollection', sectionId: '$section', name: 'Замеры', ref: 'table' },
    { op: 'addField', collectionId: '$table', name: 'Ширина', type: 'integer', ref: 'width' },
    { op: 'createRecord', collectionId: '$table', values: { $width: 4 } },
  ], context(main))).rejects.toMatchObject({ code: 'SECTION_REQUIRED' })
  expect((await describeCatalog({ pool })).sections.map(item => item.name)).not.toContain(create.name)
  expect(await listRules({ pool })).not.toContainEqual(expect.objectContaining({ title: rule.title }))

  const { refs } = await applyPlan([create, { ...rule, ref: 'rule' }], request)
  const ownNote = { sectionId: refs.section, title: 'Вторая заметка', text: 'Обновлять название.', enabled: false }
  await expect(callTool({ id: 'save', name: 'saveNote', arguments: JSON.stringify(ownNote) }, {
    ...context(main), scope: main, now: new Date(),
  })).rejects.toMatchObject(denied)
  await expect(changeRule({ sectionId: refs.section, title: ownNote.title, text: ownNote.text }, request)).rejects.toMatchObject(denied)
  await expect(applyPlan([{ ...rule, sectionId: refs.section }], context(main, source))).rejects.toMatchObject(denied)
  await expect(applyPlan([rule], context(main, source))).rejects.toMatchObject({ code: 'NOT_FOUND' })
  await expect(changeRule({ ruleId: refs.rule, expectedVersion: 1, enabled: false }, context(main))).rejects.toMatchObject(denied)
  await expect(changeRule({ ruleId: refs.rule, expectedVersion: 1 }, context(main))).rejects.toMatchObject(denied)
})

it('при более поздних заметках и записях отмена настройки сохраняет раздел и исходную историю', async () => {
  const main = await newChat(null)
  const source = await message(main)
  const reply = await message(main, source)
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Протоколы наблюдений', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Наблюдения', ref: 'table' },
    { op: 'addField', collectionId: '$table', name: 'Индекс', type: 'integer', ref: 'field' },
    { op: 'rememberRule', sectionId: '$section', title: 'Индексы', text: 'Использовать порядковый номер.', ref: 'rule' },
  ], context(main, source))
  const section = await newChat(refs.section!)
  const noteSource = await message(section)
  const newNote = await changeNote({ sectionId: refs.section, title: 'Проверка записи', text: 'Проверить нумерацию.', enabled: false },
    context(section, noteSource))
  await expect(undoMessage(reply, context(main))).rejects.toMatchObject({ code: 'CONFLICT' })
  await expect(readNote({ pool, id: refs.rule! })).resolves.toMatchObject({ version: 1 })
  await expect(readNote({ pool, id: newNote.id })).resolves.toMatchObject({ version: 1, enabled: false })
  await undoMessage(noteSource, context(section))
  await expect(readNote({ pool, id: newNote.id })).rejects.toMatchObject({ code: 'NOT_FOUND' })

  const recordSource = await message(section)
  await applyPlan([{ op: 'createRecord', collectionId: refs.table, values: { [refs.field!]: 1 } }], context(section, recordSource))
  await expect(undoMessage(reply, context(main))).rejects.toMatchObject({ code: 'DEPENDENCY' })
  await expect(readNote({ pool, id: refs.rule! })).resolves.toMatchObject({ version: 1 })
  expect((await runQuery({ collectionId: refs.table }, { pool })).rows).toHaveLength(1)
  await undoMessage(recordSource, context(section))
  await undoMessage(reply, context())
  await expect(readNote({ pool, id: refs.rule! })).rejects.toMatchObject({ code: 'NOT_FOUND' })
})

it('undoMessage ищет последнее изменение только в текущем чате и проверяет цепочку replyTo', async () => {
  const { ids, garden, museum } = await fixture('сообщения')
  const otherGarden = await newChat(garden.sectionId)
  const own = await message(garden)
  const sameSection = await message(otherGarden)
  const foreign = await message(museum)
  const ownReply = await message(garden, own)
  const wrongReply = await message(garden, sameSection)
  const create = (collectionId: string) => [{ op: 'createRecord', collectionId, values: {}, ref: 'r' }]
  const { refs: changed } = await applyPlan(create(ids.visits!), context(garden, own))
  const { refs: sibling } = await applyPlan(create(ids.visits!), context(otherGarden, sameSection))
  await applyPlan(create(ids.objects!), context(museum, foreign))
  for (const source of [sameSection, foreign, wrongReply]) {
    await expect(undoMessage(source, context(garden))).rejects.toMatchObject(denied)
  }
  const undo = context(garden)
  await expect(undoMessage(undefined, undo)).resolves.toMatchObject({ groupId: expect.any(String) })
  await expect(undoMessage(foreign, undo)).rejects.toMatchObject(denied)
  const { rows } = await runQuery({ collectionId: ids.visits }, { pool, scope: garden })
  expect(rows.map(({ id }) => id)).not.toContain(changed.r)
  expect(rows.map(({ id }) => id)).toContain(sibling.r)
  const next = await message(garden)
  const nextReply = await message(garden, next)
  await applyPlan(create(ids.visits!), context(garden, next))
  await expect(undoMessage(nextReply, context(garden))).resolves.toMatchObject({ groupId: expect.any(String) })
  await expect(undoMessage(ownReply, context(garden))).rejects.toMatchObject({ code: 'CONFLICT' })
})

it('undoGroup не раскрывает чужой источник и сохраняет отмену через сообщение и ручной API', async () => {
  const { ids, main, garden, museum } = await fixture('группы')
  const source = await message(garden)
  const foreignSource = await message(museum)
  const command = [{ op: 'createRecord', collectionId: ids.visits, values: {} }]
  const { groupId } = await applyPlan(command, context(garden, source))
  const { groupId: manual } = await applyPlan(command, context())
  for (const group of [groupId, manual, randomUUID()]) {
    await expect(undoGroup(group, context(museum))).rejects.toMatchObject(denied)
  }
  await expect(applyPlan(command, context(garden, foreignSource))).rejects.toMatchObject(denied)
  await expect(undoGroup(groupId, context(garden))).rejects.toMatchObject({ code: 'CONFLICT', details: { messageId: source } })
  await expect(undoGroup(manual, context())).resolves.toMatchObject({ groupId: expect.any(String) })
  const initialization = await message(main)
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Эскизы', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Альбом', ref: 'c' },
    { op: 'addField', collectionId: '$c', name: 'Формат', type: 'text' },
  ], context(main, initialization))
  await expect(undoMessage(initialization, context(main))).resolves.toMatchObject({ groupId: expect.any(String) })
  expect((await describeCatalog({ pool, scope: main })).sections.map(({ id }) => id)).not.toContain(refs.s)
})

// Проверяем также границу модели: обработчик инструмента должен передать область в движок,
// а инструменты без ссылок не должны принимать область из аргументов модели.
it('показывает техническую справку без доступа к объектам раздела', async () => {
  const { garden } = await fixture('техническая справка')
  await expect(callTool({ id: 'help', name: 'readRecipe', arguments: JSON.stringify({ mechanics: 'tracking' }) }, {
    ...context(garden, await message(garden)), scope: garden, now: new Date(),
  })).resolves.toMatchObject({ changed: false, result: { mechanics: 'tracking', guide: expect.any(String) } })
})

it.each(specs.map(tool => tool.name))('инструмент %s не принимает чужой ID', async (name) => {
  const { ids, garden, museum } = await fixture('инструмент ' + name)
  const foreign = await message(museum)
  const change = await changeRule({ text: 'Правило музея ' + name }, context(museum, foreign))
  const savedEntry = await changeEntries([{ op: 'create', title: 'Пробный набросок', ref: 'item' }], context(museum, foreign))
  const chart = { sectionId: ids.b, title: 'Выставка', type: 'table', query: { collectionId: ids.objects } }
  const saved = await saveChart(chart, context(museum))
  const args: Record<string, unknown> = {
    findEntries: { labelSectionId: ids.b },
    readEntry: { id: savedEntry.refs.item },
    changeEntries: { commands: [{ op: 'move', id: savedEntry.refs.item, parentId: null }] },
    readRecipe: { sectionId: ids.b, mechanics: 'tracking' },
    readHelp: { sectionId: ids.b, query: 'Как создать доску?' },
    applyPlan: { commands: [{ op: 'createRecord', collectionId: ids.objects, values: {} }] },
    runQuery: chart.query,
    upcoming: { sectionId: ids.b },
    periodSummary: { period: 'week', sectionId: ids.b },
    describeCatalog: { sectionId: ids.b },
    describeWidgets: { sectionId: ids.b },
    changeWidgets: { commands: [{ sectionId: ids.b, widgetId: saved.refs.chart, expectedVersion: 1, op: 'pin', pinned: true }] },
    saveChart: chart,
    removeChart: { chartId: saved.refs.chart },
    saveNote: { id: change.refs.rule, expectedVersion: 1, enabled: false },
    readNote: { id: change.refs.rule },
    searchNotes: { sectionId: ids.b, query: 'Правило музея' },
    suggestRule: { sectionId: ids.b, title: 'Другое правило', text: 'Хранить данные отдельно' },
    undo: { messageId: foreign },
    confirmProposal: { proposalId: foreign },
    listCharts: { sectionId: ids.b },
    calculate: { sectionId: ids.b, op: 'add', left: '1', right: '2' },
  }
  expect(args).toHaveProperty(name)
  const invalidInput = ['listCharts', 'calculate', 'readRecipe', 'readHelp'].includes(name)
  await expect(callTool({ id: name, name, arguments: JSON.stringify(args[name]) }, {
    ...context(garden, await message(garden)), scope: garden, now: new Date(),
  })).rejects.toMatchObject(invalidInput ? { code: 'VALIDATION' } : denied)
})
