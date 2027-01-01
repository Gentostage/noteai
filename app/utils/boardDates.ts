import { parseDate } from '@internationalized/date'

const shortDate = new Intl.DateTimeFormat('ru-RU', { timeZone: 'UTC', day: 'numeric', month: 'short' })

export function boardDueLabel(date: string, today: string) {
  if (date === today) return 'сегодня'
  const day = parseDate(today)
  if (date === day.add({ days: 1 }).toString()) return 'завтра'
  if (date === day.subtract({ days: 1 }).toString()) return 'вчера'
  return shortDate.format(parseDate(date).toDate('UTC')).replace(/\.$/, '')
}
