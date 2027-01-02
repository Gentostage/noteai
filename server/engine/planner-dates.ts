import { fromDate, toCalendarDate } from '@internationalized/date'
import { sql, type SQL } from 'drizzle-orm'
import { entries } from '../db/schema'
import { throughNow, type QueryCalendar } from './query/events'

export function plannerToday(calendar: QueryCalendar) {
  return toCalendarDate(fromDate(new Date(calendar.now), calendar.timeZone)).toString()
}

export function entryDates(calendar: QueryCalendar) {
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
    passed: sql`case when ${endDate} is not null then ${endDate} < ${today} else ${endAt} < ${now} end`,
    future: sql`case when ${startDate} is not null then ${startDate} > ${today} else ${startAt} > ${now} end`,
    startAt,
    endAt,
    now,
  }
}

export const beforePlannerToday = (endDay: SQL, today: string) => sql`${endDay} < ${today}::date`
export const isPlannerOverdue = (endDay: SQL, today: string) =>
  sql`${entries.done} is false and ${entries.expiresAt} is null and ${beforePlannerToday(endDay, today)}`
