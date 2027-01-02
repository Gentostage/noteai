import { isDeepStrictEqual } from 'node:util'
import { and, eq, inArray, sql } from 'drizzle-orm'
import type { Command } from '../../shared/commands'
import { tableConditionsSchema, type QueryField, type TableCondition } from '../../shared/query'
import type { Tx } from '../db'
import { collections, fields, options, tableFilters, type Change, type Field, type SavedTableFilter } from '../db/schema'
import { checkVersion, getCollection } from './catalog'
import type { CommandContext } from './commands'
import { EngineError, parse } from './errors'
import { assertUnconverted } from './field-conversion/history'
import { table } from './names'
import { validateTableCondition, validateTableGroup } from './query/table-filter'

type Collection = typeof collections.$inferSelect
type FilterColumns = { collections: ReadonlyMap<string, Collection>, fields: ReadonlyMap<string, Field> }
type FilterOptions = Pick<SavedTableFilter, 'name' | 'filter' | 'groupBy' | 'archived'>

function filterColumns(collections: Collection[], fields: Field[]): FilterColumns {
  return { collections: new Map(collections.map(row => [row.id, row])), fields: new Map(fields.map(field => [field.id, field])) }
}

function filterField(available: FilterColumns, collection: Collection, { fieldId, via }: QueryField) {
  const field = available.fields.get(fieldId)
  const link = via ? available.fields.get(via) : undefined
  const validLink = link && link.collectionId === collection.id && link.type === 'link' && !link.computed
  const ownerId = via ? validLink && link.targetCollectionId : collection.id
  const owner = ownerId ? available.collections.get(ownerId) : undefined
  const target = field?.targetCollectionId ? available.collections.get(field.targetCollectionId) : undefined
  if (!field || !owner || owner.sectionId !== collection.sectionId || field.collectionId !== ownerId
    || (field.targetCollectionId && target?.sectionId !== collection.sectionId)) {
    throw new EngineError('VALIDATION', 'Столбец отбора или его связь недоступны в этом разделе.', { fieldId, via }, 'commands[].filter, недоступный столбец')
  }
  return field
}

export function validateSavedFilter(available: FilterColumns, collection: Collection,
  { filter, groupBy }: Pick<FilterOptions, 'filter' | 'groupBy'>, historical = false) {
  // При преобразовании столбца в формулу тип исходного ввода сохраняется.
  const definition = (field: Field) => historical && field.computed ? { ...field, computed: null } : field
  if (groupBy) validateTableGroup(definition(filterField(available, collection, { fieldId: groupBy })))
  return filter.map((condition) => {
    const field = filterField(available, collection, condition.field)
    validateTableCondition(condition, definition(field))
    return { condition, field }
  })
}

const conditionPath = ({ fieldId, via }: QueryField) => `${via ?? ''}/${fieldId}`

function referenceIds(condition: TableCondition) {
  const values = condition.op === 'in' ? condition.values
    : condition.op === 'eq' && typeof condition.value === 'string' ? [condition.value] : []
  return new Set(values.map(id => id.toLowerCase()))
}

type FilterReference = { id: string, fieldId: string }

export function historicalFilterReferences(
  available: FilterColumns, view: Pick<SavedTableFilter, 'collectionId' | 'filter' | 'groupBy'>,
) {
  const collection = available.collections.get(view.collectionId)
  if (!collection) throw new EngineError('VALIDATION', 'Таблица сохранённого отбора недоступна.')
  const filter = parse(tableConditionsSchema, view.filter)
  if (!isDeepStrictEqual(filter, view.filter)) {
    throw new EngineError('VALIDATION', 'Сохранённое описание неполное или неверно оформлено.')
  }
  const choices: FilterReference[] = []
  const links: (FilterReference & { target: string })[] = []
  for (const { field, condition } of validateSavedFilter(available, collection, { filter, groupBy: view.groupBy }, true)) {
    if (field.type !== 'link' && field.type !== 'choice') continue
    for (const id of referenceIds(condition)) {
      if (field.type === 'choice') choices.push({ id, fieldId: field.id })
      else links.push({ id, fieldId: field.id, target: field.targetCollectionId! })
    }
  }
  return { choices, links }
}

export function validateHistoricalFilterChoices(choices: FilterReference[], owners: ReadonlyMap<string, { fieldId: string }>) {
  if (choices.some(({ id, fieldId }) => owners.get(id)?.fieldId !== fieldId)) {
    throw new EngineError('VALIDATION', 'Вариант принадлежит другому столбцу.')
  }
}

async function validateValues(tx: Tx, condition: TableCondition, field: Field, previous?: TableCondition) {
  if (field.type !== 'choice' && field.type !== 'link') return
  // При восстановлении ZIP удалённая цель ссылки отсутствует. Прежний ID допустим в том же условии.
  const kept = field.type === 'link' && previous ? referenceIds(previous) : undefined
  const ids = [...referenceIds(condition)].filter(id => !kept?.has(id))
  if (!ids.length) return
  // Архивный вариант или удалённая запись по-прежнему принадлежат источнику условия.
  const found = field.type === 'choice'
    ? await tx.select({ id: options.id }).from(options).where(and(eq(options.fieldId, field.id), inArray(options.id, ids)))
    : (await tx.execute<{ id: string }>(sql`select id from ${table(field.targetCollectionId!)} where id = any(${sql.param(ids)}::uuid[])`)).rows
  if (ids.length !== found.length) {
    throw new EngineError('VALIDATION', 'Значение отбора недоступно для выбранного столбца.', { fieldId: field.id }, 'commands[].filter, чужое значение')
  }
}

