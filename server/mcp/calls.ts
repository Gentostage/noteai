import { lt, sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import { db } from '../db'
import { maintenanceActive } from '../db/maintenance'
import { agentCalls } from '../db/schema'

export type AgentCall = typeof agentCalls.$inferSelect
export type AgentCallOutcome = AgentCall['outcome']
export type AgentCallGap = NonNullable<AgentCall['gap']>

export interface AgentCallInput {
  keyId: string
  keyName: string
  tool: string
  startedAt: Date
  durationMs: number
  responseBytes: number
  outcome: AgentCallOutcome
  code?: string
  reason?: string
  collectionId?: string
  groupId?: string
  gap?: AgentCallGap
}

export const agentCallCutoff = sql`now() - interval '720 hours'`

export async function recordAgentCall(pool: Pool, input: AgentCallInput): Promise<void> {
  const { keyId, keyName, tool, startedAt, durationMs, responseBytes, outcome, code, reason, collectionId, groupId, gap } = input
  await db(pool).transaction(async tx => {
    // Не задерживаем уже выполненную команду при блокировке журнала.
    await tx.execute(sql`set local statement_timeout = '2s'`)
    await tx.insert(agentCalls).values({
      keyId, keyName, tool, startedAt, durationMs, responseBytes, outcome, code, reason, collectionId, groupId,
      gap: gap && { wanted: gap.wanted, workaround: gap.workaround },
    })
  })
}

export async function purgeAgentCalls(pool: Pool): Promise<void> {
  if (maintenanceActive(pool)) return
  await db(pool).delete(agentCalls).where(lt(agentCalls.startedAt, agentCallCutoff))
}
