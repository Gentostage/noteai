import { parseDate } from '@internationalized/date'
import { and, eq, isNotNull, isNull, sql, type SQL } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import type { Pool } from 'pg'
import { entryTitle } from '../../shared/planner'
import { plannerCalendarSchema, type PlannerCalendar, type PlannerCalendarItem } from '../../shared/planner-calendar'
import type { PlannerUpcomingItem } from '../../shared/upcoming'
import { withTransaction, type Tx } from '../db'
import { entries, sections } from '../db/schema'
import { activeEntry, countedEntries, entryCounts, entryPreviewColumns, entryPreviews } from './entry-read'
import { parse } from './errors'
import { eventCatalog } from './obligation-query'
import { throughNow, type QueryCalendar } from './query/events'
import { queryCalendar } from './query/filters'
import { formatDate } from './query/labels'
import { instantSortKey, readEventsInRange } from './upcoming'

function entryDates(calendar: QueryCalendar) {
  const startDate = sql`coalesce(${entries.startDate}, ${entries.endDate})`
  const endDate = sql`coalesce(${entries.endDate}, ${entries.startDate})`
  const startAt = sql`coalesce(${entries.startAt}, ${entries.endAt})`
  const endAt = sql`coalesce(${entries.endAt}, ${entries.startAt})`
  const localDay = (instant: SQL) => sql`(${instant} AT TIME ZONE ${calendar.timeZone})::date`
  const today = throughNow('date', calendar)
  const now = throughNow('datetime', calendar)
  return {
    startDay: sql`coalesce(${startDate}, ${localDay(startAt)})`,
    endDay: sql`coalesce(${endDate}, ${localDay(endAt)})`,
    passed: sql`CASE WHEN ${endDate} IS NOT NULL THEN ${endDate} < ${today} ELSE ${endAt} < ${now} END`,
    future: sql`CASE WHEN ${startDate} IS NOT NULL THEN ${startDate} > ${today} ELSE ${startAt} > ${now} END`,
    startAt,
    endAt,
    now,
  }
}

const parent = alias(entries, 'entry_parent')

function readDatedEntries(tx: Tx, calendar: QueryCalendar, dates: ReturnType<typeof entryDates>, filter: SQL) {
  const totals = countedEntries(tx, calendar.now)
  return tx.select({
    ...entryPreviewColumns,
    ...entryCounts(totals),
    contextLabel: sql<string | null>`coalesce(nullif(${parent.title}, ''), ${sections.name})`,
    startDay: sql<string>`${formatDate(dates.startDay, 'date')}`,
    endDay: sql<string>`${formatDate(dates.endDay, 'date')}`,
    passed: sql<boolean>`${dates.passed}`,
    future: sql<boolean>`${dates.future}`,
  }).from(entries)
    .leftJoin(totals, eq(totals.parentId, entries.id))
    .leftJoin(parent, and(eq(parent.id, entries.parentId), activeEntry(parent, calendar.now)))
    .leftJoin(sections, and(eq(sections.id, entries.labelSectionId), eq(sections.archived, false)))
    .where(and(activeEntry(entries, calendar.now), filter))
}

export async function readPlannerUpcoming(tx: Tx, calendar: QueryCalendar, sectionId: string): Promise<PlannerUpcomingItem[]> {
  const dates = entryDates(calendar)
  const visible = sql`${dates.startDay} IS NOT NULL AND ${entries.done} IS DISTINCT FROM TRUE
    AND (${entries.done} IS FALSE OR NOT (${dates.passed}))`
  const rows = await readDatedEntries(tx, calendar, dates, visible)
  if (rows.length) {
    // В точке срока запись ещё открыта. На следующем доступном моменте она просрочена или исчезает.
    calendar.clocks.set(sectionId, sql`
      SELECT min(boundary.instant) AS instant FROM ${entries}
      CROSS JOIN LATERAL (VALUES (${entries.expiresAt}), (${dates.startAt}),
        (${dates.endAt} + interval '1 microsecond')) AS boundary(instant)
      WHERE ${activeEntry(entries, calendar.now)} AND ${visible} AND boundary.instant > ${dates.now}
    `)
  }
  return rows.map(({ contextLabel, startDay, endDay, passed, future, ...entry }) => {
    const instant = passed ? entry.endAt ?? entry.startAt : entry.startAt ?? entry.endAt
    return {
      id: entry.id, collectionId: null, sectionId, label: entryTitle(entry), contextLabel, entry,
      date: instant ?? (passed ? endDay : startDay), dateType: instant ? 'datetime' : 'date',
      status: passed ? 'overdue' : future ? 'upcoming' : 'open',
      priority: null, unit: null, value: null, done: null, remaining: null, reserved: null,
    }
  })
}

