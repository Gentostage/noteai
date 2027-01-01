import { formatCell, formatDecimal } from '../../shared/format'
import type { Catalog, FieldMeta, TableFilterMeta } from '../../shared/model'
import type { QueryField, TableCondition } from '../../shared/query'

export const tableFilterPeriods = {
  today: 'Сегодня',
  thisWeek: 'Эта неделя',
  thisMonth: 'Этот месяц',
  lastMonth: 'Прошлый месяц',
  thisYear: 'Этот год',
} as const

export function filterFieldKey({ fieldId, via }: QueryField) {
  return via ? `${via}/${fieldId}` : fieldId
}

export function tableFilterField(field: FieldMeta) {
  return !field.archived && !field.computed
}

export function conditionField({ fieldId, via }: QueryField, collectionId: string, catalog: Pick<Catalog, 'fields' | 'collections'>) {
  const link = via ? catalog.fields.find(field => field.id === via && field.collectionId === collectionId
    && field.type === 'link' && tableFilterField(field)) : undefined
  const targetId = via ? link?.targetCollectionId : collectionId
  if (via && (!targetId || !catalog.collections.some(collection => collection.id === targetId && !collection.archived))) return
  const field = catalog.fields.find(field => field.id === fieldId && field.collectionId === targetId && tableFilterField(field))
  if (field) return { field, name: link ? `${link.name} → ${field.name}` : field.name }
}

export function visibleTableFilters(catalog: Catalog, collectionId: string) {
  return (catalog.tableFilters ?? []).filter(saved => saved.collectionId === collectionId && !saved.archived
    && (!saved.groupBy || conditionField({ fieldId: saved.groupBy }, collectionId, catalog))
    && saved.filter.every(condition => conditionField(condition.field, collectionId, catalog)))
    .toSorted((a, b) => a.position - b.position)
}

export function conditionValues(condition: TableCondition | undefined) {
  if (!condition) return []
  if (condition.op === 'in') return condition.empty ? [...condition.values, ''] : condition.values
  if (condition.op === 'isNull') return ['']
  return condition.op === 'eq' && typeof condition.value === 'string' ? [condition.value] : []
}

function conditionKey(condition: TableCondition, field?: FieldMeta): string {
  const { field: ref } = condition
  const key = filterFieldKey(ref)
  if (condition.op === 'isNull' || condition.op === 'in' || (condition.op === 'eq' && (field?.type === 'choice' || field?.type === 'link'))) {
    return JSON.stringify([key, 'in', [...new Set(conditionValues(condition))].sort()])
  }
  switch (condition.op) {
    case 'eq':
    case 'contains': return JSON.stringify([key, condition.op, condition.value])
    case 'range': return JSON.stringify([key, condition.op, condition.from && formatDecimal(condition.from), condition.to && formatDecimal(condition.to), condition.currency])
    case 'dates': return JSON.stringify([key, condition.op, condition.from, condition.to])
    case 'inDateRange': return JSON.stringify([key, condition.op, condition.value.kind, 'days' in condition.value ? condition.value.days : null])
  }
}

export function matchingTableFilter(
  saved: readonly TableFilterMeta[], conditions: readonly TableCondition[], groupBy: string | undefined,
  fields: readonly FieldMeta[], preferredId?: string,
) {
  const key = (condition: TableCondition) => conditionKey(condition, fields.find(field => field.id === condition.field.fieldId))
  const keys = new Set(conditions.map(key))
  const candidates = saved.filter(item => (item.groupBy ?? undefined) === groupBy
    && item.filter.length === conditions.length && item.filter.every(condition => keys.has(key(condition))))
  return candidates.find(item => item.id === preferredId) ?? candidates[0]
}

function periodLabel(value: Extract<TableCondition, { op: 'inDateRange' }>['value']) {
  switch (value.kind) {
    case 'all': return 'Всё время'
    case 'lastWeek': return 'Прошлая неделя'
    case 'lastDays': return `Дней до сегодня: ${value.days}`
    case 'nextDays': return `Дней после сегодня: ${value.days}`
    default: return tableFilterPeriods[value.kind]
  }
}

export function conditionLabel(
  condition: TableCondition, field: FieldMeta, catalog: Pick<Catalog, 'options'>, timeZone: string,
  linkLabel: (value: string) => string,
) {
  const format = (value: string | number | boolean) => formatCell(value, field, timeZone)
  const option = (id: string) => {
    if (!id) return 'Пусто'
    if (field.type === 'link') return linkLabel(id)
    return catalog.options.find(option => option.id === id && option.fieldId === field.id)?.name ?? 'Архивный вариант'
  }
  switch (condition.op) {
    case 'isNull': return 'Пусто'
    case 'contains': return `содержит «${condition.value}»`
    case 'eq': {
      if ((field.type === 'link' || field.type === 'choice') && typeof condition.value === 'string') return option(condition.value)
      if (field.type === 'text') return `«${condition.value}»`
      if (field.type === 'datetime' && typeof condition.value === 'string') {
        const stamp = new Intl.DateTimeFormat('ru-RU', { timeZone, dateStyle: 'medium', timeStyle: 'medium' })
        const date = new Date(condition.value)
        if (Number.isNaN(date.getTime())) return condition.value
        const fraction = /\.(\d+)(?:Z|[+-]\d{2}:\d{2})$/i.exec(condition.value)?.[1]?.replace(/0+$/, '')
        return stamp.formatToParts(date).map(part => part.type === 'second' && fraction ? `${part.value},${fraction}` : part.value).join('')
      }
      return format(condition.value)
    }
    case 'in': return conditionValues(condition).map(option).join(', ')
    case 'inDateRange': return periodLabel(condition.value)
    case 'dates': {
      const date = (value: string) => formatCell(value, { type: 'date' }, timeZone)
      return [condition.from && `с ${date(condition.from)}`, condition.to && `по ${date(condition.to)}`].filter(Boolean).join(' ')
    }
    case 'range': {
      const amount = (value: string) => condition.currency
        ? formatCell({ amount: value, currency: condition.currency }, field, timeZone)
        : format(value)
      return [condition.from && `от ${amount(condition.from)}`, condition.to && `до ${amount(condition.to)}`]
        .filter(Boolean).join(' ') || condition.currency || ''
    }
  }
}
