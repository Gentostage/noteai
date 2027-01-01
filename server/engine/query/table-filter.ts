import { sql, type SQL } from 'drizzle-orm'
import type { FieldMeta } from '../../../shared/model'
import type { TableCondition, TableFilter } from '../../../shared/query'
import { EngineError } from '../errors'
import { fieldTypes } from '../field-types'
import { column } from '../names'
import type { EventTable } from '../obligation-query'
import { isNumeric } from './aggregates'
import type { QueryCalendar } from './events'
import { compileFilter, containsText } from './filters'
import { referenceLabel } from './labels'
import { baseAlias, type QuerySource, type SourceField } from './source'

export { prepareTableTotals } from './table-totals'

type TableField = Pick<FieldMeta, 'id' | 'type' | 'computed'>

function isDate({ type }: TableField) {
  return type === 'date' || type === 'datetime'
}

function isReference({ type }: TableField) {
  return type === 'link' || type === 'choice'
}

function equalityValue(field: TableField, value: Extract<TableCondition, { op: 'eq' }>['value']) {
  if (field.type === 'decimal') return typeof value === 'number' ? String(value) : value
  if (field.type === 'integer' && typeof value === 'string' && /^-?\d+$/.test(value)) return Number(value)
  return value
}

function supportsCondition(condition: TableCondition, field: TableField) {
  switch (condition.op) {
    case 'isNull': return true
    case 'in': return isReference(field)
    case 'eq': {
      if (field.type === 'money') return false
      const value = equalityValue(field, condition.value)
      if (isDate(field) && typeof value === 'string' && value.startsWith('0000-')) return false
      return fieldTypes[field.type].schema.safeParse(value).success
    }
    case 'contains': return field.type === 'text'
    case 'range': return isNumeric(field.type) && (field.type === 'money') === !!condition.currency
    case 'dates':
    case 'inDateRange': return isDate(field)
  }
}

export function validateTableCondition(condition: TableCondition, field: TableField) {
  if (field.computed || !supportsCondition(condition, field)) {
    throw new EngineError('VALIDATION', 'Условие не подходит для выбранного столбца.', { fieldId: field.id, op: condition.op })
  }
}

export function validateTableGroup(field: TableField) {
  if (field.computed || !(isReference(field) || isDate(field) || field.type === 'boolean')) {
    throw new EngineError('VALIDATION', 'Для групп нужен столбец со списком, связью, датой или значением «Да» и «Нет».',
      { fieldId: field.id })
  }
}

function dateBounds(value: SQL, datetime: boolean, { from, to }: Pick<TableFilter, 'from' | 'to'>, timeZone: string) {
  const date = datetime ? sql`(${value} AT TIME ZONE ${timeZone})::date` : value
  return [
    ...(from ? [sql`${date} >= ${from}::date`] : []),
    ...(to ? [sql`${date} <= ${to}::date`] : []),
  ]
}

function conditionPredicates(field: SourceField, condition: TableCondition, { now, timeZone }: QueryCalendar): SQL[] {
  const { metadata, value, currency } = field
  validateTableCondition(condition, metadata)
  switch (condition.op) {
    case 'in': {
      const matches = sql`${value} = ANY(${sql.param(condition.values)}::uuid[])`
      return [condition.empty ? sql`(${matches} OR ${value} IS NULL)` : matches]
    }
    case 'eq':
      return [sql`${value} = ${equalityValue(metadata, condition.value)}::${fieldTypes[metadata.type].sqlType}`]
    case 'range':
      return [
        ...(condition.currency && currency ? [sql`${currency} = ${condition.currency}::text`] : []),
        ...(condition.from !== undefined ? [sql`${value} >= ${condition.from}::numeric`] : []),
        ...(condition.to !== undefined ? [sql`${value} <= ${condition.to}::numeric`] : []),
      ]
    case 'dates':
      return dateBounds(value, metadata.type === 'datetime', condition, timeZone)
    default:
      return [compileFilter(field, condition, now, timeZone)]
  }
}

export async function compileTableConditions(conditions: TableCondition[], source: QuerySource, calendar: QueryCalendar) {
  const filters: SQL[] = []
  for (const condition of conditions) {
    const field = await source.resolve(condition.field)
    filters.push(...conditionPredicates(field, condition, calendar))
  }
  return filters
}

export async function compileTableFilter(
  { text, from, to }: Pick<TableFilter, 'text' | 'from' | 'to'>, { meta, fields }: EventTable, source: QuerySource, timeZone: string,
) {
  const filters: SQL[] = []
  const date = meta.event?.dateFieldId && fields.get(meta.event.dateFieldId)
  if (date && (from || to)) {
    filters.push(...dateBounds(sql`${baseAlias}.${column(date.id)}`, date.type === 'datetime', { from, to }, timeZone))
  }
  if (text) {
    const matches: SQL[] = []
    for (const field of fields.values()) {
      if (field.computed) continue
      const value = sql`${baseAlias}.${column(field.id)}`
      if (field.type === 'text') matches.push(containsText(value, text))
      if (field.type === 'link' || field.type === 'choice') {
        const { label, joins } = await referenceLabel(source, value, matches.length, field.targetCollectionId ?? undefined)
        source.joins.push(...joins)
        matches.push(containsText(label, text))
      }
    }
    filters.push(matches.length ? sql`(${sql.join(matches, sql` OR `)})` : sql`FALSE`)
  }
  return filters
}
