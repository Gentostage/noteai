import type { CollectionMeta, FieldMeta } from '../model'
import type { Query, QueryField } from '../query'
import type { WidgetInput } from '../widgets'
import type { AvailableNames } from './names'
import type { FormulaRecord } from './types'

type Metric = Exclude<Query['aggregates'][number], { op: 'relatedCount' }>
type Filter = Query['filters'][number]
type Option = ReturnType<AvailableNames['options']>[number]
export type VisibleFilter = { filter: Filter, field: FieldMeta, record?: FormulaRecord, option?: Option }
type SourceDisplay = { collection: CollectionMeta } & (
  | { kind: 'record', field: FieldMeta, record: FormulaRecord }
  | { kind: 'query', field?: FieldMeta, metric: Metric, filters: VisibleFilter[] }
)

export function sourceCollection(input: WidgetInput, names: AvailableNames) {
  const id = input.kind === 'record' ? input.collectionId : input.query.collectionId
  return names.collections.find(item => item.id === id)
}

export function sourceMetric(input: Extract<WidgetInput, { kind: 'query' }>) {
  return input.key ? input.query.aggregates.find(item => item.key === input.key) : input.query.aggregates[0]
}

function visibleFilter(filter: Filter, collection: CollectionMeta, names: AvailableNames): VisibleFilter | undefined {
  if (filter.field.via) return
  const field = names.fields(collection).find(item => item.id === filter.field.fieldId)
  if (!field) return
  if (filter.op === 'inDateRange') return names.date(collection)?.id === field.id ? { filter, field } : undefined
  if (!['eq', 'ne', 'lt', 'lte', 'gt', 'gte'].includes(filter.op) || !('value' in filter)) return
  const { value } = filter
  if (typeof value === 'string') {
    if (field.type === 'choice') {
      const option = names.options(field).find(item => item.id === value)
      return option ? { filter, field, option } : undefined
    }
    if (field.type === 'link') {
      const target = names.collections.find(item => item.id === field.targetCollectionId)
      const record = target && names.records(target).find(item => item.id === value)
      return record ? { filter, field, record } : undefined
    }
  }
  return { filter, field }
}

export function visibleFilters(filters: Filter[], collection: CollectionMeta, names: AvailableNames) {
  if (filters.filter(item => item.op === 'inDateRange').length > 1) return
  const visible = filters.map(filter => visibleFilter(filter, collection, names))
  if (visible.every(filter => filter !== undefined)) return visible
}

export function sourceDisplay(input: WidgetInput, names: AvailableNames): SourceDisplay | undefined {
  const collection = sourceCollection(input, names)
  if (!collection) return
  if (input.kind === 'record') {
    const field = names.fields(collection).find(item => item.id === input.fieldId)
    const record = names.records(collection).find(item => item.id === input.recordId)
    if (field && record) return { kind: 'record', collection, field, record }
    return
  }

  const { query } = input
  const metric = sourceMetric(input)
  if (!metric || metric.op === 'relatedCount' || query.aggregates.length !== 1 || query.ratios.length
    || query.groupBy.length || query.select.length || query.orderBy.length || query.offset || query.sinceLast || query.recordIds
    || query.movements || query.timeline === 'future') return
  const reference = 'field' in metric ? metric.field : undefined
  const field = reference && names.fields(collection).find(item => item.id === reference.fieldId)
  if (reference && (reference.via || !field)) return
  const filters = visibleFilters(query.filters, collection, names)
  if (filters) return { kind: 'query', collection, field, metric, filters }
}

export function filterSignature(filters: Filter[]) {
  return filters.map((filter) => {
    if (filter.op === 'inDateRange') {
      return [filter.field.fieldId, filter.op, filter.value.kind, 'days' in filter.value ? filter.value.days : null]
    }
    const value = 'value' in filter ? filter.value : null
    return [filter.field.fieldId, filter.op, value && typeof value === 'object' && 'amount' in value
      ? [value.amount, value.currency] : value]
  })
}

export function sourceSignature(input: WidgetInput, names: AvailableNames) {
  const source = sourceDisplay(input, names)
  if (!source) return
  const { collection, field } = source
  if (source.kind === 'record') return JSON.stringify([collection.id, source.record.id, field!.id])
  return JSON.stringify([collection.id, source.metric.op, field?.id, filterSignature(source.filters.map(item => item.filter))])
}

export function sourceSettings(input: Extract<WidgetInput, { kind: 'query' }>) {
  const { collectionId, timeline, excludeMarked, excludeMarkers, limit, offset } = input.query
  const metric = sourceMetric(input)
  return JSON.stringify([collectionId, metric?.op, metric?.key, input.key, timeline, excludeMarked, excludeMarkers, limit, offset])
}

export function requiresSourceRef(input: Extract<WidgetInput, { kind: 'query' }>) {
  return input.query.timeline === 'current' || input.query.excludeMarked || input.query.excludeMarkers
}

export function allowedSource(input: WidgetInput, names: AvailableNames) {
  const collection = sourceCollection(input, names)
  if (!collection) return false
  const ownFields = names.fields(collection, true)
  if (input.kind === 'record') return ownFields.some(field => field.id === input.fieldId)
  const { query } = input
  const references = [...query.select, ...query.filters, ...query.groupBy, ...query.aggregates].flatMap(item =>
    'field' in item ? [item.field] : 'linkFieldId' in item ? [{ fieldId: item.linkFieldId }] : [],
  ) as QueryField[]
  if (query.sinceLast) {
    references.push(...[query.sinceLast.dateFieldId, query.sinceLast.partitionFieldId, query.sinceLast.markerFieldId]
      .map(fieldId => ({ fieldId })))
  }
  return allowedReferences(collection, ownFields, references, names)
}

export function allowedReferences(collection: CollectionMeta, ownFields: FieldMeta[], references: QueryField[], names: AvailableNames) {
  return references.every(ref => {
    const target = ref.via
      ? names.collections.find(item => item.id === ownFields.find(field => field.id === ref.via)?.targetCollectionId)
      : collection
    const field = target && names.fields(target, true).find(item => item.id === ref.fieldId)
    return field && (field.type !== 'link' || names.collections.some(item => item.id === field.targetCollectionId))
  })
}
