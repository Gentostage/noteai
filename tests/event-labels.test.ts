import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { eventRecordPreview, mobilePreviewFields, tablePreviewFields } from '../app/utils/recordPreview'
import { applyPlan, changeWidgets, readOverview } from '../server/engine'
import type { CollectionMeta, FieldMeta, RecordRow } from '../shared/model'
import { calculationFields, hiddenPreviewFields, selectRecordLabels, transferLabel } from '../shared/record-labels'
import { useTestDatabase } from './database'

const entity = { position: 0, version: 1, archived: false }
function field(id: string, type: FieldMeta['type']): FieldMeta {
  return { ...entity, id, type, name: id, collectionId: 'items', unit: null, targetCollectionId: null, aggregates: [] }
}

it('определяет служебные столбцы по назначению в каталоге', () => {
  const collection: CollectionMeta = {
    ...entity, id: 'items', name: 'Показы', sectionId: 'section', titleFieldId: 'title', excludeFromTotalsFieldId: 'exclude',
    event: { parts: { fieldIds: ['first', 'second'], estimate: {
      flagFieldId: 'estimate', linkFieldId: 'link', baseFieldId: 'base', rateFieldId: 'rate', divisor: '12', scale: 2,
    } } },
  }
  const fields: FieldMeta[] = [
    field('exclude', 'boolean'), field('estimate', 'boolean'), field('recordedAt', 'datetime'), field('recorded', 'decimal'),
    { ...field('custom', 'text'), name: 'Пользовательская отметка' },
    { ...field('current', 'decimal'), computed: {
      aggregate: 'sum', sourceCollectionId: 'events', linkFieldId: 'link', filters: [],
      baseline: { valueFieldId: 'recorded', atFieldId: 'recordedAt', operation: 'add' },
    } },
  ]
  const catalog = { collections: [collection], fields }
  expect([...calculationFields(catalog)].sort()).toEqual(['estimate', 'recorded', 'recordedAt'])
  expect([...hiddenPreviewFields(catalog)].sort()).toEqual(['estimate', 'exclude', 'recorded', 'recordedAt'])
})

it('после назначения ролей у строк с общей ссылкой остаются дата и две самостоятельные величины', () => {
  const date = field('date', 'date')
  const count = field('count', 'integer')
  const length = field('length', 'decimal')
  const owner = field('owner', 'link')
  const rows = ['2031-07-14', '2031-07-15'].map(day => ({
    id: day, version: 1, date: day, owner: { id: 'one', label: 'Дорожка' }, count: 8, length: '3.25',
  }))
  const fields = mobilePreviewFields([date, owner, length, count], rows)
  const event = { dateFieldId: date.id, valueFieldId: count.id, labelFieldId: owner.id }
  const labels = selectRecordLabels(rows, fields, null, event.labelFieldId)
  expect(labels.size).toBe(0)
  expect(eventRecordPreview(rows[0]!, fields, event, false)).toEqual({ title: date, facts: [count, length] })
})

it('использует различающую подпись и оставляет дату и общую величину в карточке события', () => {
  const [from, to, linked, note, date, total, part] = [
    field('from', 'link'), field('to', 'link'), field('linked', 'link'), field('note', 'text'),
    field('date', 'date'), field('total', 'money'), field('part', 'money'),
  ] as const
  const rows: RecordRow[] = [
    { id: 'a', version: 1, from: { id: 'a1', label: 'Общая площадка' }, linked: { id: 'b1', label: 'Сцена' },
      date: '2031-07-14', total: { amount: '9876543210.12', currency: 'RUB' }, part: { amount: '32.1', currency: 'RUB' } },
    { id: 'b', version: 1, from: { id: 'a1', label: 'Общая площадка' }, note: 'Просмотр записи',
      to: { id: 'a2', label: 'Читальный зал' } },
  ]
  const event = { dateFieldId: date.id, valueFieldId: total.id, parts: { fieldIds: [part.id] },
    transfer: { fromFieldId: from.id, toFieldId: to.id } }
  const fields = [from, to, linked, note, date, total, part]
  const labels = selectRecordLabels(rows, fields, null)
  expect(labels.get('a')).toEqual({ text: 'Сцена', fieldId: linked.id })
  expect(labels.get('b')).toEqual({ text: 'Просмотр записи', fieldId: note.id })
  expect(transferLabel(rows[0]!, event.transfer)).toBeUndefined()
  expect(transferLabel(rows[1]!, event.transfer)).toBe('Общая площадка → Читальный зал')
  expect(eventRecordPreview(rows[0]!, fields, event, true)).toEqual({ title: undefined, facts: [date, total] })
  expect(eventRecordPreview(rows[0]!, fields, event, false)).toEqual({ title: date, facts: [total] })
  expect(tablePreviewFields(fields, 3, event, true)).toEqual([from, date, total])
  const extra = field('anotherPart', 'money')
  expect(tablePreviewFields([date, total, from, part, extra, linked], 5, {
    ...event, labelFieldId: linked.id, parts: { fieldIds: [part.id, extra.id] },
  }, true)).toEqual([date, total, from, linked])
})

