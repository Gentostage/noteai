import { sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import type { AgentCallPage, AgentCallView, AgentFilter } from '../../shared/agent-calls'
import { withTransaction } from '../db'
import { agentCalls, changeGroups, collections } from '../db/schema'
import { agentCallCutoff } from './calls'
import { issueRows, toolTitle } from './issues'

type Page = { id?: string, issue?: string, filter?: AgentFilter, before?: string }
type Row = Omit<AgentCallView, 'title' | 'startedAt'> & { startedAt: Date | string }

export function agentCallPage(pool: Pool, { id, filter, before, issue }: Page): Promise<AgentCallPage> {
  const limit = 50
  return withTransaction(pool, async tx => {
    const { rows } = await tx.execute<Row>(sql`
      select a.id, a.key_name as "keyName", a.tool, a.started_at as "startedAt",
        a.duration_ms as "durationMs", a.response_bytes as "responseBytes", a.outcome, a.code, a.reason,
        a.gap, t.name as "collectionName", a.group_id as "groupId",
        case when g.id is null or g.undo_of is not null then null
          when exists (select 1 from ${changeGroups} u where u.undo_of = g.id) then 'undone'
          else 'available' end as undo
      from ${agentCalls} a
      left join ${collections} t on t.id = a.collection_id
      left join ${changeGroups} g on g.id = a.group_id
      where a.started_at >= ${agentCallCutoff}
      ${id ? sql`and a.id = ${id}` : sql``}
      ${issue ? sql`and a.id in (select call_id from (${issueRows}) i where i.issue_id = ${issue})` : sql``}
      ${filter === 'writes' ? sql`and a.group_id is not null` : sql``}
      ${filter === 'errors' ? sql`and a.outcome <> 'ok'` : sql``}
      ${filter === 'slow' ? sql`and a.duration_ms > 1000` : sql``}
      ${before ? sql`and (a.started_at,a.id) < (select started_at,id from ${agentCalls} where id = ${before})` : sql``}
      order by a.started_at desc, a.id desc limit ${limit + 1}`)
    return {
      items: rows.slice(0, limit).map(row => ({
        ...row, startedAt: new Date(row.startedAt).toISOString(), title: toolTitle(row.tool),
      })),
      nextBefore: rows.length > limit ? rows[limit - 1]!.id : null,
    }
  }, 'read')
}
