import { parseDate } from '@internationalized/date'
import type { Catalog, CellValue, FieldMeta, QueryResult } from '../../shared/model'
import type { Query, QueryField, TableCondition, TableFilter } from '../../shared/query'
import type { WidgetSource, WidgetView } from '../../shared/widgets'

type WidgetRow = QueryResult['rows'][number]
export type WidgetRows = WidgetSource & { tableFilter?: Pick<TableFilter, 'conditions' | 'metric'> }

function groupCondition({ field, period }: Query['groupBy'][number], value: CellValue, meta: FieldMeta): TableCondition | undefined {
  if (value === null) return { field, op: 'isNull' }
  if (typeof value === 'object') {
    if ('id' in value) return { field, op: 'in', values: [value.id] }
    if ('amount' in value) return { field, op: 'range', from: value.amount, to: value.amount, currency: value.currency }
    return
  }
  // Для ссылок без доступа к ID подпись не определяет группу однозначно.
  if (meta.type === 'choice' || meta.type === 'link') return
  if (period && typeof value === 'string') {
    const start = parseDate(value)
    const end = start.add({ [period + 's']: 1 }).subtract({ days: 1 })
    return { field, op: 'dates', from: value, to: end.toString() }
  }
  if (meta.type === 'date' && typeof value === 'string') return { field, op: 'dates', from: value, to: value }
  if (meta.type === 'integer' || meta.type === 'decimal') {
    return { field, op: 'range', from: String(value), to: String(value) }
  }
  return { field, op: 'eq', value }
}

function chip(filter: Query['filters'][number], meta?: FieldMeta): TableCondition | undefined {
  if (!meta || meta.computed) return
  const { field } = filter
  if (filter.op === 'inDateRange') return filter
  if (filter.op === 'isNull') return { field, op: 'isNull' }
  if (filter.op === 'contains' && filter.value && filter.value.trim() === filter.value) return filter
  if (filter.op === 'eq' && typeof filter.value === 'boolean') return { field, op: 'eq', value: filter.value }
  if (meta.type === 'link' || meta.type === 'choice') {
    const values = filter.op === 'in' ? filter.value : filter.op === 'eq' ? [filter.value] : []
    if (values.length && values.every(value => typeof value === 'string')) return { field, op: 'in', values }
  }
}

function sameColumn(a: QueryField, b: QueryField) {
  return a.fieldId === b.fieldId && a.via === b.via
}

// Ключи берём из исходной строки запроса, а границы времени и исключения —
// из фактического источника карточки. Подписи могут совпадать, суммы округляться.
export function widgetRows(widget: WidgetView, slot: string, catalog: Catalog, row: WidgetRow, measureKey?: string): WidgetRows | undefined {
  const binding = widget.bindings[slot]
  const source = widget.sources[slot]
  if (!source || binding?.kind !== 'query') return
  const { groupBy, aggregates, ratios } = binding.query
  const collection = catalog.collections.find(c => c.id === source.collectionId)
  if (!groupBy.length || !collection) return
  const metric = measureKey ? aggregates.find(a => a.key === measureKey)
    : aggregates.length === 1 && !ratios.length ? aggregates[0] : undefined
  if (!metric || metric.op === 'relatedCount') return
  const number = row[metric.key]
  if (number == null || (typeof number === 'object' && 'error' in number)) return
  const metadata = (field: QueryField) => catalog.fields.find(f => f.id === field.fieldId)
  // В своде с несколькими сериями граница отметки общая и зависит
  // от валюты первого денежного показателя. Не подменяем её валютой другого.
  if (source.sinceLast && aggregates.length > 1 && (source.timeline || collection.event)) {
    const currencyField = (item: Query['aggregates'][number]) =>
      item.op !== 'count' && 'field' in item && !item.field.via && metadata(item.field)?.type === 'money'
        ? item.field.fieldId : undefined
    const original = aggregates.map(currencyField).find(Boolean)
    const fallback = collection.event?.valueFieldId
    if ((original ?? fallback) !== (currencyField(metric) ?? fallback)) return
  }
  const conditions: TableCondition[] = []
  for (const group of groupBy) {
    const meta = metadata(group.field)
    const value = row[group.key]
    if (!meta || meta.computed || value === undefined || conditions.some(c => sameColumn(c.field, group.field))) return
    const condition = groupCondition(group, value, meta)
    if (!condition) return
    conditions.push(condition)
  }
  const filters = source.filters.filter((filter) => {
    if (filter.op === 'inDateRange' && filter.value.kind === 'all') return false
    const condition = chip(filter, metadata(filter.field))
    if (!condition || conditions.some(c => sameColumn(c.field, condition.field))) return true
    conditions.push(condition)
    return false
  })
  if (metric.op === 'count') {
    if (source.movements) return
    if ('field' in metric) filters.push({ field: metric.field, op: 'isNotNull' })
    return { ...source, filters, tableFilter: { conditions, metric: { op: 'count' } } }
  }
  const field = metadata(metric.field)
  if (!field || field.computed || !['decimal', 'integer', 'money'].includes(field.type)) return
  const currency = typeof number === 'object' && 'currency' in number ? number.currency : undefined
  return { ...source, filters, tableFilter: { conditions, metric: { op: metric.op, field: metric.field, currency } } }
}
