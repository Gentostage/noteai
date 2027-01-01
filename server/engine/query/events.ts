import { sql, type SQL } from 'drizzle-orm'
import type { TimeBoundary, EventSpec } from '../../../shared/events'
import type { Tx } from '../../db'
import type { Field } from '../../db/schema'
import type { readCatalog } from '../catalog'
import type { EventTable } from '../obligation-query'
import { EngineError } from '../errors'
import { column, currencyColumn, table } from '../names'
import type { RowQuery } from './computed'
import type { queryCalendar } from './filters'
import { baseAlias, type QuerySource } from './source'

export type QueryCalendar = ReturnType<typeof queryCalendar> & {
  eventDates?: Map<string, string | undefined>
  page?: {
    catalog: Pick<Awaited<ReturnType<typeof readCatalog>>, 'collections' | 'fields'>
    tables: Map<string, EventTable>
  }
  before?: { collectionId: string, dateFieldId: string, date: string, at: string, createdAt: string, id: string }
  // Отбор периода остаётся привязан к сегодняшней дате. Меняется только
  // верхняя граница событий и отметок для каждой точки ряда.
  series?: {
    days: string[]
    ends: string[]
    tables: Map<string, EventTable>
  }
}

export function atSeriesEnds(statement: SQL, calendar: QueryCalendar) {
  if (!calendar.series) return statement
  return sql`
    SELECT points.idx::int AS point, sample.*
    FROM unnest(${sql.param(calendar.series.ends)}::timestamptz[], ${sql.param(calendar.series.days)}::date[])
      WITH ORDINALITY AS points(instant, day, idx)
    CROSS JOIN LATERAL (${statement}) AS sample
    ORDER BY points.idx`
}

export function throughNow(type: string, calendar: QueryCalendar, instant = sql`${calendar.now}::timestamptz`) {
  return type === 'date' ? sql`(${instant} AT TIME ZONE ${calendar.timeZone})::date` : instant
}

export function registerClock(calendar: QueryCalendar, collectionId: string, dateId: string, type: string, key = collectionId) {
  const bound = throughNow(type, calendar)
  const obligation = calendar.page?.tables.get(collectionId)?.meta.event?.obligation
  if (!calendar.before && !calendar.clocks.has(key)) {
    const next = type === 'datetime'
      ? sql`SELECT min(${column(dateId)}) ${obligation ? sql`+ interval '1 millisecond'` : sql``} AS instant FROM ${table(collectionId)}
            WHERE NOT deleted AND ${column(dateId)} ${obligation ? sql`>=` : sql`>`} ${bound}`
      : sql`SELECT NULL::timestamptz AS instant`
    calendar.clocks.set(key, next)
  }
}

export function historyDate(query: RowQuery, table?: EventTable) {
  const role = table?.meta.event?.dateFieldId ?? query.sinceLast?.dateFieldId
  if (role || !table) return role
  const dates = [...table.fields.values()].filter(f => f.type === 'date' || f.type === 'datetime')
  return dates.length === 1 ? dates[0]!.id : undefined
}

