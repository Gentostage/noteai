import type { Command } from '../../../shared/commands'
import type { Tx } from '../../db'
import type { Change, Field, FieldConversion } from '../../db/schema'
import { checkVersion, getCollection, getField } from '../catalog'
import type { CommandContext } from '../commands'
import { EngineError } from '../errors'
import { checkReferenceSet } from '../records'
import { scopeViolation } from '../scope'
import { readCells } from './data'
import { checkConversionDependencies } from './dependencies'
import { makeDestinations, removeCreated, reverseOptions } from './destinations'
import { planConversion } from './preview'
import { replaceColumn } from './storage'

export async function convertField(ctx: CommandContext, cmd: Extract<Command, { op: 'convertField' }>) {
  if (ctx.access) scopeViolation()
  const { tx, timeZone, now } = ctx
  checkVersion(await getField(tx, cmd.fieldId), cmd.expectedVersion)
  const plan = await planConversion(tx, cmd, timeZone, now)
  if (plan.preview.revision !== cmd.revision) {
    throw new EngineError('CONFLICT', 'Данные изменились. Проверьте новый просмотр перед сменой вида.')
  }
  if (plan.preview.reason) throw new EngineError('DEPENDENCY', plan.preview.reason, { fieldId: cmd.fieldId })
  const changes: Change[] = []
  const conversion: FieldConversion = { rows: plan.rows.filter(r => r.value !== null) }
  await makeDestinations(ctx, cmd.sectionId, plan, changes, conversion)
  const after = await replaceColumn(tx, plan.field, plan.after, plan.values)
  changes.push({ kind: 'field', parentId: null, before: { ...plan.field, conversion }, after })
  return changes
}

function conflict(): never {
  throw new EngineError('CONFLICT', 'После смены вида столбца записи изменились. Сначала проверьте эти правки.')
}

async function originalValues(tx: Tx, field: Field, saved: FieldConversion) {
  const values = new Map(saved.rows.map(row => [row.id, row.value]))
  const expected = new Map(saved.rows.map(row => [row.id, row]))
  for (const current of await readCells(tx, field)) {
    const original = expected.get(current.id)
    if (!original) {
      // Новые строки без значения можно оставить без изменений.
      if (current.value !== null) conflict()
      continue
    }
    const version = original.version + (original.deleted ? 0 : 1)
    if (current.deleted !== original.deleted || current.version !== version) conflict()
    expected.delete(current.id)
  }
  if (expected.size) conflict()
  return values
}

export async function restoreFieldConversion(
  tx: Tx, original: Field, saved: FieldConversion, expectedVersion: number | undefined, timeZone: string, now: Date,
): Promise<Change> {
  const current = await getField(tx, original.id)
  checkVersion(current, expectedVersion)
  const values = await originalValues(tx, current, saved)
  if (original.targetCollectionId) await getCollection(tx, original.targetCollectionId)
  await checkConversionDependencies(tx, current, original, timeZone, now)
  await reverseOptions(tx, current, saved.options)
  if (original.type === 'choice' || original.type === 'link') {
    const ids = new Set(saved.rows.flatMap(row => !row.deleted && typeof row.value === 'string' ? [row.value] : []))
    await checkReferenceSet(tx, original, ids)
  }
  const after = await replaceColumn(tx, current, original, values)
  if (saved.created) await removeCreated(tx, current.targetCollectionId!, saved.created)
  return { kind: 'field', parentId: null, before: current, after }
}
