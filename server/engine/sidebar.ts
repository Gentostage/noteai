import { eq } from 'drizzle-orm'
import type { Pool } from 'pg'
import { z } from 'zod'
import { messageSchema } from '../../shared/commands'
import { db, withTransaction } from '../db'
import { sidebarGroups } from '../db/schema'
import { EngineError, parse } from './errors'

const rename = z.strictObject({
  id: z.enum(['tables', 'boards', 'notes']), name: z.string().trim().min(1).max(80),
  expectedVersion: z.int().positive(), clientId: messageSchema.shape.clientId,
})

const columns = { id: sidebarGroups.id, name: sidebarGroups.name, version: sidebarGroups.version }

export function readSidebar(pool: Pool) {
  return db(pool).select(columns).from(sidebarGroups)
}

export function renameSidebarGroup(pool: Pool, input: unknown) {
  const { id, name, clientId, expectedVersion } = parse(rename, input)
  return withTransaction(pool, async (tx) => {
    const where = eq(sidebarGroups.id, id)
    const [group] = await tx.select().from(sidebarGroups).where(where)
    if (!group) throw new EngineError('NOT_FOUND', 'Группа не найдена.')
    if (group.clientId === clientId && group.name === name) return { id, name, version: group.version }
    if (group.version !== expectedVersion) throw new EngineError('CONFLICT', 'Группу уже переименовали. Откройте её заново.')
    const [updated] = await tx.update(sidebarGroups).set({ name, clientId, version: group.version + 1 })
      .where(where).returning(columns)
    return updated!
  })
}
