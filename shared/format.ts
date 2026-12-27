import { fromDate, parseDate, toCalendarDate, today } from '@internationalized/date'
import type { Money } from './fields'
import type { CellValue, QueryColumn } from './model'

const space = '\u00a0'
const symbols = new Map<string, string>()
const dayAndMonth = new Intl.DateTimeFormat('ru-RU', { timeZone: 'UTC', day: 'numeric', month: 'long' })

function formatDate(value: string | number, dateOnly: boolean, timeZone: string) {
  const date = dateOnly ? parseDate(String(value)) : toCalendarDate(fromDate(new Date(value), timeZone))
  const current = today(timeZone)
  let label: string
  if (date.compare(current) === 0) label = 'Сегодня'
  else if (date.compare(current.subtract({ days: 1 })) === 0) label = 'Вчера'
  else {
    label = dayAndMonth.format(date.toDate('UTC'))
    if (date.year !== current.year) label += ' ' + date.year
  }
  if (dateOnly) return label
  const time = new Date(value).toLocaleTimeString('ru-RU', { timeZone, hour: '2-digit', minute: '2-digit' })
  return label + ', ' + time
}

export function formatDecimal(raw: string | number) {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(String(raw))
  if (!match) return String(raw)
  const whole = match[2]!.replace(/^0+(?=\d)/, '').replace(/\B(?=(\d{3})+(?!\d))/g, space)
  const fraction = match[3]?.replace(/0+$/, '')
  return (match[1] && (whole !== '0' || fraction) ? '−' : '') + whole + (fraction ? ',' + fraction : '')
}

export function currencySymbol(code: string) {
  let symbol = symbols.get(code)
  if (!symbol) {
    symbol = new Intl.NumberFormat('ru-RU', { style: 'currency', currency: code })
      .formatToParts(0).find(item => item.type === 'currency')?.value ?? code
    symbols.set(code, symbol)
  }
  return symbol
}

function formatMoney(value: Money) {
  return formatDecimal(value.amount) + space + currencySymbol(value.currency)
}

export function formatCell(value: CellValue | undefined, meta: Pick<QueryColumn, 'type' | 'unit'>, timeZone = 'Europe/Moscow'): string {
  if (value === undefined || value === null || value === '') return '—'
  if (Array.isArray(value)) return value.map(formatMoney).join(' · ') || '—'
  if (typeof value === 'object') {
    if ('error' in value) {
      if (value.error === 'MULTIPLE_RECORDS') return 'Несколько связанных записей'
      if (value.error === 'INVALID_INTEGER') return 'Требуется целое число в допустимом диапазоне'
      return value.error === 'DIVISION_BY_ZERO' ? 'Деление на ноль' : 'Разные валюты'
    }
    if ('label' in value) return value.label
    return formatMoney(value)
  }
  if (typeof value === 'boolean') return value ? 'Да' : 'Нет'
  if (meta.type === 'decimal' || meta.type === 'integer') {
    return formatDecimal(value) + (meta.unit ? space + meta.unit : '')
  }
  if (meta.type === 'date' || meta.type === 'datetime') {
    return formatDate(value, meta.type === 'date', timeZone)
  }
  return String(value)
}
