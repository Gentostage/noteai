import { fromDate, parseDate, toCalendarDate } from '@internationalized/date'
import { and, eq, isNull, sql, type SQL } from 'drizzle-orm'
import type { Pool } from 'pg'
import { z } from 'zod'
import type { QueryTotals } from '../../shared/model'
import { withTransaction, type Tx } from '../db'
import { entries, sections } from '../db/schema'
import type { ToolScope } from './agent-access'
import { getSection } from './catalog'
import { activeEntry } from './entry-read'
import { EngineError, parse } from './errors'
import { excludeMarkers } from './event-preview'
import { goalPeriods, lastInstant, localDay } from './goal-period'
import { isPeriodGoal } from './current-goals'
import { actionSource, measurePeriodGoals } from './goal-query'
import { goalSnapshots } from './goals'
import { sortUpcoming } from './home'
import { table } from './names'
import { eventCatalog, type EventTable } from './obligation-query'
import { readPlannerUpcoming } from './planner-calendar'
import type { QueryCalendar } from './query/events'
import { queryCalendar } from './query/filters'
import { baseAlias } from './query/source'
import { prepareTableTotals } from './query/table-filter'
import { chatAccess } from './scope'
import { readUpcoming } from './upcoming'

export const periodSummarySchema = z.strictObject({
  period: z.enum(['day', 'week', 'month', 'year']),
  previous: z.boolean().optional(),
  on: z.iso.date().optional(),
  sectionId: z.uuid().toLowerCase().optional(),
})

type Input = z.infer<typeof periodSummarySchema>
type Window = { from: string, to: string, through?: string }
type Comparison = { current: Window, previous: Window }
type Sign = 'positive' | 'negative'
type Amount = QueryTotals['sums'][number]
type SignedTotals = { count: number, sums: (Amount & Partial<Record<Sign, string>>)[] }
type Totals = { collectionId: string, current: SignedTotals, previous: SignedTotals }
export type PeriodSummary = Awaited<ReturnType<typeof periodSummary>>

const steps = { day: { days: 1 }, week: { weeks: 1 }, month: { months: 1 }, year: { years: 1 } }

export function comparison({ period, previous, on }: Input, timeZone: string, now: Date): Comparison {
  const today = localDay(timeZone, now)
  if (on && (on > today || on.startsWith('0000-') || previous)) {
    throw new EngineError('VALIDATION', 'Укажите дату прошедшего или текущего периода без previous.', {},
      previous ? 'on, несовместимо с previous' : 'on, нужна дата прошедшего или текущего периода')
  }
  const anchor = on ? parseDate(on).toDate(timeZone) : now
  const windows = goalPeriods(period, timeZone, anchor, previous ? 3 : 2)
  const [current, prior] = windows.slice(previous ? 1 : 0) as [Window, Window]
  if (current.to < today) return {
    current: { from: current.from, to: current.to },
    previous: { from: prior.from, to: prior.to },
  }
  // Вычитаем календарную единицу в местном времени. Сутки могут длиться 23 или 25 часов.
  const then = fromDate(now, timeZone).subtract(steps[period])
  return {
    current: { from: current.from, to: today, through: now.toISOString() },
    previous: { from: prior.from, to: toCalendarDate(then).toString(), through: then.toDate().toISOString() },
  }
}

function contains(value: SQL, range: Window, timeZone: string, dateOnly = false) {
  // Полночь может наступать дважды. Берём дату каждого действия в зоне пользователя.
  const date = dateOnly ? value : sql`(${value} AT TIME ZONE ${timeZone})::date`
  const within = sql`${date} BETWEEN ${range.from}::date AND ${range.to}::date`
  return !dateOnly && range.through ? and(within, sql`${value} <= ${range.through}::timestamptz`)! : within
}

