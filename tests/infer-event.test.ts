import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { db } from '../server/db'
import { chats } from '../server/db/schema'
import { applyPlan, describeCatalog, readHome, undoGroup, upcoming } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const now = new Date('2030-07-14T09:00:00Z')
const timeZone = 'UTC'
const reading = { pool, timeZone, now }
const context = () => ({ ...reading, clientId: randomUUID(), source: 'Тест выбора ролей события' })
const money = (amount: string) => ({ amount, currency: 'RUB' })

async function event(collectionId: string) {
  return (await describeCatalog({ pool })).collections.find(collection => collection.id === collectionId)?.event
}

it('добавляет единственные подпись и величину в готовый блок Главной, записывает результат для повтора и отмены', async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Занятия мастерской', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Заказы', ref: 'orders' },
    { op: 'addField', collectionId: '$orders', name: 'День', type: 'date', ref: 'date' },
    { op: 'addField', collectionId: '$orders', name: 'Сумма', type: 'money', ref: 'amount' },
    { op: 'addField', collectionId: '$orders', name: 'Описание', type: 'text', ref: 'description' },
    { op: 'createRecord', collectionId: '$orders', values: {
      $date: '2030-07-15', $amount: money('123.45'), $description: 'Реставрация рамы',
    }, ref: 'frame' },
    { op: 'createRecord', collectionId: '$orders', values: {
      $date: '2030-07-16', $amount: money('300.07'), $description: 'Обработка дерева',
    }, ref: 'wood' },
  ], context())
  const [chat] = await db(pool).insert(chats).values({ title: 'Главная' }).returning()
  const scope = { chatId: chat!.id, sectionId: null }
  const command = [{ op: 'setEvent', collectionId: refs.orders, event: { dateFieldId: refs.date } }]
  const request = { ...context(), scope }
  const saved = await applyPlan(command, request)
  const inferred = { valueFieldId: refs.amount, labelFieldId: refs.description }
  expect(saved.inferredRoles).toEqual([{ collectionId: refs.orders, ...inferred }])
  expect(await event(refs.orders!)).toEqual({ dateFieldId: refs.date, ...inferred })
  const home = await readHome({ ...reading, scope })
  expect(home.upcoming.filter(item => item.collectionId === refs.orders)).toMatchObject([
    { id: refs.frame, label: 'Реставрация рамы', value: money('123.45') },
    { id: refs.wood, label: 'Обработка дерева', value: money('300.07') },
  ])
  await expect(applyPlan(command, request)).resolves.toEqual(saved)
  const undo = await undoGroup(saved.groupId, context())
  expect(undo.inferredRoles).toBeUndefined()
  expect(await event(refs.orders!)).toBeNull()
  await expect(applyPlan(command, request)).resolves.toEqual(saved)
  expect((await readHome(reading)).upcoming.filter(item => item.collectionId === refs.orders)).toEqual([])
})

