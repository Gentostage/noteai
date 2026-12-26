import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { applyPlan, describeCatalog, runQuery, undoGroup } from '../server/engine'
import type { Money } from '../shared/fields'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const context = () => ({ pool, clientId: randomUUID(), source: 'Тест вычисляемого остатка' })
const money = (amount: string, currency: string): Money => ({ amount, currency })

it('пересчитывает остатки после правок, отмены и новой отметки по одному счёту', async () => {
  const movement = (account: string, day: string, amount: Money, category = '$regular') => ({
    op: 'createRecord', collectionId: '$movements', values: { $account: account, $day: day, $amount: amount, $category: category },
  })
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Бюджет мастерской', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Счета', ref: 'accounts' },
    { op: 'createCollection', sectionId: '$section', name: 'Операции', ref: 'movements' },
    { op: 'createCollection', sectionId: '$section', name: 'Категории', ref: 'categories' },
    { op: 'addField', collectionId: '$accounts', name: 'Назначение', type: 'text', ref: 'name' },
    { op: 'addField', collectionId: '$movements', name: 'Сумма', type: 'money', ref: 'amount' },
    { op: 'addField', collectionId: '$movements', name: 'Дата операции', type: 'date', ref: 'day' },
    {
      op: 'addField', collectionId: '$movements', name: 'Счёт', type: 'link',
      targetCollectionId: '$accounts', ref: 'account',
    },
    {
      op: 'addField', collectionId: '$movements', name: 'Категория', type: 'link',
      targetCollectionId: '$categories', ref: 'category',
    },
    { op: 'createRecord', collectionId: '$accounts', values: { $name: 'Инструменты' }, ref: 'a' },
    { op: 'createRecord', collectionId: '$accounts', values: { $name: 'Материалы' }, ref: 'b' },
    { op: 'createRecord', collectionId: '$accounts', values: {}, ref: 'empty' },
    { op: 'createRecord', collectionId: '$categories', values: {}, ref: 'regular' },
    { op: 'createRecord', collectionId: '$categories', values: {}, ref: 'marker' },
    movement('$a', '2026-03-01', money('100', 'RUB')),
    movement('$a', '2026-03-05', money('40.10', 'RUB'), '$marker'),
    movement('$a', '2026-03-05', money('0.20', 'RUB')),
    movement('$b', '2026-03-01', money('7', 'EUR'), '$marker'),
    movement('$b', '2026-03-02', money('1', 'EUR')),
    {
      op: 'addComputedField', collectionId: '$accounts', name: 'Остаток', ref: 'balance',
      computed: {
        sourceCollectionId: '$movements', linkFieldId: '$account', aggregate: 'sum', fieldId: '$amount',
        sinceLast: { dateFieldId: '$day', partitionFieldId: '$account', markerFieldId: '$category', markerValue: '$marker' },
      },
    },
  ], context())

  const { fields } = await describeCatalog({ pool })
  expect(fields.find(field => field.id === refs.balance)).toMatchObject({
    type: 'money',
    computed: {
      sourceCollectionId: refs.movements, linkFieldId: refs.account, aggregate: 'sum', fieldId: refs.amount,
      sinceLast: {
        dateFieldId: refs.day, partitionFieldId: refs.account, markerFieldId: refs.category, markerValue: refs.marker,
      },
    },
  })

  const expectBalance = async (balance: Money | Money[]) => {
    const result = await runQuery({
      collectionId: refs.accounts, select: [{ key: 'balance', field: { fieldId: refs.balance } }],
    }, { pool })
    expect(result.columns).toMatchObject([{ key: 'balance', type: 'money' }])
    expect(result.rows).toHaveLength(3)
    expect(result.rows).toEqual(expect.arrayContaining([
      { id: refs.a, version: 1, balance },
      { id: refs.b, version: 1, balance: money('8', 'EUR') },
      { id: refs.empty, version: 1, balance: null },
    ]))
  }
  const addMovement = (day: string, amount: Money, category = refs.regular) => ({
    op: 'createRecord', collectionId: refs.movements,
    values: { [refs.account!]: refs.a, [refs.day!]: day, [refs.amount!]: amount, [refs.category!]: category },
  })

  await expectBalance(money('40.30', 'RUB'))
  const added = await applyPlan([
    addMovement('2026-03-07', money('10.05', 'RUB')),
    { ...addMovement('2026-03-10', money('3', 'EUR')), ref: 'euro' },
  ], context())
  const rubles = money('50.35', 'RUB')
  await expectBalance([money('3', 'EUR'), rubles])

  const euros = money('-2.50', 'EUR')
  await applyPlan([{
    op: 'updateRecord', collectionId: refs.movements, recordId: added.refs.euro,
    values: { [refs.amount!]: euros },
  }], context())
  await expectBalance([euros, rubles])

  const removed = await applyPlan([
    { op: 'deleteRecord', collectionId: refs.movements, recordId: added.refs.euro },
  ], context())
  await expectBalance(rubles)
  await undoGroup(removed.groupId, context())
  await expectBalance([euros, rubles])

  await applyPlan([addMovement('2026-03-04', money('1000.00', 'RUB'))], context())
  await expectBalance([euros, rubles])

  await applyPlan([addMovement('2026-03-08', money('21', 'RUB'), refs.marker)], context())
  await expectBalance([euros, money('21', 'RUB')])
})

