import { sql, type SQL } from 'drizzle-orm'
import type { TableFilter } from '../../../shared/query'
import { hiddenPreviewFields } from '../../../shared/record-labels'
import { column, currencyColumn } from '../names'
import type { EventTable } from '../obligation-query'
import { containsText } from './filters'
import { referenceLabel } from './labels'
import { baseAlias, type QuerySource } from './source'

export async function compileTableFilter(
  { text, from, to }: TableFilter, { meta, fields }: EventTable, source: QuerySource, timeZone: string,
) {
  const filters: SQL[] = []
  const date = meta.event?.dateFieldId && fields.get(meta.event.dateFieldId)
  if (date && (from || to)) {
    const value = sql`${baseAlias}.${column(date.id)}`
    const localDate = date.type === 'datetime' ? sql`(${value} AT TIME ZONE ${timeZone})::date` : value
    if (from) filters.push(sql`${localDate} >= ${from}::date`)
    if (to) filters.push(sql`${localDate} <= ${to}::date`)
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

export function prepareTableTotals(table: EventTable, sectionTables: EventTable[], eligible: SQL[], bySign = false) {
  const columns: SQL[] = []
  const measures = sumFields(table, sectionTables).map((field, index) => {
    const amount = sql.identifier(`total_amount_${index}`)
    columns.push(sql`${baseAlias}.${column(field.id)}::numeric AS ${amount}`)
    let currency = sql`NULL::text`
    if (field.type === 'money') {
      const alias = sql.identifier(`total_currency_${index}`)
      columns.push(sql`${baseAlias}.${currencyColumn(field.id)} AS ${alias}`)
      currency = sql`${alias}`
    }
    return sql`(${field.id}::text, ${field.position}::integer, ${amount}, ${currency}, ${field.unit}::text)`
  })
  let sums = sql`'[]'::jsonb`
  if (measures.length) {
    if (eligible.length) columns.push(sql`(${sql.join(eligible, sql` AND `)}) AS total_eligible`)
    sums = sql`coalesce((
      SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
        'fieldId', field_id, 'amount', amount, 'currency', currency, 'unit', unit
        ${bySign ? sql`, 'positive', positive, 'negative', negative` : sql``}
      )) ORDER BY position, field_id, currency)
      FROM (
        SELECT field_id, position, sum(amount)::text AS amount, currency, unit
          ${bySign ? sql`, (sum(amount) FILTER (WHERE amount > 0))::text AS positive,
            (sum(amount) FILTER (WHERE amount < 0))::text AS negative` : sql``}
        FROM source_rows
        CROSS JOIN LATERAL (VALUES ${sql.join(measures, sql`, `)}) AS measures(field_id, position, amount, currency, unit)
        WHERE amount IS NOT NULL ${eligible.length ? sql`AND total_eligible` : sql``}
        GROUP BY field_id, position, currency, unit
      ) AS amounts
    ), '[]'::jsonb)`
  }
  const statement = sql`SELECT jsonb_build_object('count', (SELECT count(*) FROM source_rows), 'sums', ${sums}) AS totals`
  return { columns, statement }
}