async function actionTotals(tx: Tx, catalog: Map<string, EventTable>, calendar: QueryCalendar, windows: Comparison) {
  const ordinary = excludeMarkers(catalog)
  const bySection = Map.groupBy(catalog.values(), t => t.meta.sectionId)
  const queries: SQL[] = []
  for (const item of catalog.values()) {
    const { meta } = item
    if (!meta.event?.dateFieldId || meta.event.obligation) continue
    const { date, filters } = await actionSource(tx, catalog, item, calendar, ordinary.get(meta.id))
    const at = (range: Window) => contains(date!.value, range, calendar.timeZone, date!.metadata.type === 'date')
    const { columns, statement } = prepareTableTotals(item, bySection.get(meta.sectionId)!, [], true)
    const summary = (pick: SQL) => sql`(WITH source_rows AS (SELECT * FROM actions WHERE ${pick}) ${statement})`
    const current = at(windows.current)
    const previous = at(windows.previous)
    queries.push(sql`(WITH actions AS (
      SELECT (${current}) AS recent ${columns.length ? sql`, ${sql.join(columns, sql`, `)}` : sql``}
      FROM ${table(meta.id)} AS ${baseAlias}
      WHERE ${and(...filters)} AND ((${current}) OR (${previous}))
    ) SELECT ${meta.id}::text AS "collectionId", ${summary(sql`recent`)} AS current,
        ${summary(sql`NOT recent`)} AS previous)`)
  }
  const rows = queries.length ? (await tx.execute<Totals>(sql.join(queries, sql` UNION ALL `))).rows : []
  return Map.groupBy(rows.map(({ collectionId, current, previous }) => {
    const { meta, fields } = catalog.get(collectionId)!
    // Направление должно совпадать у сравниваемых строк, даже если знак сменился между периодами.
    const key = (sum: Amount) => sum.fieldId + '/' + (sum.currency ?? '')
    const pairs = Map.groupBy([...current.sums, ...previous.sums], key)
    const named = ({ count, sums }: SignedTotals) => ({
      count, sums: sums.flatMap(({ positive, negative, ...sum }): (Amount & { name: string, sign?: Sign })[] => {
        const name = fields.get(sum.fieldId)!.name
        const pair = pairs.get(key(sum))!
        if (!pair.some(s => s.positive) || !pair.some(s => s.negative)) return [{ ...sum, name }]
        return [
          ...positive ? [{ ...sum, name, amount: positive, sign: 'positive' as const }] : [],
          ...negative ? [{ ...sum, name, amount: negative, sign: 'negative' as const }] : [],
        ]
      }),
    })
    return { collectionId, name: meta.name, current: named(current), previous: named(previous) }
  }), row => catalog.get(row.collectionId)!.meta.sectionId)
}

async function completed(tx: Tx, calendar: QueryCalendar, windows: Comparison, sectionId?: string) {
  const count = (range: Window) => sql<number>`count(*) FILTER (WHERE ${contains(sql`${entries.doneAt}`, range, calendar.timeZone)})::int`
  const [totals] = await tx.select({ done: count(windows.current), previousDone: count(windows.previous) }).from(entries)
    .where(and(activeEntry(entries, calendar.now), eq(entries.done, true), isNull(entries.expiresAt),
      sectionId ? eq(entries.labelSectionId, sectionId) : undefined))
  return totals!
}

export async function periodSummary(input: unknown, {
  pool, timeZone = 'UTC', now = new Date(), scope,
}: { pool: Pool, timeZone?: string, now?: Date, scope?: ToolScope }) {
  const request = parse(periodSummarySchema, input)
  const windows = comparison(request, timeZone, now)
  return withTransaction(pool, async tx => {
    const access = await chatAccess(tx, scope)
    if (request.sectionId) {
      access?.section(request.sectionId)
      await getSection(tx, request.sectionId)
    }
    const id = request.sectionId ?? access?.sectionId ?? undefined
    const areas = await tx.select({ sectionId: sections.id, name: sections.name, builtin: sections.builtin })
      .from(sections).where(eq(sections.archived, false)).orderBy(sections.position)
    const planner = areas.find(a => a.builtin === 'planner')!
    const label = id === planner.sectionId ? undefined : id
    const catalog = await eventCatalog(tx, id)
    const calendar = queryCalendar(timeZone, now)
    const totals = await actionTotals(tx, catalog, calendar, windows)
    const goalCalendar = queryCalendar(timeZone, now)
    if (!windows.current.through) goalCalendar.now = lastInstant(windows.current.to, timeZone)
    const goals = await measurePeriodGoals(tx, (await goalSnapshots(tx, id ? [id] : undefined)).filter(isPeriodGoal), goalCalendar, 1, catalog)
    const goalGroups = Map.groupBy(goals, row => row.sectionId)
    const groups = areas.filter(a => !a.builtin && (!id || id === a.sectionId)).map(({ sectionId, name }) => {
      const actions = totals.get(sectionId) ?? []
      return {
        sectionId, name, actions,
        count: actions.reduce((sum, action) => sum + action.current.count, 0),
        previousCount: actions.reduce((sum, action) => sum + action.previous.count, 0),
        goals: goalGroups.get(sectionId) ?? [],
      }
    })
    const agenda = await readPlannerUpcoming(tx, calendar, planner.sectionId, label)
    const overdue = agenda.filter(row => row.status === 'overdue')
    const nearest = sortUpcoming([
      ...await readUpcoming(tx, catalog, calendar, false, 5),
      ...agenda.filter(row => row.status !== 'overdue'),
    ], timeZone).slice(0, 5)
    return {
      period: request.period, ...windows, sections: groups,
      planner: {
        name: planner.name, ...await completed(tx, calendar, windows, label), overdueCount: overdue.length,
        overdue: sortUpcoming(overdue, timeZone).slice(0, 5).map(({ label, date }) => ({ label, date })),
      },
      upcoming: nearest.map(({ label, date, status, remaining, value, unit, sectionId }) =>
        ({ sectionId, label, date, status, value: remaining ?? value, unit })),
    }
  }, 'read')
}