it('защищает отметку без операций и заново проверяет её при восстановлении столбца', async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Поездки', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Машины', ref: 'cars' },
    { op: 'createCollection', sectionId: '$section', name: 'События', ref: 'events' },
    { op: 'createCollection', sectionId: '$section', name: 'Виды', ref: 'kinds' },
    { op: 'createRecord', collectionId: '$kinds', values: {}, ref: 'service' },
    { op: 'addField', collectionId: '$events', type: 'link', targetCollectionId: '$cars', name: 'Машина', ref: 'car' },
    { op: 'addField', collectionId: '$events', type: 'link', targetCollectionId: '$kinds', name: 'Вид', ref: 'kind' },
    { op: 'addField', collectionId: '$events', type: 'date', name: 'Дата', ref: 'date' },
    { op: 'addComputedField', collectionId: '$cars', name: 'Событий с обслуживания', ref: 'count',
      computed: {
        sourceCollectionId: '$events', linkFieldId: '$car', aggregate: 'count',
        sinceLast: { dateFieldId: '$date', partitionFieldId: '$car', markerFieldId: '$kind', markerValue: '$service' },
      },
    },
  ], context())
  const remove = { op: 'deleteRecord', collectionId: refs.kinds, recordId: refs.service }
  await expect(applyPlan([remove], context())).rejects.toMatchObject({ code: 'DEPENDENCY' })
  const archived = await applyPlan([{ op: 'archiveField', fieldId: refs.count }], context())
  const deleted = await applyPlan([remove], context())
  await expect(undoGroup(archived.groupId, context())).rejects.toMatchObject({ code: 'NOT_FOUND' })
  expect((await describeCatalog({ pool })).fields.some(field => field.id === refs.count)).toBe(false)
  await undoGroup(deleted.groupId, context())
  await undoGroup(archived.groupId, context())
  expect((await describeCatalog({ pool })).fields.find(field => field.id === refs.count))
    .toMatchObject({ computed: { sinceLast: { markerValue: refs.service } } })
})

it('защищает все зависимости активного вычисляемого поля даже в пустых коллекциях', async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Склад', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Позиции', ref: 'items' },
    { op: 'createCollection', sectionId: '$section', name: 'Движения', ref: 'events' },
    {
      op: 'addField', collectionId: '$events', name: 'Позиция', type: 'link',
      targetCollectionId: '$items', ref: 'item',
    },
    { op: 'addField', collectionId: '$events', name: 'Количество', type: 'integer', ref: 'quantity' },
    { op: 'addField', collectionId: '$events', name: 'Проведено', type: 'boolean', ref: 'posted' },
    { op: 'addField', collectionId: '$events', name: 'Инвентаризация', type: 'boolean', ref: 'marker' },
    { op: 'addField', collectionId: '$events', name: 'Склад', type: 'choice', ref: 'warehouse' },
    { op: 'addField', collectionId: '$events', name: 'Дата', type: 'date', ref: 'day' },
    {
      op: 'addComputedField', collectionId: '$items', name: 'Количество', ref: 'stock',
      computed: {
        sourceCollectionId: '$events', linkFieldId: '$item', aggregate: 'sum', fieldId: '$quantity',
        filters: [{ field: { fieldId: '$posted' }, op: 'eq', value: true }],
        sinceLast: { dateFieldId: '$day', partitionFieldId: '$warehouse', markerFieldId: '$marker', markerValue: true },
      },
    },
  ], context())
  const dependencies = [
    ...[refs.item, refs.quantity, refs.posted, refs.marker, refs.warehouse, refs.day]
      .map(fieldId => ({ op: 'archiveField', fieldId })),
    { op: 'archiveCollection', collectionId: refs.events },
  ]
  for (const command of dependencies) {
    await expect(applyPlan([command], context())).rejects.toMatchObject({ code: 'DEPENDENCY' })
  }

  await applyPlan([{ op: 'archiveField', fieldId: refs.stock }, ...dependencies], context())
  const { fields, collections } = await describeCatalog({ pool })
  expect(fields.find(field => field.id === refs.stock)).toBeUndefined()
  expect(collections.find(collection => collection.id === refs.events)).toBeUndefined()
})
