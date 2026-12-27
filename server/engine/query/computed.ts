import type { RollupField } from '../../../shared/commands'
import type { GoalQuery } from '../../../shared/goals'
import type { Query } from '../../../shared/query'
import { EngineError } from '../errors'

export type RowQuery = Pick<Query, 'collectionId' | 'recordIds' | 'sinceLast' | 'excludeMarked' | 'filters' | 'select'
  | 'groupBy' | 'aggregates' | 'ratios' | 'timeline' | 'movements' | 'excludeMarkers'> & {
  magnitude?: boolean
  baseline?: RollupField['baseline']
}

export function queryFieldIds(query: RowQuery) {
  const ids = new Set<string>()
  if (query.sinceLast) {
    const { dateFieldId, partitionFieldId, markerFieldId } = query.sinceLast
    ids.add(dateFieldId).add(partitionFieldId).add(markerFieldId)
  }
  if (query.baseline) ids.add(query.baseline.valueFieldId).add(query.baseline.atFieldId)
  for (const item of [...query.select, ...query.filters, ...query.groupBy, ...query.aggregates]) {
    if ('field' in item) {
      ids.add(item.field.fieldId)
      if (item.field.via) ids.add(item.field.via)
    }
    if ('linkFieldId' in item) ids.add(item.linkFieldId)
  }
  return ids
}

export function goalRows({ collectionId, fieldId, filters, magnitude }: GoalQuery): RowQuery {
  return {
    collectionId, filters, magnitude, select: [], ratios: [], groupBy: [],
    aggregates: [fieldId ? { key: 'total', op: 'sum', field: { fieldId } } : { key: 'total', op: 'count' }],
    timeline: 'current', excludeMarked: true, excludeMarkers: true,
  }
}

export function computedQuery(field: RollupField, owners?: string[]): RowQuery {
  const { sourceCollectionId, linkFieldId, aggregate, fieldId, sinceLast, magnitude, zeroFieldId, movements, baseline } = field
  if (baseline && (aggregate !== 'sum' || zeroFieldId !== baseline.valueFieldId || field.timeline !== 'current' || movements || sinceLast)) {
    throw new EngineError('INVALID_AGGREGATE', 'Свод от отметки требует sum по текущий момент без двух направлений и sinceLast.')
  }
  if (magnitude && (aggregate !== 'sum' || movements)) {
    throw new EngineError('INVALID_AGGREGATE', 'Сумма модулей доступна для sum без разворота направлений.')
  }
  if (zeroFieldId && aggregate !== 'sum') {
    throw new EngineError('INVALID_AGGREGATE', 'Поле для нулевого результата доступно только для sum.')
  }
  if (aggregate !== 'count' && !fieldId) {
    throw new EngineError('INVALID_AGGREGATE', 'Для этого расчёта укажите исходный столбец в fieldId.')
  }
  const link = { fieldId: linkFieldId }
  const filters = [...field.filters]
  if (owners) filters.push({ field: link, op: 'in', value: owners })
  return {
    collectionId: sourceCollectionId, filters, sinceLast, excludeMarked: field.excludeMarked, select: [], ratios: [],
    timeline: field.timeline, movements, magnitude, baseline,
    groupBy: [{ key: 'owner', field: link }],
    aggregates: [fieldId ? { key: 'value', op: aggregate, field: { fieldId } } : { key: 'value', op: 'count' }],
  }
}
