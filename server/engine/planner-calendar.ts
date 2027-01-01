import { parseDate } from '@internationalized/date'
import { and, eq, isNotNull, isNull, sql, type SQL } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import type { Pool } from 'pg'
import { entryTitle, type EntryPreview } from '../../shared/planner'
import {
  plannerCalendarSchema, type PlannerCalendar, type PlannerCalendarBoardCard, type PlannerCalendarEntry, type PlannerCalendarItem,
} from '../../shared/planner-calendar'
import type { PlannerUpcomingItem } from '../../shared/upcoming'
import { withTransaction, type Tx } from '../db'
import { entries, sections } from '../db/schema'
import { activeEntry, countedEntries, entryCounts, entryPreviewColumns, entryPreviews } from './entry-read'
import { parse } from './errors'
import { throughNow, type QueryCalendar } from './query/events'
import { queryCalendar } from './query/filters'
import { formatDate } from './query/labels'

function entryDates(calendar: QueryCalendar) {
  const startDate = sql`coalesce(${entries.startDate}, ${entries.endDate})`
  const endDate = sql`coalesce(${entries.endDate}, ${entries.startDate})`
  const startAt = sql`coalesce(${entries.startAt}, ${entries.endAt})`
  const endAt = sql`coalesce(${entries.endAt}, ${entries.startAt})`
  const localDay = (instant: SQL) => sql`(${instant} AT TIME ZONE ${calendar.timeZone})::date`
  // У интервала в 00:00 нет длительности на следующем дне. Для момента оставляем саму дату.
  const lastInstant = sql`case when ${endAt} > ${startAt} then ${endAt} - interval '1 microsecond' else ${endAt} end`
  const today = throughNow('date', calendar)
  const now = throughNow('datetime', calendar)
  return {
    startDay: sql`coalesce(${startDate}, ${localDay(startAt)})`,
    endDay: sql`coalesce(${endDate}, ${localDay(lastInstant)})`,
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
    .where(and(eq(entries.area, 'planner'), activeEntry(entries, calendar.now), filter))
}

export async function readPlannerUpcoming(
  tx: Tx, calendar: QueryCalendar, sectionId: string, labelSectionId?: string,
): Promise<PlannerUpcomingItem[]> {
  const dates = entryDates(calendar)
  const visible = and(labelSectionId ? eq(entries.labelSectionId, labelSectionId) : undefined,
    sql`${dates.startDay} IS NOT NULL AND ${entries.done} IS DISTINCT FROM TRUE
      AND (${entries.done} IS FALSE OR NOT (${dates.passed}))`)!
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
      id: entry.id, version: entry.version, collectionId: null, sectionId, label: entryTitle(entry), contextLabel, entry,
      date: instant ?? (passed ? endDay : startDay), dateType: instant ? 'datetime' : 'date',
      status: passed ? 'overdue' : future ? 'upcoming' : 'open',
      priority: null, unit: null, value: null, done: null, remaining: null, reserved: null,
    }
  })
}

function readCalendarCards(tx: Tx, { from, to }: { from: string, to: string }) {
  return tx.execute<Omit<PlannerCalendarBoardCard, 'kind'> & { date: string }>(sql`
    select card.id as "cardId", card.title, board.id as "boardId", board.title as "boardTitle",
      to_char(card.due_date, 'YYYY-MM-DD') as date
    from app.entries card
    join app.entries col on col.id = card.parent_id and col.area = 'boards' and col.folder and not col.archived
    join app.entries board on board.id = col.parent_id and board.area = 'boards' and board.folder
      and board.parent_id is null and not board.archived
    where card.area = 'boards' and not card.folder and not card.archived and card.shelved_at is null
      and card.due_date between ${from}::date and ${to}::date
      and exists (
        select 1 from app.entries later where later.parent_id = board.id
          and later.area = 'boards' and later.folder and not later.archived
          and (later.position, later.id) > (col.position, col.id)
      )
    order by card.due_date, board.position, board.id, col.position, col.id, card.position, card.id
  `)
}

function entryTime(entry: EntryPreview) {
  return entry.startAt ?? entry.endAt ?? ''
}

export async function plannerCalendar(input: unknown, {
  pool, timeZone, now = new Date(),
}: { pool: Pool, timeZone: string, now?: Date }): Promise<PlannerCalendar> {
  const range = parse(plannerCalendarSchema, input)
  const calendar = queryCalendar(timeZone, now)
  const dates = entryDates(calendar)
  return withTransaction(pool, async (tx) => {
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
    function addToDay(date: string, item: PlannerCalendarItem) {
      const items = days.get(date)
      if (items) items.push(item)
      else days.set(date, [item])
    }
    const overdue = rows.filter(row => row.done === false && row.passed)
      .sort((a, b) => a.endDay.localeCompare(b.endDay)
        || (a.endAt ?? a.startAt ?? '').localeCompare(b.endAt ?? b.startAt ?? '') || a.id.localeCompare(b.id))
    rows.sort((a, b) => entryTime(a).localeCompare(entryTime(b)) || a.id.localeCompare(b.id))
    for (const { startDay, endDay, passed, future: _future, contextLabel, ...entry } of rows) {
      if (entry.done === false && passed) continue
      let day = startDay < range.from ? range.from : startDay
      const last = endDay > range.to ? range.to : endDay
      const item: PlannerCalendarEntry = { kind: 'entry', contextLabel, entry }
      while (day <= last) {
        addToDay(day, item)
        if (day === last) break
        day = parseDate(day).add({ days: 1 }).toString()
      }
    }
    const { rows: cards } = await readCalendarCards(tx, range)
    for (const { date, ...card } of cards) addToDay(date, { kind: 'boardCard', ...card })
    return {
      undatedTasks,
      overdue: overdue.map(({ startDay: _startDay, endDay: _endDay, passed: _passed, future: _future, contextLabel, ...entry }) =>
        ({ kind: 'entry', contextLabel, entry })),
      days: [...days].sort(([a], [b]) => a.localeCompare(b)).map(([date, items]) => ({ date, items })),
    }
  }, 'read')
}