describe('направления в списках обзора', () => {
  const pool = useTestDatabase()
  const context = () => ({ pool, clientId: randomUUID(), source: 'Тест отображения направления' })

  it('передаёт направление отдельно от выбранных полей списка', async () => {
    const { refs } = await applyPlan([
      { op: 'createSection', name: 'Архив', ref: 'section' },
      { op: 'createCollection', sectionId: '$section', name: 'Площадки', ref: 'places' },
      { op: 'addField', collectionId: '$places', name: 'Площадка', type: 'text', ref: 'placeName' },
      { op: 'setTitleField', collectionId: '$places', fieldId: '$placeName' },
      { op: 'createRecord', collectionId: '$places', ref: 'library', values: { $placeName: 'Читальный зал' } },
      { op: 'createRecord', collectionId: '$places', ref: 'studio', values: { $placeName: 'Студия' } },
      { op: 'createCollection', sectionId: '$section', name: 'Партии', ref: 'entries' },
      { op: 'addField', collectionId: '$entries', name: 'Описание', type: 'text', ref: 'note' },
      { op: 'addField', collectionId: '$entries', name: 'Дата', type: 'date', ref: 'date' },
      { op: 'addField', collectionId: '$entries', name: 'Количество', type: 'integer', ref: 'count' },
      { op: 'addField', collectionId: '$entries', name: 'Источник', type: 'link', targetCollectionId: '$places', ref: 'from' },
      { op: 'addField', collectionId: '$entries', name: 'Назначение', type: 'link', targetCollectionId: '$places', ref: 'to' },
      { op: 'setEvent', collectionId: '$entries', event: { dateFieldId: '$date', valueFieldId: '$count',
        transfer: { fromFieldId: '$from', toFieldId: '$to' },
      } },
      { op: 'createRecord', collectionId: '$entries', ref: 'moved', values: {
        $note: 'Три коробки', $date: '2031-07-14', $count: -3, $from: '$library', $to: '$studio',
      } },
      { op: 'createRecord', collectionId: '$entries', ref: 'ordinary', values: {
        $note: 'Просмотр', $date: '2031-07-14', $count: -1, $from: '$library',
      } },
    ], context())
    await changeWidgets([{
      op: 'create', sectionId: refs.section, title: 'Партии', template: 'list', bindings: {
        data: { kind: 'query', query: { collectionId: refs.entries, select: [
          { key: 'name', field: { fieldId: refs.note } }, { key: 'from', field: { fieldId: refs.from } },
          { key: 'count', field: { fieldId: refs.count } },
        ] } },
      },
    }], context())

    const { items: [widget] } = await readOverview({ pool, sectionId: refs.section })
    expect(widget?.listDirections).toEqual({ [refs.moved!]: 'Читальный зал → Студия' })
    expect(widget?.listLabels).toBeUndefined()
    expect(widget?.data.data?.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: refs.moved, name: 'Три коробки', from: { id: refs.library, label: 'Читальный зал' }, count: -3 }),
      expect.objectContaining({ id: refs.ordinary, name: 'Просмотр' }),
    ]))
  })
})
