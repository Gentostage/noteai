import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { expect, it } from 'vitest'
import { db, withTransaction } from '../server/db'
import { changeGroups, journal, widgets } from '../server/db/schema'
import { listCharts, readOverview, undoGroup } from '../server/engine'
import { createTable } from '../server/engine/ddl'
import { column, table } from '../server/engine/names'
import type { ChartMeta } from '../shared/model'
import { querySchema } from '../shared/query'
import { addInputBefore0025 } from './legacy-fields'
import { groupsBefore0031 } from './legacy-groups'
import { temporaryDatabase } from './temp-db'

it('переносит графики из 0008 и отменяет их старые правки по исходному журналу', async () => {
  const instance = temporaryDatabase()
  const { pool } = instance
  try {
    await instance.create()
    const migrations = readMigrationFiles({ migrationsFolder: './drizzle' })
    for (const migration of migrations.slice(0, 9)) await pool.query(migration.sql.join('\n'))

    const sectionId = randomUUID()
    const collectionId = randomUUID()
    const fieldId = randomUUID()
    await withTransaction(pool, async (tx) => {
      await tx.execute(sql`insert into app.sections(id, name) values (${sectionId}, 'Пробежки')`)
      await tx.execute(sql`insert into app.collections(id, section_id, name) values (${collectionId}, ${sectionId}, 'Дневник')`)
      await createTable(tx, collectionId)
      await addInputBefore0025(tx, { id: fieldId, collectionId, name: 'Минуты', type: 'integer', aggregates: ['sum'] })
      await tx.execute(sql`insert into ${table(collectionId)} (${column(fieldId)}) values (12), (18)`)
    })

    const before: ChartMeta = {
      id: randomUUID(), sectionId, title: 'Все минуты пробежек', type: 'number', version: 3, position: 11, archived: false,
      query: querySchema.parse({ collectionId, aggregates: [{ key: 'total', op: 'sum', field: { fieldId } }] }),
    }
    const after: ChartMeta = {
      ...before, title: 'Минуты длинных пробежек', version: 4,
      query: { ...before.query, filters: [{ field: { fieldId }, op: 'gte', value: 15 }] },
    }
    const archived: ChartMeta = {
      ...before, id: randomUUID(), title: 'Архив пробежек', type: 'table', version: 7, position: 18, archived: true,
      query: querySchema.parse({ collectionId, select: [{ key: 'minutes', field: { fieldId } }] }),
    }
    for (const chart of [after, archived]) {
      await pool.query(`
        insert into app.charts (id, section_id, title, type, query, version, position, archived)
        overriding system value values ($1, $2, $3, $4, $5, $6, $7, $8)
      `, [chart.id, chart.sectionId, chart.title, chart.type, chart.query, chart.version, chart.position, chart.archived])
    }
    const [legacyGroup] = await db(pool).insert(groupsBefore0031).values({
      clientId: 'old-chart-edit', source: 'Только длинные пробежки', schemaVersion: 0, refs: { chart: after.id },
    }).returning()
    await db(pool).insert(journal).values({ groupId: legacyGroup!.id, position: 0, kind: 'chart', before, after })

    for (const migration of migrations.slice(9)) await pool.query(migration.sql.join('\n'))
    const unchanged = await pool.query('select exclude_from_totals_field_id from app.collections where id = $1', [collectionId])
    expect(unchanged.rows).toEqual([{ exclude_from_totals_field_id: null }])
    const { rows } = await pool.query(`
      select to_regclass('app.charts') is null as charts_absent, to_regclass('app.widgets') is not null as widgets_present
    `)
    expect(rows).toEqual([{ charts_absent: true, widgets_present: true }])
    expect(await db(pool).select().from(widgets).orderBy(widgets.position)).toMatchObject([after, archived].map(chart => ({
      id: chart.id, sectionId: chart.sectionId, title: chart.title, position: chart.position, version: chart.version,
      archived: chart.archived, pinned: false, dismissed: false,
      style: { background: 'surface', pattern: 'none', accent: 'blue', size: 'full' },
      root: { id: 'chart', kind: 'chart', slot: 'data', chartType: chart.type },
      bindings: { data: { kind: 'query', query: chart.query } },
    })))
    expect(await db(pool).select().from(journal).where(eq(journal.groupId, legacyGroup!.id)))
      .toMatchObject([{ kind: 'chart', before, after }])

    expect(await listCharts({ pool })).toEqual([after])
    expect(await readOverview({ pool })).toEqual({ items: [] })
    expect(await readOverview({ pool, sectionId })).toMatchObject({ items: [{
      id: after.id, title: after.title, position: after.position, version: after.version,
      root: { kind: 'chart', chartType: 'number', slot: 'data' },
      bindings: { data: { kind: 'query', query: after.query } },
      data: { data: { rows: [{ total: '18' }] } },
    }] })

    const undone = await undoGroup(legacyGroup!.id, {
      pool, clientId: 'undo-old-chart-edit', source: 'Показать все пробежки',
    })
    const restored = { ...before, version: after.version + 1 }
    expect(await listCharts({ pool })).toEqual([restored])
    expect(await readOverview({ pool, sectionId })).toMatchObject({ items: [{
      id: restored.id, title: restored.title, position: restored.position, version: restored.version,
      bindings: { data: { kind: 'query', query: restored.query } },
      data: { data: { rows: [{ total: '30' }] } },
    }] })
    expect(await db(pool).select().from(changeGroups).where(eq(changeGroups.id, undone.groupId)))
      .toMatchObject([{ undoOf: legacyGroup!.id }])
    expect(await db(pool).select().from(widgets).where(eq(widgets.id, archived.id)))
      .toMatchObject([{ position: archived.position, version: archived.version, archived: true }])
  }
  finally {
    await instance.close()
  }
})

it('при обновлении с 0027 сохраняет карточку и оставляет ширину на Главной пустой', async () => {
  const instance = temporaryDatabase()
  const { pool } = instance
  try {
    await instance.create()
    const migrations = readMigrationFiles({ migrationsFolder: './drizzle' })
    for (const migration of migrations.slice(0, 28)) await pool.query(migration.sql.join('\n'))

    const collectionId = randomUUID()
    const root = { id: 'value', kind: 'value', slot: 'value' }
    const style = { background: 'surface', pattern: 'none', accent: 'blue', size: 'medium' }
    const bindings = { value: { kind: 'query', query: querySchema.parse({ collectionId, aggregates: [{ op: 'count', key: 'total' }] }) } }
    const { rows: [before] } = await pool.query(`
      with s as (insert into app.sections (name) values ('Печать') returning id),
      c as (insert into app.collections (id, section_id, name) select $1::uuid, id, 'Партии' from s returning section_id)
      insert into app.widgets (section_id, title, root, style, bindings, position, home_position, pinned, version)
      select section_id, 'Количество партий', $2::jsonb, $3::jsonb, $4::jsonb, 4, 9, true, 7 from c returning *
    `, [collectionId, root, style, bindings])

    for (const migration of migrations.slice(28)) await pool.query(migration.sql.join('\n'))
    expect((await pool.query('select * from app.widgets')).rows).toEqual([{ ...before, home_size: null }])
  }
  finally { await instance.close() }
})
