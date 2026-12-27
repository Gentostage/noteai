import { expect, it } from 'vitest'
import type { RollupField } from '../shared/commands'
import { describeCalculation } from '../shared/formula-label'
import type { CollectionMeta, FieldMeta } from '../shared/model'
import { calculationFields, hiddenPreviewFields } from '../shared/record-labels'

const entity = { position: 0, version: 1, archived: false }
const collection = (id: string, name: string): CollectionMeta => ({ ...entity, id, name, sectionId: 'section', titleFieldId: null })
const field = (id: string, name: string, collectionId = 'orders'): FieldMeta => ({
  ...entity, id, name, collectionId, type: 'decimal', unit: null, targetCollectionId: null, aggregates: [],
})
const link = (id: string, name: string, collectionId: string, targetCollectionId: string): FieldMeta => ({
  ...field(id, name, collectionId), type: 'link', targetCollectionId,
})

const catalog = {
  collections: [collection('orders', 'Заказы'), collection('limits', 'Настройки'), collection('events', 'Выдачи')],
  fields: [field('allocated', 'Занято'), field('capacity', 'Лимит'), field('limit', 'Норма', 'limits'),
    field('amount', 'Объём', 'events'), link('profile', 'Профиль', 'orders', 'limits'), link('order', 'Заказ', 'events', 'orders')],
}

it('показывает порядок вложенных действий, округление и единицы констант', () => {
  expect(describeCalculation({
    op: 'round', scale: 2, value: {
      op: 'divide',
      left: { op: 'multiply', left: { op: 'value', value: '-1.250', unit: 'л' }, right: { op: 'value', value: 2 } },
      right: { op: 'subtract', left: { op: 'field', fieldId: 'capacity' }, right: { op: 'field', fieldId: 'allocated' } },
    },
  }, catalog)).toBe('Округлить (((−1,25\u00a0л) × 2) ÷ («Лимит» − «Занято»)) до 2 знаков после запятой')
  expect(describeCalculation({ op: 'value', value: { amount: '1000.20', currency: 'RUB' } }, catalog)).toBe('1\u00a0000,2\u00a0₽')
})

it('объясняет запасные значения по порядку и называет таблицы и связи в обе стороны', () => {
  expect(describeCalculation({ op: 'firstOf', items: [
    { op: 'field', fieldId: 'limit', via: 'profile' },
    { op: 'field', fieldId: 'amount', via: 'order' },
    { op: 'value', value: 0 },
  ] }, catalog)).toBe('«Норма» из таблицы «Настройки» по связи «Профиль», если пусто — «Объём» из таблицы «Выдачи» по связи «Заказ», если пусто — 0')
})

it('различает подсчёт записей и заполненных значений в своде', () => {
  const rollup: RollupField = { aggregate: 'count', sourceCollectionId: 'events', linkFieldId: 'order', filters: [] }
  expect(describeCalculation(rollup, catalog)).toBe('Количество записей из таблицы «Выдачи» по связи «Заказ»')
  expect(describeCalculation({ ...rollup, fieldId: 'amount' }, catalog)).toBe('Количество заполненных значений «Объём» из таблицы «Выдачи» по связи «Заказ»')
})

it('раскрывает прежний свод формулой от отметки и скрывает три служебных столбца', () => {
  const total = { ...field('total', 'Осталось'), computed: {
    op: 'add', left: { op: 'field', fieldId: 'previous' }, right: { op: 'value', value: 2 },
  } } satisfies FieldMeta
  const fullCatalog = { ...catalog, fields: [
    ...catalog.fields, field('recorded', 'Внутреннее значение'), field('recordedAt', 'Внутренний момент'),
    { ...field('previous', 'Внутренний свод'), computed: {
      aggregate: 'sum', technicalFor: 'total', sourceCollectionId: 'events', linkFieldId: 'order', fieldId: 'amount', filters: [],
      timeline: 'current', baseline: { valueFieldId: 'recorded', atFieldId: 'recordedAt', operation: 'subtract' },
    } } satisfies FieldMeta,
    total,
  ] }
  expect(describeCalculation(total.computed, fullCatalog))
    .toBe('(Значение отметки − Сумма значений «Объём» из таблицы «Выдачи» по связи «Заказ» (после отметки, по текущий момент)) + 2')
  expect(calculationFields(fullCatalog)).toEqual(new Set(['previous', 'recorded', 'recordedAt']))
  expect(hiddenPreviewFields(fullCatalog)).toEqual(new Set(['previous', 'recorded', 'recordedAt']))
})
