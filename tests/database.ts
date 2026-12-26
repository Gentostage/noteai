import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { afterAll, beforeAll } from 'vitest'
import { db } from '../server/db'
import { chats } from '../server/db/schema'
import { temporaryDatabase } from './temp-db'

export function useTestDatabase() {
  const instance = temporaryDatabase()
  beforeAll(instance.start)
  afterAll(instance.close)
  return instance.pool
}

export function useTestChat(pool: Pool) {
  const id = randomUUID()
  beforeAll(async () => {
    await db(pool).insert(chats).values({ id, title: 'История тестовых сообщений' })
  })
  return id
}
