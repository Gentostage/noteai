import type { QueryColumn, QueryResult } from '../../shared/model'
import type { Query } from '../../shared/query'
import { widgetBlocks, widgetInputs, widgetLimits, type WidgetFormulaBinding, type WidgetInput, type WidgetView } from '../../shared/widgets'
import type { Tx } from '../db'
import type { Widget } from '../db/schema'
import type { CatalogLookup } from './catalog'
import { EngineError } from './errors'
import { compileWidgetFormula } from './formula-values'
import { validateQueryColumns } from './query'
import type { QueryCalendar } from './query/events'
import { isScopeViolation, type ChatAccess } from './scope'
import { checkWidgetBlocks } from './widget-data/blocks'
import { validateWidgetRecords, widgetRecordReferences } from './widget-records'
import { publicWidget } from './widget-views'

function invalid(message: string): never {
  throw new EngineError('VALIDATION', message)
}

async function withinBinding<T>(label: string, validate: () => T | Promise<T>): Promise<T> {
  try { return await validate() }
  catch (error) {
    if (!(error instanceof EngineError) || error.code === 'DATABASE' || error.code === 'BUSY') throw error
    throw new EngineError('VALIDATION', `${label}. ${error.message}`, error.details)
  }
}

function archiveQuery(query: Query, table: ReturnType<CatalogLookup['collection']>, catalog: CatalogLookup): Query {
  // Дату в действующей таблице могли убрать после архивации потребителя.
  if (catalog.historical && query.timeline && !query.sinceLast && !table.event?.dateFieldId) {
    return { ...query, timeline: 'all' }
  }
  return query
}

type ValidationOptions = { validateRecords?: boolean, checkLegacyChart?: boolean }

export async function validateWidgetColumns(
  tx: Tx, row: Widget, catalog: CatalogLookup, calendar: QueryCalendar, access: ChatAccess, options?: ValidationOptions,
) {
  const { root, style, bindings } = row
  const blocks = widgetBlocks(root)
  if (row.homeSize !== null && blocks.length > widgetLimits[row.homeSize]) {
    invalid(`В размере ${row.homeSize} на Главной помещается ${widgetLimits[row.homeSize]} блоков.`)
  }
  const datasetSlots = new Set(blocks.flatMap(block =>
    block.kind === 'list' || block.kind === 'chart' || block.kind === 'sparkline' ? [block.slot] : []))
  const data: Record<string, QueryResult> = Object.create(null)

  const { inputColumns, formulaColumn } = bindingColumns(tx, catalog, calendar, access, options)
  for (const [slot, binding] of Object.entries(bindings)) {
    const columns = await withinBinding(`Привязка «${slot}»`, async () => {
      if (binding.kind !== 'query' && datasetSlots.has(slot)) invalid('Для списка или графика задайте источник с kind:query.')
      if (binding.kind === 'formula') return [await formulaColumn(binding)]
      return (await inputColumns(binding, root.kind === 'chart' && root.slot === slot)).columns
    })
    data[slot] = { columns, rows: [] }
  }
  // При восстановлении сохраняем допустимые конфигурации старого API.
  const legacyChart = root.kind === 'chart' && root.id === 'chart' && root.slot === 'data'
  if (legacyChart && !options?.checkLegacyChart) return
  const view: WidgetView = { ...publicWidget(row), root, style, bindings, data, sources: {}, errors: {} }
  checkWidgetBlocks(view, (_slot, error) => { throw error }, { allowEmptyChart: legacyChart })
}

// Аргументы и тип проверяются даже в пустой таблице. Числа могут быть
// временно неизвестны, например при несовпадении валют в связанных строках.
export function bindingColumns(
  tx: Tx, catalog: CatalogLookup, calendar: QueryCalendar, access: ChatAccess, { validateRecords = true }: ValidationOptions = {},
) {
  async function inputColumns(input: WidgetInput, legacyChart = false): Promise<{ columns: QueryColumn[], count?: boolean }> {
    if (input.kind === 'record') {
      const collection = catalog.collection(input.collectionId)
      await access.collection(collection.id)
      const fieldId = input.fieldId ?? collection.titleFieldId
      const field = fieldId ? catalog.field(fieldId) : undefined
      if (field && field.collectionId !== collection.id) invalid('Выберите столбец указанной таблицы.')
      if (field) await access.field(field.id)
      const computed = field?.computed
      return {
        columns: [{ key: 'value', ...(input.fieldId && field ? { type: field.type, unit: field.unit } : { type: 'text' as const }) }],
        count: !!computed && 'aggregate' in computed && computed.aggregate === 'count',
      }
    }

    const collection = catalog.collection(input.query.collectionId)
    const query = archiveQuery(input.query, collection, catalog)
    // Старый API отдельного графика допускал внешний источник.
    const labels = await access.query({ ...query, recordIds: undefined }).catch((error: unknown) => {
      if (legacyChart && isScopeViolation(error)) return undefined
      throw error
    })
    const columns = await validateQueryColumns(tx, query, calendar, catalog, labels)
    if (input.key && !columns.some(column => column.key === input.key)) {
      invalid(`Ключ «${input.key}» отсутствует в результате запроса.`)
    }
    return { columns }
  }

  async function formulaColumn(binding: WidgetFormulaBinding) {
    const inputs: Record<string, QueryResult> = Object.create(null)
    const counts = new Set<string>()
    for (const [name, input] of Object.entries(binding.inputs)) {
      const { columns, count } = await withinBinding(`Вход «${name}»`, () => inputColumns(input))
      inputs[name] = { columns, rows: [] }
      if (count) counts.add(name)
    }
    const { column } = await compileWidgetFormula(binding, inputs, counts)
    if (validateRecords) await validateWidgetRecords(tx, widgetRecordReferences(widgetInputs(binding)), catalog)
    return column
  }
  return { inputColumns, formulaColumn }
}
