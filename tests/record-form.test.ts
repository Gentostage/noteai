import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { parseRecordDraft, recordDraft, temporalCalendarValue, temporalDraftValue, temporalInputValue } from '../app/utils/recordForm'
import { mobilePreviewFields, mobileRecordPreview, previewFields } from '../app/utils/recordPreview'
import type { FieldType } from '../shared/fields'
import type { FieldMeta, RecordRow } from '../shared/model'

const zone = 'Europe/Moscow'
const currency = 'RUB'
const collectionId = randomUUID()

function field(type: FieldType): FieldMeta {
  return {
    id: randomUUID(), collectionId, type, name: type, version: 1, position: 1,
    archived: false, unit: null, targetCollectionId: null, aggregates: [],
  }
}

it('передаёт значения всех типов и сохраняет точность десятичных чисел и валют', () => {
  const optionId = randomUUID()
  const referenceId = randomUUID()
  const cases: { type: FieldType, input: string, output: unknown }[] = [
    { type: 'text', input: '  строка  ', output: '  строка  ' },
    { type: 'integer', input: '-2147483648', output: -2147483648 },
    { type: 'decimal', input: '12345678901234567890,00000001', output: '12345678901234567890.00000001' },
    { type: 'money', input: '912345678901234567890,1234567', output: { amount: '912345678901234567890.1234567', currency: 'USD' } },
    { type: 'boolean', input: 'false', output: false },
    { type: 'date', input: '2026-03-08', output: '2026-03-08' },
    { type: 'datetime', input: '2026-03-08T01:15', output: '2026-03-07T22:15:00.000Z' },
    { type: 'choice', input: optionId, output: optionId },
    { type: 'link', input: referenceId, output: referenceId },
  ]
  const fields = cases.map(test => field(test.type))
  const initial = recordDraft(fields, undefined, zone, currency)
  const draft = recordDraft(fields, undefined, zone, currency)
  for (const [index, item] of cases.entries()) {
    draft[fields[index]!.id] = { value: item.input, currency: 'USD' }
  }
  const { values, errors } = parseRecordDraft(fields, draft, initial, zone)
  expect(errors).toEqual([])
  expect(Object.values(values)).toEqual(cases.map(item => item.output))
})

it('проверяет обязательные поля до сравнения с исходным черновиком, оставляет ноль и «нет»', () => {
  const [text, link, count, ready] = [field('text'), field('link'), field('integer'), field('boolean')] as const
  const fields = [text, link, count, ready].map(f => ({ ...f, required: true }))
  const initial = recordDraft(fields, undefined, zone, currency)
  const draft = recordDraft(fields, undefined, zone, currency)
  draft[text.id]!.value = ' \u00a0 '
  draft[count.id]!.value = '0'
  draft[ready.id]!.value = 'false'
  const parsed = parseRecordDraft(fields, draft, initial, zone)
  expect(parsed.errors.map(e => e.name)).toEqual([text.id, link.id])
  expect(parsed.values).toEqual({ [count.id]: 0, [ready.id]: false })
})

it('обнуляет изменённые пустые поля и пропускает неизменённые значения', () => {
  const [text, money, dateTime, link] = [field('text'), field('money'), field('datetime'), field('link')] as const
  const fields = [text, money, dateTime, link]
  const linkedId = randomUUID()
  const row: RecordRow = {
    id: randomUUID(), version: 3,
    [text.id]: 'старое значение',
    [money.id]: { amount: '99999999999999.12345', currency: 'USD' },
    [dateTime.id]: '2026-03-08T06:02:13.123456Z',
    [link.id]: { id: linkedId, label: 'Тренировка' },
  }
  const initial = recordDraft(fields, row, zone, currency)
  const draft = recordDraft(fields, row, zone, currency)
  expect(initial[dateTime.id]!.value).toBe('2026-03-08T09:02:13.123')
  expect(initial[link.id]!.value).toBe(linkedId)
  draft[text.id]!.value = ''
  draft[money.id]!.currency = 'EUR'
  expect(parseRecordDraft(fields, draft, initial, zone)).toEqual({
    values: { [text.id]: null, [money.id]: { amount: '99999999999999.12345', currency: 'EUR' } },
    errors: [],
  })
})

