import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { and, desc, eq, isNotNull } from 'drizzle-orm'
import { formulaFields } from '../../shared/formula'
import type { Pool } from 'pg'
import { z } from 'zod'
import { timelineSchema } from '../../shared/events'
import type { Plan } from '../../shared/commands'
import type { CellValue } from '../../shared/model'
import { querySchema } from '../../shared/query'
import { withTransaction, type Tx } from '../db'
import { changeGroups, collections, fields, sections, type Field } from '../db/schema'
import { applyPlan, runCommands, undoGroup } from './index'
import { describeCatalog, getCollection, getField, listFields } from './catalog'
import { EngineError, parse } from './errors'
import { executeQuery } from './query'
import { queryCalendar } from './query/filters'

const migrationSource = 'Перенос свода по времени'
const selectionSchema = z.strictObject({
  fieldId: z.uuid().toLowerCase(),
  dateFieldId: z.uuid().toLowerCase().optional(),
  timeline: timelineSchema.default('current'),
  movements: z.boolean().optional(),
})
type Selection = z.input<typeof selectionSchema>
type Context = { pool: Pool, timeZone?: string, now?: Date }
type Calendar = ReturnType<typeof queryCalendar>
type Collection = Awaited<ReturnType<typeof getCollection>>

function rollup(field: Field) {
  const definition = field.computed
  return definition && 'aggregate' in definition ? definition : null
}

function isDate(field: Field) {
  return !field.computed && (field.type === 'date' || field.type === 'datetime')
}

export async function listRollupMigrations(pool: Pool) {
  const catalog = await describeCatalog({ pool })
  const byId = new Map(catalog.collections.map(collection => [collection.id, collection]))
  const dateFields = Map.groupBy(catalog.fields.filter(isDate), field => field.collectionId)
  return catalog.fields.flatMap((field) => {
    const definition = rollup(field)
    if (!definition) return []
    const sourceCollection = byId.get(definition.sourceCollectionId)
    const { dateFieldId } = sourceCollection?.event ?? {}
    return [{
      fieldId: field.id, fieldName: field.name, collectionId: field.collectionId, collectionName: byId.get(field.collectionId)!.name,
      sourceCollectionId: definition.sourceCollectionId, sourceCollectionName: sourceCollection?.name ?? null,
      timeline: definition.timeline ?? null, movements: definition.movements ?? false,
      configuredDateFieldId: dateFieldId ?? null,
      suggestedDateFieldId: dateFieldId ?? definition.sinceLast?.dateFieldId ?? null,
      dateFields: (dateFields.get(definition.sourceCollectionId) ?? []).map(({ id, name, type }) => ({ id, name, type })),
    }]
  })
}

async function affectedFields(tx: Tx, field: Field, source: Collection, addingDate: boolean) {
  const active = await tx.select({ field: fields, collectionName: collections.name }).from(fields)
    .innerJoin(collections, eq(fields.collectionId, collections.id))
    .innerJoin(sections, eq(collections.sectionId, sections.id))
    .where(and(eq(fields.archived, false), eq(collections.archived, false), eq(sections.archived, false), isNotNull(fields.computed)))
    .orderBy(fields.collectionId, fields.id)
  const affected = new Set([field.id])
  if (addingDate) {
    for (const { field } of active) {
      const definition = rollup(field)
      if (definition?.sourceCollectionId === source.id && (definition.timeline === 'current' || definition.timeline === 'future')) {
        affected.add(field.id)
      }
    }
  }
  for (let size = 0; size !== affected.size;) {
    size = affected.size
    for (const { field: { id, computed } } of active) {
      if (computed && 'op' in computed && formulaFields(computed).some(ref => affected.has(ref.fieldId))) {
        affected.add(id)
      }
    }
  }
  return active.filter(({ field }) => affected.has(field.id)).map(({ field, collectionName }) => ({
    fieldId: field.id, fieldName: field.name, collectionId: field.collectionId, collectionName, type: field.type, unit: field.unit,
  }))
}

