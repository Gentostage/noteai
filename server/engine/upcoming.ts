import { sql, type SQL } from 'drizzle-orm'
import type { Pool } from 'pg'
import type { ChatScope } from '../../shared/chat'
import { upcomingSchema, type UpcomingItem, type UpcomingResult } from '../../shared/upcoming'
import { withTransaction, type Tx } from '../db'
import { excludeMarkers, previewColumns, previewLabels, type PreviewRow } from './event-preview'
import { getSection } from './catalog'
import { parse } from './errors'
import { column, currencyColumn, table } from './names'
import { eventCatalog, progressRows, reservedActionIds, schedulesFrom, type EventTable as Collection, type Schedule } from './obligation-query'
import { throughNow } from './query/events'
import { queryCalendar } from './query/filters'
import { formatDate } from './query/labels'
import { baseAlias } from './query/source'
import { chatAccess } from './scope'

type Calendar = ReturnType<typeof queryCalendar>

export function instantSortKey(instant: string) {
  // Записи ежедневника и события таблиц имеют разную точность ISO UTC.
  return instant.slice(0, -1).padEnd(26, '0')
}

function quantity(value: SQL, currency?: SQL) {
  if (!currency) return sql`to_jsonb(${value}::text)`
  return sql`CASE WHEN ${value} IS NOT NULL THEN jsonb_build_object('amount', ${value}::text, 'currency', ${currency}) END`
}

function eventRows(collection: Collection, catalog: Map<string, Collection>, calendar: Calendar,
  schedule: Schedule | undefined, actionFilters: SQL[], includeCompleted: boolean, ordinary?: SQL) {
  const { meta, fields } = collection
  const event = meta.event
  if (!event?.dateFieldId) return
  const date = fields.get(event.dateFieldId)
  if (!date || (date.type !== 'date' && date.type !== 'datetime') || (event.obligation && !schedule)) return
  const value = event.valueFieldId ? fields.get(event.valueFieldId) : undefined
  const source = sql`${table(meta.id)} AS ${baseAlias}`
  const from = schedule ? sql`(${progressRows(schedule, calendar)}) AS progress
    JOIN ${source} ON ${baseAlias}.id = progress.id` : source
  const due = schedule ? sql`progress.due` : sql`${baseAlias}.${column(date.id)}`
  const orderDate = date.type === 'date' ? sql`(${due}::timestamp AT TIME ZONE ${calendar.timeZone})` : due
  const boundary = throughNow(date.type, calendar)
  const amount = schedule ? sql`progress.total` : value ? sql`${baseAlias}.${column(value.id)}` : sql`NULL`
  const currency = value?.type === 'money'
    ? schedule ? sql`progress.currency` : sql`${baseAlias}.${currencyColumn(value.id)}`
    : undefined
  const priority = schedule ? sql`progress.priority` : sql`NULL::integer`
  const dateFilter = schedule ? sql`${due} IS NOT NULL` : sql`${due} > ${boundary}`
  const filters = [dateFilter, ...(schedule
    ? includeCompleted ? [] : [sql`progress.remaining > 0`]
    : actionFilters)]
  if (ordinary) filters.push(ordinary)
  const status = schedule ? sql`CASE WHEN progress.remaining <= 0 THEN 'completed'
    WHEN ${due} < ${boundary} THEN 'overdue' ELSE 'open' END`
    : sql`'upcoming'::text`
  const { cells, joins } = previewColumns(collection, catalog)
  return sql`
    SELECT ${baseAlias}.id AS id, ${baseAlias}.version, ${meta.id}::uuid AS "collectionId", ${meta.sectionId}::uuid AS "sectionId",
      ${cells} AS cells, ${formatDate(due, date.type)} AS date, ${date.type}::text AS "dateType",
      ${orderDate} AS order_date, ${priority} AS priority, ${status} AS status, ${value?.unit ?? null}::text AS unit,
      ${quantity(amount, currency)} AS value,
      ${schedule ? quantity(sql`progress.done`, currency) : sql`NULL::jsonb`} AS done,
      ${schedule ? quantity(sql`progress.remaining`, currency) : sql`NULL::jsonb`} AS remaining,
      ${schedule ? quantity(sql`progress.reserved`, currency) : sql`NULL::jsonb`} AS reserved
    FROM ${from} ${joins}
    WHERE NOT ${baseAlias}.deleted AND ${sql.join(filters, sql` AND `)}
  `
}

export async function upcoming(input: unknown, {
  pool, timeZone, now = new Date(), scope,
}: { pool: Pool, timeZone: string, now?: Date, scope?: ChatScope }): Promise<UpcomingResult> {
  const { sectionId, limit, includeCompleted } = parse(upcomingSchema, input)
  const calendar = queryCalendar(timeZone, now)
  return withTransaction(pool, async (tx) => {
    const access = await chatAccess(tx, scope)
    if (sectionId) {
      access?.section(sectionId)
      await getSection(tx, sectionId)
    }
    const ownSection = access?.sectionId ?? undefined
    const catalog = await eventCatalog(tx, sectionId ?? ownSection)
    return { items: await readUpcoming(tx, catalog, calendar, includeCompleted, limit) }
  }, 'read')
}

export async function readUpcoming(
  tx: Tx, catalog: Map<string, Collection>, calendar: Calendar, includeCompleted = false, limit?: number,
): Promise<UpcomingItem[]> {
  const ordinary = excludeMarkers(catalog)
  const schedules = schedulesFrom(catalog)
  const scheduleByCollection = new Map(schedules.map(schedule => [schedule.collectionId, schedule]))
  const actionFilters = new Map<string, SQL[]>()
  for (const schedule of schedules) {
    const { link, shared } = schedule
    const filters = actionFilters.get(link.collectionId) ?? []
    filters.push(shared ? sql`${baseAlias}.id NOT IN (${reservedActionIds(schedule, calendar)})`
      : sql`${baseAlias}.${column(link.id)} IS NULL`)
    actionFilters.set(link.collectionId, filters)
  }
  const sources = [...catalog.values()].flatMap((collection) => {
    const id = collection.meta.id
    const rows = eventRows(collection, catalog, calendar, scheduleByCollection.get(id), actionFilters.get(id) ?? [],
      includeCompleted, ordinary.get(id))
    return rows ? [rows] : []
  })
  if (!sources.length) return []
  const { rows } = await tx.execute<Omit<UpcomingItem, 'label'> & PreviewRow>(sql`
    SELECT id, version, "sectionId", "collectionId", cells, date, "dateType", priority, status, unit, value, done, remaining, reserved
    FROM (${sql.join(sources, sql` UNION ALL `)}) AS upcoming
    ORDER BY (status = 'overdue') DESC, order_date, priority NULLS LAST, id
    ${limit === undefined ? sql`` : sql`LIMIT ${limit}`}
  `)
  const labels = previewLabels(rows, catalog)
  return rows.map(({ cells: _cells, ...row }) => ({ ...row, label: labels.get(row.id)! }))
}
