import { isDeepStrictEqual } from 'node:util'
import { and, eq, isNotNull, or } from 'drizzle-orm'
import type { Command } from '../../shared/commands'
import { calculationFields } from '../../shared/record-labels'
import { isTableColumnField, tableTitleFieldId, type TableColumn } from '../../shared/table-columns'
import { collections, fields, type Field } from '../db/schema'
import { changeCatalog, checkVersion, getCollection } from './catalog'
import type { CommandContext } from './commands'
import { EngineError } from './errors'
import { isScopeViolation } from './scope'

type Collection = typeof collections.$inferSelect

function displayFields(collection: Collection, own: Field[]) {
  const technical = calculationFields({ collections: [collection], fields: own })
  return own.filter(field => !technical.has(field.id) || field.id === collection.titleFieldId)
}

function appendNewColumns(stored: TableColumn[], available: Field[]): TableColumn[] {
  const known = new Set(stored.map(column => column.fieldId))
  return [...stored, ...available.filter(field => !known.has(field.id)).map(field => ({ fieldId: field.id }))]
}

export function catalogColumns(collection: Collection, own: Field[], incoming: Field[], manual: boolean): TableColumn[] | null {
  if (!collection.columns) return null
  const display = displayFields(collection, own)
  const available = [...display, ...incoming]
  const ids = new Set(available.map(field => field.id))
  const title = tableTitleFieldId(collection, display)
  return appendNewColumns(collection.columns.filter(column => ids.has(column.fieldId)), available)
    .map(({ fieldId, hidden, width }) => ({
      fieldId, ...(hidden && fieldId !== title && { hidden }), ...(manual && width !== undefined && { width }),
    }))
}

export async function setColumns({ tx, resolve, access }: CommandContext, cmd: Extract<Command, { op: 'setColumns' }>) {
  const collection = await getCollection(tx, resolve(cmd.collectionId))
  checkVersion(collection, cmd.expectedVersion)
  const rows = await tx.select({ field: fields, source: { id: collections.id, sectionId: collections.sectionId } }).from(fields)
    .innerJoin(collections, eq(collections.id, fields.collectionId))
    .where(and(eq(fields.archived, false), eq(collections.archived, false), eq(collections.sectionId, collection.sectionId),
      or(eq(fields.collectionId, collection.id), and(eq(fields.targetCollectionId, collection.id), isNotNull(fields.inside)))))
    .orderBy(fields.position, fields.id)
  const valid: Field[] = []
  for (const { field, source } of rows) {
    if (!isTableColumnField(collection, field, source)) continue
    if (access && field.computed) {
      try { await access.field(field.id, 'columns[].fieldId') }
      catch (error) {
        if (isScopeViolation(error)) continue
        throw error
      }
    }
    valid.push(field)
  }
  const own = displayFields(collection, valid.filter(field => field.collectionId === collection.id))
  const available = [...own, ...valid.filter(field => field.collectionId !== collection.id)]
  const ids = new Set(available.map(field => field.id))
  const title = tableTitleFieldId(collection, own)
  const requested = new Map<string, TableColumn>()
  for (const column of cmd.columns) {
    const fieldId = resolve(column.fieldId)
    await access?.field(fieldId, 'columns[].fieldId')
    if (!ids.has(fieldId) || requested.has(fieldId)) {
      throw new EngineError('VALIDATION', 'Укажите каждый доступный столбец этой таблицы не более одного раза.',
        { fieldId }, 'commands[].columns[].fieldId, чужой или повторный столбец')
    }
    if (column.hidden && fieldId === title) {
      throw new EngineError('VALIDATION', 'Столбец с названием записи нельзя скрыть.', { fieldId }, 'commands[].columns[].hidden, поле названия')
    }
    requested.set(fieldId, { ...column, fieldId })
  }
  // Переставляем только перечисленные столбцы, сохраняя места и настройки остальных.
  const old = appendNewColumns(collection.columns ?? [], available)
  const previous = new Map(old.map(column => [column.fieldId, column]))
  const next = requested.values()
  const columns = old.map((column) => {
    if (!requested.has(column.fieldId)) return column
    const patch = next.next().value!
    const merged = { ...previous.get(patch.fieldId), ...patch }
    if (!merged.hidden) delete merged.hidden
    return merged
  })
  if (isDeepStrictEqual(collection.columns, columns)) return []
  return changeCatalog(tx, 'collection', collection.id, { columns })
}