it('сохраняет явно указанную дату при неоднозначных ролях и настраивает событие с одной датой', async () => {
  const { refs, inferredRoles } = await applyPlan([
    { op: 'createSection', name: 'Регистрация образцов', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Приём', ref: 'multiple' },
    { op: 'addField', collectionId: '$multiple', name: 'Принят', type: 'date', ref: 'date' },
    { op: 'addField', collectionId: '$multiple', name: 'Проверен', type: 'datetime', ref: 'otherDate' },
    { op: 'addField', collectionId: '$multiple', name: 'Номер серии', type: 'integer', ref: 'series' },
    { op: 'addField', collectionId: '$multiple', name: 'Масса', type: 'decimal', ref: 'mass' },
    { op: 'addField', collectionId: '$multiple', name: 'Категория', type: 'choice', ref: 'kind' },
    { op: 'addField', collectionId: '$multiple', name: 'Автор', type: 'text', ref: 'author' },
    { op: 'setEvent', collectionId: '$multiple', event: { dateFieldId: '$date' } },
    { op: 'createCollection', sectionId: '$section', name: 'Сеансы', ref: 'single' },
    { op: 'addField', collectionId: '$single', name: 'Начало', type: 'datetime', ref: 'start' },
    { op: 'addField', collectionId: '$single', name: 'Старая дата', type: 'date', ref: 'obsolete' },
    { op: 'archiveField', fieldId: '$obsolete' },
    { op: 'setEvent', collectionId: '$single', event: {} },
    { op: 'createRecord', collectionId: '$single', values: { $start: '2030-07-15T20:00:00Z' }, ref: 'session' },
  ], context())
  expect(inferredRoles).toEqual([{ collectionId: refs.single, dateFieldId: refs.start }])
  expect(await event(refs.multiple!)).toEqual({ dateFieldId: refs.date })
  expect(await event(refs.single!)).toEqual({ dateFieldId: refs.start })
  expect((await readHome(reading)).upcoming.find(item => item.id === refs.session)).toMatchObject({ label: 'Сеансы', value: null })
  await expect(applyPlan([{ op: 'setEvent', collectionId: refs.multiple, event: { dateFieldId: refs.date, valueFieldId: refs.mass } }], context()))
    .resolves.not.toHaveProperty('inferredRoles')
  expect(await event(refs.multiple!)).toEqual({ dateFieldId: refs.date, valueFieldId: refs.mass })
})

it('исключает чужие ссылки и вычисляемые столбцы, проверяет границу чата раздела', async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Полевая лаборатория', ref: 'local' },
    { op: 'createSection', name: 'Архив отчётов', ref: 'foreign' },
    { op: 'createCollection', sectionId: '$local', name: 'Точки', ref: 'places' },
    { op: 'addField', collectionId: '$places', name: 'Название', type: 'text', ref: 'placeName' },
    { op: 'setTitleField', collectionId: '$places', fieldId: '$placeName' },
    { op: 'createRecord', collectionId: '$places', values: { $placeName: 'Южный склон' }, ref: 'place' },
    { op: 'createCollection', sectionId: '$local', name: 'Черновики', ref: 'drafts' },
    { op: 'createCollection', sectionId: '$foreign', name: 'Папки', ref: 'report' },
    { op: 'addField', collectionId: '$report', name: 'Подача', type: 'date', ref: 'foreignDate' },
    { op: 'addField', collectionId: '$report', name: 'Название', type: 'text', ref: 'foreignName' },
    { op: 'setTitleField', collectionId: '$report', fieldId: '$foreignName' },
    { op: 'createCollection', sectionId: '$local', name: 'Выезды', ref: 'visits' },
    { op: 'addField', collectionId: '$visits', name: 'День', type: 'date', ref: 'day' },
    { op: 'addField', collectionId: '$visits', name: 'Точка', type: 'link', targetCollectionId: '$places', ref: 'target' },
    { op: 'addField', collectionId: '$visits', name: 'Черновик', type: 'link', targetCollectionId: '$drafts' },
    { op: 'addField', collectionId: '$visits', name: 'Папка', type: 'link', targetCollectionId: '$report', ref: 'foreignLink' },
    { op: 'addField', collectionId: '$visits', name: 'Число проб', type: 'integer', ref: 'count' },
    { op: 'setFormula', collectionId: '$visits', name: 'Пары проб', formula: {
      op: 'multiply', left: { op: 'field', fieldId: '$count' }, right: { op: 'field', fieldId: '$count' },
    } },
    { op: 'createRecord', collectionId: '$visits', values: { $day: '2030-07-15', $target: '$place', $count: 4 }, ref: 'visit' },
  ], context())
  const [chat] = await db(pool).insert(chats).values({ sectionId: refs.local, title: 'Полевой чат' }).returning()
  const scope = { chatId: chat!.id, sectionId: refs.local! }
  await expect(applyPlan([{ op: 'setEvent', collectionId: refs.report, event: {} }], { ...context(), scope }))
    .rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  await expect(applyPlan([{ op: 'setEvent', collectionId: refs.visits, event: { labelFieldId: refs.foreignLink } }], { ...context(), scope }))
    .rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  const result = await applyPlan([{ op: 'setEvent', collectionId: refs.visits, event: {} }], { ...context(), scope })
  expect(result.inferredRoles).toEqual([{
    collectionId: refs.visits, dateFieldId: refs.day, valueFieldId: refs.count, labelFieldId: refs.target,
  }])
  expect((await upcoming({}, { ...reading, scope })).items).toMatchObject([
    { id: refs.visit, label: 'Южный склон', value: '4' },
  ])
  expect(await event(refs.report!)).toBeNull()
})

