import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { expect, it } from 'vitest'
import type { ComputedField } from '../shared/commands'
import { withTransaction } from '../server/db'
import { collections, fields, goalTargets } from '../server/db/schema'
import { applyPlan } from '../server/engine'
import { table } from '../server/engine/names'
import { writeWidgets } from '../server/engine/widgets'
import { validateCatalog } from '../server/restore/validate-catalog'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const timeZone = 'UTC'
const now = new Date('2026-04-15T12:00:00Z')
const context = () => ({ pool, timeZone, now, source: 'Пробный каталог', clientId: randomUUID() })

async function setup() {
  const { refs } = await applyPlan([
    { op: 'createSection', name: randomUUID(), ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Проекты', ref: 'projects' },
    { op: 'addField', collectionId: '$projects', name: 'Число', type: 'integer', ref: 'count' },
    { op: 'createCollection', sectionId: '$section', name: 'Измерения', ref: 'readings' },
    { op: 'addField', collectionId: '$readings', name: 'Дата', type: 'date', ref: 'date' },
    { op: 'addField', collectionId: '$readings', name: 'Величина', type: 'decimal', unit: 'м', ref: 'amount' },
    { op: 'addField', collectionId: '$readings', name: 'Проект', type: 'link', targetCollectionId: '$projects', ref: 'link' },
    { op: 'setEvent', collectionId: '$readings', event: { dateFieldId: '$date', valueFieldId: '$amount' } },
    { op: 'addComputedField', collectionId: '$projects', name: 'Свод', computed: {
      sourceCollectionId: '$readings', linkFieldId: '$link', fieldId: '$amount', aggregate: 'sum',
    }, ref: 'rollup' },
  ], context())
  return refs as Record<'section' | 'projects' | 'count' | 'readings' | 'date' | 'amount' | 'link' | 'rollup', string>
}

it('проверяет архивный свод и виджет с записью, которой больше нет в выгрузке', async () => {
  const { section, projects, count, readings, rollup } = await setup()
  const { refs } = await applyPlan([
    { op: 'createRecord', collectionId: projects, values: { [count]: 3 }, ref: 'project' },
  ], context())
  await withTransaction(pool, tx => writeWidgets(tx, [{
    op: 'create', sectionId: section, title: 'Счётчик проекта', template: 'number',
    bindings: { value: { kind: 'record', collectionId: projects, recordId: refs.project!, fieldId: count } },
  }], timeZone))
  await applyPlan([
    { op: 'archiveField', fieldId: rollup },
    { op: 'archiveCollection', collectionId: readings },
  ], context())
  await withTransaction(pool, async (tx) => {
    await tx.execute(sql`delete from ${table(projects)} where id = ${refs.project!}`)
    await expect(validateCatalog(tx, timeZone, now)).resolves.toBeUndefined()
  })
})

it('отклоняет недопустимый узел формулы до расчётов', async () => {
  const { rollup } = await setup()
  await expect(withTransaction(pool, async (tx) => {
    const computed = { op: 'round', scale: '2', value: { op: 'value', value: '10' } } as unknown as ComputedField
    await tx.update(fields).set({ computed }).where(eq(fields.id, rollup))
    await validateCatalog(tx, timeZone, now)
  })).rejects.toMatchObject({ code: 'VALIDATION', message: expect.stringContaining('scale') })
})

it('отклоняет циклы между сводом и формулой', async () => {
  const { rollup, readings, amount, link } = await setup()
  await expect(withTransaction(pool, async (tx) => {
    await tx.update(fields).set({ aggregates: [], computed: { op: 'field', via: link, fieldId: rollup } }).where(eq(fields.id, amount))
    await tx.update(collections).set({ event: null }).where(eq(collections.id, readings))
    await validateCatalog(tx, timeZone, now)
  })).rejects.toMatchObject({ code: 'VALIDATION', message: expect.stringContaining('Циклическая зависимость') })
})

it('отклоняет цель без исходного числа', async () => {
  const { readings } = await setup()
  const { refs } = await applyPlan([{
    op: 'createGoal', name: 'Объём', ref: 'goal', direction: 'atLeast', period: 'month', target: '12',
    query: { collectionId: readings, aggregate: 'count' },
  }], context())
  await expect(withTransaction(pool, async (tx) => {
    await tx.delete(goalTargets).where(eq(goalTargets.goalId, refs.goal!))
    await validateCatalog(tx, timeZone, now)
  })).rejects.toMatchObject({ code: 'VALIDATION', message: expect.stringContaining('Нет исходного значения цели') })
})
