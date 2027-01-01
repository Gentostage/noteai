import { formulaFields } from '../../../shared/formula'
import { describeWidgetFormula } from '../../../shared/formula-label'
import type { CellValue, QueryColumn, QueryResult } from '../../../shared/model'
import {
  formulaInputIssue, type WidgetCalculation, type WidgetCell, type WidgetFormulaBinding, type WidgetSource, type WidgetView,
} from '../../../shared/widgets'
import type { Tx } from '../../db'
import { EngineError } from '../errors'
import { compileFormula, constantMeasure } from '../query/arithmetic'
import { calculateExpressions } from '../query/number-batch'
import { setCardHistory } from './history'

export type FormulaSlot = {
  view: WidgetView
  slot: string
  binding: WidgetFormulaBinding
  data: Record<string, QueryResult>
  sources: Record<string, WidgetSource>
  counts: Set<string>
  labels: Map<string, { label: string, field: string }>
}

export async function compileWidgetFormula(
  binding: WidgetFormulaBinding, data: Record<string, QueryResult>, counts?: ReadonlySet<string>,
) {
  // Порядок свойств JSONB не задаёт порядок слагаемых.
  const names = [...new Set(formulaFields(binding.formula).map(ref => ref.name))]
  const cells: WidgetCell[] = []
  const measures = names.map((name, index) => {
    const input = binding.inputs[name]
    const result = data[name]
    if (!input || !result) {
      throw new EngineError('VALIDATION', `Не задан вход «${name}».`, {}, 'commands[].bindings, не задан вход формулы')
    }
    const issue = formulaInputIssue(input)
    if (issue) throw new EngineError('VALIDATION', `Вход «${name}». ${issue}`, {}, 'commands[].bindings, недопустимый источник входа формулы')
    const selected = input.kind === 'query' && input.key
    const column = selected ? result.columns.find(col => col.key === selected) : result.columns[0]
    if (!column || result.rows.length > 1) {
      throw new EngineError('VALIDATION', `Вход «${name}» должен возвращать одно число.`,
        {}, 'commands[].bindings, вход формулы должен возвращать одно число')
    }
    const value = result.rows[0]?.[column.key] ?? null
    if (Array.isArray(value) || (value && typeof value === 'object' && 'error' in value && value.error === 'MIXED_CURRENCIES')) {
      throw new EngineError('MIXED_CURRENCIES', `Вход «${name}» содержит разные валюты. Выберите одну валюту.`)
    }
    const currency = value && typeof value === 'object' && 'currency' in value ? value.currency : undefined
    const count = input.kind === 'record' ? counts?.has(name)
      : input.query.aggregates.some(agg => agg.key === column.key && (agg.op === 'count' || agg.op === 'relatedCount'))
    cells.push({ column, value })
    return { index, type: column.type, unit: column.unit ?? null, count, currency }
  })
  const { measure: { type, unit }, expression } = await compileFormula(binding.formula, ref => measures[names.indexOf(ref.name)]!)
  const column: QueryColumn = { key: 'value', type, ...(unit && { unit }) }
  return { names, cells, column, expression }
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

function calculation({ binding, labels, names, cells, sources }: WidgetFormulaPlan, total: WidgetCell): WidgetCalculation {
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
      return { sign, label: 'Постоянное значение', cell }
    })
    return { rows, total }
  }
  const rows = names.map(inputRow)
  const descriptions = new Map(rows.map(row => [row.input, row.field ? `${row.label} · ${row.field}` : row.label]))
  return { rows, total, expression: describeWidgetFormula(binding.formula, descriptions) }
}

export async function calculateWidgetFormulas(tx: Tx, plans: WidgetFormulaPlan[]) {
  if (!plans.length) return
  const jobs = plans.flatMap(({ expression, column, cells, history }) => {
    const current = cells.map(cell => cell.value ?? null)
    const series = history?.rows.filter(row => row !== undefined) ?? []
    return [current, ...series].map(inputs => ({ expression, type: column.type, inputs }))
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
