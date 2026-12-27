import { fromDate, parseDateTime, toCalendarDate } from '@internationalized/date'

export type PlannerDateTime = {
  day: string
  time: string
  instant?: number
}

export function plannerLocalTime(instant: number, timeZone: string): PlannerDateTime {
  const local = fromDate(new Date(instant), timeZone)
  const time = [local.hour, local.minute].map(value => String(value).padStart(2, '0')).join(':')
  // Точный момент сохраняет секунды и определяет, какой из повторившихся часов выбран.
  return { day: toCalendarDate(local).toString(), time, instant }
}

export function plannerInstant(value: PlannerDateTime, timeZone: string, defaultDay = ''): number | null {
  if (value.instant !== undefined) return value.instant
  if (!(value.day || defaultDay) || !value.time) return null
  try {
    return parseDateTime(`${value.day || defaultDay}T${value.time}`).toDate(timeZone, 'reject').getTime()
  }
  catch { return null }
}