async function prepareMigration(tx: Tx, selection: z.output<typeof selectionSchema>) {
  const field = await getField(tx, selection.fieldId)
  const definition = rollup(field)
  if (!definition) throw new EngineError('VALIDATION', 'Выберите ID поля вычисляемого свода.')
  const sourceCollection = await getCollection(tx, definition.sourceCollectionId)
  const configuredDate = sourceCollection.event?.dateFieldId
  if (configuredDate && selection.dateFieldId && configuredDate !== selection.dateFieldId) {
    throw new EngineError('VALIDATION', 'У исходной таблицы уже назначена другая дата действия.', { dateFieldId: configuredDate })
  }
  const dateFieldId = selection.dateFieldId ?? configuredDate ?? definition.sinceLast?.dateFieldId
  const date = (await listFields(tx, sourceCollection.id)).find(field => field.id === dateFieldId && isDate(field))
  if (!date) throw new EngineError('VALIDATION', 'Выберите дату или дату со временем из исходной таблицы с помощью --date-field.')

  const { timeline, movements } = selection
  const commands: Plan = []
  if (!configuredDate) {
    commands.push({ op: 'setEvent', collectionId: sourceCollection.id, event: { ...sourceCollection.event, dateFieldId: date.id } })
  }
  if (definition.timeline !== timeline || (movements !== undefined && definition.movements !== movements)) {
    commands.push({ op: 'setRollupScope', fieldId: field.id, timeline, movements })
  }
  if (!commands.length) throw new EngineError('VALIDATION', 'У свода уже действует выбранная настройка.')

  return {
    fieldId: field.id, sourceCollectionId: sourceCollection.id, sourceCollectionName: sourceCollection.name,
    dateFieldId: date.id, dateFieldName: date.name, commands,
    affected: await affectedFields(tx, field, sourceCollection, !configuredDate),
  }
}

type Migration = Awaited<ReturnType<typeof prepareMigration>>
type SnapshotRow = { collectionId: string, id: string, version: number, values: Record<string, CellValue> }

async function readSnapshot(tx: Tx, migration: Migration, calendar: Calendar) {
  const field = await getField(tx, migration.fieldId)
  const collection = await getCollection(tx, migration.sourceCollectionId)
  const rows: SnapshotRow[] = []
  const limit = 1000
  for (const [collectionId, columns] of Map.groupBy(migration.affected, item => item.collectionId)) {
    const query = parse(querySchema, {
      collectionId, timeline: 'all', select: columns.map(({ fieldId }) => ({ key: fieldId, field: { fieldId } })), limit,
    })
    for (let offset = 0; ; offset += limit) {
      const page = await executeQuery(tx, { ...query, offset }, calendar)
      for (const { id, version, ...values } of page.rows) {
        rows.push({ collectionId, id: id as string, version: version as number, values })
      }
      if (page.rows.length < limit) break
    }
  }
  return {
    fieldVersion: field.version, sourceCollectionVersion: collection.version,
    event: collection.event, computed: field.computed, rows,
  }
}

type Snapshot = Awaited<ReturnType<typeof readSnapshot>>

function compareRows(before: SnapshotRow[], after: SnapshotRow[]) {
  if (before.length !== after.length) throw new EngineError('CONFLICT', 'При сравнении изменился набор записей.')
  return before.map(({ collectionId, id, version, values }, index) => {
    const next = after[index]!
    if (collectionId !== next.collectionId || id !== next.id || version !== next.version) {
      throw new EngineError('CONFLICT', 'При сравнении изменилась запись.', { id })
    }
    return {
      collectionId, recordId: id, version,
      cells: Object.entries(values).map(([fieldId, before]) => {
        const after = next.values[fieldId] ?? null
        return { fieldId, before, after, changed: !isDeepStrictEqual(before, after) }
      }),
    }
  })
}

function fingerprint(data: unknown) {
  return createHash('sha256').update(JSON.stringify(data)).digest('hex')
}

async function beforeFingerprint(tx: Tx, migration: Migration, calendar: Calendar, snapshot: Snapshot) {
  // Запись может быть изменена без изменения значения свода или версии схемы.
  const [last] = await tx.select({ position: changeGroups.position }).from(changeGroups).orderBy(desc(changeGroups.position)).limit(1)
  return fingerprint([migration, calendar.timeZone, last?.position ?? null, snapshot])
}

