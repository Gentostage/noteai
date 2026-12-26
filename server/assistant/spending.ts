import { fromDate, toCalendarDate } from '@internationalized/date'
import { eq, inArray, sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import type { CostTotal, TurnUsage } from '../../shared/chat'
import { db } from '../db'
import { messages, modelRequests as requests } from '../db/schema'

export async function usageByMessage(pool: Pool, ids: string[]) {
  const result = new Map<string, TurnUsage>()
  if (!ids.length) return result
  const rows = await db(pool).select({
    id: messages.id,
    cost: sql<string | null>`case when count(*) = count(${requests.cost}) then sum(${requests.cost})::text end`,
    input: sql<number | null>`case when count(*) = count(${requests.input}) then sum(${requests.input})::int end`,
    cached: sql<number | null>`case when count(*) = count(${requests.cached}) then sum(${requests.cached})::int end`,
    output: sql<number | null>`case when count(*) = count(${requests.output}) then sum(${requests.output})::int end`,
    durationMs: sql<number | null>`coalesce(
      extract(epoch from (${messages.completedAt} - ${messages.startedAt})) * 1000,
      sum(${requests.durationMs})
    )::int`,
  }).from(requests).innerJoin(messages, eq(messages.id, requests.messageId))
    .where(inArray(requests.messageId, ids)).groupBy(messages.id)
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
