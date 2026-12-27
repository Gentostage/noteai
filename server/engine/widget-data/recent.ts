import { querySchema, type Query } from '../../../shared/query'
import type { Tx } from '../../db'
import { getCollection } from '../catalog'
import { localDay } from '../entry-time'
import { registerClock, type QueryCalendar } from '../query/events'
import type { ChatAccess } from '../scope'

const defaultLimit = querySchema.shape.limit.parse(undefined)

function explicitlyFuture(query: Query, dateId: string, type: 'date' | 'datetime', calendar: QueryCalendar) {
  const bound = type === 'date' ? localDay(calendar.now, calendar.timeZone) : Date.parse(calendar.now)
  const compare = (value: string) => {
    if (typeof bound === 'number') return Date.parse(value) - bound
    return value.localeCompare(bound)
  }
  return query.filters.some((filter) => {
    if (filter.field.via || filter.field.fieldId !== dateId) return false
    if (filter.op === 'in') return filter.value.some(value => typeof value === 'string' && compare(value) > 0)
    if (filter.op !== 'eq' && filter.op !== 'gt' && filter.op !== 'gte') return false
    if (typeof filter.value !== 'string') return false
    const offset = compare(filter.value)
    return offset > 0 || (offset === 0 && filter.op === 'gt')
  })
}

export async function recentListQuery(
  tx: Tx, query: Query, calendar: QueryCalendar, access: ChatAccess, eventDates: Map<string, string | undefined>,
): Promise<Query> {
  if (query.groupBy.length || query.aggregates.length || query.ratios.length) return query
  if (query.timeline === 'all' || query.timeline === 'future') return query
  if (query.filters.some(filter => filter.op === 'inDateRange' && filter.value.kind === 'nextDays')) return query

  const sort = query.orderBy[0]
  const sortedFieldId = sort && query.select.find(({ key, field }) => key === sort.key && !field.via)?.field.fieldId
  // Под ограничением без сортировки движок уже понимает последние созданные строки.
  if (sort && (sort.direction !== 'desc' || (!sortedFieldId && sort.key !== 'createdAt'))) return query
  if (!sort && query.timeline !== 'current' && query.limit >= defaultLimit) return query

  const sortedField = sortedFieldId ? await access.field(sortedFieldId) : undefined
  const sortedDate = sortedField?.collectionId === query.collectionId && !sortedField.archived && !sortedField.computed
    && (sortedField.type === 'date' || sortedField.type === 'datetime') ? sortedField : undefined
  if (sortedFieldId && !sortedDate) return query

  const { collectionId } = query
  if (!eventDates.has(collectionId)) {
    await access.collection(collectionId)
    const collection = calendar.page?.tables.get(collectionId)?.meta ?? await getCollection(tx, collectionId)
    eventDates.set(collectionId, collection.event?.dateFieldId)
  }
  const actionDateId = eventDates.get(collectionId) ?? query.sinceLast?.dateFieldId
  for (const id of new Set([actionDateId, sortedFieldId])) {
    if (!id || !query.filters.some(({ field }) => !field.via && field.fieldId === id)) continue
    const field = await access.field(id)
    if ((field?.type === 'date' || field?.type === 'datetime') && explicitlyFuture(query, id, field.type, calendar)) return query
  }

  const recent = { ...query, excludeMarkers: true }
  if (actionDateId) return { ...recent, timeline: 'current' }
  if (!sortedDate) return recent

  // Ключ по столбцу позволяет обновлять разные списки одной таблицы независимо от часов действий.
  registerClock(calendar, collectionId, sortedDate.id, sortedDate.type, `${collectionId}/${sortedDate.id}`)
  const value = sortedDate.type === 'date' ? localDay(calendar.now, calendar.timeZone) : calendar.now
  return { ...recent, filters: [...query.filters, { field: { fieldId: sortedDate.id }, op: 'lte', value }] }
}
