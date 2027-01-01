import { fromDate, parseDate, toCalendarDate } from '@internationalized/date'
import type { EntryArea, EntryCommand, EntryPeriod } from '../../shared/planner'
import { effectiveReminder, reminderOptions } from '../../shared/reminders'
import type { PlannerEntry } from '../db/schema'
import { invalidEntry } from './entry-content'
import { entryTime } from './entry-life'

type Content = Extract<EntryCommand, { op: 'create' | 'update' }>
export type EntryShift = { days: number, elapsed?: number }

export function localDay(at: string, timeZone: string) {
  return toCalendarDate(fromDate(new Date(at), timeZone)).toString()
}

function daysBetween(left: string, right: string) {
  return (Date.parse(right) - Date.parse(left)) / 86_400_000
}

function addTime(at: string, elapsed: number) {
  const date = new Date(Date.parse(at) + elapsed)
  if (!(date.getUTCFullYear() >= 1 && date.getUTCFullYear() <= 9999)) {
    invalidEntry('Дата выходит за пределы календаря.', null, 'дата вне календаря')
  }
  return date.toISOString()
}

function moveDate(day: string, days: number) {
  const shifted = parseDate(day).add({ days }).toString()
  if (daysBetween(day, shifted) !== days) invalidEntry('Дата выходит за пределы календаря.', null, 'дата вне календаря')
  return shifted
}

function moveTime(at: string, shift: EntryShift, timeZone: string) {
  if (shift.elapsed !== undefined) return addTime(at, shift.elapsed)
  const local = fromDate(new Date(at), timeZone)
  const moved = local.add({ days: shift.days })
  if (local.hour !== moved.hour || local.minute !== moved.minute) {
    invalidEntry('После перевода часов такого местного времени нет. Выберите другое время.', 'shiftDays', 'неверное местное время')
  }
  if (daysBetween(toCalendarDate(local).toString(), toCalendarDate(moved).toString()) !== shift.days) {
    invalidEntry('Дата выходит за пределы календаря.', null, 'дата вне календаря')
  }
  return moved.toAbsoluteString()
}

export function shiftedPeriod(before: EntryPeriod, shift: EntryShift, timeZone: string): EntryPeriod {
  return {
    startDate: before.startDate && moveDate(before.startDate, shift.days),
    endDate: before.endDate && moveDate(before.endDate, shift.days),
    startAt: before.startAt && moveTime(before.startAt, shift, timeZone),
    endAt: before.endAt && moveTime(before.endAt, shift, timeZone),
  }
}

function timeShift(from: string, to: string, timeZone: string): EntryShift {
  const days = daysBetween(localDay(from, timeZone), localDay(to, timeZone))
  const elapsed = Date.parse(to) - Date.parse(from)
  // Одинаковое местное начало в другой день означает календарный перенос даже при переходе часов.
  if (days && fromDate(new Date(from), timeZone).add({ days }).toDate().getTime() === Date.parse(to)) {
    return { days }
  }
  return { days, elapsed }
}

