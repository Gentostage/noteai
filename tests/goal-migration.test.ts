import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { PgDialect, type PgSession } from 'drizzle-orm/pg-core'
import type { Pool } from 'pg'
import { expect, it } from 'vitest'
import { db } from '../server/db'
import { changeGroups, fields, goals, goalTargets, journal, sections } from '../server/db/schema'
import { createTable } from '../server/engine/ddl'
import { column, table } from '../server/engine/names'
import { collectionsBefore0032 } from './legacy-collections'
import { addInputBefore0025, fieldsBefore0025 } from './legacy-fields'
import { groupsBefore0031 } from './legacy-groups'
import { temporaryDatabase, withTemporaryDatabase } from './temp-db'

const config = { migrationsFolder: './drizzle' }
const goalsMigrationIndex = 16

async function migrationHashes(pool: Pool) {
  const { rows } = await pool.query<{ hash: string }>('select hash from drizzle.__drizzle_migrations order by created_at')
  return rows.map(({ hash }) => hash)
}

it('создаёт пустые таблицы целей и версий числа и поддерживает повтор миграции', async () => {
  await withTemporaryDatabase(async (pool) => {
    const database = db(pool)
    const tracked = await migrationHashes(pool)
    expect(tracked).toEqual(readMigrationFiles(config).map(({ hash }) => hash))
    expect(await database.select().from(goals)).toEqual([])
    expect(await database.select().from(goalTargets)).toEqual([])

    await migrate(database, config)
    expect(await migrationHashes(pool)).toEqual(tracked)
    expect(await database.select().from(goals)).toEqual([])
    expect(await database.select().from(goalTargets)).toEqual([])
  })
})

it('сохраняет запись и журнал 0015, после обновления сохраняет цель с версией числа', async () => {
  const instance = temporaryDatabase()
  const { pool } = instance
  try {
    await instance.create()
    const database = db(pool)
    const migrations = readMigrationFiles(config)
    const previousMigrations = migrations.slice(0, goalsMigrationIndex)
    // Используем тот же мигратор Drizzle, ограничив список схемой до появления целей.
    await new PgDialect().migrate(previousMigrations, database._.session as PgSession, config)
    const previousHashes = previousMigrations.map(({ hash }) => hash)
    expect(await migrationHashes(pool)).toEqual(previousHashes)
    expect((await pool.query("select to_regclass('app.goals') as goals, to_regclass('app.goal_targets') as targets")).rows)
      .toEqual([{ goals: null, targets: null }])

    const sectionId = randomUUID()
    const collectionId = randomUUID()
    const fieldId = randomUUID()
    const recordId = randomUUID()
    const groupId = randomUUID()
    const value = '12.125'
    await database.transaction(async (tx) => {
      await tx.insert(sections).values({ id: sectionId, name: 'Пробный раздел' })
      await tx.insert(collectionsBefore0032).values({ id: collectionId, sectionId, name: 'Замеры' })
      await createTable(tx, collectionId)
      await addInputBefore0025(tx, { id: fieldId, collectionId, name: 'Величина', type: 'decimal', aggregates: ['sum'] })
      await tx.execute(sql`insert into ${table(collectionId)} (id, version, ${column(fieldId)}) values (${recordId}, 2, ${value})`)
      await tx.insert(groupsBefore0031).values({
        id: groupId, clientId: 'legacy-record-update', source: 'Тест миграции', schemaVersion: 0, refs: {},
      })
      await tx.insert(journal).values({
        groupId, position: 0, kind: 'record', parentId: collectionId,
        before: { id: recordId, version: 1, deleted: false, values: { [fieldId]: '12.000' } },
        after: { id: recordId, version: 2, deleted: false, values: { [fieldId]: value } },
      })
    })

    const readPreviousData = async () => ({
      sections: await database.select().from(sections).where(eq(sections.id, sectionId)),
      collections: await database.select().from(collectionsBefore0032).where(eq(collectionsBefore0032.id, collectionId)),
      fields: await database.select(fieldsBefore0025).from(fields).where(eq(fields.id, fieldId)),
      records: (await database.execute(sql`
        select id, version, deleted, created_at, updated_at, ${column(fieldId)}::text as value from ${table(collectionId)}
      `)).rows,
      groups: await database.select().from(groupsBefore0031).where(eq(groupsBefore0031.id, groupId)),
      changes: await database.select().from(journal).where(eq(journal.groupId, groupId)),
    })
    const original = await readPreviousData()
    expect(original).toMatchObject({
      records: [{ id: recordId, version: 2, value }],
      groups: [{ id: groupId }],
      changes: [{ groupId, kind: 'record', before: { version: 1 }, after: { version: 2 } }],
    })

    await migrate(database, config)
    const tracked = await migrationHashes(pool)
    expect(tracked).toEqual(migrations.map(({ hash }) => hash))
    expect(await readPreviousData()).toEqual(original)
    expect(await database.select().from(goals)).toEqual([])
    expect(await database.select().from(goalTargets)).toEqual([])

    const goalId = randomUUID()
    const goalGroupId = randomUUID()
    const target = { goalId, from: '2032-01-01', amount: '9007199254740993.125' }
    const goal = await database.transaction(async (tx) => {
      const [created] = await tx.insert(goals).values({
        id: goalId, name: 'Общая величина', sectionId, period: 'all', direction: 'atLeast',
        query: { collectionId, fieldId, aggregate: 'sum', filters: [] },
      }).returning()
      await tx.insert(goalTargets).values(target)
      await tx.insert(changeGroups).values({
        id: goalGroupId, clientId: 'first-goal', source: 'Тест миграции', schemaVersion: 0, refs: {},
      })
      await tx.insert(journal).values({
        groupId: goalGroupId, position: 0, kind: 'goal', parentId: sectionId,
        after: { ...created!, targets: [{ from: target.from, amount: target.amount }] },
      })
      return created
    })

    await migrate(database, config)
    expect(await migrationHashes(pool)).toEqual(tracked)
    expect(await readPreviousData()).toEqual(original)
    expect(await database.select().from(goals)).toEqual([goal])
    expect(await database.select().from(goalTargets)).toEqual([target])
    expect(await database.select().from(journal).where(eq(journal.groupId, goalGroupId))).toMatchObject([
      { kind: 'goal', after: { id: goalId, targets: [{ from: target.from, amount: target.amount }] } },
    ])
  }
  finally { await instance.close() }
})
