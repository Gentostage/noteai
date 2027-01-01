import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import type { Pool } from 'pg'
import { agentConnection, transactionSignal, type ToolScope } from '../engine/agent-access'
import { databaseError } from '../engine/errors'
import { checkWritable } from './maintenance'
import { catalogState } from './schema'

export const db = (pool: Pool) => drizzle(agentConnection(pool) ?? pool)
export type Tx = Parameters<Parameters<ReturnType<typeof db>['transaction']>[0]>[0]

export async function withTransaction<T>(
  pool: Pool,
  fn: (tx: Tx, schemaVersion: number) => Promise<T>,
  mode: 'read' | 'write' = 'write',
  scope?: ToolScope,
): Promise<T> {
  const signal = transactionSignal(pool, mode, scope)
  if (mode === 'write') checkWritable(pool)
  try {
    return await db(pool).transaction(async (tx) => {
      await tx.execute(sql`set local lock_timeout = '2s'`)
      await tx.execute(sql`set local statement_timeout = '5s'`)
      await tx.execute(sql`set local time zone 'UTC'`)
      // Один пользователь. Чтения совместимы между собой, план целиком видит одну версию каталога.
      const [state] = await tx.select().from(catalogState).for(mode === 'read' ? 'share' : 'update')
      if (!state) throw new Error('Не инициализирован app.catalog_state. Примените миграции.')
      signal?.throwIfAborted()
      const result = await fn(tx, state.version)
      signal?.throwIfAborted()
      return result
    })
  }
  catch (error) {
    databaseError(error)
  }
}
