import type { EntryArea, EntryCommand, EntryPeriod } from '../../shared/planner'
import { daysBetween, localDay, localStartOnDay, missingPlannerTime, outsidePlannerCalendar, plannerInstantString, shiftedDay } from '../../shared/planner-move'
import { effectiveReminder, reminderOptions } from '../../shared/reminders'
import type { PlannerEntry } from '../db/schema'
import { invalidEntry } from './entry-content'
import { entryTime } from './entry-life'

type Content = Extract<EntryCommand, { op: 'create' | 'update' }>
export type EntryShift = { days: number, elapsed?: number }

export { localDay }

function checkedTime(at: number) {
  const result = plannerInstantString(at)
  if (!result) invalidEntry(outsidePlannerCalendar, null, 'дата вне календаря')
  return result
}

function moveDate(day: string, days: number) {
  const shifted = shiftedDay(day, days)
  if (!shifted) invalidEntry(outsidePlannerCalendar, null, 'дата вне календаря')
  return shifted
}

function moveTime(at: string, shift: EntryShift, timeZone: string) {
  if (shift.elapsed !== undefined) return Date.parse(at) + shift.elapsed
  const day = moveDate(localDay(at, timeZone), shift.days)
  const { instant } = localStartOnDay(at, day, timeZone)
  if (instant === null) invalidEntry(missingPlannerTime, 'shiftDays', 'неверное местное время')
  return instant
}

export function shiftedPeriod(before: EntryPeriod, shift: EntryShift, timeZone: string): EntryPeriod {
  const start = before.startAt ? moveTime(before.startAt, shift, timeZone) : null
  return {
    startDate: before.startDate && moveDate(before.startDate, shift.days),
    endDate: before.endDate && moveDate(before.endDate, shift.days),
    startAt: start === null ? null : checkedTime(start),
    endAt: start === null || !before.endAt ? null : checkedTime(start + Date.parse(before.endAt) - Date.parse(before.startAt!)),
  }
}

function timeShift(from: string, to: string, timeZone: string): EntryShift {
  const day = localDay(to, timeZone)
  const days = daysBetween(localDay(from, timeZone), day)
  const elapsed = Date.parse(to) - Date.parse(from)
  // Одинаковое местное начало в другой день означает календарный перенос даже при переходе часов.
  if (days && localStartOnDay(from, day, timeZone).instant === Date.parse(to)) {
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
      const end = checkedTime(Date.parse(before.startAt) + elapsed)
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
    endAt = extend !== undefined ? checkedTime(Date.parse(before?.endAt ?? startAt) + extend * 60_000)
      : checkedTime(Date.parse(startAt) + cmd.durationMinutes! * 60_000)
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
    const oldEnd = before.endAt ?? before.startAt
    const sameDuration = Date.parse(startAt) + Date.parse(oldEnd) - Date.parse(before.startAt)
    if (before.endAt && cmd.endAt === undefined && cmd.durationMinutes === undefined) endAt = checkedTime(sameDuration)
    const oldEndDay = delta.elapsed === undefined && shiftedDay(localDay(oldEnd, timeZone), delta.days)
    const newEnd = Date.parse(endAt ?? startAt)
    if (newEnd === sameDuration || (oldEndDay && localStartOnDay(oldEnd, oldEndDay, timeZone).instant === newEnd)) shift = delta
  }
  if ((startDate && startAt) || (endDate && !startDate) || (endAt && !startAt)) {
    invalidEntry('Выберите даты без времени или укажите начало и конец со временем. Очистите прежний вид даты.',
      startDate && startAt ? 'startAt' : endDate ? 'endDate' : 'endAt', 'несовместимые границы периода')
  }
  if ((endDate && startDate && endDate < startDate) || (endAt && startAt && Date.parse(endAt) < Date.parse(startAt))) {
    invalidEntry('Конец периода не может быть раньше начала.', endDate ? 'endDate' : 'endAt', 'конец раньше начала')
  }
  if ((before?.startDate && startAt) || (before?.startAt && startDate)) {
    const from = before.startDate ?? localDay(before.startAt!, timeZone)
    const to = startDate ?? localDay(startAt!, timeZone)
    const days = daysBetween(from, to)
    if (days) shift = { days }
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
