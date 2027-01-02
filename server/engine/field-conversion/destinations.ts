import { randomUUID } from 'node:crypto'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { boardColors } from '../../../shared/boards'
import type { Tx } from '../../db'
import { options, type Change, type Field, type FieldConversion } from '../../db/schema'
import { getCollection } from '../catalog'
import type { CommandContext } from '../commands'
import { EngineError } from '../errors'
import { column, table } from '../names'
import { checkExternalReferences } from '../record-batch'
import type { planConversion } from './preview'

type Plan = Awaited<ReturnType<typeof planConversion>>
const optionState = { id: options.id, version: options.version }

async function createDirectory(ctx: CommandContext, sectionId: string, name: string, changes: Change[]) {
  const collection = await ctx.run({ op: 'createCollection', sectionId, name })
  const collectionId = collection.after.id
  const title = await ctx.run({ op: 'addField', collectionId, type: 'text', name: 'Название' })
  const fieldId = title.after.id
  changes.push(collection, title, await ctx.run({ op: 'setTitleField', collectionId, fieldId }))
  return { collectionId, fieldId }
}

export async function makeDestinations(
  ctx: CommandContext, sectionId: string, plan: Plan, changes: Change[], snapshot: FieldConversion,
) {
  const { field, after, values, created } = plan
  const { tx } = ctx
  if (field.type === 'choice') {
    snapshot.options = await tx.update(options).set({ archived: true, version: sql`${options.version} + 1` })
      .where(and(eq(options.fieldId, field.id), eq(options.archived, false))).returning(optionState)
  }
  if (after.type !== 'link' && after.type !== 'choice') return
  const added = [...created].map(([key, name]) => ({ key: '#' + key, id: randomUUID(), name }))
  if (after.type === 'choice') {
    const rows = added.map(({ id, name }, index) => ({ id, fieldId: field.id, name, color: boardColors[index % boardColors.length]! }))
    snapshot.options = rows.length ? await tx.insert(options).values(rows).returning(optionState) : []
  }
  else {
    let titleId = plan.titleId
    if (plan.newDirectory) {
      const directory = await createDirectory(ctx, sectionId, field.name, changes)
      after.targetCollectionId = directory.collectionId
      titleId = directory.fieldId
    }
    if (added.length) {
      if (!titleId) throw new EngineError('VALIDATION', 'Нужен столбец для названия связанной записи.')
      snapshot.created = added.map(({ id, name }) => ({ id, name }))
      await tx.execute(sql`insert into ${table(after.targetCollectionId!)} (id, ${column(titleId)})
        select id, name from jsonb_to_recordset(${JSON.stringify(snapshot.created)}::jsonb) as added(id uuid, name text)`)
    }
  }
  const ids = new Map(added.map(row => [row.key, row.id]))
  for (const [id, value] of values) {
    if (typeof value === 'string') values.set(id, ids.get(value) ?? value)
  }
}

function optionConflict(): never {
  throw new EngineError('CONFLICT', 'Варианты изменились после смены вида столбца.')
}

export async function reverseOptions(tx: Tx, field: Field, saved: FieldConversion['options']) {
  if (!saved) return
  const ids = saved.map(r => r.id)
  const archive = field.type === 'choice'
  const state = await tx.select(optionState).from(options)
    .where(and(eq(options.fieldId, field.id), eq(options.archived, !archive), archive ? undefined : inArray(options.id, ids)))
  const expected = new Map(saved.map(r => [r.id, r.version]))
  if (expected.size !== state.length || state.some(r => r.version !== expected.get(r.id))) optionConflict()
  if (ids.length) {
    await tx.update(options).set({ archived: archive, version: sql`${options.version} + 1` }).where(inArray(options.id, ids))
  }
}

// Убираем созданные строки только после возврата старого столбца, когда
// ссылка из него уже не мешает обычной проверке внешних зависимостей.
export async function removeCreated(tx: Tx, collectionId: string, created: NonNullable<FieldConversion['created']>) {
  await getCollection(tx, collectionId)
  const ids = created.map(row => row.id)
  await checkExternalReferences(tx, collectionId, new Map([[collectionId, new Set(ids)]]))
  const result = await tx.execute(sql`update ${table(collectionId)}
    set deleted = true, version = version + 1, updated_at = clock_timestamp()
    where not deleted and version = 1 and id = any(${sql.param(ids)}::uuid[])`)
  if (result.rowCount !== ids.length) {
    throw new EngineError('CONFLICT', 'Записи, созданные при смене вида, изменились. Проверьте связанную таблицу.')
  }
}
