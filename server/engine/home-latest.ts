import { sql, type SQL } from 'drizzle-orm'
import { formatCell } from '../../shared/format'
import type { HomeSection } from '../../shared/home'
import { hiddenPreviewFields } from '../../shared/record-labels'
import type { Money } from '../../shared/fields'
import type { Tx } from '../db'
import type { Field } from '../db/schema'
import { excludeMarkers, previewColumns, previewLabels, type PreviewRow } from './event-preview'
import { column, currencyColumn, table } from './names'
import type { EventTable } from './obligation-query'
import { throughNow, type QueryCalendar } from './query/events'
import { baseAlias } from './query/source'

type LatestRow = PreviewRow & {
  sectionId: string
  version: number
  localDate: string
  facts: (string | Money | null)[]
}

function measures({ meta, fields }: EventTable, hidden: Set<string>) {
  if (meta.event?.valueFieldId) {
    const field = fields.get(meta.event.valueFieldId)
    return field && !field.computed ? [field] : []
  }
  return [...fields.values()].filter(field => !field.computed && !hidden.has(field.id)
    && ['money', 'integer', 'decimal'].includes(field.type)).slice(0, 2)
}

function fact(field: Field) {
  const value = sql`${baseAlias}.${column(field.id)}`
  if (field.type !== 'money') return sql`${value}::text`
  return sql`CASE WHEN ${value} IS NOT NULL THEN jsonb_build_object(
    'amount', ${value}::text, 'currency', ${baseAlias}.${currencyColumn(field.id)}) END`
}

function recentRows(source: EventTable, facts: Field[], tables: Map<string, EventTable>, calendar: QueryCalendar, ordinary?: SQL) {
  const { meta, fields } = source
  const date = meta.event?.dateFieldId && fields.get(meta.event.dateFieldId)
  const { cells, joins } = previewColumns(source, tables)
  const when = date ? column(date.id) : sql`created_at`
  const instant = date && date.type === 'date' ? sql`(${when}::timestamp AT TIME ZONE ${calendar.timeZone})` : when
  const actual = date ? sql`AND (${when} IS NULL OR ${when} <= ${throughNow(date.type, calendar)})` : sql``
  // Несколько соседних строк нужны, чтобы отличить общую ссылку от названия конкретной записи.
  return sql`
    SELECT ${meta.sectionId}::uuid AS "sectionId", ${meta.id}::uuid AS "collectionId",
      ${baseAlias}.id, ${baseAlias}.version, ${!!date}::boolean AS dated, ${baseAlias}.instant, ${baseAlias}.created_at,
      to_char(${baseAlias}.instant AT TIME ZONE ${calendar.timeZone}, 'YYYY-MM-DD') AS "localDate",
      ${cells} AS cells, jsonb_build_array(${sql.join(facts.map(fact), sql`, `)}) AS facts
    FROM (
      SELECT *, coalesce(${instant}, created_at) AS instant FROM ${table(meta.id)} AS ${baseAlias}
      WHERE NOT deleted ${actual} ${ordinary ? sql`AND ${ordinary}` : sql``}
      ORDER BY instant DESC, created_at DESC, id LIMIT 5
    ) AS ${baseAlias} ${joins}
  `
}

export async function readLatest(tx: Tx, visible: EventTable[], calendar: QueryCalendar & { page: NonNullable<QueryCalendar['page']> }) {
  const { catalog, tables } = calendar.page
  const hidden = hiddenPreviewFields(catalog)
  const ordinary = excludeMarkers(tables)
  const targets = new Set(catalog.fields.map(f => f.targetCollectionId))
  const facts = new Map<string, Field[]>()
  const sources = visible.flatMap((source) => {
    const { meta } = source
    if (meta.event?.obligation || (!meta.event && targets.has(meta.id))) return []
    const selected = measures(source, hidden)
    facts.set(meta.id, selected)
    return [recentRows(source, selected, tables, calendar, ordinary.get(meta.id))]
  })
  const results = new Map<string, HomeSection['latest']>()
  if (!sources.length) return results
  const { rows } = await tx.execute<LatestRow>(sql`
    SELECT id, version, "sectionId", "collectionId", "localDate", cells, facts
    FROM (${sql.join(sources, sql` UNION ALL `)}) AS recent
    ORDER BY dated DESC, instant DESC, created_at DESC, id
  `)
  const labels = previewLabels(rows, tables)
  for (const row of rows) {
    if (results.has(row.sectionId)) continue
    const columns = facts.get(row.collectionId)!
    const values = row.facts.flatMap((value, i) => value === null ? [] : [formatCell(value, columns[i]!, calendar.timeZone)])
    results.set(row.sectionId, {
      id: row.id, version: row.version, date: row.localDate, text: [labels.get(row.id), ...values].join(' '),
    })
  }
  return results
}
