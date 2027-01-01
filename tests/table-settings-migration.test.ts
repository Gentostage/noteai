import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { PgDialect, type PgSession } from 'drizzle-orm/pg-core'
import { expect, it } from 'vitest'
import { boardColors } from '../shared/boards'
import { db } from '../server/db'
import { applyPlan, describeCatalog, undoGroup } from '../server/engine'
import { createTable } from '../server/engine/ddl'
import { column, table } from '../server/engine/names'
import { temporaryDatabase } from './temp-db'

it('обновляет заполненную базу 0031, раскрашивает старые варианты по порядку и сохраняет старую отмену', async () => {
  const instance = temporaryDatabase()
  const { pool } = instance
  const config = { migrationsFolder: './drizzle' }
  try {
    await instance.create()
    const database = db(pool)
    const previous = readMigrationFiles(config).slice(0, 32)
    await new PgDialect().migrate(previous, database._.session as PgSession, config)
    const { rows: [section] } = await pool.query<{ id: string }>("insert into app.sections (name) values ('Мастерская') returning id")
    const { rows: [collection] } = await pool.query<{ id: string }>("insert into app.collections (section_id, name) values ($1, 'Инструменты') returning id", [section!.id])
    const { rows: fields } = await pool.query<{ id: string }>(`insert into app.fields (collection_id, name, type, aggregates)
      values ($1, 'Формат', 'choice', '{}'), ($1, 'Отдел', 'choice', '{}') returning id`, [collection!.id])
    const { rows: first } = await pool.query(`insert into app.options (field_id, name, archived, version)
      select $1, concat('Вариант ', n), n = 2, case when n = 1 then 2 else 1 end
      from generate_series(1, 7) n returning id, field_id as "fieldId", name, position, archived, version`, [fields[0]!.id])
    await pool.query("insert into app.options (field_id, name) values ($1, 'Склад')", [fields[1]!.id])
    const { rows: [group] } = await pool.query<{ id: string }>(`insert into app.change_groups (client_id, source, schema_version, refs)
      values ('старое-переименование', 'Тест миграции', 1, '{}') returning id`)
    await pool.query(`insert into app.journal (group_id, position, kind, before, after) values ($1, 0, 'option', $2, $3)`,
      [group!.id, { ...first[0], name: 'Исходный', version: 1 }, first[0]])
    const record = randomUUID()
    const target = table(collection!.id)
    const selected = column(fields[0]!.id)
    await database.transaction(async (tx) => {
      await createTable(tx, collection!.id)
      await tx.execute(sql`alter table ${target} add column ${selected} uuid references app.options(id)`)
      await tx.execute(sql`insert into ${target} (id, version, ${selected}) values (${record}, 7, ${first[0].id})`)
    })

    await migrate(database, config)
    const options = async () => (await pool.query('select id, name, position, archived, version, color from app.options where field_id = $1 order by position', [fields[0]!.id])).rows
    expect(await options()).toEqual(first.map(({ fieldId: _fieldId, ...option }, i) => ({ ...option, color: boardColors[i % boardColors.length] })))
    expect((await pool.query('select color from app.options where field_id = $1', [fields[1]!.id])).rows).toEqual([{ color: 'orange' }])
    expect((await database.execute(sql`select id, version, ${selected} as choice from ${target}`)).rows)
      .toEqual([{ id: record, version: 7, choice: first[0].id }])
    const catalog = await describeCatalog({ pool })
    expect(catalog.collections.find(row => row.id === collection!.id)?.columns).toBeNull()
    expect(catalog.tableFilters).toEqual([])

    const context = () => ({ pool, clientId: randomUUID(), source: 'Тест миграции' })
    await undoGroup(group!.id, context())
    expect((await options())[0]).toMatchObject({ name: 'Исходный', version: 3, color: 'orange' })
    await applyPlan([{ op: 'setOptionColor', optionId: first[0].id, expectedVersion: 3, color: 'red' }], context())
    expect((await options())[0]).toMatchObject({ name: 'Исходный', version: 4, color: 'red' })
    await expect(pool.query("update app.options set color = 'unknown' where id = $1", [first[0].id])).rejects.toMatchObject({ constraint: 'option_color' })
  }
  finally {
    await instance.close()
  }
})
