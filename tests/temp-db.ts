import 'dotenv/config'
import { randomUUID } from 'node:crypto'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { Pool } from 'pg'
import { db } from '../server/db'

/** Отдельная временная БД на сценарий, включая собственную схему data. */
export function temporaryDatabase() {
  const url = new URL(process.env.TEST_DATABASE_URL || 'postgresql://invalid')
  if (url.protocol !== 'postgresql:' || url.host !== '127.0.0.1:15433'
    || url.pathname !== '/noteai_test' || url.search || url.hash) {
    throw new Error('Для тестов нужен TEST_DATABASE_URL на 127.0.0.1:15433/noteai_test из .env.example')
  }
  const name = 'noteai_test_' + randomUUID().replaceAll('-', '')
  url.pathname = '/postgres'
  const admin = new Pool({ connectionString: url.href, max: 1 })
  url.pathname = '/' + name
  const pool = new Pool({ connectionString: url.href })
  let created = false

  async function create() {
    await admin.query(`CREATE DATABASE "${name}"`)
    created = true
  }

  async function start() {
    await create()
    await migrate(db(pool), { migrationsFolder: './drizzle' })
  }

  async function close() {
    try {
      await pool.end()
      if (created) await admin.query(`DROP DATABASE "${name}"`)
    }
    finally {
      await admin.end()
    }
  }
  return { pool, create, start, close }
}

export async function withTemporaryDatabase<T>(fn: (pool: Pool) => Promise<T>): Promise<T> {
  const instance = temporaryDatabase()
  try {
    await instance.start()
    return await fn(instance.pool)
  }
  finally {
    await instance.close()
  }
}
