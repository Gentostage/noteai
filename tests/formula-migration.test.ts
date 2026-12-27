import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import type { Pool } from 'pg'
import { expect, it } from 'vitest'
import { changesByMessage } from '../server/assistant/feed'
import { db } from '../server/db'
import { catalogState, changeGroups, fields, journal } from '../server/db/schema'
import { applyPlan, runQuery, undoGroup } from '../server/engine'
import { column, currencyColumn, table } from '../server/engine/names'
import type { ArithmeticOp } from '../shared/fields'
import { temporaryDatabase, withTemporaryDatabase } from './temp-db'

const config = { migrationsFolder: './drizzle' }
const formulaMigrationIndex = 15
const money = (amount: string) => ({ amount, currency: 'RUB' })
const context = (pool: Pool) => ({ pool, clientId: randomUUID(), source: 'Тест переноса формул' })
const archivedName = 'Резервный расчёт'

async function seedPreviousSchema(pool: Pool) {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Пробные партии', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Партии', ref: 'items' },
    { op: 'createCollection', sectionId: '$section', name: 'Детали', ref: 'lines' },
    { op: 'addField', collectionId: '$items', name: 'Цена', type: 'money', ref: 'price' },
    { op: 'addField', collectionId: '$items', name: 'Доплата', type: 'money', ref: 'fee' },
    { op: 'addField', collectionId: '$items', name: 'Множитель', type: 'decimal', ref: 'factor' },
    { op: 'addField', collectionId: '$items', name: 'Количество', type: 'integer', ref: 'quota' },
    { op: 'addField', collectionId: '$lines', name: 'Партия', type: 'link', targetCollectionId: '$items', ref: 'owner' },
    { op: 'createRecord', collectionId: '$items', ref: 'normal',
      values: { $price: money('123456789012345678901.01'), $fee: money('0.02'), $factor: '0.1', $quota: 5 } },
    { op: 'createRecord', collectionId: '$items', ref: 'zero',
      values: { $price: money('1'), $fee: money('0.25'), $factor: '0', $quota: 0 } },
    { op: 'createRecord', collectionId: '$items', ref: 'partial', values: { $price: money('0.5') } },
    { op: 'createRecord', collectionId: '$lines', values: { $owner: '$normal' } },
    { op: 'createRecord', collectionId: '$lines', values: { $owner: '$normal' } },
  ], context(pool))

  const database = db(pool)
  const collectionId = refs.items!
  const countId = randomUUID()
  await database.insert(fields).values({
    id: countId, collectionId, name: 'Число деталей', type: 'decimal', aggregates: [], version: 3,
    computed: { sourceCollectionId: refs.lines!, linkFieldId: refs.owner!, aggregate: 'count', filters: [] },
  })
  const addLegacyField = async (name: string, type: 'decimal' | 'money', op: ArithmeticOp, leftFieldId: string, rightFieldId: string) => {
    const id = randomUUID()
    await pool.query(`
      insert into app.fields (id, collection_id, name, type, aggregates, version, computed)
      values ($1, $2, $3, $4, '{}', 7, $5)
    `, [id, collectionId, name, type, { op, leftFieldId, rightFieldId }])
    return id
  }
  const total = await addLegacyField('Итого', 'money', 'add', refs.price!, refs.fee!)
  const weighted = await addLegacyField('С множителем', 'money', 'multiply', total, refs.factor!)
  const quotient = await addLegacyField('Частное', 'money', 'divide', weighted, refs.factor!)
  const remaining = await addLegacyField('Разница', 'decimal', 'subtract', refs.quota!, countId)
  const archived = await addLegacyField(archivedName, 'money', 'add', weighted, refs.price!)

  // Снимки старого журнала содержат прежнее определение и при снятии архива возвращают его в каталог.
  const [before] = await database.select().from(fields).where(eq(fields.id, archived))
  const [after] = await database.update(fields).set({ archived: true, version: 8 }).where(eq(fields.id, archived)).returning()
  const [state] = await database.update(catalogState).set({ version: sql`${catalogState.version} + 1` }).returning()
  const [group] = await database.insert(changeGroups).values({
    clientId: randomUUID(), source: 'Архивирование расчёта', schemaVersion: state!.version, refs: {},
  }).returning()
  await database.insert(journal).values({ groupId: group!.id, position: 0, kind: 'field', before, after: after! })

  return { refs, collectionId, selection: { count: countId, total, weighted, quotient, remaining }, archived, groupId: group!.id }
}

// Ожидаемые результаты считаем на физической схеме 0014 с прежними числовыми правилами.
async function readPreviousValues(pool: Pool, refs: Record<string, string>) {
  const { rows } = await db(pool).execute(sql`
    with inputs as (
      select item.id, item.version, item.${column(refs.quota!)} as quota, item.${column(refs.factor!)} as factor,
        item.${column(refs.price!)} + item.${column(refs.fee!)} as total,
        item.${currencyColumn(refs.price!)} as currency,
        (select count(*) from ${table(refs.lines!)} as line
          where line.${column(refs.owner!)} = item.id and not line.deleted) as count
      from ${table(refs.items!)} as item where not item.deleted
    ), results as (
      select *, total * factor as weighted from inputs
    )
    select id, version, count::text, (quota - count)::text as remaining,
      case when total is not null then jsonb_build_object('amount', trim_scale(total)::text, 'currency', currency) end as total,
      case when weighted is not null then jsonb_build_object('amount', trim_scale(weighted)::text, 'currency', currency) end as weighted,
      case when weighted is null then null
           when factor = 0 then '{"error":"DIVISION_BY_ZERO"}'::jsonb
           else jsonb_build_object('amount', trim_scale(weighted / factor)::text, 'currency', currency) end as quotient
    from results
  `)
  return rows
}