function itemTime(item: PlannerCalendarItem) {
  const instant = item.kind === 'entry' ? item.entry.startAt ?? item.entry.endAt
    : item.dateType === 'datetime' ? item.date : null
  return instant ? instantSortKey(instant) : ''
}

function itemId(item: PlannerCalendarItem) {
  return item.kind === 'entry' ? item.entry.id : item.id
}

export async function plannerCalendar(input: unknown, {
  pool, timeZone, now = new Date(),
}: { pool: Pool, timeZone: string, now?: Date }): Promise<PlannerCalendar> {
  const range = parse(plannerCalendarSchema, input)
  const calendar = queryCalendar(timeZone, now)
  const dates = entryDates(calendar)
  return withTransaction(pool, async (tx) => {
    const names = new Map((await tx.select({ id: sections.id, name: sections.name }).from(sections)
      .where(eq(sections.archived, false))).map(section => [section.id, section.name]))
    const events = await readEventsInRange(tx, await eventCatalog(tx), calendar, range)
    const rows = await readDatedEntries(tx, calendar, dates, sql`
      ((${dates.endDay} >= ${range.from}::date AND ${dates.startDay} <= ${range.to}::date)
      OR (${entries.done} IS FALSE AND ${dates.passed}))
    `)
    // Подзадачи без срока идут под родителем. Для периода не дублируем их в каждом дне.
    const parents = rows.filter(row => row.taskCount).map(row => row.id)
    const undatedTasks = parents.length ? await entryPreviews(tx, calendar.now).where(and(
      activeEntry(entries, calendar.now), sql`${entries.parentId} = ANY(${sql.param(parents)}::uuid[])`,
      isNotNull(entries.done), isNull(entries.startDate), isNull(entries.startAt),
    )).orderBy(entries.position, entries.id) : []

    const days = new Map<string, PlannerCalendarItem[]>()
    function add(day: string, item: PlannerCalendarItem) {
      const items = days.get(day)
      if (items) items.push(item)
      else days.set(day, [item])
    }
    for (const { day, ...event } of events) {
      add(day, { kind: 'event', sectionName: names.get(event.sectionId)!, ...event })
    }

    const overdue = rows.filter(row => row.done === false && row.passed)
      .sort((a, b) => a.endDay.localeCompare(b.endDay)
        || (a.endAt ?? a.startAt ?? '').localeCompare(b.endAt ?? b.startAt ?? '') || a.id.localeCompare(b.id))
    for (const { startDay, endDay, passed, future: _future, contextLabel, ...entry } of rows) {
      if (entry.done === false && passed) continue
      let day = startDay < range.from ? range.from : startDay
      const last = endDay > range.to ? range.to : endDay
      const item = { kind: 'entry', contextLabel, entry } as const
      while (day <= last) {
        add(day, item)
        if (day === last) break
        day = parseDate(day).add({ days: 1 }).toString()
      }
    }
    return {
      undatedTasks,
      overdue: overdue.map(({ startDay: _startDay, endDay: _endDay, passed: _passed, future: _future, contextLabel, ...entry }) =>
        ({ kind: 'entry', contextLabel, entry })),
      days: [...days].sort(([a], [b]) => a.localeCompare(b)).map(([date, items]) => ({
        date, items: items.sort((a, b) => itemTime(a).localeCompare(itemTime(b)) || itemId(a).localeCompare(itemId(b))),
      })),
    }
  }, 'read')
}
