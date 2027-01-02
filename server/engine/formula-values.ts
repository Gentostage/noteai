import { formatCell } from '../../shared/format'
import { formulaFields } from '../../shared/formula'
import type { CellValue, QueryColumn, QueryResult } from '../../shared/model'
import { formulaInputIssue, type WidgetCell, type WidgetFormulaBinding } from '../../shared/widgets'
import type { Tx } from '../db'
import { EngineError } from './errors'
import { compileFormula } from './query/arithmetic'
import type { QueryCalendar } from './query/events'
import { calculateExpressions } from './query/number-batch'
import { ChatAccess } from './scope'
import { isInputError, loadInputs, preloadInputPage, type InputRequest } from './widget-data/inputs'

export async function compileWidgetFormula(
  binding: WidgetFormulaBinding, data: Record<string, QueryResult>, counts?: ReadonlySet<string>,
  keepCellErrors = false,
) {
  // Порядок свойств JSONB не задаёт порядок слагаемых.
  const names = [...new Set(formulaFields(binding.formula).map(ref => ref.name))]
  const cells: WidgetCell[] = []
  let mixed: EngineError | undefined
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
      mixed ??= new EngineError('MIXED_CURRENCIES', `Вход «${name}» содержит разные валюты. Выберите одну валюту.`)
      if (!keepCellErrors) throw mixed
    }
    const currency = value && typeof value === 'object' && 'currency' in value ? value.currency : undefined
    const count = input.kind === 'record' ? counts?.has(name)
      : input.query.aggregates.some(agg => agg.key === column.key && (agg.op === 'count' || agg.op === 'relatedCount'))
    cells.push({ column, value })
    return { index, type: column.type, unit: column.unit ?? null, count, currency }
  })
  const measureFor = (name: string) => measures[names.indexOf(name)]!
  const compiled = await compileFormula(binding.formula, ({ name }) => measureFor(name)).catch((error: unknown) => {
    if (!keepCellErrors || !(error instanceof EngineError) || error.code !== 'MIXED_CURRENCIES') throw error
    mixed ??= error
    // Валюта — свойство данных. Тип и единица результата остаются известны.
    return compileFormula(binding.formula, ({ name }) => ({ ...measureFor(name), currency: undefined }))
  })
  const { measure: { type, unit }, expression } = compiled
  const column: QueryColumn = { key: 'value', type, ...(unit && { unit }) }
  return { names, cells, column, expression, mixed }
}

type CompiledFormula = Awaited<ReturnType<typeof compileWidgetFormula>>
type FormulaRequest = { sectionId: string, binding: WidgetFormulaBinding }
type FormulaData = { data: Record<string, QueryResult>, counts: Set<string> }

export function formulaCalculation({ expression, column, cells }: CompiledFormula, inputs = cells.map(cell => cell.value ?? null)) {
  return { expression, type: column.type, inputs }
}

function checkCell(column: QueryColumn, value: CellValue, validate: boolean): WidgetCell {
  if (validate && value && typeof value === 'object' && 'error' in value) {
    throw new EngineError(value.error === 'MIXED_CURRENCIES' ? 'MIXED_CURRENCIES' : 'VALIDATION', formatCell(value, column))
  }
  return { column, value }
}

export async function readFormulaValues(
  tx: Tx, requests: FormulaRequest[], calendar: QueryCalendar, access?: ChatAccess, validate = false,
): Promise<(WidgetCell | EngineError)[]> {
  if (!requests.length) return []
  const current = calendar.series ? { ...calendar, series: undefined } : calendar
  const data: FormulaData[] = requests.map(() => ({ data: Object.create(null), counts: new Set() }))
  const results: (WidgetCell | EngineError)[] = new Array(requests.length)
  const inputs: { owner: number, name: string, request: InputRequest }[] = []
  function fail(index: number, error: unknown) {
    if (!isInputError(error) || validate) throw error
    results[index] ??= error
  }
  const groups = Map.groupBy(requests.keys(), index => requests[index]!.sectionId)
  const allowed: { local: ChatAccess, indices: number[] }[] = []
  for (const [sectionId, indices] of groups) {
    try {
      const local = access?.publishedIn(sectionId) ?? new ChatAccess(tx, '', sectionId)
      allowed.push({ local, indices })
    }
    catch (error) {
      for (const index of indices) fail(index, error)
    }
  }
  if (!allowed.length) return results
  const page = await preloadInputPage(tx, allowed.map(({ local }) => local.sectionId!), current)
  for (const { local, indices } of allowed) {
    local.preload(page.catalog)
    await local.preloadWidgetReferences(indices.map(index => ({ bindings: { value: requests[index]!.binding } })))
    for (const owner of indices) {
      for (const [name, input] of Object.entries(requests[owner]!.binding.inputs)) {
        const issue = formulaInputIssue(input)
        if (issue) {
          fail(owner, new EngineError('VALIDATION', `Вход «${name}». ${issue}`, {}, 'formula, недопустимый вход'))
          continue
        }
        inputs.push({
          owner, name, request: input.kind === 'record'
            ? {
                kind: 'record', collectionId: input.collectionId, recordId: input.recordId,
                fieldId: input.fieldId, access: local, numeric: true,
              }
            : { kind: 'query', query: input.query, key: input.key, access: local, keepCellErrors: true },
        })
      }
    }
  }
  const loaded = await loadInputs(tx, inputs.map(input => input.request), current)
  for (const [index, input] of inputs.entries()) {
    const result = loaded[index]!
    if (result instanceof EngineError) fail(input.owner, result)
    else {
      const formula = data[input.owner]!
      formula.data[input.name] = result.result
      if (result.count) formula.counts.add(input.name)
    }
  }
  const plans: { index: number, formula: CompiledFormula }[] = []
  for (const [index, request] of requests.entries()) {
    if (results[index]) continue
    try {
      const { data: values, counts } = data[index]!
      const formula = await compileWidgetFormula(request.binding, values, counts, true)
      if (formula.mixed) {
        if (validate) throw formula.mixed
        results[index] = { column: formula.column, value: { error: 'MIXED_CURRENCIES' } }
      }
      else plans.push({ index, formula })
    }
    catch (error) { fail(index, error) }
  }
  const values = await calculateExpressions(tx, plans.map(({ formula }) => formulaCalculation(formula)))
  for (const [position, { index, formula }] of plans.entries()) {
    results[index] = checkCell(formula.column, values[position]!, validate)
  }
  return results
}
