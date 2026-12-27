import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import type { Pool } from 'pg'
import { expect, it } from 'vitest'
import { db } from '../server/db'
import { changeGroups, journal } from '../server/db/schema'
import { applyPlan, describeCatalog, runQuery } from '../server/engine'
import {
  applyRollupMigration, listRollupMigrations, previewRollupMigration, undoRollupMigration,
} from '../server/engine/rollup-preview'
import { withTemporaryDatabase } from './temp-db'

const context = (pool: Pool) => ({ pool, clientId: randomUUID(), source: 'Тест переноса сводов' })
const clock = { timeZone: 'Europe/Moscow', now: new Date('2026-04-03T10:00:00Z') }
const amount = (amount: string, currency: string) => ({ amount, currency })

async function fixture(pool: Pool) {
  const event = (day: string, quantity: number, cash: ReturnType<typeof amount>, marker = false) => ({
    op: 'createRecord', collectionId: '$events',
    values: { $owner: '$first', $date: day, $quantity: quantity, $cash: cash, $marker: marker },
  })
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Перенос сводов', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Объекты', ref: 'owners' },
    { op: 'createCollection', sectionId: '$section', name: 'События', ref: 'events' },
    { op: 'addField', collectionId: '$events', type: 'date', name: 'Дата события', ref: 'date' },
    { op: 'addField', collectionId: '$events', type: 'datetime', name: 'Дата ввода', ref: 'posted' },
    { op: 'addField', collectionId: '$events', type: 'integer', name: 'Количество', ref: 'quantity' },
    { op: 'addField', collectionId: '$events', type: 'money', name: 'Сумма', ref: 'cash' },
    { op: 'addField', collectionId: '$events', type: 'boolean', name: 'Отметка', ref: 'marker' },
    { op: 'addField', collectionId: '$events', type: 'link', targetCollectionId: '$owners', name: 'Объект', ref: 'owner' },
    { op: 'addField', collectionId: '$owners', type: 'integer', name: 'Лимит', ref: 'limit' },
    { op: 'createRecord', collectionId: '$owners', values: { $limit: 120 }, ref: 'first' },
    { op: 'createRecord', collectionId: '$owners', values: { $limit: 80 }, ref: 'empty' },
    event('2026-04-01', 7, amount('100', 'RUB')),
    event('2026-04-02', 100, amount('7', 'USD'), true),
    event('2026-04-03', 5, amount('5', 'RUB')),
    event('2026-04-04', 900, amount('9', 'RUB'), true),
    {
      op: 'addComputedField', collectionId: '$owners', name: 'После отметки', ref: 'total',
      computed: {
        sourceCollectionId: '$events', linkFieldId: '$owner', aggregate: 'sum', fieldId: '$quantity',
        sinceLast: { dateFieldId: '$date', partitionFieldId: '$owner', markerFieldId: '$marker', markerValue: true },
      },
    },
    {
      op: 'addComputedField', collectionId: '$owners', name: 'Суммы', ref: 'cashTotal',
      computed: { sourceCollectionId: '$events', linkFieldId: '$owner', aggregate: 'sum', fieldId: '$cash' },
    },
    {
      op: 'setFormula', collectionId: '$owners', name: 'Остаток', ref: 'remaining',
      formula: { op: 'subtract', left: { op: 'field', fieldId: '$limit' }, right: { op: 'field', fieldId: '$total' } },
    },
    {
      op: 'setFormula', collectionId: '$owners', name: 'Взвешенный остаток', ref: 'weighted',
      formula: { op: 'multiply', left: { op: 'field', fieldId: '$remaining' }, right: { op: 'field', fieldId: '$limit' } },
    },
    { op: 'setEvent', collectionId: '$events', event: { valueFieldId: '$quantity' } },
  ], context(pool))
  return refs
}

