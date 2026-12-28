import { fromDate, toCalendarDate } from '@internationalized/date'
import { sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import type { CostTotal, TurnUsage } from '../../shared/chat'
import { db } from '../db'
import { messages, modelRequests as requests } from '../db/schema'

export async function usageByMessage(pool: Pool, ids: string[]) {
  const result = new Map<string, TurnUsage>()
  if (!ids.length) return result
  // Диктовка тарифицируется по времени. Союз запросов не умножает её цену
  // на число шагов модели и не добавляет вымышленных токенов.
  const { rows } = await db(pool).execute<{ id: string } & TurnUsage>(sql`
    with charges as (
      select message_id, cost, input, cached, output, duration_ms, true as tokens
      from app.model_requests where message_id = any(${sql.param(ids)}::uuid[])
      union all
      select message_id, cost, null, null, null, null, false
      from app.transcriptions where message_id = any(${sql.param(ids)}::uuid[])
    )
    select m.id, case when count(*) = count(cost) then sum(cost)::text end as cost,
      case when count(*) filter (where tokens) = count(input) then sum(input)::int end as input,
      case when count(*) filter (where tokens) = count(cached) then sum(cached)::int end as cached,
      case when count(*) filter (where tokens) = count(output) then sum(output)::int end as output,
      coalesce(extract(epoch from (m.completed_at - m.started_at)) * 1000,
        sum(duration_ms))::int as "durationMs"
    from charges join app.messages m on m.id = message_id group by m.id
  `)
  for (const { id, ...usage } of rows) result.set(id, usage)
  return result
}

export function localDay(date: Date, timeZone: string) {
  return toCalendarDate(fromDate(date, timeZone)).toString()
}

export async function spending(pool: Pool, dates: string[], timeZone: string, now: Date) {
  const start = localDay(now, timeZone).slice(0, 7) + '-01'
  const days: Record<string, CostTotal> = {}
  for (const day of dates) days[day] = { cost: null, unknown: false }
  const month = { start, total: { cost: null, unknown: false } as CostTotal }
  // Одна дата у всего хода. Пагинация не должна менять сумму дня и месяца.
  const totals = sql`sum(cost)::text as cost, coalesce(bool_or(cost is null), false) as unknown`
  const { rows } = await db(pool).execute<{ day: string | null } & CostTotal>(sql`
    with costs as (
      select (${messages.createdAt} at time zone ${timeZone})::date as day, ${requests.cost} as cost
      from ${requests} join ${messages} on ${messages.id} = ${requests.messageId}
      where ${messages.status} <> 'processing'
      union all
      select (coalesce(m.created_at, t.started_at) at time zone ${timeZone})::date, t.cost
      from app.transcriptions t left join app.messages m on m.id = t.message_id
      where t.outcome <> 'pending'
    )
    select day::text, ${totals} from costs
      where day = any(${sql.param(Object.keys(days))}::date[]) group by day
    union all
    select null, ${totals} from costs
      where day >= ${start}::date and day < ${start}::date + interval '1 month'
  `)
  for (const { day, ...total } of rows) {
    if (day === null) month.total = total
    else days[day] = total
  }
  return { days, month }
}
