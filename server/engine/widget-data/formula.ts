import type { Query } from '../../../shared/query'
import { describeWidgetFormula } from '../../../shared/formula-label'
import type { CellValue, QueryResult } from '../../../shared/model'
import {
  widgetBlocks, type WidgetCalculation, type WidgetCell, type WidgetFormulaBinding, type WidgetSource, type WidgetView,
} from '../../../shared/widgets'
import type { Tx } from '../../db'
import type { EventTable } from '../obligation-query'
import { formulaCalculation, type compileWidgetFormula } from '../formula-values'
import { constantMeasure } from '../query/arithmetic'
import { calculateExpressions } from '../query/number-batch'
import { setCardHistory } from './history'

export { compileWidgetFormula } from '../formula-values'

export type FormulaSlot = {
  view: WidgetView
  slot: string
  binding: WidgetFormulaBinding
  data: Record<string, QueryResult>
  sources: Record<string, WidgetSource>
  counts: Set<string>
  labels: Map<string, { label: string, field: string }>
}

export function labelFormulaQuery(slot: FormulaSlot, name: string, query: Query, table?: EventTable) {
  // У ручной формулы входы именуются автоматически. В расшифровке нужны
  // настоящие подписи даже после переименования таблицы или поля.
  if (!table || !/^(?:value|input\d+)$/u.test(name)) return
  const input = slot.binding.inputs[name]
  const key = input?.kind === 'query' && input.key
  const metric = key ? query.aggregates.find(item => item.key === key) : query.aggregates[0]
  const field = metric && 'field' in metric && table.fields.get(metric.field.fieldId)
  const methods = { sum: 'Сумма', min: 'Минимум', max: 'Максимум', avg: 'Среднее', count: 'Количество', relatedCount: 'Количество' }
  const method = metric ? methods[metric.op] : 'Итог'
  slot.labels.set(name, { label: table.meta.name, field: field ? `${method} · ${field.name}` : method })
}

export type WidgetFormulaPlan = FormulaSlot & Awaited<ReturnType<typeof compileWidgetFormula>> & {
  history?: { days: string[], rows: (CellValue[] | undefined)[] }
}

type Signed = { node: Extract<WidgetFormulaBinding['formula'], { op: 'input' | 'value' }>, sign?: '+' | '−' }
function sumTerms(node: WidgetFormulaBinding['formula'], sign?: Signed['sign']): Signed[] | undefined {
  if (node.op === 'input' || node.op === 'value') return [{ node, sign }]
  if (node.op !== 'add' && node.op !== 'subtract') return
  const left = sumTerms(node.left, sign)
  const right = sumTerms(node.right, (sign === '−') !== (node.op === 'subtract') ? '−' : '+')
  if (left && right) return [...left, ...right]
}

function calculation({ view, slot, binding, labels, names, cells, sources }: WidgetFormulaPlan, total: WidgetCell): WidgetCalculation {
  function inputRow(input: string) {
    const label = labels.get(input)
    return { input, label: label?.label ?? input, field: label?.field, cell: cells[names.indexOf(input)]!, source: sources[input]! }
  }
  const terms = sumTerms(binding.formula)
  if (terms) {
    const rows = terms.map(({ node, sign }) => {
      if (node.op === 'input') return { ...inputRow(node.name), sign }
      const { type, unit } = constantMeasure(node)
      const cell = { column: { key: 'value', type, unit }, value: node.value }
      const goal = widgetBlocks(view.root).some(block => 'limit' in block && block.limit === slot)
      const label = terms.length > 1 ? 'Заданное число' : goal ? 'Цель' : view.title
      return { sign, label, cell }
    })
    return { rows, total }
  }
  const rows = names.map(inputRow)
  const descriptions = new Map(rows.map(row => [row.input, row.field ? `${row.label} · ${row.field}` : row.label]))
  return { rows, total, expression: describeWidgetFormula(binding.formula, descriptions) }
}

export async function calculateWidgetFormulas(tx: Tx, plans: WidgetFormulaPlan[]) {
  if (!plans.length) return
  const jobs = plans.flatMap(plan => {
    const series = plan.history?.rows.filter(row => row !== undefined) ?? []
    return [formulaCalculation(plan), ...series.map(inputs => formulaCalculation(plan, inputs))]
  })
  const values = await calculateExpressions(tx, jobs)
  let index = 0
  for (const plan of plans) {
    const { view, slot, column, history } = plan
    const value = values[index++]!
    view.data[slot] = { columns: [column], rows: [{ value }] }
    view.calculations ??= Object.create(null)
    view.calculations![slot] = calculation(plan, { column, value })
    if (history) {
      const points = history.rows.map(row => row ? values[index++]! : null)
      setCardHistory(view, value, history.days, points)
    }
  }
}