export function entryPeriod(cmd: Content, before: EntryPeriod | null, timeZone: string): { period: EntryPeriod, shift?: EntryShift } {
  if (cmd.op === 'update' && before && (cmd.shiftDays !== undefined || cmd.shiftMinutes !== undefined)) {
    const field = cmd.shiftDays !== undefined ? 'shiftDays' : 'shiftMinutes'
    if ((cmd.shiftDays !== undefined && cmd.shiftMinutes !== undefined) || cmd.startAt !== undefined || cmd.endAt !== undefined
      || cmd.startDate !== undefined || cmd.endDate !== undefined || cmd.durationMinutes !== undefined || cmd.extendMinutes !== undefined) {
      invalidEntry('Укажите один сдвиг отдельно от новых границ и длительности.', field, 'несовместимые параметры переноса')
    }
    if (!before.startAt && !before.startDate) invalidEntry('У записи нет даты для переноса.', field, 'нужна дата')
    let shift: EntryShift
    if (cmd.shiftMinutes !== undefined) {
      if (!before.startAt) invalidEntry('Для сдвига в минутах укажите время начала.', field, 'нужно время начала')
      const elapsed = cmd.shiftMinutes * 60_000
      const end = addTime(before.startAt, elapsed)
      shift = { elapsed, days: daysBetween(localDay(before.startAt, timeZone), localDay(end, timeZone)) }
    }
    else shift = { days: cmd.shiftDays! }
    if (!(shift.elapsed ?? shift.days)) invalidEntry('Укажите ненулевой сдвиг.', field, 'нулевой сдвиг')
    return { period: shiftedPeriod(before, shift, timeZone), shift }
  }

  const startDate = cmd.startDate === undefined ? before?.startDate ?? null : cmd.startDate
  let endDate = cmd.endDate === undefined ? before?.endDate ?? null : cmd.endDate
  const startAt = cmd.startAt === undefined ? before?.startAt ?? null : entryTime(cmd.startAt, timeZone, 'startAt')
  let endAt = cmd.endAt === undefined ? before?.endAt ?? null : entryTime(cmd.endAt, timeZone, 'endAt')
  const extend = cmd.op === 'update' ? cmd.extendMinutes : undefined
  if (extend !== undefined || cmd.durationMinutes !== undefined) {
    if (!startAt || cmd.endAt != null || (extend !== undefined && (cmd.durationMinutes !== undefined || cmd.startAt !== undefined))) {
      invalidEntry('Укажите время начала и одну длительность или продлите существующую запись без замены её границ.',
        extend !== undefined ? 'extendMinutes' : 'durationMinutes', 'несовместимые границы периода')
    }
    endAt = extend !== undefined ? addTime(before?.endAt ?? startAt, extend * 60_000)
      : addTime(startAt, cmd.durationMinutes! * 60_000)
  }

  let shift: EntryShift | undefined
  // Правка одной границы меняет длительность. При переносе только за начало сохраняем прежний интервал.
  if (before?.startDate && startDate && before.startDate !== startDate) {
    const days = daysBetween(before.startDate, startDate)
    if (before.endDate && cmd.endDate === undefined) endDate = moveDate(before.endDate, days)
    if (daysBetween(before.endDate ?? before.startDate, endDate ?? startDate) === days) shift = { days }
  }
  if (before?.startAt && startAt && Date.parse(before.startAt) !== Date.parse(startAt)) {
    const delta = timeShift(before.startAt, startAt, timeZone)
    if (before.endAt && cmd.endAt === undefined && cmd.durationMinutes === undefined) endAt = moveTime(before.endAt, delta, timeZone)
    const oldEnd = before.endAt ?? before.startAt
    const newEnd = Date.parse(endAt ?? startAt)
    if (newEnd === Date.parse(moveTime(oldEnd, delta, timeZone))
      || newEnd - Date.parse(oldEnd) === Date.parse(startAt) - Date.parse(before.startAt)) shift = delta
  }
  if ((startDate && startAt) || (endDate && !startDate) || (endAt && !startAt)) {
    invalidEntry('Выберите даты без времени или укажите начало и конец со временем. Очистите прежний вид даты.',
      startDate && startAt ? 'startAt' : endDate ? 'endDate' : 'endAt', 'несовместимые границы периода')
  }
  if ((endDate && startDate && endDate < startDate) || (endAt && startAt && Date.parse(endAt) < Date.parse(startAt))) {
    invalidEntry('Конец периода не может быть раньше начала.', endDate ? 'endDate' : 'endAt', 'конец раньше начала')
  }
  return { period: { startDate, endDate, startAt, endAt }, shift }
}

export function reminderFor(cmd: Content, period: EntryPeriod, area: EntryArea, before?: PlannerEntry) {
  const setting = cmd.reminder === undefined ? before?.reminder : cmd.reminder
  if (!setting) return null
  if (area !== 'planner') invalidEntry('Напоминание можно установить только у записи ежедневника.', 'reminder', 'только для ежедневника')
  if (setting === 'off') return setting
  if ((period.startAt || period.startDate) && reminderOptions(!!period.startAt).includes(setting)) return setting
  if (cmd.reminder === undefined) return null
  if (!period.startAt && !period.startDate) invalidEntry('Для напоминания укажите дату записи.', 'reminder', 'нужна дата')
  invalidEntry(period.startAt ? 'Для записи со временем выберите срок относительно начала.'
    : 'Для записи без времени выберите утро этого дня или вечер накануне.', 'reminder', 'срок не подходит к виду даты')
}

export function rescheduled(before: PlannerEntry, after: PlannerEntry) {
  return before.startDate !== after.startDate
    || (before.startAt && Date.parse(before.startAt)) !== (after.startAt && Date.parse(after.startAt))
    || effectiveReminder(before.reminder, !!before.startAt) !== effectiveReminder(after.reminder, !!after.startAt)
}
