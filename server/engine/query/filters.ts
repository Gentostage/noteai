import { sql, type SQL } from 'drizzle-orm'
import { moneySchema, type FieldType } from '../../../shared/fields'
import type { Query } from '../../../shared/query'
import { EngineError, parse } from '../errors'
import { fieldTypes } from '../field-types'
import type { SourceField } from './source'

type Filter = Query['filters'][number]
type DateRange = Extract<Filter, { op: 'inDateRange' }>['value']

const operators = {
  eq: sql`=`,
  ne: sql`<>`,
  lt: sql`<`,
  lte: sql`<=`,
  gt: sql`>`,
  gte: sql`>=`,
}

function isCalendarField(type: FieldType) {
  return type === 'date' || type === 'datetime'
}

function relativeRange(range: DateRange, now: string, timeZone: string) {
  const localNow = sql`${now}::timestamptz AT TIME ZONE ${timeZone}`
  const startOf = (unit: 'day' | 'week' | 'month' | 'year') => sql`date_trunc(${unit}::text, ${localNow})`
  switch (range.kind) {
    case 'today': {
      const start = startOf('day')
      return { start, end: sql`${start} + INTERVAL '1 day'` }
    }
    case 'thisWeek': {
      const start = startOf('week')
      return { start, end: sql`${start} + INTERVAL '1 week'` }
    }
    case 'lastWeek': {
      const end = startOf('week')
      return { start: sql`${end} - INTERVAL '1 week'`, end }
    }
    case 'thisMonth': {
      const start = startOf('month')
      return { start, end: sql`${start} + INTERVAL '1 month'` }
    }
    case 'lastMonth': {
      const end = startOf('month')
      return { start: sql`${end} - INTERVAL '1 month'`, end }
    }
    case 'thisYear': {
      const start = startOf('year')
      return { start, end: sql`${start} + INTERVAL '1 year'` }
    }
    case 'lastDays': {
      const today = startOf('day')
      return {
        start: sql`${today} - (${range.days}::integer - 1) * INTERVAL '1 day'`,
        end: sql`${today} + INTERVAL '1 day'`,
      }
    }
    case 'nextDays': {
      const start = startOf('day')
      return { start, end: sql`${start} + ${range.days}::integer * INTERVAL '1 day'` }
    }
  }
}

function comparisonOperand(type: FieldType, input: unknown, list = false) {
  const { schema, sqlType } = fieldTypes[type]
  return sql`${parse(schema, input, list ? 'filters[].value[]' : 'filters[].value')}::${sqlType}`
}

function moneyOperand(input: unknown, list = false) {
  const { amount, currency } = parse(moneySchema, input, list ? 'filters[].value[]' : 'filters[].value')
  return sql`(${amount}::numeric, ${currency}::text)`
}

const decimalZero = /^-?0+(?:\.0+)?$/

export function containsText(value: SQL, text: string) {
  const pattern = `%${text.replace(/[\\%_]/g, character => `\\${character}`)}%`
  return sql`${value} ILIKE ${pattern} ESCAPE ${'\\'}`
}

export function filtersBySign(field: SourceField, condition: Filter, eventValue?: string) {
  if ((field.metadata.type !== 'money' && field.metadata.id !== eventValue) || condition.field.via
    || (condition.op !== 'lt' && condition.op !== 'gt' && condition.op !== 'lte' && condition.op !== 'gte')) return false
  const value = typeof condition.value === 'object' ? condition.value.amount : condition.value
  return value === 0 || (typeof value === 'string' && decimalZero.test(value))
}

export function compileFilter(field: SourceField, filter: Filter, now: string, timeZone: string) {
  const { metadata: { id, type }, value, currency } = field
  switch (filter.op) {
    case 'isNull':
      return sql`${value} IS NULL`
    case 'isNotNull':
      return sql`${value} IS NOT NULL`
    case 'contains': {
      if (type !== 'text') {
        throw new EngineError('VALIDATION', 'Поиск подстроки доступен для текстового поля', { fieldId: id }, 'filters[].field, нужен текст')
      }
      return containsText(value, filter.value)
    }
    case 'in': {
      if (!filter.value.length) {
        return sql`FALSE`
      }
      if (type === 'money') {
        const operands = filter.value.map(operand => moneyOperand(operand, true))
        return sql`(${value}, ${currency}) IN (${sql.join(operands, sql`, `)})`
      }
      const operands = filter.value.map(operand => comparisonOperand(type, operand, true))
      return sql`${value} IN (${sql.join(operands, sql`, `)})`
    }
    case 'inDateRange': {
      if (!isCalendarField(type)) {
        throw new EngineError('VALIDATION', 'Период применим только к дате или времени', { fieldId: id }, 'filters[].field, нужна дата или время')
      }
      // «Всё время» сохраняет выбранную ось карточки, включая связь. Строки без даты входят в итог.
      const range = relativeRange(filter.value, now, timeZone)
      if (!range) return sql`TRUE`
      const { start, end } = range
      if (type === 'date') {
        return sql`${value} >= (${start})::date AND ${value} < (${end})::date`
      }
      // При переводе часов локальная полночь может соответствовать двум разным моментам.
      const localTime = sql`(${value} AT TIME ZONE ${timeZone})`
      return sql`${localTime} >= (${start}) AND ${localTime} < (${end})`
    }
    default: {
      const operator = operators[filter.op]
      const equality = filter.op === 'eq' || filter.op === 'ne'
      if (type === 'money') {
        // Ноль позволяет проверить знак суммы независимо от её валюты.
        if (typeof filter.value === 'string' && decimalZero.test(filter.value)) {
          return sql`${value} ${operator} 0::numeric`
        }
        if (equality) {
          return sql`(${value}, ${currency}) ${operator} ${moneyOperand(filter.value)}`
        }
        const operand = parse(moneySchema, filter.value, 'filters[].value')
        return sql`${currency} = ${operand.currency}::text AND ${value} ${operator} ${operand.amount}::numeric`
      }
      if (!equality && (type === 'boolean' || type === 'choice' || type === 'link')) {
        throw new EngineError('VALIDATION', 'Поле поддерживает только сравнение на равенство', { fieldId: id }, 'filters[].op, только сравнение на равенство')
      }
      return sql`${value} ${operator} ${comparisonOperand(type, filter.value)}`
    }
  }
}

export function groupField(
  field: SourceField,
  period: Query['groupBy'][number]['period'],
  timeZone: string,
): SourceField {
  if (!period) {
    return field
  }
  const { metadata: { id, type }, value } = field
  if (!isCalendarField(type)) {
    throw new EngineError('VALIDATION', 'Группировка по периоду применима только к дате или времени', { fieldId: id }, 'groupBy[].period, нужна дата или время')
  }
  const calendarTime = type === 'datetime' ? sql`${value} AT TIME ZONE ${timeZone}` : sql`${value}::timestamp`
  return {
    metadata: { ...field.metadata, type: 'date' as const },
    value: sql`date_trunc(${period}::text, ${calendarTime})::date`,
  }
}

export function queryCalendar(timeZone: string, now: Date) {
  try {
    if (/^[+-]/.test(timeZone)) {
      throw new RangeError()
    }
    const calendarZone = new Intl.DateTimeFormat('en-US', { timeZone }).resolvedOptions().timeZone
    return { timeZone: calendarZone, now: now.toISOString(), clocks: new Map<string, SQL>() }
  } catch {
    throw new EngineError('VALIDATION', 'Некорректный часовой пояс или момент времени запроса')
  }
}
