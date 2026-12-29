import { sql, type SQL } from 'drizzle-orm'
import type { ComputedField } from '../../../shared/commands'
import type { QueryColumn } from '../../../shared/model'
import { formatDate } from './labels'
import type { SourceField } from './source'

export type Projection = {
  column: QueryColumn
  index: number
  value?: SQL
  currency?: SQL
  ambiguous?: SQL
  currencyAmounts?: boolean
  targetCollectionId?: string
  labelOnly?: boolean
  computed?: { id: string, definition: ComputedField }
}

export function valueName(index: number) {
  return `value_${index}`
}

export function currencyName(index: number) {
  return `currency_${index}`
}

export function knownFromName(index: number) {
  return `known_from_${index}`
}

export function labelName(index: number) {
  return `label_${index}`
}

export function isReference(projection: Projection) {
  return projection.column.type === 'link' || projection.column.type === 'choice'
}

export function fieldProjection(key: string, field: SourceField, index: number): Projection {
  const { type, unit } = field.metadata
  return {
    column: { key, type, ...(unit === null ? {} : { unit }) },
    index,
    value: field.value,
    currency: field.currency,
    ambiguous: field.ambiguous,
    targetCollectionId: field.metadata.targetCollectionId ?? undefined,
    computed: field.metadata.computed ? { id: field.metadata.id, definition: field.metadata.computed } : undefined,
  }
}

export function project(projection: Projection) {
  const { index, value, currency, ambiguous } = projection
  return [
    ...(value ? [sql`${value} AS ${sql.identifier(valueName(index))}`] : []),
    ...(currency ? [sql`${currency} AS ${sql.identifier(currencyName(index))}`] : []),
    ...(ambiguous ? [sql`${ambiguous} AS ${sql.identifier('multiple_' + index)}`] : []),
  ]
}

export function projectionNames(projection: Projection) {
  return [
    sql.identifier(valueName(projection.index)),
    ...(projection.currency ? [sql.identifier(currencyName(projection.index))] : []),
  ]
}

export function formatValue(item: Projection) {
  const name = sql.identifier(valueName(item.index))
  const value = sql`result.${name}`
  if (item.computed) return sql`${value} AS ${name}`
  if (item.currencyAmounts) {
    return sql`CASE WHEN jsonb_array_length(${value}) = 1 THEN ${value} -> 0 ELSE ${value} END AS ${name}`
  }
  const currency = sql`result.${sql.identifier(currencyName(item.index))}`
  let formatted = value
  switch (item.column.type) {
    case 'money':
      formatted = sql`CASE WHEN ${value} IS NOT NULL
        THEN jsonb_build_object('amount', ${value}::text, 'currency', ${currency})
      END`
      break
    case 'decimal':
      formatted = sql`${value}::text`
      break
    case 'date':
    case 'datetime':
      formatted = formatDate(value, item.column.type)
      break
    case 'link':
    case 'choice': {
      const label = sql`result.${sql.identifier(labelName(item.index))}`
      const reference = item.labelOnly ? label : sql`jsonb_build_object('id', ${value}, 'label', ${label})`
      formatted = sql`CASE WHEN ${value} IS NOT NULL THEN ${reference} END`
      break
    }
  }
  return sql`${formatted} AS ${name}`
}

export function resultColumns(visible: Projection[]): QueryColumn[] {
  return visible.map(({ column, labelOnly }) => labelOnly ? { ...column, type: 'text' } : column)
}
