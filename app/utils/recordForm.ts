import { fromDate, parseDate, parseDateTime, toCalendarDate, toCalendarDateTime, toZoned, type DateValue } from '@internationalized/date'
import { z } from 'zod'
import { decimalSchema, moneySchema, type FieldValue } from '../../shared/fields'
import type { CellValue, FieldMeta, RecordRow } from '../../shared/model'

type FieldInput = { value: string, currency: string, label?: string }
type RecordDraft = Record<string, FieldInput>

export function temporalInputValue(value: string, withTime: boolean): DateValue | null {
  if (!value) return null
  // Поля часов показывают местное время записи независимо от часового пояса устройства.
  return withTime ? toZoned(parseDateTime(value), 'UTC') : parseDate(value)
}

export function temporalDraftValue(value: DateValue, withTime: boolean): string {
  return withTime ? toCalendarDateTime(value).toString().replace(/:00$/, '') : toCalendarDate(value).toString()
}

export function temporalCalendarValue(day: DateValue, current: string, withTime: boolean): DateValue {
  const date = toCalendarDate(day)
  if (!withTime) return date
  const { year, month, day: dayOfMonth } = date
  const value = current
    ? parseDateTime(current).set({ year, month, day: dayOfMonth })
    : toCalendarDateTime(date)
  return toZoned(value, 'UTC')
}

function displayValue(value: CellValue | undefined, field: FieldMeta, timeZone: string): string {
  if (value == null || Array.isArray(value)) return ''
  if (typeof value === 'object') return 'amount' in value ? value.amount : 'id' in value ? value.id : ''
  if (field.type === 'datetime' && typeof value === 'string') {
    return temporalDraftValue(fromDate(new Date(value), timeZone), true)
  }
  return String(value)
}

export function recordDraft(fields: FieldMeta[], row: RecordRow | undefined, timeZone: string, currency: string): RecordDraft {
  return Object.fromEntries(fields.map((field) => {
    const value = row?.[field.id]
    return [field.id, {
      value: displayValue(value, field, timeZone),
      currency: value && typeof value === 'object' && 'currency' in value ? value.currency : currency,
    }]
  }))
}

export function recordEdit(fields: FieldMeta[], row: RecordRow | undefined, timeZone: string, currency: string) {
  return {
    initial: recordDraft(fields, row, timeZone, currency),
    draft: recordDraft(fields, row, timeZone, currency),
    incompleteDates: new Set<string>(),
    copiedTimes: {} as Record<string, { input: string, value: string }>,
  }
}

export type RecordEdit = ReturnType<typeof recordEdit>

export function recordCopyEdit(fields: FieldMeta[], row: RecordRow, timeZone: string, currency: string, now: Date, eventDateId?: string) {
  const edit = recordEdit(fields, undefined, timeZone, currency)
  const eventDate = fields.find(field => field.id === eventDateId)
  const values = eventDate ? {
    ...row,
    [eventDate.id]: eventDate.type === 'datetime' ? now.toISOString() : toCalendarDate(fromDate(now, timeZone)).toString(),
  } : row
  edit.draft = recordDraft(fields, values, timeZone, currency)
  for (const field of fields) {
    const value = values[field.id]
    // У исходного момента могут быть доли секунды или неоднозначное местное время.
    if (field.type === 'datetime' && typeof value === 'string') {
      edit.copiedTimes[field.id] = { input: edit.draft[field.id]!.value, value }
    }
  }
  return edit
}

export function recordChanged(edit: RecordEdit) {
  return edit.incompleteDates.size > 0 || Object.entries(edit.draft).some(([id, input]) => {
    const initial = edit.initial[id]!
    return input.value !== initial.value || !!input.value && input.currency !== initial.currency
  })
}

export function recordChanges(fields: FieldMeta[], edit: RecordEdit, timeZone: string) {
  const result = parseRecordDraft(fields, edit.draft, edit.initial, timeZone, edit.copiedTimes)
  for (const name of edit.incompleteDates) {
    result.errors.push({ name, message: 'Заполните дату полностью или очистите её через календарь.' })
  }
  return result
}

const integer = z.string().regex(/^-?\d+$/).transform(Number).pipe(z.int32())
const date = z.iso.date()
const id = z.uuid()

export function parseValue(field: FieldMeta, input: FieldInput, timeZone: string): FieldValue {
  const value = field.type === 'text' ? input.value : input.value.trim()
  if (!value) return null
  switch (field.type) {
    case 'text': return value
    case 'integer': {
      const result = integer.safeParse(value)
      if (!result.success) throw new Error('Введите целое число от −2 147 483 648 до 2 147 483 647.')
      return result.data
    }
    case 'decimal': {
      const result = decimalSchema.safeParse(value.replace(',', '.'))
      if (!result.success) throw new Error('Введите десятичное число.')
      return result.data
    }
    case 'money': {
      const result = moneySchema.safeParse({ amount: value.replace(',', '.'), currency: input.currency })
      if (!result.success) throw new Error('Введите сумму и выберите валюту.')
      return result.data
    }
    case 'boolean': return value === 'true'
    case 'date': {
      const result = date.safeParse(value)
      if (!result.success) throw new Error('Введите корректную дату.')
      return result.data
    }
    case 'datetime': {
      try {
        return parseDateTime(value).toDate(timeZone, 'reject').toISOString()
      }
      catch {
        throw new Error('Укажите однозначное местное время для выбранного часового пояса.')
      }
    }
    case 'choice':
    case 'link': {
      const result = id.safeParse(value)
      if (!result.success) throw new Error('Выберите значение из списка.')
      return result.data
    }
  }
}

export function parseRecordDraft(
  fields: FieldMeta[], draft: RecordDraft, initial: RecordDraft, timeZone: string, copiedTimes?: RecordEdit['copiedTimes'],
) {
  const values: Record<string, FieldValue> = {}
  const errors: { name: string, message: string }[] = []
  for (const field of fields) {
    const current = draft[field.id]!
    const previous = initial[field.id]!
    if (field.required && !current.value.trim()) {
      errors.push({ name: field.id, message: `Заполните поле «${field.name}».` })
      continue
    }
    if (current.value === previous.value
      && (!current.value || field.type !== 'money' || current.currency === previous.currency)) continue

    try {
      const copied = copiedTimes?.[field.id]
      const value = copied && current.value === copied.input ? copied.value : parseValue(field, current, timeZone)
      if (value !== null || previous.value) values[field.id] = value
    }
    catch (error) {
      errors.push({ name: field.id, message: error instanceof Error ? error.message : 'Проверьте значение.' })
    }
  }
  return { values, errors }
}
