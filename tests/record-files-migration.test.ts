import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { PgDialect, type PgSession } from 'drizzle-orm/pg-core'
import { expect, it } from 'vitest'
import { querySchema } from '../shared/query'
import { db } from '../server/db'
import { chats, collections, fields, messages, relations, sections, widgets } from '../server/db/schema'
import { readOverview, runQuery } from '../server/engine'
import { createRelationTable } from '../server/engine/ddl'
import { column, relationTable, table } from '../server/engine/names'
import { temporaryDatabase } from './temp-db'

it('добавляет вложения в активные и архивные таблицы 0032, сохраняя строки, связи, чат и расчёт виджета', async () => {
  const instance = temporaryDatabase()
  const { pool } = instance
  const config = { migrationsFolder: './drizzle' }
  try {
    await instance.create()
    const database = db(pool)
    await new PgDialect().migrate(readMigrationFiles(config).slice(0, 33), database._.session as PgSession, config)
    const sectionId = randomUUID()
    const collectionId = randomUUID()
    const archiveId = randomUUID()
    const fieldId = randomUUID()
    const first = randomUUID()
    const second = randomUUID()
    const relationId = randomUUID()
    const chatId = randomUUID()
    const amount = column(fieldId)
    const query = querySchema.parse({ collectionId, aggregates: [{ key: 'total', op: 'sum', field: { fieldId } }] })

    await database.transaction(async (tx) => {
      await tx.insert(sections).values({ id: sectionId, name: 'Пробный цех' })
      await tx.insert(collections).values([
        { id: collectionId, sectionId, name: 'Замеры' },
        { id: archiveId, sectionId, name: 'Прошлые замеры', archived: true },
      ])
      await tx.insert(fields).values({ id: fieldId, collectionId, name: 'Количество', type: 'integer', aggregates: ['sum'] })
      // Физическая схема 0032 должна быть без file_ids, который уже входит в текущий createTable.
      for (const id of [collectionId, archiveId]) {
        await tx.execute(sql`create table ${table(id)} (
          id uuid primary key default gen_random_uuid(), version integer not null default 1, deleted boolean not null default false,
          created_at timestamptz not null default clock_timestamp(), updated_at timestamptz not null default clock_timestamp()
        )`)
      }
      await tx.execute(sql`alter table ${table(collectionId)} add column ${amount} integer`)
      await tx.execute(sql`insert into ${table(collectionId)} (id, version, ${amount}) values (${first}, 5, 12), (${second}, 3, 18)`)
      await tx.execute(sql`insert into ${table(collectionId)} (deleted, ${amount}) values (true, 90)`)
      await tx.execute(sql`insert into ${table(archiveId)} (version) values (4)`)
      const [relation] = await tx.insert(relations).values({
        id: relationId, sourceCollectionId: collectionId, targetCollectionId: collectionId, name: 'Сопоставление',
      }).returning()
      await createRelationTable(tx, relation!)
      await tx.execute(sql`insert into ${relationTable(relationId)} (source_id, target_id) values (${first}, ${second})`)
      await tx.insert(chats).values({ id: chatId, sectionId, title: 'Пробный чат' })
      await tx.insert(messages).values({ chatId, clientId: 'legacy-message', role: 'user', text: 'Сложи замеры', status: 'done' })
      await tx.insert(widgets).values({
        sectionId, title: 'Сумма замеров', position: 0, version: 3,
        root: { id: 'value', kind: 'value', slot: 'amount' },
        style: { background: 'surface', pattern: 'none', accent: 'blue', size: 'medium' },
        bindings: { amount: { kind: 'query', query, key: 'total' } },
      })
    })

    const readTables = () => Promise.all([table(collectionId), table(archiveId), relationTable(relationId)].map(async target =>
      (await database.execute(sql`select * from ${target} order by id`)).rows))
    const physicalTables = async () => (await pool.query(`select relname, relfilenode from pg_class
      where relnamespace = 'data'::regnamespace and relkind = 'r' order by relname`)).rows
    const [active, archived, edges] = await readTables()
    const physical = await physicalTables()
    const [messagesBefore, widgetsBefore] = await Promise.all([database.select().from(messages), database.select().from(widgets)])
    await migrate(database, config)

    expect(await readTables()).toEqual([active!.map(row => ({ ...row, file_ids: [] })), archived!.map(row => ({ ...row, file_ids: [] })), edges])
    expect(await physicalTables()).toEqual(physical)
    expect(await database.select().from(messages)).toEqual(messagesBefore)
    expect(await database.select().from(widgets)).toEqual(widgetsBefore)
    expect((await runQuery(query, { pool })).rows).toEqual([{ total: '30' }])
    expect(await readOverview({ pool, sectionId })).toMatchObject({ items: [{
      title: 'Сумма замеров', version: 3, data: { amount: { rows: [{ total: '30' }] } },
    }] })
    await expect(database.execute(sql`update ${table(collectionId)} set file_ids = array_fill(gen_random_uuid(), array[21])`))
      .rejects.toMatchObject({ cause: { code: '23514', constraint: 'record_file_ids' } })
    await expect(database.execute(sql`update ${table(archiveId)} set file_ids = array[null::uuid]`))
      .rejects.toMatchObject({ cause: { code: '23514', constraint: 'record_file_ids' } })
  }
  finally { await instance.close() }
})
