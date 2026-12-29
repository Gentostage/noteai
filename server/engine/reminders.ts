import { fromDate, Time, toCalendarDate, toCalendarDateTime } from '@internationalized/date'
import { sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import type { ChatScope } from '../../shared/chat'
import { entryPreview } from '../../shared/entry-links'
import type { DataChange } from '../../shared/live'
import { entryTitle } from '../../shared/planner'
import { reminderActionSchema, type ReminderPage } from '../../shared/reminders'
import { db, withTransaction, type Tx } from '../db'
import { entryReminders } from '../db/schema'
import { parse } from './errors'
import { scopeViolation } from './scope'

type Context = { pool: Pool, timeZone: string, now?: Date, scope?: ChatScope }
type Row = {
  id: string, title: string, preview: string, done: false | null, version: number, reminderVersion: number,
  startAt: string | null, startDate: string | null, started: boolean, dueAt: string,
}

// Минута и час — прошедшее время. За день — то же местное время накануне, в том числе при переводе часов.
async function scheduled(tx: Tx, now: Date, zone: string, since?: Date) {
  const at = sql`${now.toISOString()}::timestamptz`
  const { rows } = await tx.execute<Row>(sql`
    with planned as (
      select e.id, e.reminder_version, e.reminder_set_at, e.expires_at, r.handled_at, r.snoozed_until,
        coalesce(e.start_at, (e.start_date + time '09:00') at time zone ${zone}) as begins_at,
        case
          when e.reminder = 'eve' then (e.start_date - 1 + time '18:00') at time zone ${zone}
          when e.reminder = '1d' then ((e.start_at at time zone ${zone}) - interval '1 day') at time zone ${zone}
          else e.start_at - case e.reminder
            when 'start' then interval '0'
            when '5m' then interval '5 minutes'
            when '30m' then interval '30 minutes'
            when '1h' then interval '1 hour'
            else interval '15 minutes' end
        end as preferred_at
      from app.entries e left join app.entry_reminders r
        on r.entry_id = e.id and r.reminder_version = e.reminder_version
      where e.area = 'planner' and not e.archived and e.done is not true and e.reminder is distinct from 'off'
        and (e.start_date is not null or e.start_at is not null) and (e.expires_at is null or e.expires_at > ${at})
    ), schedule as (
      select id, reminder_version, expires_at, handled_at, begins_at,
        -- При поздней записи остаётся только будущее начало. Ручная отсрочка действует и после него.
        coalesce(snoozed_until, case
          when begins_at <= reminder_set_at then null
          when preferred_at is null or preferred_at <= reminder_set_at then begins_at
          else preferred_at end) as due_at
      from planned
    ), pending as (
      select id, reminder_version, begins_at, due_at from schedule
      where due_at is not null and (handled_at is null or due_at > handled_at) and (expires_at is null or due_at < expires_at)
        and not exists (select 1 from app.restorations where created_at >= due_at)
    ), page as (
      select * from pending where due_at <= ${at} ${since ? sql`and due_at >= ${since.toISOString()}::timestamptz` : sql``}
      union all
      (select * from pending where due_at > ${at} order by due_at limit 1)
    )
    select e.id, e.title, left(e.body, 520) as preview, e.done, e.version, p.reminder_version as "reminderVersion",
      e.start_at::text as "startAt", e.start_date::text as "startDate", p.due_at::text as "dueAt",
      p.begins_at <= ${at} as started
    from page p join app.entries e on e.id = p.id order by p.due_at, e.position, e.id`)
  const future = rows.at(-1)
  const nextAt = future && Date.parse(future.dueAt) > now.getTime() ? new Date(future.dueAt).toISOString() : null
  if (nextAt) rows.pop()
  const items = rows.map(({ preview, dueAt, startAt, ...entry }) => ({
    ...entry,
    title: entryTitle({ title: entry.title, preview: entryPreview(preview) }),
    startAt: startAt && new Date(startAt).toISOString(),
    dueAt: new Date(dueAt).toISOString(),
    // Только у этого показа. Повтор старой кнопки не действует даже после следующей отсрочки.
    clientId: `${entry.id}:${entry.reminderVersion}:${Date.parse(dueAt)}`,
  }))
  return { items, serverNow: now.toISOString(), nextAt }
}

// Карточки объединяют все метки. Из чата доступна только настройка через changeEntries.
export async function readReminders({ pool, timeZone, now, scope, since }: Context & { since?: Date }): Promise<ReminderPage> {
  if (scope) scopeViolation()
  // Фоновому чтению хватает снимка одного SELECT. FOR SHARE на каталоге
  // мог бы помешать восстановлению архива с FOR UPDATE NOWAIT.
  if (since) return db(pool).transaction(async tx => {
    await tx.execute(sql`set local statement_timeout = '5s'`)
    return scheduled(tx, now ?? new Date(), timeZone, since)
  }, { accessMode: 'read only' })
  return withTransaction(pool, tx => scheduled(tx, now ?? new Date(), timeZone), 'read')
}

export async function respondToReminders(input: unknown, { pool, timeZone, now, onCommit, scope }: Context & {
  onCommit?: (change: DataChange) => void,
}) {
  if (scope) scopeViolation()
  const { action, clientIds } = parse(reminderActionSchema, input)
  const requested = new Set(clientIds)
  const changed = await withTransaction(pool, async (tx) => {
    const current = now ?? new Date()
    const { items } = await scheduled(tx, current, timeZone)
    const active = items.filter(item => requested.has(item.clientId))
    if (!active.length) return false
    const until = action === 'dismiss' ? null : action === 'tomorrow'
      ? toCalendarDateTime(toCalendarDate(fromDate(current, timeZone)).add({ days: 1 }), new Time(9)).toDate(timeZone)
      : new Date(current.getTime() + (action === '10m' ? 10 : 60) * 60_000)
    const state = { handledAt: current.toISOString(), snoozedUntil: until?.toISOString() ?? null }
    await tx.insert(entryReminders).values(active.map(item => ({
      entryId: item.id, reminderVersion: item.reminderVersion, ...state,
    }))).onConflictDoUpdate({ target: [entryReminders.entryId, entryReminders.reminderVersion], set: state })
    return true
  })
  if (changed) onCommit?.({ targets: ['reminders'] })
  return { changed }
}
