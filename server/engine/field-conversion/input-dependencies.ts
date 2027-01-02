import { eq } from 'drizzle-orm'
import type { QueryField, TableCondition } from '../../../shared/query'
import { widgetInputs, type WidgetInput } from '../../../shared/widgets'
import type { Tx } from '../../db'
import { goals, widgets, type Field } from '../../db/schema'
import type { CatalogLookup } from '../catalog'
import { EngineError } from '../errors'
import { validateGoalQuery } from '../goal-source'
import { goalRows, queryFieldIds, type RowQuery } from '../query/computed'
import type { QueryCalendar } from '../query/events'
import { ChatAccess } from '../scope'
import { bindingColumns, validateWidgetColumns } from '../widget-columns'

export async function checkDependency(subject: string, action: string, validate: () => void | Promise<void>) {
  try { await validate() }
  catch (error) {
    if (!(error instanceof EngineError) || !['VALIDATION', 'NOT_FOUND', 'SCOPE_VIOLATION', 'INVALID_AGGREGATE',
      'MIXED_CURRENCIES', 'DEPENDENCY'].includes(error.code)) throw error
    throw new EngineError('DEPENDENCY', `${subject}. ${error.message} ${action}`)
  }
}

export function usesField({ fieldId, via }: QueryField, id: string) {
  return fieldId === id || via === id
}

export function changedReference(before: Field, after: Field) {
  const reference = (field: Field) => field.type === 'link' || field.type === 'choice'
  return (reference(before) || reference(after)) && (before.type !== after.type || before.targetCollectionId !== after.targetCollectionId)
}

type Filter = RowQuery['filters'][number] | TableCondition

function filterHasValue(filter: Filter) {
  if (filter.op === 'in') return ('value' in filter ? filter.value : filter.values).length > 0
  return filter.op === 'eq' || filter.op === 'ne'
}

export function checkReferenceFilters(filters: Filter[], before: Field, after: Field) {
  // ID записи или варианта останется в условии, а перевод сопоставляет по названию.
  if (changedReference(before, after) && filters.some(filter => filter.field.fieldId === before.id && filterHasValue(filter))) {
    throw new EngineError('VALIDATION', 'Сохранённое значение условия принадлежит прежнему виду столбца.')
  }
}

export function checkQueryReferences(query: RowQuery, before: Field, after: Field) {
  checkReferenceFilters(query.filters, before, after)
  if (query.sinceLast?.markerFieldId === before.id && changedReference(before, after)) {
    throw new EngineError('VALIDATION', 'Значение отметки принадлежит прежнему виду столбца.')
  }
}

class ConversionAccess extends ChatAccess {
  override record(collectionId: string, _id: string, argument = 'recordId') {
    return this.collection(collectionId, argument)
  }
}

type ConsumerCatalog = { catalog: CatalogLookup, access: ChatAccess }

export async function checkInputDependencies(
  tx: Tx, before: Field, after: Field, calendar: QueryCalendar, forSection: (sectionId: string) => ConsumerCatalog,
) {
  function depends(input: WidgetInput) {
    return input.kind === 'record' ? input.fieldId === before.id : queryFieldIds(input.query).has(before.id)
  }
  function checkInputs(inputs: WidgetInput[]) {
    for (const input of inputs) {
      if (input.kind === 'query') checkQueryReferences(input.query, before, after)
    }
  }
  const options = { validateRecords: false, checkLegacyChart: true }
  for (const widget of await tx.select().from(widgets).where(eq(widgets.archived, false))) {
    const inputs = Object.values(widget.bindings).flatMap(widgetInputs)
    if (!inputs.some(depends)) continue
    const { catalog, access } = forSection(widget.sectionId)
    const label = widget.root.kind === 'chart' ? 'График' : 'Карточка'
    await checkDependency(`${label} «${widget.title}» использует столбец «${before.name}»`,
      'Измените источник или выберите другой столбец для перевода.', async () => {
        checkInputs(inputs)
        await validateWidgetColumns(tx, widget, catalog, calendar, access, options)
      })
  }

  for (const goal of await tx.select().from(goals).where(eq(goals.archived, false))) {
    const { query } = goal
    const dependsOnField = 'kind' in query ? widgetInputs(query.binding).some(depends) : queryFieldIds(goalRows(query)).has(before.id)
    if (!dependsOnField) continue
    const { catalog, access } = forSection(goal.sectionId)
    await checkDependency(`Цель «${goal.name}» использует столбец «${before.name}»`,
      'Измените формулу цели или выберите другой столбец для перевода.', async () => {
        let unit: string | null
        let monetary: boolean
        if ('kind' in query) {
          checkInputs(widgetInputs(query.binding))
          const column = await bindingColumns(tx, catalog, calendar, access, options).formulaColumn(query.binding)
          unit = column.unit ?? null
          monetary = column.type === 'money'
        }
        else {
          checkReferenceFilters(query.filters, before, after)
          const result = await validateGoalQuery(tx, query, goal.period, access, catalog)
          unit = result.unit
          monetary = result.monetary
        }
        if (unit !== goal.unit || monetary !== Boolean(goal.currency)) {
          throw new EngineError('VALIDATION', 'Единица или валюта результата перестанет соответствовать числу цели.')
        }
      })
  }
}

export function conversionAccess(tx: Tx, sectionId: string, data: Parameters<ChatAccess['preload']>[0]) {
  const access = new ConversionAccess(tx, '', sectionId)
  access.preload(data)
  return access
}
