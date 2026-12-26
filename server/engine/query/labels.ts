import { sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import { options } from '../../db/schema'
import { EngineError } from '../errors'
import { column, currencyColumn, table } from '../names'
import type { QuerySource } from './source'

export function formatDate(value: SQL, type: 'date' | 'datetime') {
  return type === 'date'
    ? sql`to_char(${value}, 'YYYY-MM-DD')`
    : sql`to_char(${value} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`
}

function optionLabel(value: SQL, index: number) {
  const alias = sql.identifier(`option_label_${index}`)
  return {
    label: sql`${alias}.name`,
    joins: [sql`LEFT JOIN ${options} AS ${alias} ON ${alias}.id = ${value}`],
  }
}

export async function referenceLabel(source: QuerySource, value: SQL, index: number, targetCollectionId?: string, labelOnly = false) {
  if (!targetCollectionId) {
    return optionLabel(value, index)
  }

  const field = await source.titleField(targetCollectionId, labelOnly).catch((error: unknown) => {
    if (labelOnly && error instanceof EngineError && error.code === 'NOT_FOUND') return null
    throw error
  })
  if (!field) {
    return { label: sql`NULL`, joins: [] }
  }
  const alias = sql.identifier(`record_label_${index}`)
  const title = sql`${alias}.${column(field.id)}`
  const join = sql`LEFT JOIN ${table(targetCollectionId)} AS ${alias}
    ON ${alias}.id = ${value} AND ${alias}.deleted = FALSE`

  switch (field.type) {
    case 'choice': {
      const { label, joins } = optionLabel(title, index)
      return { label, joins: [join, ...joins] }
    }
    case 'money':
      return { label: sql`${title}::text || ' ' || ${alias}.${currencyColumn(field.id)}`, joins: [join] }
    case 'date':
    case 'datetime':
      return { label: formatDate(title, field.type), joins: [join] }
    default:
      return { label: sql`${title}::text`, joins: [join] }
  }
}