it('отклоняет слишком большое целое и неоднозначное местное время при переводе часов', () => {
  const zone = 'America/New_York'
  const [integer, missing, repeated] = [field('integer'), field('datetime'), field('datetime')] as const
  const fields = [integer, missing, repeated]
  const initial = recordDraft(fields, undefined, zone, currency)
  const draft = recordDraft(fields, undefined, zone, currency)
  draft[integer.id]!.value = '2147483648'
  draft[missing.id]!.value = '2026-03-08T02:30'
  draft[repeated.id]!.value = '2026-11-01T01:30'
  const { errors, values } = parseRecordDraft(fields, draft, initial, zone)
  expect(values).toEqual({})
  expect(errors.map(error => error.name)).toEqual(fields.map(item => item.id))
})

it('переоткрывает даты без изменений, сохраняет время при выборе дня и записывает null при очистке', () => {
  const [date, datetime] = [field('date'), field('datetime')] as const
  const fields = [date, datetime]
  const row: RecordRow = {
    id: randomUUID(), version: 1,
    [date.id]: '2026-03-02',
    [datetime.id]: '2026-03-02T23:15:07.123456Z',
  }
  const initial = recordDraft(fields, row, zone, currency)
  const draft = recordDraft(fields, row, zone, currency)
  const dateModel = temporalInputValue(draft[date.id]!.value, false)!
  const dateTimeModel = temporalInputValue(draft[datetime.id]!.value, true)!
  expect(temporalInputValue('', false)).toBeNull()
  expect(temporalInputValue('', true)).toBeNull()
  draft[date.id]!.value = temporalDraftValue(dateModel, false)
  draft[datetime.id]!.value = temporalDraftValue(dateTimeModel, true)
  expect(draft[datetime.id]!.value).toBe('2026-03-03T02:15:07.123')
  expect(parseRecordDraft(fields, draft, initial, zone)).toEqual({ values: {}, errors: [] })

  const newDay = temporalInputValue('2026-03-10', false)!
  draft[datetime.id]!.value = temporalDraftValue(temporalCalendarValue(newDay, draft[datetime.id]!.value, true), true)
  draft[date.id]!.value = ''
  expect(parseRecordDraft(fields, draft, initial, zone)).toEqual({
    values: { [date.id]: null, [datetime.id]: '2026-03-09T23:15:07.123Z' }, errors: [],
  })
})

it('выбирает для краткого вида заполненные поля и сохраняет приоритет названия и фактов', () => {
  const [title, date, amount, link, flag, empty] = [
    field('text'), field('date'), field('decimal'), field('link'), field('boolean'), field('text'),
  ] as const
  const rows: RecordRow[] = [
    { id: randomUUID(), version: 1, [title.id]: 'Поездка', [date.id]: '2026-03-02', [amount.id]: '0', [link.id]: { id: randomUUID(), label: 'Дом' }, [flag.id]: false },
    { id: randomUUID(), version: 1, [date.id]: '2026-03-03', [amount.id]: '15', [empty.id]: '  ' },
  ]
  expect(previewFields([empty, flag, amount, date, link, title], rows, title.id)).toEqual([title, date, amount, link, flag])
})

it('показывает дату и два измеримых значения на телефоне и убирает повторяющиеся ссылки', () => {
  const [date, text, count, weight, common, distinct] = [
    field('date'), field('text'), field('integer'), field('decimal'), field('link'), field('link'),
  ] as const
  const sharedTarget = { id: randomUUID(), label: 'Участники' }
  const first: RecordRow = {
    id: randomUUID(), version: 1, [date.id]: '2026-03-02', [text.id]: 'Заметка', [count.id]: 0, [weight.id]: '2.5',
    [common.id]: sharedTarget, [distinct.id]: { id: randomUUID(), label: 'Зал' },
  }
  const other: RecordRow = {
    id: randomUUID(), version: 1, [date.id]: '2026-03-03', [count.id]: 2,
    [common.id]: sharedTarget, [distinct.id]: { id: randomUUID(), label: 'Зал' },
  }
  const fields = [common, text, count, date, distinct, weight]
  const mobileFields = mobilePreviewFields(fields, [first, other])
  expect(mobileFields).toEqual([text, count, date, distinct, weight])
  expect(mobileRecordPreview(first, mobileFields, null)).toEqual({ title: date, facts: [count, weight] })
  expect(mobileRecordPreview(other, mobileFields, text.id)).toEqual({ title: date, facts: [count, distinct] })
})
