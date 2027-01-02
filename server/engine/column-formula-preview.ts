import type { ComputedField } from '../../shared/commands'
import { withDraftColumns } from '../../shared/draft-columns'
import { formatCell } from '../../shared/format'
import type { FormulaPreview, FormulaPreviewRequest } from '../../shared/formula-preview'
import { printColumnFormula } from '../../shared/formula-text/column-print'
import { parseColumnFormula } from '../../shared/formula-text/parse'
import type { FormulaScope } from '../../shared/formula-text/types'
import { querySchema } from '../../shared/query'
import type { Tx } from '../db'
import type { Field } from '../db/schema'
import { checkVersion } from './catalog'
import { checkColumnType, columnCalculation, savedColumn } from './column-expression'
import { checkIntegerResult } from './convert-to-computed'
import { EngineError } from './errors'
import { executeQuery, validateComputedField } from './query'
import { compileFormula, validateFormula } from './query/arithmetic'
import type { QueryCalendar } from './query/events'
import { QuerySource, type ComputedSources } from './query/source'
import { ChatAccess } from './scope'

type Column = NonNullable<FormulaPreviewRequest['column']>
export function prepareColumnScope(scope: FormulaScope, tables: ComputedSources, column: Column) {
  const { collectionId, fieldId, expectedVersion, draft } = column
  scope.collectionId = collectionId
  scope.fieldId = fieldId
  if (draft) {
    if (new Set(draft.map(field => field.ref)).size !== draft.length
      || draft.some(field => field.type === 'link' ? !tables.has(field.targetCollectionId ?? '') : !!field.targetCollectionId)) {
      throw new EngineError('VALIDATION', 'Проверьте столбцы и связи новой таблицы.')
    }
    scope.catalog = withDraftColumns(scope.catalog, scope.sectionId, draft)
    return
  }
  const table = tables.get(collectionId)
  if (!table) throw new EngineError('NOT_FOUND', 'Таблица не найдена в этом разделе.')
  if (fieldId) {
    const field = table.fields.get(fieldId)
    if (!field) throw new EngineError('NOT_FOUND', 'Столбец не найден в этой таблице.')
    checkVersion(field, expectedVersion)
    scope.originalColumn = savedColumn(field, table.fields)
    return field
  }
}

async function checkDraft(scope: FormulaScope, tree: ComputedField) {
  if (!('op' in tree)) throw new EngineError('VALIDATION', 'Для свода нужна связь с этой таблицей.')
  const fields = new Map(scope.catalog.fields.map(field => [field.id, field]))
  await compileFormula(tree, ({ fieldId, via }) => {
    const source = via ? fields.get(via)?.targetCollectionId : scope.collectionId
    const field = fields.get(fieldId)
    if (!field || field.collectionId !== source) throw new EngineError('VALIDATION', 'Выберите столбец доступной таблицы.')
    const { type, unit, computed } = field
    return { type, unit, index: 0, count: !!computed && 'aggregate' in computed && computed.aggregate === 'count' }
  })
}

export async function previewColumn(
  tx: Tx, scope: FormulaScope, calendar: QueryCalendar, document: FormulaPreviewRequest['document'], original?: Field,
): Promise<FormulaPreview> {
  const column = document ? parseColumnFormula(document, scope) : scope.originalColumn!
  const { collectionId, records, currency } = scope
  const preview = { column, records, currency, document: printColumnFormula(column, scope) }
  const tables = calendar.page!.tables
  const table = tables.get(collectionId!)
  const empty = { ...preview, result: 'Нет записей' }
  const access = new ChatAccess(tx, '', scope.sectionId)
  const { ownerId, computed, extra } = await columnCalculation(
    { tx, access, resolve: id => id }, collectionId!, column, original?.name ?? '', [...(table?.fields.values() ?? [])], original,
  )
  if (!table) {
    await checkDraft(scope, computed)
    return empty
  }
  // Меняем только карту метаданных этого запроса. Для QuerySource пробный
  // расчёт и его входы ничем не отличаются от уже сохранённых столбцов.
  const defaults = {
    version: 1, position: 0, archived: false, required: false, inside: null, targetCollectionId: null,
  }
  for (const input of extra) table.fields.set(input.id, { ...defaults, ...input })
  const { type, unit } = 'op' in computed
    ? await validateFormula(new QuerySource(tx, table.meta, tables), computed, ownerId)
    : await validateComputedField(tx, table.meta.id, computed, access)
  checkColumnType(original, type, unit ?? null)
  const field: Field = {
    ...defaults, id: ownerId, name: '', collectionId: table.meta.id, type, unit: unit ?? null,
    aggregates: [], ...original, computed,
  }
  table.fields.set(ownerId, field)
  const query = querySchema.parse({
    collectionId, select: [{ key: 'value', field: { fieldId: ownerId } }], timeline: 'all', limit: 1,
  })
  const { rows } = await executeQuery(tx, query, calendar)
  if (!rows.length) return empty
  const value = rows[0]!.value
  const result = formatCell(value, field, calendar.timeZone)
  if (value && typeof value === 'object' && 'error' in value) throw new EngineError('VALIDATION', result)
  if (original?.type === 'integer') checkIntegerResult(value ?? null)
  return { ...preview, result }
}
