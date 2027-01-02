import { and, eq, inArray } from 'drizzle-orm'
import type { Pool } from 'pg'
import { formatCell } from '../../shared/format'
import { formulaPreviewSchema, type FormulaPreview } from '../../shared/formula-preview'
import { printColumnFormula } from '../../shared/formula-text/column-print'
import { formulaLookups, parseFormula } from '../../shared/formula-text/parse'
import { printFormula } from '../../shared/formula-text/print'
import { FormulaTextError, type FormulaScope, type RecordLookup } from '../../shared/formula-text/types'
import type { WidgetFormulaBinding } from '../../shared/widgets'
import { withTransaction, type Tx } from '../db'
import { options } from '../db/schema'
import { getCustomSection } from './catalog'
import { prepareColumnScope, previewColumn } from './column-formula-preview'
import { EngineError, parse } from './errors'
import { formulaCatalog, lookupFormulaRecords } from './formula-records'
import { previewGoal, printGoalFormula, savedGoalFormula } from './goal-formula'
import { eventCatalog } from './obligation-query'
import { computedQuery } from './query/computed'
import type { QueryCalendar } from './query/events'
import { queryCalendar } from './query/filters'
import { previewFormulaCard, savedFormulaCard } from './widget-formula'
import { widgetRecordReferences, widgetRecordTable } from './widget-records'

type Context = { pool: Pool, timeZone?: string, currency: string, now?: Date }

function boundNames(binding: WidgetFormulaBinding | undefined, scope: FormulaScope): RecordLookup[] {
  const inputs = binding ? Object.values(binding.inputs)
    : Object.values(scope.originalColumn?.rollups ?? {}).map(item => ({ kind: 'query' as const, query: computedQuery(item) }))
  const links = new Map(scope.catalog.fields.map(field => [field.id, field.targetCollectionId]))
  return widgetRecordReferences(inputs).flatMap((ref) => {
    const collectionId = widgetRecordTable(ref, links)
    return collectionId ? [{ collectionId, id: ref.recordId, name: '' }] : []
  })
}

async function formulaPage(tx: Tx, sectionId: string, currency: string, calendar: QueryCalendar) {
  await getCustomSection(tx, sectionId)
  const tables = await eventCatalog(tx, sectionId)
  const catalog = formulaCatalog(tables)
  calendar.page = { tables, catalog }
  const ids = catalog.fields.filter(field => field.type === 'choice').map(field => field.id)
  const choices = ids.length ? await tx.select().from(options)
    .where(and(inArray(options.fieldId, ids), eq(options.archived, false))).orderBy(options.position, options.id) : []
  const scope: FormulaScope = { catalog: { ...catalog, options: choices }, sectionId, currency, records: [] }
  return { scope, tables }
}

export function previewFormula(input: unknown, { pool, timeZone = 'UTC', currency, now = new Date() }: Context) {
  const request = parse(formulaPreviewSchema, input)
  const { sectionId, document, widget } = request
  return withTransaction(pool, async (tx): Promise<FormulaPreview> => {
    const calendar: QueryCalendar = queryCalendar(timeZone, now)
    const { scope, tables } = await formulaPage(tx, sectionId, currency, calendar)
    const original = await savedFormulaCard(tx, sectionId, calendar, widget)
    const goal = await savedGoalFormula(tx, sectionId, request.goal)
    scope.original = original?.binding ?? goal?.binding
    try {
      const field = request.column && prepareColumnScope(scope, tables, request.column)
      const lookups = boundNames(scope.original, scope)
      if (document) lookups.push(...formulaLookups(document, scope))
      scope.records = await lookupFormulaRecords(tx, tables, lookups)
      if (request.column) return await previewColumn(tx, scope, calendar, document, field)
      const binding = document ? parseFormula(document, scope) : scope.original!
      if (request.goal) return await previewGoal(tx, scope, request.goal, binding, calendar, goal?.saved)
      const result = await previewFormulaCard(tx, request, original, binding, calendar, currency)
      const { cell, command } = result
      const value = formatCell(cell.value, cell.column, timeZone)
      if (cell.value && typeof cell.value === 'object' && 'error' in cell.value) {
        throw new EngineError('VALIDATION', value)
      }
      return {
        currency, records: scope.records, binding: result.binding, result: value,
        document: printFormula(result.binding, scope), ...(widget && { widget: result.widget, command }),
      }
    }
    catch (error) {
      if (error instanceof FormulaTextError) return { currency, records: scope.records, problem: error.problem }
      if (!(error instanceof EngineError) || !['VALIDATION', 'INVALID_AGGREGATE', 'MIXED_CURRENCIES'].includes(error.code)) throw error
      const problem = { from: 0, to: document?.text.length ?? 0, message: error.message }
      // При изменении исходных данных расчёт мог стать недопустимым. Строка
      // всё равно нужна, чтобы человек мог исправить её в том же окне.
      if (!document && scope.originalColumn) {
        return { currency, records: scope.records, problem, column: scope.originalColumn, document: printColumnFormula(scope.originalColumn, scope) }
      }
      const saved = !document && scope.original && {
        binding: scope.original, document: printGoalFormula(scope.original, scope, goal?.saved.query),
      }
      return { currency, records: scope.records, problem, ...saved }
    }
  }, 'read')
}