it('не использует служебные столбцы отметки и не меняет вложенную настройку trackValue', async () => {
  const { refs, inferredRoles } = await applyPlan([
    { op: 'createSection', name: 'Лабораторные работы', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Опыты', ref: 'cases' },
    { op: 'addField', collectionId: '$cases', name: 'Срок', type: 'date', ref: 'due' },
    { op: 'addField', collectionId: '$cases', name: 'Число серий', type: 'integer', ref: 'series' },
    { op: 'addField', collectionId: '$cases', name: 'Число повторов', type: 'integer', ref: 'tracked' },
    { op: 'createCollection', sectionId: '$section', name: 'Наблюдения', ref: 'observations' },
    { op: 'addField', collectionId: '$observations', name: 'Опыт', type: 'link', targetCollectionId: '$cases', ref: 'link' },
    { op: 'addField', collectionId: '$observations', name: 'Момент', type: 'datetime', ref: 'observedAt' },
    { op: 'addField', collectionId: '$observations', name: 'Изменение', type: 'integer', ref: 'delta' },
    { op: 'addField', collectionId: '$observations', name: 'Подпись', type: 'text' },
    { op: 'trackValue', fieldId: '$tracked', sourceCollectionId: '$observations', linkFieldId: '$link',
      dateFieldId: '$observedAt', valueFieldId: '$delta', operation: 'add' },
    { op: 'setEvent', collectionId: '$cases', event: {} },
  ], context())
  expect(inferredRoles).toEqual([{ collectionId: refs.cases, dateFieldId: refs.due, valueFieldId: refs.series }])
  expect(await event(refs.observations!)).toEqual({ dateFieldId: refs.observedAt, valueFieldId: refs.delta })
})

it('сохраняет параметры разбивки и позволяет снять или явно переназначить роли', async () => {
  const { refs, inferredRoles } = await applyPlan([
    { op: 'createSection', name: 'Склад материалов', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Сборки', ref: 'table' },
    { op: 'addField', collectionId: '$table', name: 'Срок', type: 'date', ref: 'date' },
    { op: 'addField', collectionId: '$table', name: 'Вид сборки', type: 'choice', ref: 'kind' },
    { op: 'addField', collectionId: '$table', name: 'Всего', type: 'decimal', ref: 'total' },
    { op: 'addField', collectionId: '$table', name: 'Первая часть', type: 'decimal', ref: 'first' },
    { op: 'addField', collectionId: '$table', name: 'Вторая часть', type: 'decimal', ref: 'second' },
    { op: 'setEvent', collectionId: '$table', event: { dateFieldId: '$date', valueFieldId: '$total', parts: { fieldIds: ['$first', '$second'] } } },
  ], context())
  expect(inferredRoles).toBeUndefined()
  expect(await event(refs.table!)).toEqual({ dateFieldId: refs.date, valueFieldId: refs.total, parts: { fieldIds: [refs.first, refs.second] } })
  const update = await applyPlan([{ op: 'setEvent', collectionId: refs.table, event: { dateFieldId: refs.date } }], context())
  expect(update.inferredRoles).toBeUndefined()
  expect(await event(refs.table!)).toEqual({ dateFieldId: refs.date })
  await applyPlan([{ op: 'setEvent', collectionId: refs.table, event: null }], context())
  expect(await event(refs.table!)).toBeNull()
  const again = await applyPlan([{ op: 'setEvent', collectionId: refs.table, event: {} }], context())
  expect(again.inferredRoles).toEqual([{ collectionId: refs.table, dateFieldId: refs.date, labelFieldId: refs.kind }])
})