function compare(migration: Migration, calendar: Calendar, schemaVersion: number, before: Snapshot, after: Snapshot, beforeHash: string) {
  return {
    ...migration, schemaVersion, timeZone: calendar.timeZone, now: calendar.now,
    before: { fieldVersion: before.fieldVersion, sourceCollectionVersion: before.sourceCollectionVersion, computed: before.computed, event: before.event },
    after: { fieldVersion: after.fieldVersion, sourceCollectionVersion: after.sourceCollectionVersion, computed: after.computed, event: after.event },
    rows: compareRows(before.rows, after.rows),
    confirmation: `${schemaVersion}.${beforeHash}.${fingerprint(after)}`,
  }
}

class RollbackPreview extends Error {
  constructor(readonly report: ReturnType<typeof compare>) { super() }
}

export async function previewRollupMigration(input: Selection, { pool, timeZone = 'UTC', now }: Context) {
  const selection = parse(selectionSchema, input)
  try {
    return await withTransaction(pool, async (tx, schemaVersion) => {
      const at = now ?? new Date()
      const calendar = queryCalendar(timeZone, at)
      const migration = await prepareMigration(tx, selection)
      const before = await readSnapshot(tx, migration, calendar)
      const beforeHash = await beforeFingerprint(tx, migration, calendar, before)
      await runCommands(tx, migration.commands, calendar.timeZone, at)
      const after = await readSnapshot(tx, migration, calendar)
      throw new RollbackPreview(compare(migration, calendar, schemaVersion, before, after, beforeHash))
    })
  }
  catch (error) {
    if (error instanceof RollbackPreview) return error.report
    throw error
  }
}

export async function applyRollupMigration(input: Selection, confirmation: string, { pool, timeZone = 'UTC', now = new Date() }: Context) {
  const selection = parse(selectionSchema, input)
  const parts = /^(\d+)\.([a-f0-9]{64})\.([a-f0-9]{64})$/.exec(confirmation)
  if (!parts) throw new EngineError('VALIDATION', 'Укажите значение confirmation из предварительного просмотра.')
  const [, version, beforeHash, afterHash] = parts
  const expectedSchemaVersion = parse(z.int().nonnegative(), Number(version))
  const calendar = queryCalendar(timeZone, now)
  const clientId = `rollup-migration:${fingerprint([selection, confirmation, calendar.timeZone])}`
  const prepared = await withTransaction(pool, async (tx, schemaVersion) => {
    const [existing] = await tx.select().from(changeGroups).where(eq(changeGroups.clientId, clientId))
    if (existing?.source === migrationSource) {
      return { result: { groupId: existing.id, schemaVersion: existing.schemaVersion, refs: existing.refs } }
    }
    if (schemaVersion !== expectedSchemaVersion) conflict()
    return { migration: await prepareMigration(tx, selection) }
  }, 'read')
  if (prepared.result) return prepared.result
  const { migration } = prepared
  const context = { pool, timeZone: calendar.timeZone, now, source: migrationSource, clientId, expectedSchemaVersion }
  return applyPlan(migration.commands, context, async (tx, phase) => {
    const snapshot = await readSnapshot(tx, migration, calendar)
    const actual = phase === 'before' ? await beforeFingerprint(tx, migration, calendar, snapshot) : fingerprint(snapshot)
    if (actual !== (phase === 'before' ? beforeHash : afterHash)) conflict()
  })
}

function conflict(): never {
  throw new EngineError('CONFLICT', 'Версии или результаты изменились. Повторите предварительный просмотр.')
}

export async function undoRollupMigration(groupId: string, { pool, timeZone = 'UTC', now }: Context) {
  const id = parse(z.uuid().toLowerCase(), groupId)
  await withTransaction(pool, async (tx) => {
    const [group] = await tx.select().from(changeGroups).where(eq(changeGroups.id, id))
    if (group?.source !== migrationSource || group.undoOf) throw new EngineError('NOT_FOUND', 'Группа переноса свода не найдена.', { id })
  }, 'read')
  return undoGroup(id, { pool, timeZone, now, source: migrationSource, clientId: `rollup-migration:undo:${id}` })
}
