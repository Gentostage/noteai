import { endOfMonth, endOfWeek, endOfYear, fromDate, parseDate, startOfMonth, startOfWeek, startOfYear, toCalendarDate, type CalendarDate } from '@internationalized/date'
import type { GoalPeriod, GoalRange } from '../../shared/goal-period'

type CalendarPeriod = Exclude<Extract<GoalPeriod, string>, 'all'>

function calendarDay(timeZone: string, now: Date) {
  return toCalendarDate(fromDate(now, timeZone))
}

export function localDay(timeZone: string, now: Date): string {
  return calendarDay(timeZone, now).toString()
}

export function lastInstant(day: string, timeZone: string): string {
  const next = parseDate(day).add({ days: 1 }).toDate(timeZone)
  // Граница «по текущий момент» включительна, PostgreSQL хранит микросекунды.
  return new Date(next.getTime() - 1).toISOString().replace('.999Z', '.999999Z')
}

function calendarBounds(period: CalendarPeriod, day: CalendarDate) {
  switch (period) {
    case 'day': return { from: day, to: day }
    case 'week': return { from: startOfWeek(day, 'ru-RU', 'mon'), to: endOfWeek(day, 'ru-RU', 'mon') }
    case 'month': return { from: startOfMonth(day), to: endOfMonth(day) }
    case 'year': return { from: startOfYear(day), to: endOfYear(day) }
  }
}

function goalRange(from: CalendarDate, to: CalendarDate, today: CalendarDate): GoalRange {
  const range: GoalRange = { from: from.toString(), to: to.toString() }
  const firstRemaining = today.compare(from) < 0 ? from : today
  if (firstRemaining.compare(to) <= 0) {
    range.daysLeft = to.calendar.toJulianDay(to) - firstRemaining.calendar.toJulianDay(firstRemaining) + 1
  }
  return range
}

export function goalPeriods(period: GoalPeriod, timeZone: string, now: Date, count = 1): GoalRange[] {
  if (period === 'all') return [{}]

  const today = calendarDay(timeZone, now)
  if (typeof period !== 'string') return [goalRange(parseDate(period.from), parseDate(period.to), today)]

  const ranges: GoalRange[] = []
  let day = today
  for (let index = 0; index < count; index++) {
    const { from, to } = calendarBounds(period, day)
    ranges.push(goalRange(from, to, today))
    day = from.subtract({ days: 1 })
  }
  return ranges
}
