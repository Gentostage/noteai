import { fromDate, parseDateTime, toCalendarDate } from '@internationalized/date'
import { z } from 'zod'

const isoDate = z.iso.date()
const isoDateTime = z.iso.datetime({ offset: true })
const dayFirst = /^(\d{2})\.(\d{2})\.(\d{4})$/u
const withTime = /^(\S+)[T ](\d{2}:\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?(?: ?(Z|[+-]\d{2}:\d{2}))?$/u

export function dateFromText(text: string) {
  const normalized = text.replace(dayFirst, '$3-$2-$1')
  // PostgreSQL хранит годы до и после нашей эры, года 0000 в нём нет.
  return !normalized.startsWith('0000-') && isoDate.safeParse(normalized).success ? normalized : null
}

export function dateTimeFromText(text: string, timeZone: string) {
  const parts = withTime.exec(text)
  const day = dateFromText(parts?.[1] ?? text)
  if (!day) return null
  const wholeSecond = `${day}T${parts?.[2] ?? '00:00'}:${parts?.[3] ?? '00'}`
  const offset = parts?.[5]
  if (!isoDateTime.safeParse(wholeSecond + (offset ?? 'Z')).success) return null
  try {
    const instant = offset ? new Date(wholeSecond + offset) : parseDateTime(wholeSecond).toDate(timeZone, 'reject')
    const utc = instant.toISOString()
    if (!dateFromText(utc.slice(0, 10))) return null
    // Date переводит целые секунды. Дробь переносим отдельно, чтобы сохранить микросекунды.
    return `${utc.slice(0, -5)}.${parts?.[4] ?? '000'}Z`
  }
  catch { return null }
}

export function dateFromDateTime(text: string, timeZone: string) {
  if (!isoDateTime.safeParse(text).success) return null
  try {
    const localDate = toCalendarDate(fromDate(new Date(text), timeZone))
    return localDate.era === 'AD' ? dateFromText(localDate.toString()) : null
  }
  catch { return null }
}
