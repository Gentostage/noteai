import { fromDate, parseDate, parseDateTime, toCalendarDate } from '@internationalized/date'
import { sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import { entryLines } from '../../shared/planner'
import { withTransaction } from '../db'
import { entries, type PlannerEntry } from '../db/schema'
import { archiveUntil } from './entry-read'
import { invalidEntry } from './entry-content'

export function entryTime(value: string | null, timeZone: string, field: 'startAt' | 'endAt') {
  if (!value) return null
  try {
    const date = /(?:Z|[+-]\d\d:\d\d)$/.test(value) ? new Date(value) : parseDateTime(value).toDate(timeZone, 'reject')
    return date.toISOString()
  }
  catch {
    invalidEntry('Проверьте время в своём часовом поясе или укажите точное смещение.', field, 'неверное местное время')
  }
}

export function quickExpiry(row: Pick<PlannerEntry, 'body' | 'checkedLines' | 'done' | 'startAt' | 'endAt' | 'startDate' | 'endDate'>,
  now: Date, timeZone: string, restore = false) {
  const local = fromDate(now, timeZone)
  const complete = row.done || (row.checkedLines?.length && row.checkedLines.length === entryLines(row.body).length)
  const normal = complete && !restore ? toCalendarDate(local).add({ days: 1 }).toDate(timeZone) : local.add({ days: 7 }).toDate()
  const date = row.endDate ?? row.startDate
  const at = row.endAt ?? row.startAt
  const lastDay = date ? parseDate(date) : at ? toCalendarDate(fromDate(new Date(at), timeZone)) : null
  const after = lastDay?.add({ days: 1 }).toDate(timeZone)
  return (after && after > normal ? after : normal).toISOString()
}

// Архив определяется сроком при чтении, без фонового перехода в полночь.
// Снимки остаются квитанциями для повторных запросов, но больше не содержат текста.
export async function clearExpiredEntries({ pool, timeZone, now = new Date() }: {
  pool: Pool, timeZone: string, now?: Date,
}) {
  const at = now.toISOString()
  return withTransaction(pool, async (tx) => {
    const { rows } = await tx.execute<{ count: number }>(sql`
      with expired as (
        update ${entries} set title = '', body = '', checked_lines = null, cleared_at = ${at}::timestamptz,
          archived = true, version = version + 1
        where expires_at is not null and cleared_at is null and ${archiveUntil(timeZone)} <= ${at}::timestamptz
        returning id
      ), unlinked as (
        delete from app.entry_links where source_id in (select id from expired)
      ), cleared as (
        select id::text as id, jsonb_build_object('title', '', 'body', '', 'checkedLines', null, 'clearedAt', ${at}::text) as mask
        from expired
      ), scrubbed as (
        update app.journal j set before = j.before || c.mask, after = j.after || c.mask
        from cleared c where j.kind = 'entry' and j.after->>'id' = c.id
      )
      select count(*)::int as count from expired`)
    return rows[0]!.count
  })
}
