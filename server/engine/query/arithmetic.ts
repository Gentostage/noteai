import { sql } from 'drizzle-orm'
import { z } from 'zod'
import type { ArithmeticOp, Money } from '../../../shared/fields'
import type { FormulaNode, FormulaTree } from '../../../shared/formula'
import type { CellValue } from '../../../shared/model'
import type { QueryField } from '../../../shared/query'
import type { Tx } from '../../db'
import type { Field } from '../../db/schema'
import { arithmetic } from '../calculate'
import { EngineError } from '../errors'
import type { QuerySource, RowSource, SourceField } from './source'

type Measure = Pick<Field, 'type' | 'unit'> & { count?: boolean, currency?: string }
type Expression = FormulaTree<{ op: 'input', index: number }>
type Compiled = { measure: Measure, expression: Expression }
type Step = { target: number, expression: Expression, type: Field['type'], at?: number, requiredInput?: number }
const input = (index: number) => ({ op: 'input' as const, index })

function compatibleCurrency(left: Measure, right: Measure) {
  if (left.currency && right.currency && left.currency !== right.currency) {
    throw new EngineError('MIXED_CURRENCIES', 'Нужны величины в одной валюте. Конвертация не поддерживается.')
  }
}

function arithmeticType(op: ArithmeticOp, left: Measure, right: Measure): Measure {
  const firstMoney = left.type === 'money'
  const secondMoney = right.type === 'money'
  const scalar = { type: 'decimal' as const, unit: null }
  const money = { type: 'money' as const, unit: firstMoney ? left.unit : right.unit, currency: left.currency ?? right.currency }
  compatibleCurrency(left, right)
  // count в паре с целочисленным количеством использует его единицу.
  const countPair = (left.count && right.type === 'integer') || (right.count && left.type === 'integer')
  if (op === 'add' || op === 'subtract') {
    if (firstMoney !== secondMoney) throw new EngineError('VALIDATION', 'Деньги можно складывать и вычитать только с деньгами.')
    if (left.unit !== right.unit && !countPair) {
      throw new EngineError('VALIDATION', 'Для сложения или вычитания нужны одинаковые единицы измерения.')
    }
    return firstMoney ? money : { ...scalar, unit: left.unit ?? right.unit }
  }
  if (op === 'multiply') {
    if (firstMoney && secondMoney) throw new EngineError('VALIDATION', 'Нельзя умножить деньги на деньги.')
    if (left.unit && right.unit) throw new EngineError('VALIDATION', 'Один из множителей должен быть без единицы измерения.')
    return firstMoney || secondMoney ? money : { ...scalar, unit: left.unit ?? right.unit }
  }
  if (secondMoney) {
    if (!firstMoney) throw new EngineError('VALIDATION', 'Число нельзя делить на деньги.')
    if (left.unit !== right.unit) throw new EngineError('VALIDATION', 'Для отношения сумм нужны одинаковые единицы измерения.')
    return scalar
  }
  if (countPair) return scalar
  if (firstMoney && (!left.unit || !right.unit)) return money
  if (right.unit && right.unit !== left.unit) {
    throw new EngineError('VALIDATION', 'Делитель должен быть без единицы измерения или в тех же единицах, что делимое.')
  }
  return firstMoney ? { ...money, unit: null } : { ...scalar, unit: right.unit ? null : left.unit }
}

function alternative(left: Measure, right: Measure): Measure {
  if ((left.type === 'money') !== (right.type === 'money') || left.unit !== right.unit) {
    throw new EngineError('VALIDATION', 'Варианты firstOf должны быть одного типа и в одинаковых единицах.')
  }
  compatibleCurrency(left, right)
  return { type: left.type === right.type ? left.type : 'decimal', unit: left.unit, currency: left.currency ?? right.currency }
}

