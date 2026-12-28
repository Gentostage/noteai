import { and, eq, lt } from 'drizzle-orm'
import type { Pool } from 'pg'
import { db } from '../db'
import { modelRequests, transcriptions } from '../db/schema'
import { pricingFor, requestCost } from './pricing'
import type { ModelInput } from './provider'

export function trackModelRequests(pool: Pool, messageId: string): NonNullable<ModelInput['beginRequest']> {
  const database = db(pool)
  return async ({ model, startedAt }) => {
    const pricing = pricingFor(model)
    const [request] = await database.insert(modelRequests).values({ messageId, model, startedAt, pricing })
      .returning({ id: modelRequests.id })
    return async ({ outcome, durationMs, usage }) => {
      await database.update(modelRequests).set({ ...usage, outcome, durationMs, cost: requestCost(pricing, usage) })
        .where(and(eq(modelRequests.id, request!.id), eq(modelRequests.outcome, 'pending')))
    }
  }
}

const processStart = new Date(Date.now() - process.uptime() * 1000)

export async function interruptModelRequests(pool: Pool): Promise<void> {
  await db(pool).update(modelRequests).set({ outcome: 'interrupted' }).where(eq(modelRequests.outcome, 'pending'))
  await db(pool).update(transcriptions).set({ outcome: 'interrupted' })
    .where(and(eq(transcriptions.outcome, 'pending'), lt(transcriptions.startedAt, processStart)))
}