it('сравнивает все строки свода и зависимые поля, применяет и отменяет только согласованный перенос', async () => {
  await withTemporaryDatabase(async (pool) => {
    const ids = await fixture(pool)
    const read = { pool, ...clock }
    const catalog = await describeCatalog({ pool })
    const groups = () => db(pool).select({ id: changeGroups.id }).from(changeGroups).orderBy(changeGroups.position)
    const groupsBefore = await groups()
    const selection = { fieldId: ids.total! }
    expect(await listRollupMigrations(pool)).toEqual(expect.arrayContaining([
      expect.objectContaining({ fieldId: ids.total, timeline: null, suggestedDateFieldId: ids.date }),
      expect.objectContaining({ fieldId: ids.cashTotal, suggestedDateFieldId: null }),
    ]))
    await expect(previewRollupMigration({ fieldId: ids.cashTotal! }, read)).rejects.toMatchObject({ code: 'VALIDATION' })
    const cash = await previewRollupMigration({ fieldId: ids.cashTotal!, dateFieldId: ids.date }, read)
    expect(cash.rows.find(row => row.recordId === ids.first)?.cells).toEqual([{
      fieldId: ids.cashTotal, before: [amount('114', 'RUB'), amount('7', 'USD')],
      after: [amount('105', 'RUB'), amount('7', 'USD')], changed: true,
    }])
    expect(cash.rows.find(row => row.recordId === ids.empty)?.cells).toEqual([
      { fieldId: ids.cashTotal, before: null, after: null, changed: false },
    ])

    const preview = await previewRollupMigration(selection, read)
    expect(preview.rows).toHaveLength(2)
    expect(preview.dateFieldId).toBe(ids.date)
    expect(preview.after.event).toMatchObject({ dateFieldId: ids.date, valueFieldId: ids.quantity })
    expect(preview.rows.find(row => row.recordId === ids.first)?.cells).toEqual(expect.arrayContaining([
      { fieldId: ids.total, before: '900', after: '105', changed: true },
      { fieldId: ids.remaining, before: '-780', after: '15', changed: true },
      { fieldId: ids.weighted, before: '-93600', after: '1800', changed: true },
    ]))
    expect(preview.rows.find(row => row.recordId === ids.empty)?.cells).toHaveLength(3)
    expect(await describeCatalog({ pool })).toEqual(catalog)
    expect(await groups()).toEqual(groupsBefore)

    const applied = await applyRollupMigration(selection, preview.confirmation, read)
    const recorded = await db(pool).select().from(journal).where(eq(journal.groupId, applied.groupId)).orderBy(journal.position)
    expect(recorded).toMatchObject([
      { kind: 'collection', after: { id: ids.events, event: preview.after.event } },
      { kind: 'field', after: { id: ids.total, computed: preview.after.computed } },
    ])
    expect(await applyRollupMigration(selection, preview.confirmation, read)).toEqual(applied)
    expect(await groups()).toHaveLength(groupsBefore.length + 1)

    const readOwner = () => runQuery({
      collectionId: ids.owners, recordIds: [ids.first],
      select: [{ key: 'total', field: { fieldId: ids.total } }, { key: 'cash', field: { fieldId: ids.cashTotal } }],
    }, read)
    expect((await readOwner()).rows).toEqual([{
      id: ids.first, version: 1, total: '105', cash: [amount('114', 'RUB'), amount('7', 'USD')],
    }])
    await expect(previewRollupMigration({ fieldId: ids.cashTotal!, dateFieldId: ids.posted }, read))
      .rejects.toMatchObject({ code: 'VALIDATION', details: { dateFieldId: ids.date } })

    await undoRollupMigration(applied.groupId, read)
    expect((await readOwner()).rows[0]?.total).toBe('900')
    const restored = await describeCatalog({ pool })
    expect(restored.collections.find(collection => collection.id === ids.events)?.event).toEqual({ valueFieldId: ids.quantity })
    expect(restored.fields.find(field => field.id === ids.total)?.computed).toEqual(preview.before.computed)
  })
})

it('требует нового сравнения при изменении результата со временем или появлении новой записи', async () => {
  await withTemporaryDatabase(async (pool) => {
    const ids = await fixture(pool)
    const read = { pool, ...clock }
    const selection = { fieldId: ids.total! }
    const before = await describeCatalog({ pool })
    const preview = await previewRollupMigration(selection, read)

    await expect(applyRollupMigration(selection, preview.confirmation, { ...read, now: new Date('2026-04-04T10:00:00Z') }))
      .rejects.toMatchObject({ code: 'CONFLICT' })
    expect(await describeCatalog({ pool })).toEqual(before)
    expect(await db(pool).select().from(changeGroups)).toHaveLength(1)

    await applyPlan([{
      op: 'createRecord', collectionId: ids.events, values: { [ids.date!]: '2026-03-01', [ids.owner!]: ids.first, [ids.quantity!]: 10 },
    }], context(pool))
    expect(await describeCatalog({ pool })).toEqual(before)
    await expect(applyRollupMigration(selection, preview.confirmation, read)).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(await describeCatalog({ pool })).toEqual(before)
    expect(await db(pool).select().from(changeGroups)).toHaveLength(2)
  })
})
