import { fromDate, toCalendarDateTime } from '@internationalized/date'
import { formatCell } from '../../shared/format'
import type { CellValue } from '../../shared/model'
import type { Field } from '../db/schema'

function text(value: string) {
  return /^[\s\p{Cc}\p{Cf}]*[=+@＝＋－＠-]/u.test(value) ? "'" + value : value
}

function decimal(value: string) {
  return /^-?\d+(?:\.\d+)?$/.test(value) ? value.replace('.', ',') : text(value)
}

function line(values: string[]) {
  return values.map(value => /[;"\r\n]/.test(value) ? '"' + value.replaceAll('"', '""') + '"' : value).join(';') + '\r\n'
}

function extraColumn(field: Field) {
  if (field.type === 'money') return `${field.name} (валюта)`
  if (field.type === 'link' || field.type === 'choice') return `${field.name} (ID)`
}

function fieldValues(value: CellValue | undefined, field: Field, timeZone: string): string[] {
  if (value == null || (typeof value === 'object' && 'error' in value)) {
    const label = value == null ? '' : formatCell(value, field)
    return extraColumn(field) ? [label, ''] : [label]
  }
  if (Array.isArray(value)) {
    if (value.length < 2) return fieldValues(value[0], field, timeZone)
    return [text(value.map(money => decimal(money.amount)).join(' | ')), text(value.map(money => money.currency).join(' | '))]
  }
  if (typeof value === 'object') {
    if ('id' in value) return [text(value.label ?? ''), text(value.id)]
    return [decimal(value.amount), text(value.currency)]
  }
  if (typeof value === 'boolean') return [formatCell(value, field)]
  if (field.type === 'integer' || field.type === 'decimal') return [decimal(String(value))]
  if (field.type === 'datetime' && value !== '') {
    const local = toCalendarDateTime(fromDate(new Date(value), timeZone)).set({ millisecond: 0 })
    return [local.toString().replace('T', ' ')]
  }
  if (field.type === 'link' || field.type === 'choice') return ['', text(String(value))]
  return [text(String(value))]
}

export function csvTable(fields: Field[], timeZone: string) {
  const headings = fields.flatMap((field) => {
    const name = field.unit ? `${field.name} (${field.unit})` : field.name
    const extra = extraColumn(field)
    return extra ? [name, extra] : [name]
  })
  return {
    header: '\uFEFF' + line(['ID', ...headings.map(text)]),
    row: (values: Record<string, CellValue>) => line([
      text(String(values.id ?? '')),
      ...fields.flatMap(field => fieldValues(values[field.id], field, timeZone)),
    ]),
  }
}