export async function visibleTableFilters(tx: Tx, collections: Collection[], fields: Field[]) {
  if (!collections.length) return []
  const available = filterColumns(collections, fields)
  const saved = await tx.select().from(tableFilters)
    .where(and(eq(tableFilters.archived, false), inArray(tableFilters.collectionId, [...available.collections.keys()])))
    .orderBy(tableFilters.position, tableFilters.id)
  return saved.filter((view) => {
    try {
      validateSavedFilter(available, available.collections.get(view.collectionId)!, view)
      return true
    }
    catch (error) {
      if (error instanceof EngineError && error.code === 'VALIDATION') return false
      throw error
    }
  })
}

async function currentFilter(tx: Tx, filterId: string, version?: number, includeArchived = false) {
  const [before] = await tx.select().from(tableFilters).where(eq(tableFilters.id, filterId))
  if (!before || (!includeArchived && before.archived)) throw new EngineError('NOT_FOUND', 'Сохранённый отбор не найден.')
  checkVersion(before, version)
  return before
}

function change(before: SavedTableFilter | null, after: SavedTableFilter): Change {
  return { kind: 'table_filter', parentId: after.collectionId, before, after }
}

async function updateFilter(tx: Tx, before: SavedTableFilter, patch: FilterOptions) {
  const { name, filter, groupBy, archived } = patch
  const [after] = await tx.update(tableFilters).set({ name, filter, groupBy, archived, version: before.version + 1 })
    .where(eq(tableFilters.id, before.id)).returning()
  return change(before, after!)
}

export async function saveTableFilter({ tx, resolve }: CommandContext, cmd: Extract<Command, { op: 'saveTableFilter' }>) {
  const collection = await getCollection(tx, resolve(cmd.collectionId))
  const before = cmd.filterId ? await currentFilter(tx, cmd.filterId) : undefined
  if (before && before.collectionId !== collection.id) throw new EngineError('NOT_FOUND', 'Сохранённый отбор не принадлежит этой таблице.')
  if (before) checkVersion(before, cmd.expectedVersion)
  const tables = await tx.select().from(collections).where(and(eq(collections.sectionId, collection.sectionId), eq(collections.archived, false)))
  const columns = await tx.select().from(fields)
    .where(and(eq(fields.archived, false), inArray(fields.collectionId, tables.map(row => row.id))))
  const { name, filter, groupBy } = cmd
  const previous = new Map(before?.filter.map(condition => [conditionPath(condition.field), condition]))
  for (const { condition, field } of validateSavedFilter(filterColumns(tables, columns), collection, cmd)) {
    await validateValues(tx, condition, field, previous.get(conditionPath(condition.field)))
  }
  if (before) {
    if (before.name === name && before.groupBy === groupBy && isDeepStrictEqual(before.filter, filter)) return []
    return updateFilter(tx, before, { name, filter, groupBy, archived: false })
  }
  const [after] = await tx.insert(tableFilters).values({ collectionId: collection.id, name, filter, groupBy }).returning()
  return change(null, after!)
}

export async function archiveTableFilter({ tx }: CommandContext, cmd: Extract<Command, { op: 'archiveTableFilter' }>) {
  const before = await currentFilter(tx, cmd.filterId, cmd.expectedVersion)
  await getCollection(tx, before.collectionId)
  return updateFilter(tx, before, { ...before, archived: true })
}

export async function restoreTableFilter(tx: Tx, { before, after }: Change, expectedVersion: number | undefined, position: number) {
  if (!('filter' in after) || (before && !('filter' in before))) throw new EngineError('DATABASE', 'Повреждён отбор в журнале.')
  const current = await currentFilter(tx, after.id, expectedVersion, true)
  const collection = await getCollection(tx, current.collectionId)
  if (before && !before.archived) {
    const tables = await tx.select().from(collections).where(eq(collections.sectionId, collection.sectionId))
    const columns = await tx.select().from(fields).where(inArray(fields.collectionId, tables.map(row => row.id)))
    try {
      const { choices, links } = historicalFilterReferences(filterColumns(tables, columns), before)
      // ID ссылок уже проверили при сохранении или импорте. Они сохраняют
      // смысл, пока не менялось назначение поля. Удалённая цель в ZIP отсутствует.
      const referenceFields = new Set([...links, ...choices].map(({ fieldId }) => fieldId))
      if (referenceFields.size) await assertUnconverted(tx, [...referenceFields], position)
      if (choices.length) {
        const rows = await tx.select({ id: options.id, fieldId: options.fieldId }).from(options)
          .where(inArray(options.id, [...new Set(choices.map(({ id }) => id))]))
        validateHistoricalFilterChoices(choices, new Map(rows.map(row => [row.id, row])))
      }
    }
    catch (error) {
      if (!(error instanceof EngineError) || error.code !== 'VALIDATION') throw error
      throw new EngineError('CONFLICT', `Не удалось вернуть отбор «${before.name}». ${error.message}`, error.details)
    }
  }
  return updateFilter(tx, current, before ?? { ...current, archived: true })
}