// В начале остаются видимые проекции. Зависимости доступны только при расчёте
// страницы. Один и тот же столбец на одном пути выбирается один раз.
function selection(source: QuerySource, replacing?: string, expand = true) {
  const columns: SourceField[] = []
  const byPath = new Map<string, number>()
  const steps: Step[] = []
  const zeroInputs = new Map<number, number>()
  const active = new Set<string>(replacing ? [replacing] : [])
  const ready = new Set<number>()

  async function project(from: RowSource, id: string, visible = false) {
    const key = from.path + '/' + id
    const index = byPath.get(key)
    if (!visible && index !== undefined) return index
    const added = columns.length
    columns.push(await source.resolveAt(from, id))
    if (index === undefined) byPath.set(key, added)
    return added
  }

  async function compile(node: FormulaNode, from: RowSource): Promise<Compiled> {
    switch (node.op) {
      case 'field': {
        const owner = node.via ? await source.follow(from, node.via, true) : from
        const index = await project(owner, node.fieldId)
        const { type, unit, computed } = columns[index]!.metadata
        if (!['integer', 'decimal', 'money'].includes(type)) {
          throw new EngineError('VALIDATION', 'В формуле можно использовать только числовые столбцы.', { fieldId: node.fieldId })
        }
        await visit(owner, index)
        const count = !!computed && 'aggregate' in computed && computed.aggregate === 'count'
        return { measure: { type, unit, count }, expression: input(index) }
      }
      case 'value': {
        const unit = node.unit ?? null
        const measure: Measure = typeof node.value === 'object'
          ? { type: 'money', unit, currency: node.value.currency }
          : { type: typeof node.value === 'number' ? 'integer' : 'decimal', unit }
        return { measure, expression: node }
      }
      case 'firstOf': {
        const items: Compiled[] = []
        for (const item of node.items) items.push(await compile(item, from))
        return {
          measure: items.map(item => item.measure).reduce(alternative),
          expression: { op: 'firstOf', items: items.map(item => item.expression) },
        }
      }
      case 'round': {
        const child = await compile(node.value, from)
        return { measure: child.measure, expression: { op: 'round', value: child.expression, scale: node.scale } }
      }
      default: {
        const left = await compile(node.left, from)
        const right = await compile(node.right, from)
        return {
          measure: arithmeticType(node.op, left.measure, right.measure),
          expression: { op: node.op, left: left.expression, right: right.expression },
        }
      }
    }
  }

  async function visit(from: RowSource, target: number) {
    const { id, computed, type } = columns[target]!.metadata
    if (active.has(id)) throw new EngineError('VALIDATION', 'Циклическая зависимость вычисляемых столбцов.', { fieldId: id })
    if (!expand || !computed || ready.has(target)) return
    active.add(id)
    if ('aggregate' in computed) {
      if (computed.zeroFieldId) {
        const left = await project(from, computed.zeroFieldId)
        zeroInputs.set(target, left)
        if (computed.baseline) {
          const at = await project(from, computed.baseline.atFieldId)
          steps.push({ target, type, at, expression: { op: computed.baseline.operation, left: input(left), right: input(target) } })
        }
      }
    }
    else {
      const { expression } = await compile(computed, from)
      steps.push({ target, type, expression })
    }
    active.delete(id)
    ready.add(target)
  }
  return { columns, steps, zeroInputs, compile, project, visit }
}

export async function planSelection(source: QuerySource, select: { field: QueryField }[], expand = true) {
  const { columns, steps, zeroInputs, project, visit } = selection(source, undefined, expand)
  const owners: RowSource[] = []
  for (const { field } of select) {
    const owner = field.via ? await source.follow(source.root, field.via) : source.root
    owners.push(owner)
    await project(owner, field.fieldId, true)
  }
  for (const [index, owner] of owners.entries()) await visit(owner, index)
  return { columns, steps, zeroInputs }
}

export async function validateFormula(source: QuerySource, formula: FormulaNode, replacing?: string, expand = true) {
  const { measure: { type, unit } } = await selection(source, replacing, expand).compile(formula, source.root)
  return { type, unit }
}

type Operand = string | number | Money
function operand(value: CellValue): Operand {
  if (typeof value === 'string' || typeof value === 'number' || (value && typeof value === 'object' && 'amount' in value)) {
    return value
  }
  throw new EngineError('VALIDATION', 'Операнд вычисляемого столбца должен быть числом.')
}

