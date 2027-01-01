import { formatCell } from '../../shared/format'
import type { FieldMeta, QueryTotals } from '../../shared/model'
import type { TableFilter } from '../../shared/query'

const plurals = new Intl.PluralRules('ru-RU')
const operation = { min: 'Минимум', max: 'Максимум', avg: 'Среднее' }

export function recordCount(count: number) {
  const form = plurals.select(count)
  return `${formatCell(count, { type: 'integer' })} ${form === 'one' ? 'запись' : form === 'few' ? 'записи' : 'записей'}`
}

export function formattedTotals(fields: FieldMeta[], metric?: TableFilter['metric']) {
  const names = new Map(fields.map(field => [field.id, field.name]))
  const label = metric && metric.op !== 'count' && metric.op !== 'sum' ? operation[metric.op] : ''
  return (totals?: QueryTotals) => (totals?.sums ?? []).map(({ amount, fieldId, currency, unit }) => ({
    key: JSON.stringify([fieldId, currency, unit]),
    name: label || names.get(fieldId),
    value: currency ? formatCell({ amount, currency }, { type: 'money' }) : formatCell(amount, { type: 'decimal', unit }),
  }))
}
