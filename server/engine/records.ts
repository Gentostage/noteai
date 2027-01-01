import { and, eq, sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import type { FieldValue } from '../../shared/fields'
import type { Tx } from '../db'
import { fields as fieldTable, options } from '../db/schema'
import type { Change, EdgeSnapshot, Field, RecordSnapshot } from '../db/schema'
import { checkVersion, collectionRelations, dependency, getCollection, getRelation, incomingLinks, inUse, listFields } from './catalog'
import { EngineError, parse } from './errors'
import { fieldTypes } from './field-types'
import { column, currencyColumn, relationTable, table } from './names'
import { checkQueryDependencies } from './query-dependencies'
import type { ChatAccess } from './scope'

type Row = Record<string, FieldValue> & { id: string, version: number, deleted: boolean }

export function recordProjection(fields: Field[]) {
  const columns = fields.filter(field => !field.computed).map((field) => {
    const c = column(field.id)
    let value = c
    if (field.type === 'decimal') value = sql`${c}::text`
    if (field.type === 'date' || field.type === 'datetime') value = sql`to_json(${c})`
    if (field.type === 'money') {
      value = sql`case when ${c} is not null then
        json_build_object('amount', ${c}::text, 'currency', ${currencyColumn(field.id)}) end`
    }
    return sql`${value} as ${sql.identifier(field.id)}`
  })
  return sql.join([sql`id, version, deleted`, ...columns], sql`, `)
}

function snapshot(row: Row | undefined, id?: string): RecordSnapshot {
  if (!row) throw new EngineError('NOT_FOUND', 'Запись не найдена.', { id })
  const { id: recordId, version, deleted, ...values } = row
  return { id: recordId, version, deleted, values }
}

async function selectRecord(tx: Tx, target: SQL, returning: SQL, id: string) {
  const { rows } = await tx.execute<Row>(sql`select ${returning} from ${target} where id = ${id}`)
  return snapshot(rows[0], id)
}

export async function readRecord(tx: Tx, collectionId: string, recordId: string, fields: Field[]) {
  const record = await selectRecord(tx, table(collectionId), recordProjection(fields), recordId)
  if (record.deleted) throw new EngineError('NOT_FOUND', 'Запись удалена.', { recordId })
  return record
}

async function requireTarget(tx: Tx, collectionId: string, id: string) {
  if (!await inUse(tx, table(collectionId), sql`id = ${id}`)) {
    throw new EngineError('NOT_FOUND', 'Связанная запись не найдена или удалена.', { collectionId, id })
  }
}

async function checkReferences(tx: Tx, collectionId: string, id: string, access?: ChatAccess) {
  await checkQueryDependencies(tx, { recordCollectionId: collectionId }, id, undefined, access)
  for (const link of await incomingLinks(tx, collectionId)) {
    if (await inUse(tx, table(link.collectionId), sql`${column(link.id)} = ${id}`)) {
      await access?.collection(link.collectionId)
      dependency(`На запись ссылается поле «${link.name}».`, link.id)
    }
  }
  for (const relation of await collectionRelations(tx, collectionId)) {
    const conditions: SQL[] = []
    if (relation.sourceCollectionId === collectionId) conditions.push(sql`source_id = ${id}`)
    if (relation.targetCollectionId === collectionId) conditions.push(sql`target_id = ${id}`)
    if (await inUse(tx, relationTable(relation.id), sql.join(conditions, sql` or `))) {
      await access?.entity('relation', relation.id)
      dependency(`Запись используется в связи «${relation.name}».`, relation.id)
    }
  }
}

async function checkReference(tx: Tx, field: Field, value: FieldValue | undefined) {
  if (typeof value !== 'string') return
  if (field.type === 'link') await requireTarget(tx, field.targetCollectionId!, value)
  if (field.type === 'choice') {
    const [option] = await tx.select().from(options).where(and(
      eq(options.id, value), eq(options.fieldId, field.id), eq(options.archived, false),
    ))
    if (!option) throw new EngineError('NOT_FOUND', 'В списке поля нет такого варианта.', { fieldId: field.id, value })
  }
}

type Assignment = { column: SQL, value: string | number | boolean | null | SQL }

async function assignments(
  tx: Tx, fields: Field[], values: Record<string, FieldValue>, resolve: (id: string) => string, access?: ChatAccess,
) {
  const result: Assignment[] = []
  const links = new Map<string, string>()
  const instants = new Map<string, string>()
  const byId = new Map(fields.map(field => [field.id, field]))
  for (const [key, raw] of Object.entries(values)) {
    const id = resolve(key)
    if (access?.sectionId) {
      const actual = await access.field(id, 'values')
      if (actual && !actual.archived && !byId.has(id)) access.reject(id, 'values')
    }
    const field = byId.get(id)
    if (!field) throw new EngineError('NOT_FOUND', 'Столбец отсутствует в таблице или перенесён в архив.', { fieldId: key })
    if (field.computed) {
      throw new EngineError('VALIDATION', `Столбец «${field.name}» вычисляется автоматически. Измените связанные записи.`,
        { fieldId: field.id }, 'commands[].values, вычисляемый столбец')
    }
    byId.delete(field.id)
    let input = raw
    if (typeof raw === 'string' && field.type !== 'text') {
      // Пропуск можно заполнить следующей командой. Сам текст, в том числе при отмене, храним дословно.
      if (field.required && !raw.trim()) input = null
      else if (field.type === 'choice' || field.type === 'link') input = resolve(raw)
    }
    const value = input === null ? null : parse(fieldTypes[field.type].schema, input, { field: key, type: field.type })
    await access?.value(field, value)
    await checkReference(tx, field, value)
    if (field.type === 'link' && typeof value === 'string') links.set(id, value)
    if (field.type === 'datetime' && typeof value === 'string') instants.set(id, value)
    if (value !== null && typeof value === 'object') {
      result.push({ column: column(field.id), value: value.amount })
      result.push({ column: currencyColumn(field.id), value: value.currency })
    }
    else {
      result.push({ column: column(field.id), value })
      if (field.type === 'money') result.push({ column: currencyColumn(field.id), value: null })
    }
  }
  return { pairs: result, links, instants }
}

// Если часы совпали с уже записанной отметкой, действие должно остаться
// после неё и при следующем чтении, когда порядка команд под рукой нет.
async function afterLinkedMarks(tx: Tx, collectionId: string, links: Map<string, string>, instant?: string) {
  const tracked = await tx.select({ owner: fieldTable.collectionId, computed: fieldTable.computed })
    .from(fieldTable).where(and(eq(fieldTable.archived, false), sql`${fieldTable.computed} ? 'baseline'`,
      sql`${fieldTable.computed}->>'sourceCollectionId' = ${collectionId}`))
  const bounds: SQL[] = []
  for (const { owner, computed } of tracked) {
    if (!computed || !('aggregate' in computed) || !computed.baseline) continue
    const id = links.get(computed.linkFieldId)
    if (!id) continue
    const at = column(computed.baseline.atFieldId)
    const sameInstant = instant ? sql`AND ${at} = ${instant}::timestamptz` : sql``
    bounds.push(sql`(SELECT ${at} FROM ${table(owner)} WHERE id = ${id} ${sameInstant})`)
  }
  if (bounds.length) return sql`greatest(clock_timestamp(), greatest(${sql.join(bounds, sql`, `)}) + interval '1 microsecond')`
}

type Write = {
  collectionId: string
  recordId?: string
  // Момент исходной отметки или единого распределения. Через публичные команды его подменить нельзя.
  recordedAt?: string
  values?: Record<string, FieldValue>
  expectedVersion?: number
  deleted?: boolean
  restore?: boolean
}

export async function writeRecord(tx: Tx, input: Write, resolve = (id: string) => id, access?: ChatAccess): Promise<Change> {
  const { collectionId, recordId, deleted = false } = input
  await access?.collection(collectionId)
  if (recordId) await access?.record(collectionId, recordId)
  const collection = await getCollection(tx, collectionId)
  const fields = await listFields(tx, collectionId)
  const returning = recordProjection(fields)
  const target = table(collectionId)
  let before: RecordSnapshot | null = null
  if (recordId) {
    before = await selectRecord(tx, target, returning, recordId)
    checkVersion(before, input.expectedVersion)
    if (before.deleted && !input.restore) throw new EngineError('NOT_FOUND', 'Запись удалена.', { recordId })
    if (input.restore) {
      for (const field of fields) {
        const value = before.values[field.id]
        if (value != null) await access?.value(field, value)
        await checkReference(tx, field, value)
      }
    }
    if (deleted) await checkReferences(tx, collectionId, recordId, access)
  }
  const { pairs, links, instants } = await assignments(tx, fields, input.values ?? {}, resolve, access)
  let statement: SQL
  if (recordId) {
    const set = pairs.map(p => sql`${p.column} = ${p.value}`)
    set.push(sql`version = version + 1`, sql`deleted = ${deleted}`, sql`updated_at = clock_timestamp()`)
    statement = sql`update ${target} set ${sql.join(set, sql`, `)} where id = ${recordId}`
  }
  else {
    const dateId = collection.event?.dateFieldId
    const recordedAt = input.recordedAt ?? (dateId && links.size
      ? await afterLinkedMarks(tx, collectionId, links, instants.get(dateId)) : undefined)
    if (recordedAt) pairs.push({ column: sql`created_at`, value: recordedAt })
    const insert = pairs.length
      ? sql`(${sql.join(pairs.map(p => p.column), sql`, `)}) values
          (${sql.join(pairs.map(p => sql`${p.value}`), sql`, `)})`
      : sql`default values`
    statement = sql`insert into ${target} ${insert}`
  }
  const { rows } = await tx.execute<Row>(sql`${statement} returning ${returning}`)
  return { kind: 'record', parentId: collectionId, before, after: snapshot(rows[0]) }
}

const edgeColumns = sql`id, version, deleted, source_id as "sourceId", target_id as "targetId"`

export async function writeEdge(
  tx: Tx, relationId: string, sourceId: string, targetId: string, deleted: boolean,
  undo?: { id: string, expectedVersion?: number },
): Promise<Change> {
  const relation = await getRelation(tx, relationId)
  const target = relationTable(relation.id)
  if (!deleted) {
    await requireTarget(tx, relation.sourceCollectionId, sourceId)
    await requireTarget(tx, relation.targetCollectionId, targetId)
  }
  let before: EdgeSnapshot | null = null
  let statement: SQL
  if (deleted || undo) {
    const where = undo ? sql`id = ${undo.id}` : sql`source_id = ${sourceId} and target_id = ${targetId} and not deleted`
    const { rows } = await tx.execute<EdgeSnapshot>(sql`select ${edgeColumns} from ${target} where ${where}`)
    if (!rows[0]) throw new EngineError('NOT_FOUND', 'Между этими записями нет связи.', { sourceId, targetId })
    before = rows[0]
    checkVersion(before, undo?.expectedVersion)
    statement = sql`update ${target} set deleted = ${deleted}, version = version + 1 where id = ${before.id}`
  }
  else {
    statement = sql`insert into ${target} (source_id, target_id) values (${sourceId}, ${targetId})`
  }
  const { rows } = await tx.execute<EdgeSnapshot>(sql`${statement} returning ${edgeColumns}`)
  return { kind: 'edge', parentId: relationId, before, after: rows[0]! }
}
