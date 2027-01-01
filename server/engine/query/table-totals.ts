import { sql, type SQL } from 'drizzle-orm'
import { hiddenPreviewFields } from '../../../shared/record-labels'
import type { TableFilter } from '../../../shared/query'
import type { Field } from '../../db/schema'
import { column, currencyColumn, table } from '../names'
import type { EventTable } from '../obligation-query'
import { aggregateOperations } from './aggregates'
import { baseAlias } from './source'

export type TableMeasure = {
  field: Pick<Field, 'id' | 'position'>
  value: SQL
  currency?: SQL
  unit: SQL
}
export type TableOperation = Exclude<NonNullable<TableFilter['metric']>['op'], 'count'>

export const noTableSums = sql`'[]'::jsonb`

export function tableTotalsValue(count: SQL, sums: SQL) {
  return sql`jsonb_build_object('count', ${count}, 'sums', coalesce(${sums}, ${noTableSums}))`
}

function sumFields({ meta, fields }: EventTable, sectionTables: EventTable[]) {
  if (meta.event?.valueFieldId) {
    const value = fields.get(meta.event.valueFieldId)
    return value?.aggregates.includes('sum') ? [value] : []
  }
  const hidden = hiddenPreviewFields({
    collections: sectionTables.map(table => table.meta),
    fields: sectionTables.flatMap(table => [...table.fields.values()]),
  })
  return [...fields.values()].filter(field => !field.computed && !hidden.has(field.id) && field.aggregates.includes('sum'))
}

export function tableMeasures(item: EventTable, sectionTables: EventTable[], joins?: SQL[]): TableMeasure[] {
  const measures = sumFields(item, sectionTables).map(field => ({
    field, value: sql`${baseAlias}.${column(field.id)}`,
    currency: field.type === 'money' ? sql`${baseAlias}.${currencyColumn(field.id)}` : undefined,
    unit: sql`${field.unit}::text`,
  }))
  const event = item.meta.event
  const transfer = event?.transfer
  if (joins && transfer?.unitFieldId) {
    const measure = measures.find(({ field }) => field.id === event?.valueFieldId && field.type !== 'money')
    const owner = item.fields.get(transfer.fromFieldId)?.targetCollectionId
    if (measure && owner) {
      joins.push(sql`LEFT JOIN ${table(owner)} AS table_measure_owner
        ON table_measure_owner.id = ${baseAlias}.${column(transfer.fromFieldId)}`)
      measure.unit = sql`table_measure_owner.${column(transfer.unitFieldId)}`
    }
  }
  return measures
}

export function prepareTableSums(measures: TableMeasure[], eligible: SQL[], operation: TableOperation, grouped = false, bySign = false) {
  const columns: SQL[] = []
  const measureRows = measures.map(({ field, value, currency, unit }, index) => {
    const amount = sql.identifier(`total_amount_${index}`)
    const currencyName = sql.identifier(`total_currency_${index}`)
    const unitName = sql.identifier(`total_unit_${index}`)
    columns.push(sql`${value}::numeric AS ${amount}`, sql`${unit} AS ${unitName}`)
    if (currency) columns.push(sql`${currency} AS ${currencyName}`)
    return sql`(${field.id}::text, ${field.position}::integer, ${amount}, ${currency ? sql`${currencyName}` : sql`NULL::text`}, ${unitName})`
  })
  if (!measureRows.length) return { columns }
  if (eligible.length) columns.push(sql`(${sql.join(eligible, sql` AND `)}) AS total_eligible`)
  const keys = sql`field_id, position, currency, unit`
  const groupKey = grouped ? sql`table_group_key, ` : sql``
  const signAmounts = bySign ? sql`, (sum(amount) FILTER (WHERE amount > 0))::text AS positive,
    (sum(amount) FILTER (WHERE amount < 0))::text AS negative` : sql``
  const amounts = sql`
    SELECT ${groupKey}${keys}, ${aggregateOperations[operation]}(amount) AS amount ${signAmounts}
    FROM source_rows
    CROSS JOIN LATERAL (VALUES ${sql.join(measureRows, sql`, `)}) AS measures(field_id, position, amount, currency, unit)
    WHERE amount IS NOT NULL ${eligible.length ? sql`AND total_eligible` : sql``}
    GROUP BY ${grouped ? sql`GROUPING SETS ((table_group_key, ${keys}), (${keys}))` : keys}
  `
  const statement = sql`
    SELECT ${groupKey}jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
      'fieldId', field_id, 'amount', amount::text, 'currency', currency, 'unit', unit
      ${bySign ? sql`, 'positive', positive, 'negative', negative` : sql``}
    )) ORDER BY position, field_id, currency, unit) AS sums
    ${grouped ? sql`, max(abs(amount)) AS magnitude` : sql``}
    FROM (${amounts}) AS amounts
    ${grouped ? sql`GROUP BY table_group_key` : sql``}
  `
  return { columns, statement }
}

export function prepareTableTotals(table: EventTable, sectionTables: EventTable[], eligible: SQL[], bySign = false) {
  return preparePlainTableTotals(tableMeasures(table, sectionTables), eligible, 'source_rows', 'sum', bySign)
}

export function preparePlainTableTotals(measures: TableMeasure[], eligible: SQL[], records: string, operation: TableOperation, bySign = false) {
  const { columns, statement } = prepareTableSums(measures, eligible, operation, false, bySign)
  const sums = statement ? sql`(SELECT sums FROM (${statement}) AS amounts)` : noTableSums
  return {
    columns,
    statement: sql`SELECT ${tableTotalsValue(sql`(SELECT count(*) FROM ${sql.identifier(records)})`, sums)} AS totals`,
  }
}