async function numeric(tx: Tx, op: ArithmeticOp | 'round', left: CellValue[], right?: CellValue[], scale?: number) {
  const inputs: { i: number, a: string | number, b?: string | number }[] = []
  const outputs: { index: number, currency?: string }[] = []
  const values: CellValue[] = left.map(() => null)
  for (const [index, a] of left.entries()) {
    const b = right?.[index]
    if (a && typeof a === 'object' && 'error' in a) { values[index] = a; continue }
    if (b && typeof b === 'object' && 'error' in b) { values[index] = b; continue }
    if (a == null || (right && b == null)) continue
    // Масштабирование сохраняет все валюты. Между денежными величинами
    // считаем только однозначную пару одной валюты, без обменного курса.
    if ((Array.isArray(a) && typeof b === 'object') || (Array.isArray(b) && typeof a === 'object')) {
      values[index] = { error: 'MIXED_CURRENCIES' }
      continue
    }
    const pairs: [Operand, Operand | undefined][] = Array.isArray(a) ? a.map(amount => [amount, b == null ? undefined : operand(b)])
      : Array.isArray(b) ? b.map(amount => [operand(a), amount]) : [[operand(a), b == null ? undefined : operand(b)]]
    for (const [l, r] of pairs) {
      const lc = typeof l === 'object' ? l.currency : undefined
      const rc = typeof r === 'object' ? r.currency : undefined
      if (lc && rc && lc !== rc) {
        values[index] = { error: 'MIXED_CURRENCIES' }
        continue
      }
      inputs.push({ i: inputs.length, a: typeof l === 'object' ? l.amount : l, b: typeof r === 'object' ? r.amount : r })
      outputs.push({ index, currency: op === 'divide' && rc ? undefined : lc ?? rc })
    }
  }
  if (!inputs.length) return values
  const resultSql = op === 'round'
    ? sql`trim_scale(round(a, ${scale}::integer))::text`
    : arithmetic(op, sql`a`, sql`b`)
  const { rows } = await tx.execute<{ i: number, result: string | null }>(sql`
    select i, ${resultSql} as result
    from jsonb_to_recordset(${JSON.stringify(inputs)}::jsonb) as cells(i integer, a numeric, b numeric)
    order by i
  `)
  for (const { i, result } of rows) {
    const { index, currency } = outputs[i]!
    if (result === null) values[index] = { error: 'DIVISION_BY_ZERO' }
    else if (!currency) values[index] = result
    else {
      const previous = values[index]
      const amount = { amount: result, currency }
      if (Array.isArray(previous)) previous.push(amount)
      else if (previous && typeof previous === 'object' && 'amount' in previous) values[index] = [previous, amount]
      else values[index] = amount
    }
  }
  return values
}

const int32 = z.int32()

function cast(value: CellValue, type: Field['type']): CellValue {
  if (type === 'decimal' && typeof value === 'number') return String(value)
  if (type !== 'integer' || typeof value !== 'string') return value
  const integer = int32.safeParse(Number(value))
  if (!/^-?\d+(?:\.0+)?$/.test(value) || !integer.success) {
    return { error: 'INVALID_INTEGER' }
  }
  return integer.data
}

// Для отметки важна выбранная ветвь firstOf, даже когда несколько вариантов
// дают одинаковые числа. Читаем уже рассчитанные значения узлов этой строки.
function usesInput(node: Expression, input: number, value: (node: Expression) => CellValue | undefined): boolean {
  switch (node.op) {
    case 'input': return node.index === input
    case 'value': return false
    case 'round': return usesInput(node.value, input, value)
    case 'firstOf': {
      const selected = node.items.find(item => value(item) != null)
      return !!selected && usesInput(selected, input, value)
    }
    default: return usesInput(node.left, input, value) || usesInput(node.right, input, value)
  }
}

export async function calculateColumns(tx: Tx, steps: Step[], page: CellValue[][]) {
  if (!page.length) return
  const results = new Map<string, CellValue[]>()
  async function evaluate(node: Expression): Promise<CellValue[]> {
    if (node.op === 'input') return page.map(row => row[node.index] ?? null)
    const key = JSON.stringify(node)
    const known = results.get(key)
    if (known) return known
    let values: CellValue[]
    switch (node.op) {
      case 'value': values = page.map(() => node.value); break
      case 'firstOf': {
        values = page.map(() => null)
        for (const item of node.items) {
          if (values.every(value => value != null)) break
          const next = await evaluate(item)
          values = values.map((value, i) => value ?? next[i]!)
        }
        break
      }
      case 'round': values = await numeric(tx, 'round', await evaluate(node.value), undefined, node.scale); break
      default: values = await numeric(tx, node.op, await evaluate(node.left), await evaluate(node.right))
    }
    results.set(key, values)
    return values
  }
  for (const { expression, target, type, at, requiredInput } of steps) {
    const values = await evaluate(expression)
    // В своде с отметкой ячейка target меняется с суммы на итог. Такой же
    // узел в пользовательской формуле должен читать уже итог.
    if (at !== undefined) results.delete(JSON.stringify(expression))
    for (const [i, row] of page.entries()) {
      // Для отсутствующей связанной строки даже константа и firstOf не создают значения.
      const owner = row[target]
      if (owner == null || (typeof owner === 'object' && 'error' in owner)) continue
      row[target] = at !== undefined && row[at] == null ? null : cast(values[i]!, type)
      if (requiredInput !== undefined) {
        const value = (node: Expression) => node.op === 'input' ? row[node.index] : results.get(JSON.stringify(node))?.[i]
        if (row[target] == null || !usesInput(expression, requiredInput, value)) {
          throw new EngineError('VALIDATION', 'Отметка не влияет на текущее значение. Оно считается из других данных. Запишите разницу действием.')
        }
      }
    }
  }
}