export async function timeSelection(
  query: RowQuery, event: EventSpec | null, source: QuerySource, calendar: QueryCalendar, grouped: boolean, saved: boolean,
) {
  if (!saved) calendar.eventDates?.set(query.collectionId, event?.dateFieldId)
  // У прежних сводов режим отсутствует. Назначение даты таблице не должно менять их историю.
  const mode = query.timeline ?? (!saved && grouped && event?.dateFieldId ? 'current' : 'all')
  const cutoff = saved ? calendar.before : undefined
  const seriesDate = grouped && calendar.series && historyDate(query, calendar.series.tables.get(query.collectionId))
  const dateId = seriesDate || event?.dateFieldId || ((query.timeline || cutoff) && query.sinceLast?.dateFieldId)
  if (!dateId) {
    if (mode !== 'all') throw new EngineError('VALIDATION', 'Укажите дату действия в настройке событий таблицы.', {}, 'timeline, нужна дата действия')
    return
  }
  const date = await source.resolve({ fieldId: dateId })
  if (seriesDate && calendar.series) {
    const day = date.metadata.type === 'date'
    // Свод по всем владельцам считаем за один проход. Составная граница
    // внутри дня и разворот сторон пользуются полным запросом с LATERAL.
    const bounds = saved && !query.sinceLast?.orderWithinDate && !query.movements
      ? day ? calendar.series.days.map(d => sql`${d}::date`) : calendar.series.ends.map(t => sql`${t}::timestamptz`)
      : undefined
    const end = bounds?.at(-1) ?? (day ? sql`points.day` : sql`points.instant`)
    return {
      samples: bounds?.map(bound => ({
        row: sql`${date.value} <= ${bound}`, marker: sql`${column(dateId)} <= ${bound}`,
      })),
      markerDay: query.sinceLast && (day ? column(dateId) : sql`(${column(dateId)} AT TIME ZONE ${calendar.timeZone})::date`),
      planned: sql`FALSE`,
      markerFilter: sql`AND ${column(dateId)} <= ${end}`,
      filter: sql`${date.value} <= ${end}`,
    }
  }
  const bound = throughNow(date.metadata.type, calendar)
  const planned = sql`${date.value} > ${bound}`
  registerClock(calendar, query.collectionId, dateId, date.metadata.type)
  function beforeBoundary(value: SQL, createdAt: SQL, id: SQL) {
    if (!cutoff) return sql`${value} <= ${bound}`
    const dateOnly = date.metadata.type === 'date'
    if (cutoff.collectionId === query.collectionId && cutoff.dateFieldId === dateId) {
      const type = dateOnly ? sql`date` : sql`timestamptz`
      return sql`(${value}, ${createdAt}, ${id}) < (${cutoff.date}::${type}, ${cutoff.createdAt}::timestamptz, ${cutoff.id}::uuid)`
    }
    const instant = dateOnly ? sql`(${value}::timestamp AT TIME ZONE ${calendar.timeZone})` : value
    return sql`${instant} < ${cutoff.at}::timestamptz`
  }
  const upperBound = mode === 'current' || cutoff !== undefined
  const rowBefore = beforeBoundary(date.value, sql`${baseAlias}.created_at`, sql`${baseAlias}.id`)
  return {
    planned,
    markerFilter: upperBound ? sql`AND ${beforeBoundary(column(dateId), sql`created_at`, sql`id`)}` : undefined,
    filter: mode === 'future' ? (upperBound ? sql`${planned} AND ${rowBefore}` : planned)
      : upperBound ? sql`(${date.value} IS NULL OR ${rowBefore})` : undefined,
  }
}

export function refreshBoundary(tx: Tx, calendar: QueryCalendar, always: true): Promise<Required<TimeBoundary>>
export function refreshBoundary(tx: Tx, calendar: QueryCalendar): Promise<TimeBoundary>
export async function refreshBoundary(tx: Tx, calendar: QueryCalendar, always = false): Promise<TimeBoundary> {
  if (!calendar.clocks.size && !always) return {}
  const { now, timeZone } = calendar
  const localDay = sql`date_trunc('day', ${now}::timestamptz AT TIME ZONE ${timeZone})`
  // При повторной полуночи PostgreSQL выбирает стандартное смещение.
  // Сегодняшнее смещение даёт первое наступление завтрашнего дня.
  const midnight = sql`SELECT CASE
      WHEN (same_offset AT TIME ZONE ${timeZone}) = tomorrow
        THEN least(same_offset, tomorrow AT TIME ZONE ${timeZone})
      ELSE tomorrow AT TIME ZONE ${timeZone}
    END AS instant
    FROM (SELECT ${localDay} + interval '1 day' AS tomorrow,
      (${localDay} AT TIME ZONE ${timeZone}) + interval '24 hours' AS same_offset) AS dates`
  const { rows } = await tx.execute<{ at: string }>(sql`
    SELECT to_timestamp(ceil(extract(epoch FROM min(instant)) * 1000) / 1000) AS at FROM (${sql.join([midnight, ...calendar.clocks.values()], sql` UNION ALL `)}) AS boundaries
  `)
  return { serverNow: calendar.now, nextChangeAt: new Date(rows[0]!.at).toISOString() }
}

// При совпадении дня (date) или точного момента (datetime) важен порядок ввода.
// При проверке плана та же граница применяется к обоим снимкам строки.
export function afterMark(type: string, date: SQL, createdAt: SQL, at: SQL, timeZone: string) {
  const boundary = type === 'date' ? sql`(${at} AT TIME ZONE ${timeZone})::date` : at
  return sql`(${date}, ${createdAt}) > (${boundary}, ${at})`
}

