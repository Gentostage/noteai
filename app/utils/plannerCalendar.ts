import { endOfMonth, endOfWeek, fromDate, parseDate, startOfMonth, startOfWeek, toCalendarDate, today, type CalendarDate } from '@internationalized/date'
import type { EntryPeriod } from '../../shared/planner'

export const calendarLocale = 'ru-RU'

export function calendarWeekStart(day: CalendarDate) {
  return startOfWeek(day, calendarLocale, 'mon')
}

export function calendarWeekEnd(day: CalendarDate) {
  return endOfWeek(day, calendarLocale, 'mon')
}

export function calendarGrid(day: CalendarDate, desktop: boolean) {
  const first = calendarWeekStart(desktop ? startOfMonth(day) : day)
  const last = calendarWeekEnd(desktop ? endOfMonth(day) : day)
  const weeks: CalendarDate[][] = []
  for (let start = first; ; start = start.add({ weeks: 1 })) {
    const week: CalendarDate[] = []
    weeks.push(week)
    for (let index = 0; index < 7; index++) {
      const date = start.add({ days: index })
      week.push(date)
      if (date.compare(last) === 0) return { weeks, first, last }
    }
  }
}

const calendarDate = new Intl.DateTimeFormat(calendarLocale, { timeZone: 'UTC', day: 'numeric', month: 'short' })
const calendarDateWithYear = new Intl.DateTimeFormat(calendarLocale, {
  timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric',
})

export function calendarTime(timeZone: string) {
  return new Intl.DateTimeFormat(calendarLocale, { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
}

export function calendarPeriod(period: EntryPeriod, time: Intl.DateTimeFormat, headingDay?: string) {
  const year = headingDay?.slice(0, 4) || String(today(time.resolvedOptions().timeZone).year)
  const { startAt, endAt, startDate, endDate } = period
  if (startAt || endAt) {
    const zone = time.resolvedOptions().timeZone
    const localDay = (instant: Date) => toCalendarDate(fromDate(instant, zone))
    const start = startAt ? new Date(startAt) : null
    const end = endAt ? new Date(endAt) : null
    const sameHeadingDay = (!start || localDay(start).toString() === headingDay) && (!end || localDay(end).toString() === headingDay)
    const format = (instant: Date) => {
      if (sameHeadingDay) return time.format(instant)
      const day = localDay(instant)
      const formatDate = day.year === Number(year) ? calendarDate : calendarDateWithYear
      return `${formatDate.format(day.toDate('UTC'))}, ${time.format(instant)}`
    }
    if (!start) return end ? `до ${format(end)}` : ''
    if (!end || start.getTime() === end.getTime()) return format(start)
    const sameDay = localDay(start).compare(localDay(end)) === 0
    return `${format(start)}–${sameDay ? time.format(end) : format(end)}`
  }
  const first = startDate ?? endDate
  const last = endDate ?? startDate
  if (!first || !last || (first === headingDay && last === headingDay)) return ''
  const format = first.slice(0, 4) === year && last.slice(0, 4) === year
    ? calendarDate : calendarDateWithYear
  return format.formatRange(parseDate(first).toDate('UTC'), parseDate(last).toDate('UTC'))
}
