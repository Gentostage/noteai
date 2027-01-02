import { and, eq, inArray, sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import type { FieldValue } from '../../shared/fields'
import type { Tx } from '../db'
import { fields as fieldTable, files, options } from '../db/schema'
import type { Change, EdgeSnapshot, Field, RecordSnapshot } from '../db/schema'
import { checkVersion, collectionRelations, dependency, getCollection, getRelation, incomingLinks, inUse, listFields } from './catalog'
import { EngineError, parse } from './errors'
import { fieldTypes } from './field-types'
import { column, currencyColumn, relationTable, table } from './names'
import { checkQueryDependencies } from './query-dependencies'
import { scopeViolation, type ChatAccess } from './scope'

type Row = Record<string, FieldValue> & { id: string, version: number, deleted: boolean, fileIds: string[] }

export function recordFieldValue(field: Field) {
  const c = column(field.id)
  let value = c
  if (field.type === 'decimal') value = sql`${c}::text`
  if (field.type === 'date' || field.type === 'datetime') value = sql`to_json(${c})`
  if (field.type === 'money') {
    value = sql`case when ${c} is not null then
      json_build_object('amount', ${c}::text, 'currency', ${currencyColumn(field.id)}) end`
  }
  return value
}

export function recordProjection(fields: Field[]) {
  const columns = fields.filter(f => !f.computed).map(f => sql`${recordFieldValue(f)} as ${sql.identifier(f.id)}`)
  return sql.join([sql`id, version, deleted, file_ids AS "fileIds"`, ...columns], sql`, `)
}

function snapshot(row: Row | undefined, id?: string): RecordSnapshot {
  if (!row) throw new EngineError('NOT_FOUND', 'Запись не найдена.', { id })
  const { id: recordId, version, deleted, fileIds, ...values } = row
  return { id: recordId, version, deleted, values, ...(fileIds.length && { fileIds }) }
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

export function writableField(fields: ReadonlyMap<string, Field>, id: string, key = id) {
  const field = fields.get(id)
  if (!field) throw new EngineError('NOT_FOUND', 'Столбец отсутствует в таблице или перенесён в архив.', { fieldId: key })
  if (field.computed) {
    throw new EngineError('VALIDATION', `Столбец «${field.name}» вычисляется автоматически. Измените связанные записи.`,
      { fieldId: field.id }, 'commands[].values, вычисляемый столбец')
  }
  return field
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
    const field = writableField(byId, id, key)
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
  fileIds?: string[]
  expectedVersion?: number
  deleted?: boolean
  restore?: boolean
}

async function checkRecordFiles(tx: Tx, fileIds: string[]) {
  if (!fileIds.length) return
  const present = new Set((await tx.select({ id: files.id }).from(files).where(inArray(files.id, fileIds))).map(row => row.id))
  const missing = fileIds.find(id => !present.has(id))
  if (missing) throw new EngineError('NOT_FOUND', 'Прикреплённый файл не найден.', { fileId: missing })
}

export async function writeRecord(tx: Tx, input: Write, resolve = (id: string) => id, access?: ChatAccess): Promise<Change> {
  const { collectionId, recordId, deleted = false } = input
  if (input.fileIds !== undefined && access) scopeViolation()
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
  if (input.fileIds !== undefined) {
    await checkRecordFiles(tx, input.fileIds)
    pairs.push({ column: sql`file_ids`, value: sql`${sql.param(input.fileIds)}::uuid[]` })
  }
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

export async function readRecordSnapshots(tx: Tx, collectionId: string, fields: Field[], ids: string[]) {
  const { rows } = await tx.execute<Row>(sql`SELECT ${recordProjection(fields)} FROM ${table(collectionId)}
    WHERE id = ANY(${sql.param(ids)}::uuid[])`)
  return new Map(rows.map(row => [row.id, snapshot(row)]))
}

function recordChanges(collectionId: string, before: RecordSnapshot[], updated: Row[]): Change[] {
  const after = new Map(updated.map(row => [row.id, snapshot(row)]))
  return before.map(record => ({ kind: 'record', parentId: collectionId, before: record, after: after.get(record.id)! }))
}

export async function writeRecordSet(
  tx: Tx, collectionId: string, fields: Field[], records: RecordSnapshot[], deleted: boolean, values?: Record<string, FieldValue>,
) {
  const { pairs } = values ? await assignments(tx, fields, values, id => id.toLowerCase()) : { pairs: [] }
  const set = pairs.map(pair => sql`${pair.column} = ${pair.value}`)
  set.push(sql`version = version + 1`, sql`deleted = ${deleted}`, sql`updated_at = clock_timestamp()`)
  const { rows } = await tx.execute<Row>(sql`UPDATE ${table(collectionId)} SET ${sql.join(set, sql`, `)}
    WHERE id = ANY(${sql.param(records.map(record => record.id))}::uuid[]) RETURNING ${recordProjection(fields)}`)
  return recordChanges(collectionId, records, rows)
}

type RecordPatch = { recordId: string, cells: Record<string, FieldValue>, fileList?: string[], removed: boolean }

export async function patchRecordSet(tx: Tx, collectionId: string, fields: Field[], records: RecordSnapshot[], patches: RecordPatch[]) {
  const byId = new Map(fields.map(field => [field.id, field]))
  const cellIds = new Set(patches.flatMap(patch => Object.keys(patch.cells)))
  const set: SQL[] = []
  for (const id of cellIds) {
    const field = writableField(byId, id)
    for (const { cells } of patches) {
      const value = cells[id]
      if (value != null) parse(fieldTypes[field.type].schema, value, { field: id, type: field.type })
    }
    const target = column(id)
    const value = field.type === 'money' ? sql`p.cells->${id}->>'amount'` : sql`p.cells->>${id}`
    set.push(sql`${target} = CASE WHEN p.cells ? ${id} THEN (${value})::${fieldTypes[field.type].sqlType} ELSE ${target} END`)
    if (field.type === 'money') {
      const currency = currencyColumn(id)
      set.push(sql`${currency} = CASE WHEN p.cells ? ${id} THEN p.cells->${id}->>'currency' ELSE ${currency} END`)
    }
  }
  const fileIds = [...new Set(patches.flatMap(patch => patch.fileList ?? []))]
  if (patches.some(patch => patch.fileList !== undefined)) {
    await checkRecordFiles(tx, fileIds)
    set.push(sql`file_ids = coalesce(p."fileList", file_ids)`)
  }
  set.push(sql`version = version + 1`, sql`deleted = p.removed`, sql`updated_at = clock_timestamp()`)
  const { rows } = await tx.execute<Row>(sql`UPDATE ${table(collectionId)} SET ${sql.join(set, sql`, `)}
    FROM jsonb_to_recordset(${JSON.stringify(patches)}::jsonb) AS p("recordId" uuid, cells jsonb, "fileList" uuid[], removed boolean)
    WHERE id = p."recordId" RETURNING ${recordProjection(fields)}`)
  return recordChanges(collectionId, records, rows)
}

// Для возвращаемых записей проверяем все ссылки, для изменённых — только возвращённые значения.
export async function checkRestoredReferences(tx: Tx, fields: Field[], changes: Change[]) {
  for (const field of fields) {
    if (field.type !== 'link' && field.type !== 'choice') continue
    const ids = new Set<string>()
    for (const { before, after } of changes) {
      if (!before || !('values' in before) || !('values' in after) || after.deleted) continue
      const value = after.values[field.id]
      if (typeof value === 'string' && (before.deleted || before.values[field.id] !== value)) ids.add(value)
    }
    await checkReferenceSet(tx, field, ids)
  }
}

export async function checkReferenceSet(tx: Tx, field: Field, ids: Set<string>) {
  if (!ids.size) return
  const chosen = sql`id = ANY(${sql.param([...ids])}::uuid[])`
  const existing = field.type === 'link'
    ? (await tx.execute<{ id: string }>(sql`SELECT id FROM ${table(field.targetCollectionId!)} WHERE NOT deleted AND ${chosen}`)).rows
    : await tx.select({ id: options.id }).from(options).where(and(eq(options.fieldId, field.id), eq(options.archived, false), chosen))
  for (const { id } of existing) ids.delete(id)
  if (!ids.size) return
  const id = ids.values().next().value!
  if (field.type === 'link') throw new EngineError('NOT_FOUND', 'Связанная запись не найдена или удалена.', { collectionId: field.targetCollectionId, id })
  throw new EngineError('NOT_FOUND', 'В списке поля нет такого варианта.', { fieldId: field.id, value: id })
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
