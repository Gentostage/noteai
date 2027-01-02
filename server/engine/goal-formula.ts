import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { decimalSchema } from '../../shared/fields'
import type { FormulaPreview, FormulaPreviewRequest } from '../../shared/formula-preview'
import { quoteName } from '../../shared/formula-text/names'
import { printFormula } from '../../shared/formula-text/print'
import { reference } from '../../shared/formula-text/print-document'
import type { FormulaScope } from '../../shared/formula-text/types'
import { goalValue } from '../../shared/goal-format'
import { currentGoal, goalQuery, type GoalQuery, type StoredGoalQuery } from '../../shared/goals'
import { asFormula } from '../../shared/widget-formula'
import type { WidgetFormulaBinding } from '../../shared/widgets'
import type { Tx } from '../db'
import type { GoalSnapshot } from '../db/schema'
import { checkVersion } from './catalog'
import { measureCurrentGoals } from './current-goals'
import { EngineError, parse } from './errors'
import { measurePeriodGoals } from './goal-query'
import { prepareGoalSource, prepareGoalTarget } from './goal-source'
import { getGoal, initialGoalTargetDate } from './goals'
import type { QueryCalendar } from './query/events'

type Settings = NonNullable<FormulaPreviewRequest['goal']>
const periodSchema = goalQuery(z.uuid().toLowerCase())

function asBinding({ collectionId, filters, fieldId }: GoalQuery) {
  return asFormula({ kind: 'query', query: {
    collectionId, filters, aggregates: [fieldId ? { op: 'sum', key: 'value', field: { fieldId } } : { op: 'count', key: 'value' }],
    groupBy: [], select: [], orderBy: [], ratios: [], limit: 100,
  } })
}

export async function savedGoalFormula(tx: Tx, sectionId: string, settings?: Settings) {
  if (!settings?.goalId) return
  const saved = await getGoal(tx, settings.goalId)
  if (saved.sectionId !== sectionId) throw new EngineError('NOT_FOUND', 'Цель не найдена в этом разделе.')
  checkVersion(saved, settings.expectedVersion)
  const { query } = saved
  return { saved, binding: 'kind' in query ? query.binding : asBinding(query) }
}

export function printGoalFormula(binding: WidgetFormulaBinding, scope: FormulaScope, query?: StoredGoalQuery) {
  const document = printFormula(binding, scope)
  if (!query || 'kind' in query || !query.magnitude) return document
  return reference(quoteName(`По модулю · ${document.text}`), { kind: 'block', id: 'value' })
}

function periodQuery(binding: WidgetFormulaBinding, before?: GoalSnapshot): GoalQuery {
  const original = before?.query
  if (original && !('kind' in original) && isDeepStrictEqual(binding, asBinding(original))) return original
  const input = binding.formula.op === 'input' && binding.inputs[binding.formula.name]
  const query = input && input.kind === 'query' && input.query
  const metric = query && query.aggregates[0]
  if (!query || !metric || (metric.op !== 'count' && metric.op !== 'sum') || (metric.op === 'count' && 'field' in metric)) {
    throw new EngineError('VALIDATION', 'За период укажите одну СУММ по столбцу или КОЛИЧЕСТВО по таблице.')
  }
  if (query.filters.some(filter => filter.op === 'inDateRange')) {
    throw new EngineError('VALIDATION', 'Уберите период из формулы и выберите его в поле «Период».')
  }
  return parse(periodSchema, {
    collectionId: query.collectionId, aggregate: metric.op, filters: query.filters,
    ...(metric.op === 'sum' && { fieldId: metric.field.fieldId }),
  })
}

export async function previewGoal(
  tx: Tx, scope: FormulaScope, settings: Settings, binding: WidgetFormulaBinding, calendar: QueryCalendar, before?: GoalSnapshot,
): Promise<FormulaPreview> {
  const { sectionId, currency, records } = scope
  const { period, direction, name, due } = settings
  const query = settings.kind === 'current' ? parse(currentGoal, { kind: 'current', binding, ...(due && { due }) })
    : periodQuery(binding, before)
  const source = await prepareGoalSource(tx, { sectionId, query, period, direction }, calendar, before)
  const value = source.cell?.value
  const actual = value && typeof value === 'object' && 'currency' in value ? value.currency : undefined
  const code = settings.currency ?? (before && isDeepStrictEqual(before.query, source.query) ? before.currency : actual)
    ?? before?.currency ?? currency
  const response: FormulaPreview = {
    currency, records, binding, document: printGoalFormula(binding, scope, query),
    ...(source.monetary && { goalCurrency: code }), ...(source.warning && { goalWarning: source.warning }),
  }
  const amount = settings.target.replace(/\s/gu, '').replace(',', '.')
  const parsed = decimalSchema.safeParse(amount || '0')
  const target = parsed.success ? parsed.data : '0'
  const requested = source.monetary ? { amount: target, currency: code } : target
  try {
    const { currency: goalCurrency } = prepareGoalTarget(source, requested, before)
    const preview = {
      id: before?.id ?? randomUUID(), sectionId, name, direction, period, unit: source.unit, currency: goalCurrency,
      version: before?.version ?? 0, position: 0, archived: false, targets: [{ from: initialGoalTargetDate, amount: target }],
    }
    const [goal] = 'kind' in source.query
      ? await measureCurrentGoals(tx, [{ ...preview, query: source.query }], calendar, [source.cell!])
      : await measurePeriodGoals(tx, [{ ...preview, query: source.query }], calendar)
    response.result = goalValue(goal!)
    if (!amount) return response
    if (!parsed.success) return { ...response, goalError: 'Укажите число.' }
    response.goal = goal
    if (name) {
      const fields = { name, direction, period, query }
      response.goalCommand = before
        ? { op: 'setGoalTarget', goalId: before.id, expectedVersion: before.version, settings: fields, target: requested }
        : { op: 'createGoal', sectionId, ...fields, target: requested }
    }
    return response
  }
  catch (error) {
    if (!(error instanceof EngineError) || !['VALIDATION', 'MIXED_CURRENCIES'].includes(error.code)) throw error
    return { ...response, goalError: error.message }
  }
}
