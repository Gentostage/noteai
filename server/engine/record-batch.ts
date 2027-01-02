import { createHash } from 'node:crypto'
import { sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import { formatCell } from '../../shared/format'
import type { CellValue } from '../../shared/model'
import { querySchema } from '../../shared/query'
import { recordSelectionSchema, type RecordBatch, type RecordSelection } from '../../shared/record-batch'
import { calculationFields, selectRecordLabels, transferLabel } from '../../shared/record-labels'
import { withTransaction, type Tx } from '../db'
import type { Change, RecordSnapshot } from '../db/schema'
import { checkVersion, collectionRelations, getCollection, incomingLinks, listFields } from './catalog'
import { EngineError, parse } from './errors'
import { column, relationTable, table } from './names'
import type { EventTable } from './obligation-query'
import { executeQuery } from './query'
import { checkRecordQueryDependencies } from './query-dependencies'
import { queryCalendar } from './query/filters'
import { createOption } from './record-options'
import { selectedRecordParts } from './record-parts'
import { readRecordSnapshots, writableField, writeRecordSet } from './records'

type SelectionState = Awaited<ReturnType<typeof selectedRecordParts>>

function selectionRevision(collectionId: string, { living, members }: SelectionState) {
  // Запрос упорядочивает оба набора независимо от последовательности выбора в браузере.
  return createHash('sha256').update(JSON.stringify([collectionId, living, members])).digest('hex')
}

export async function readRecordSelection(input: unknown, { pool }: { pool: Pool }): Promise<RecordSelection> {
  const { collectionId, recordIds } = parse(recordSelectionSchema, input)
  return withTransaction(pool, async (tx) => {
    const state = await selectedRecordParts(tx, collectionId, recordIds)
    const versions = new Map(state.living.map(row => [row.id, row.version]))
    const records = recordIds.flatMap(id => versions.has(id) ? [{ id, version: versions.get(id)! }] : [])
    return { records, total: state.members.length, revision: selectionRevision(collectionId, state) }
  }, 'read')
}

type SelectedRecord = RecordBatch['records'][number]

function checkSelection<T extends { id: string, version: number, deleted?: boolean }>(
  selected: SelectedRecord[], live: ReadonlyMap<string, T>,
) {
  return selected.map(({ id, expectedVersion }) => {
    const row = live.get(id)
    if (!row || row.deleted) throw new EngineError('CONFLICT', 'Одна из выбранных записей удалена.', { id })
    checkVersion(row, expectedVersion)
    return row
  })
}

export async function checkExternalReferences(tx: Tx, collectionId: string, selected: ReadonlyMap<string, Set<string>>) {
  const ids = selected.get(collectionId)!
  const keys = sql`${sql.param([...ids])}::uuid[]`
  await checkRecordQueryDependencies(tx, collectionId, ids)
  for (const link of await incomingLinks(tx, collectionId)) {
    const internal = selected.get(link.collectionId)
    const outside = internal ? sql`AND id <> ALL(${sql.param([...internal])}::uuid[])` : sql``
    const target = column(link.id)
    const { rows } = await tx.execute<{ id: string }>(sql`
      SELECT ${target} AS id FROM ${table(link.collectionId)}
      WHERE NOT deleted AND ${target} = ANY(${keys}) ${outside} LIMIT 1`)
    if (rows[0]) throw new EngineError('DEPENDENCY', `На запись ссылается поле «${link.name}».`, { id: link.id, recordId: rows[0].id })
  }
  for (const relation of await collectionRelations(tx, collectionId)) {
    const endpoints = []
    if (relation.sourceCollectionId === collectionId) endpoints.push(sql`source_id`)
    if (relation.targetCollectionId === collectionId) endpoints.push(sql`target_id`)
    const conditions = endpoints.map(endpoint => sql`${endpoint} = ANY(${keys})`)
    const matched = sql.join(endpoints.map((endpoint, i) => sql`WHEN ${conditions[i]} THEN ${endpoint}`), sql` `)
    const { rows } = await tx.execute<{ id: string }>(sql`
      SELECT CASE ${matched} END AS id FROM ${relationTable(relation.id)}
      WHERE NOT deleted AND (${sql.join(conditions, sql` OR `)}) LIMIT 1`)
    if (rows[0]) throw new EngineError('DEPENDENCY', `Запись используется в связи «${relation.name}».`, { id: relation.id, recordId: rows[0].id })
  }
}

async function dependencyTitle(tx: Tx, { meta, fields }: EventTable, id: string, timeZone: string, now: Date) {
  const input = [...fields.values()].filter(field => !field.computed)
  const query = querySchema.parse({ collectionId: meta.id, recordIds: [id], limit: 1,
    select: input.map(field => ({ key: field.id, field: { fieldId: field.id } })) })
  const { rows } = await executeQuery(tx, query, queryCalendar(timeZone, now))
  const row: Record<string, CellValue> & { id: string } = { ...rows[0], id }
  const named = meta.titleFieldId ? fields.get(meta.titleFieldId) : undefined
  const available = (fieldId: string) => {
    const value = row[fieldId]
    return value != null && (typeof value !== 'string' || value.trim())
  }
  const explicit = named && available(named.id) ? formatCell(row[named.id], named, timeZone) : undefined
  const label = selectRecordLabels([row], input, meta.titleFieldId, meta.event?.labelFieldId).get(id)?.text
  const fallback = input.find(field => available(field.id))
  return transferLabel(row, meta.event?.transfer) ?? explicit ?? label ?? (fallback ? formatCell(row[fallback.id], fallback, timeZone) : 'Без названия')
}

async function deleteRecords(tx: Tx, input: Extract<RecordBatch, { op: 'delete' }>, timeZone: string, now: Date) {
  const { collectionId, records, revision } = input
  const state = await selectedRecordParts(tx, collectionId, records.map(record => record.id))
  if (selectionRevision(collectionId, state) !== revision) {
    throw new EngineError('CONFLICT', 'Выбранные записи или строки внутри них изменились. Подтвердите удаление заново.')
  }
  checkSelection(records, new Map(state.living.map(row => [row.id, row])))
  const groups = Map.groupBy(state.members, member => member.collectionId)
  const selected = new Map([...groups].map(([id, members]) => [id, new Set(members.map(member => member.id))]))
  selected.set(collectionId, new Set(records.map(record => record.id)))
  for (const [id, keys] of selected) {
    try { await checkExternalReferences(tx, id, selected) }
    catch (error) {
      if (!(error instanceof EngineError) || error.code !== 'DEPENDENCY') throw error
      const { recordId = error.details.id } = error.details
      if (typeof recordId !== 'string' || !keys.has(recordId)) throw error
      const label = await dependencyTitle(tx, state.catalog.get(id)!, recordId, timeZone, now)
      throw new EngineError(error.code, `Запись «${label}». ${error.message}`, { ...error.details, collectionId: id, recordId })
    }
  }
  // Сначала строки внутри, затем сами записи. Все ссылки между удаляемыми строками исчезают вместе.
  const changes: Change[] = []
  for (const [id, keys] of selected) {
    const fields = [...state.catalog.get(id)!.fields.values()]
    const saved = await readRecordSnapshots(tx, id, fields, [...keys])
    const updated = await writeRecordSet(tx, id, fields, [...keys].map(key => saved.get(key)!), true)
    for (const change of updated) changes.push(change)
  }
  return changes
}

function completedBatch(changes: Change[], refs: Record<string, string> = {}) {
  const first = changes.find(change => change.kind === 'record')!
  Object.assign(first.after, { recordBatch: true })
  return { changes, refs }
}

export async function writeRecordBatch(tx: Tx, input: RecordBatch, timeZone: string, now: Date) {
  if (input.op === 'delete') return completedBatch(await deleteRecords(tx, input, timeZone, now))
  const { collectionId, records, fieldId } = input
  const collection = await getCollection(tx, collectionId)
  const fields = await listFields(tx, collectionId)
  const field = writableField(new Map(fields.map(field => [field.id, field])), fieldId)
  if (calculationFields({ collections: [collection], fields }).has(field.id)) {
    throw new EngineError('VALIDATION', `Столбец «${field.name}» служит для расчёта. Выберите вводимый столбец.`, { fieldId })
  }
  const before = checkSelection<RecordSnapshot>(records, await readRecordSnapshots(tx, collectionId, fields, records.map(record => record.id)))
  const changes: Change[] = []
  const refs: Record<string, string> = {}
  if ('newOption' in input) {
    const option = await createOption(tx, field, input.newOption)
    changes.push(option)
    refs.option = option.after.id
  }
  changes.push(...await writeRecordSet(tx, collectionId, fields, before, false, { [fieldId]: 'newOption' in input ? refs.option! : input.value }))
  return completedBatch(changes, refs)
}