it('переносит арифметику, сохраняет результаты и отменяет архивирование по журналу 0014', async () => {
  const instance = temporaryDatabase()
  const { pool } = instance
  try {
    await instance.create()
    const database = db(pool)
    const migrations = readMigrationFiles(config)
    for (const migration of migrations.slice(0, formulaMigrationIndex)) await pool.query(migration.sql.join('\n'))
    const { refs, collectionId, selection, archived, groupId } = await seedPreviousSchema(pool)

    const readFields = () => database.select().from(fields).orderBy(fields.position)
    const readJournal = () => database.select().from(journal).orderBy(journal.groupId, journal.position)
    const readGroups = () => database.select().from(changeGroups).orderBy(changeGroups.position)
    const readStoredRows = () => Promise.all([refs.items!, refs.lines!].map(async id =>
      (await database.execute(sql`select * from ${table(id)} order by id`)).rows,
    ))
    const originalFields = await readFields()
    const originalJournal = await readJournal()
    const originalGroups = await readGroups()
    const originalState = await database.select().from(catalogState)
    const originalRows = await readStoredRows()
    const expectedRows = await readPreviousValues(pool, refs)
    expect(expectedRows).toEqual(expect.arrayContaining([
      { id: refs.normal, version: 1, count: '2', remaining: '3', total: money('123456789012345678901.03'),
        weighted: money('12345678901234567890.103'), quotient: money('123456789012345678901.03') },
      { id: refs.zero, version: 1, count: '0', remaining: '0', total: money('1.25'),
        weighted: money('0'), quotient: { error: 'DIVISION_BY_ZERO' } },
      { id: refs.partial, version: 1, count: '0', remaining: null, total: null, weighted: null, quotient: null },
    ]))

    await pool.query(migrations[formulaMigrationIndex]!.sql.join('\n'))
    const field = (fieldId: string) => ({ op: 'field', fieldId })
    const formula = (op: ArithmeticOp, left: string, right: string) => ({ op, left: field(left), right: field(right) })
    const migrated = {
      [selection.total]: formula('add', refs.price!, refs.fee!),
      [selection.weighted]: formula('multiply', selection.total, refs.factor!),
      [selection.quotient]: formula('divide', selection.weighted, refs.factor!),
      [selection.remaining]: formula('subtract', refs.quota!, selection.count),
      [archived]: formula('add', selection.weighted, refs.price!),
    }
    expect(await readFields()).toEqual(originalFields.map(row => ({ ...row, computed: migrated[row.id] ?? row.computed })))
    expect(await readStoredRows()).toEqual(originalRows)
    expect(await readJournal()).toEqual(originalJournal)
    expect(await readGroups()).toEqual(originalGroups)
    expect(await database.select().from(catalogState)).toEqual(originalState)

    const { rows } = await runQuery({ collectionId,
      select: Object.entries(selection).map(([key, fieldId]) => ({ key, field: { fieldId } })),
    }, { pool })
    expect(rows).toHaveLength(expectedRows.length)
    expect(rows).toEqual(expect.arrayContaining(expectedRows))
    expect((await changesByMessage(pool, [groupId], 'UTC')).get(groupId)).toMatchObject({
      undo: 'available', details: expect.arrayContaining([expect.objectContaining({ label: expect.stringContaining(archivedName) })]),
    })

    const undo = await undoGroup(groupId, context(pool))
    expect((await readFields()).find(row => row.id === archived)).toMatchObject({
      archived: false, version: 9, computed: migrated[archived],
    })
    expect((await readJournal()).filter(row => row.groupId !== undo.groupId)).toEqual(originalJournal)
    expect((await runQuery({ collectionId, recordIds: [refs.normal], select: [{ key: 'restored', field: { fieldId: archived } }] },
      { pool })).rows).toEqual([{ id: refs.normal, version: 1, restored: money('135802467913580246791.113') }])
    expect(await readStoredRows()).toEqual(originalRows)
  }
  finally { await instance.close() }
})

it('применяет миграцию формул на пустой базе и поддерживает повторный запуск', async () => {
  await withTemporaryDatabase(async (pool) => {
    const database = db(pool)
    const tracked = () => pool.query('select hash from drizzle.__drizzle_migrations order by created_at').then(result => result.rows)
    const before = await tracked()
    expect(before[formulaMigrationIndex]).toEqual({ hash: readMigrationFiles(config)[formulaMigrationIndex]!.hash })
    expect(await database.select().from(fields)).toEqual([])
    await migrate(database, config)
    expect(await tracked()).toEqual(before)
  })
})
