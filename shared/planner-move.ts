import { fromDate, parseDate, toCalendarDate, toCalendarDateTime, toTime } from '@internationalized/date'
import { z } from 'zod'
import type { EntryPeriod } from './planner'

export type MoveTarget =
  | { kind: 'date', date: string, overdueAt?: string }
  | { kind: 'allDay', date: string }
  | { kind: 'undated' }
  | { kind: 'time', startAt: string }
  | { kind: 'resize', endAt: string }

const minute = 60_000
const emptyPeriod: EntryPeriod = { startDate: null, endDate: null, startAt: null, endAt: null }
const daySchema = z.iso.date().refine(day => !day.startsWith('0000-'))
const timeSchema = z.union([z.iso.datetime({ offset: true }), z.iso.datetime({ offset: true, precision: -1 })])
export const outsidePlannerCalendar = 'Дата выходит за пределы календаря.'
export const missingPlannerTime = 'После перевода часов такого местного времени нет. Выберите другое время.'

export function localDay(at: string | number, timeZone: string) {
  return toCalendarDate(fromDate(new Date(at), timeZone)).toString()
}

export function daysBetween(left: string, right: string) {
  return (Date.parse(right) - Date.parse(left)) / 86_400_000
}

export function shiftedDay(day: string, days: number) {
  const shifted = parseDate(day).add({ days }).toString()
  return daysBetween(day, shifted) === days ? shifted : null
}

export function localStartOnDay(at: string, day: string, timeZone: string) {
  const original = new Date(at)
  const source = fromDate(original, timeZone)
  const local = toCalendarDateTime(parseDate(day), toTime(source))
  // На том же дне сохраняем выбранный момент в повторившемся часу.
  const moved = toCalendarDate(source).toString() === day ? original : local.toDate(timeZone)
  const matches = local.compare(toCalendarDateTime(fromDate(moved, timeZone))) === 0
  return { local, instant: matches ? moved.getTime() : null }
}

export function plannerInstantString(at: number) {
  const date = new Date(at)
  return date.getUTCFullYear() >= 1 && date.getUTCFullYear() <= 9999 ? date.toISOString() : null
}

function exactTime(at: string) {
  if (!timeSchema.safeParse(at).success) throw new Error('Укажите точное время со смещением.')
  return Date.parse(at)
}

function timeString(at: number) {
  const result = plannerInstantString(at)
  if (!result) throw new Error(outsidePlannerCalendar)
  return result
}

function timePeriod(before: EntryPeriod, start: number): EntryPeriod {
  const end = before.startAt
    ? before.endAt && timeString(start + Date.parse(before.endAt) - Date.parse(before.startAt))
    : timeString(start + 60 * minute)
  return { ...emptyPeriod, startAt: timeString(start), endAt: end }
}

function dayPeriod(before: EntryPeriod, date: string, timeZone: string): EntryPeriod {
  let span = 0
  if (before.startAt && before.endAt) {
    const start = Date.parse(before.startAt)
    const end = Date.parse(before.endAt)
    // Интервал до полуночи занимает предыдущий день. Момент на 00:00 принадлежит новому дню.
    span = daysBetween(localDay(start, timeZone), localDay(end > start ? end - 1 : end, timeZone))
  }
  else if (before.startDate && before.endDate) span = daysBetween(before.startDate, before.endDate)
  const endDate = span || before.endDate ? shiftedDay(date, span) : null
  if ((span || before.endDate) && !endDate) throw new Error(outsidePlannerCalendar)
  return { ...emptyPeriod, startDate: date, endDate }
}

export function movePeriod(before: EntryPeriod, target: MoveTarget, timeZone: string): EntryPeriod {
  if (target.kind === 'undated') return { ...emptyPeriod }
  if (target.kind === 'time') return timePeriod(before, exactTime(target.startAt))
  if (target.kind === 'resize') {
    if (!before.startAt) throw new Error('Для изменения длительности укажите время начала.')
    const end = Math.max(exactTime(target.endAt), Date.parse(before.startAt) + 15 * minute)
    return { ...emptyPeriod, startAt: before.startAt, endAt: timeString(end) }
  }

  if (!daySchema.safeParse(target.date).success) throw new Error('Выберите корректную дату.')
  if (target.kind === 'allDay' || !before.startAt) return dayPeriod(before, target.date, timeZone)

  const { local, instant } = localStartOnDay(before.startAt, target.date, timeZone)
  if (target.overdueAt !== undefined) {
    const now = exactTime(target.overdueAt)
    const passed = instant === null
      ? local.compare(toCalendarDateTime(fromDate(new Date(now), timeZone))) < 0
      : instant < now
    if (passed) return dayPeriod(before, target.date, timeZone)
  }
  if (instant === null) throw new Error(missingPlannerTime)
  return timePeriod(before, instant)
}
