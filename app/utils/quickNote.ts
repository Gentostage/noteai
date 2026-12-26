import { fromDate, toCalendarDate } from '@internationalized/date'

export function quickNoteDaysLeft(expiresAt: string | null, timeZone: string, now = new Date()): number {
  if (!expiresAt) return 0
  const expiry = new Date(expiresAt)
  if (!(expiry > now)) return 0

  const start = fromDate(now, timeZone)
  const end = fromDate(expiry, timeZone)
  const days = toCalendarDate(end).compare(toCalendarDate(start))
  return start.add({ days }).toDate() < expiry ? days + 1 : Math.max(1, days)
}

export function nextQuickNoteChange(expiresAt: string | null, timeZone: string, now: Date) {
  const days = quickNoteDaysLeft(expiresAt, timeZone, now)
  if (!expiresAt || !days) return Infinity
  const expiry = fromDate(new Date(expiresAt), timeZone)
  const next = expiry.subtract({ days: days - 1 }).toDate().getTime()
  // В повторяющийся час при переводе часов следующая метка может уже пройти.
  return next > now.getTime() ? next : now.getTime() + 60_000
}