export async function afterBaseline(
  baseline: NonNullable<RowQuery['baseline']>, owner: { collectionId: string, recordId: SQL }, dateFieldId: string,
  calendar: QueryCalendar, source: QuerySource,
) {
  const date = await source.resolve({ fieldId: dateFieldId })
  const at = sql`baseline.${column(baseline.atFieldId)}`
  const after = afterMark(date.metadata.type, date.value, sql`${baseAlias}.created_at`, at, calendar.timeZone)
  return sql`EXISTS (
    SELECT 1 FROM ${table(owner.collectionId)} AS baseline
    WHERE baseline.id = ${owner.recordId} AND NOT baseline.deleted
      AND baseline.${column(baseline.valueFieldId)} IS NOT NULL AND ${after}
  )`
}

export function incomingValue(value: SQL, received: SQL, loss: SQL) {
  return sql`coalesce(${received}, -${value}::numeric - ${loss})`
}

// Свод и исполнение срока берут одни и те же величины и единицы обеих сторон.
export function movementSides(
  transfer: NonNullable<EventSpec['transfer']>, metadata: Field, units: Field['unit'], ownerId?: string,
) {
  const { fromFieldId, toFieldId, receivedFieldId, lossFieldId, unitFieldId } = transfer
  const value = sql`${baseAlias}.${column(metadata.id)}`
  const from = sql`${baseAlias}.${column(fromFieldId)}`
  const to = sql`${baseAlias}.${column(toFieldId)}`
  const loss = lossFieldId ? sql`coalesce(${baseAlias}.${column(lossFieldId)}, 0)` : sql`0`
  const received = receivedFieldId ? sql`${baseAlias}.${column(receivedFieldId)}` : sql`NULL`
  const measures = metadata.type !== 'money' && (!!unitFieldId || metadata.unit !== units)
  let joins = sql``
  let unit = metadata.type === 'money' ? sql`${baseAlias}.${currencyColumn(metadata.id)}` : sql`${metadata.unit}::text`
  let otherUnit = metadata.type === 'money'
    ? receivedFieldId ? sql`coalesce(${baseAlias}.${currencyColumn(receivedFieldId)}, ${unit})` : unit
    : sql`${units}::text`
  if (measures && unitFieldId) {
    const target = table(ownerId!)
    joins = sql`LEFT JOIN ${target} src ON src.id = ${from} LEFT JOIN ${target} dst ON dst.id = ${to}`
    unit = sql`src.${column(unitFieldId)}`
    otherUnit = sql`dst.${column(unitFieldId)}`
  }
  const rows = sql`
    SELECT ${from} AS owner_id, ${value} AS amount, ${unit} AS unit
    UNION ALL SELECT ${to}, ${incomingValue(value, received, loss)}, ${otherUnit}
    WHERE ${to} IS NOT NULL`
  return { joins, rows, measures }
}

export async function movementJoin(query: RowQuery, event: EventSpec | null, source: QuerySource) {
  if (!query.movements) return { join: sql``, measures: false }
  if (!event?.transfer || !event.valueFieldId) {
    throw new EngineError('VALIDATION', 'Для двух направлений сначала настройте перемещения в исходной таблице.', {},
      'movements, не настроены перемещения')
  }
  const { fromFieldId, receivedFieldId, unitFieldId } = event.transfer
  const { metadata } = await source.resolve({ fieldId: event.valueFieldId })
  const units = receivedFieldId ? (await source.resolve({ fieldId: receivedFieldId })).metadata.unit : metadata.unit
  const ownerId = unitFieldId && metadata.type !== 'money'
    ? (await source.resolve({ fieldId: fromFieldId })).metadata.targetCollectionId! : undefined
  if (query.aggregates.some(agg => agg.op !== 'sum' || !('field' in agg)
    || agg.field.fieldId !== metadata.id || agg.field.via)) {
    throw new EngineError('INVALID_AGGREGATE', 'В двух направлениях суммируйте только основную величину события.')
  }
  const { joins, rows, measures } = movementSides(event.transfer, metadata, units, ownerId)
  return { join: sql`${joins} CROSS JOIN LATERAL (${rows}) AS sides`, measures }
}
