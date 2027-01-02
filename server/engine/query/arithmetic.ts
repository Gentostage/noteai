import type { ArithmeticOp } from '../../../shared/fields'
import type { FormulaNode, FormulaTree, NamedInput } from '../../../shared/formula'
import type { CellValue } from '../../../shared/model'
import type { QueryField } from '../../../shared/query'
import type { Tx } from '../../db'
import type { Field } from '../../db/schema'
import { EngineError } from '../errors'
import { calculateExpressions, castCalculatedValue, type Expression } from './number-batch'
import type { QuerySource, RowSource, SourceField } from './source'

type Measure = Pick<Field, 'type' | 'unit'> & { count?: boolean, currency?: string }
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
    if (firstMoney !== secondMoney) {
      throw new EngineError('VALIDATION', 'Деньги можно складывать и вычитать только с деньгами.', {},
        'formula, несовместимые типы при сложении или вычитании')
    }
    if (left.unit !== right.unit && !countPair) {
      throw new EngineError('VALIDATION', 'Для сложения или вычитания нужны одинаковые единицы измерения.', {},
        'formula, разные единицы при сложении или вычитании')
    }
    return firstMoney ? money : { ...scalar, unit: left.unit ?? right.unit }
  }
  if (op === 'multiply') {
    if (firstMoney && secondMoney) {
      throw new EngineError('VALIDATION', 'Нельзя умножить деньги на деньги.', {},
        'formula, нельзя умножать две суммы денег')
    }
    if (left.unit && right.unit) {
      throw new EngineError('VALIDATION', 'Один из множителей должен быть без единицы измерения.', {},
        'formula, оба множителя с единицами')
    }
    return firstMoney || secondMoney ? money : { ...scalar, unit: left.unit ?? right.unit }
  }
  if (secondMoney) {
    if (!firstMoney) throw new EngineError('VALIDATION', 'Число нельзя делить на деньги.', {}, 'formula, число нельзя делить на деньги')
    if (left.unit !== right.unit) {
      throw new EngineError('VALIDATION', 'Для отношения сумм нужны одинаковые единицы измерения.', {},
        'formula, разные единицы при делении')
    }
    return scalar
  }
  if (countPair) return scalar
  if (firstMoney && (!left.unit || !right.unit)) return money
  if (right.unit && right.unit !== left.unit) {
    throw new EngineError('VALIDATION', 'Делитель должен быть без единицы измерения или в тех же единицах, что делимое.', {},
      'formula, несовместимая единица делителя')
  }
  return firstMoney ? { ...money, unit: null } : { ...scalar, unit: right.unit ? null : left.unit }
}

function alternative(left: Measure, right: Measure): Measure {
  if ((left.type === 'money') !== (right.type === 'money') || left.unit !== right.unit) {
    throw new EngineError('VALIDATION', 'Варианты firstOf должны быть одного типа и в одинаковых единицах.', {},
      'formula, несовместимые варианты firstOf')
  }
  compatibleCurrency(left, right)
  return { type: left.type === right.type ? left.type : 'decimal', unit: left.unit, currency: left.currency ?? right.currency }
}

export function constantMeasure(node: Extract<Expression, { op: 'value' }>): Measure {
  const { value } = node
  const unit = node.unit ?? null
  return typeof value === 'object'
    ? { type: 'money', unit, currency: value.currency }
    : { type: typeof value === 'number' ? 'integer' : 'decimal', unit }
}

export async function compileFormula<T extends Extract<FormulaNode, { op: 'field' }> | NamedInput>(
  node: FormulaTree<T>, resolve: (leaf: T) => Promise<Measure & { index: number }> | (Measure & { index: number }),
): Promise<Compiled> {
  switch (node.op) {
    case 'field':
    case 'input': {
      const { index, ...measure } = await resolve(node)
      if (!['integer', 'decimal', 'money'].includes(measure.type)) {
        const details = node.op === 'field' ? { fieldId: node.fieldId } : { input: node.name }
        throw new EngineError('VALIDATION', 'В формуле можно использовать только числовые столбцы.', details, 'formula, нужно числовое поле')
      }
      return { measure, expression: input(index) }
    }
    case 'value': return { measure: constantMeasure(node), expression: node }
    case 'firstOf': {
      const items: Compiled[] = []
      for (const item of node.items) items.push(await compileFormula(item, resolve))
      return {
        measure: items.map(item => item.measure).reduce(alternative),
        expression: { op: 'firstOf', items: items.map(item => item.expression) },
      }
    }
    case 'round': {
      const child = await compileFormula(node.value, resolve)
      return { measure: child.measure, expression: { op: 'round', value: child.expression, scale: node.scale } }
    }
    default: {
      const left = await compileFormula(node.left, resolve)
      const right = await compileFormula(node.right, resolve)
      return {
        measure: arithmeticType(node.op, left.measure, right.measure),
        expression: { op: node.op, left: left.expression, right: right.expression },
      }
    }
  }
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

  function compile(node: FormulaNode, from: RowSource, ownerId = replacing) {
    return compileFormula(node, async ref => {
      const owner = ref.via ? await source.follow(from, ref.via, true) : from
      const index = await project(owner, ref.fieldId)
      const { type, unit, computed } = columns[index]!.metadata
      if (computed && 'technicalRole' in computed && computed.technicalRole === 'input' && (ref.via || ownerId !== computed.technicalFor)) {
        throw new EngineError('VALIDATION', 'Служебный свод доступен только в своём расчёте.', {}, 'formula, чужой служебный свод')
      }
      await visit(owner, index)
      const count = !!computed && 'aggregate' in computed && computed.aggregate === 'count'
      return { index, type, unit, count }
    })
  }

  async function visit(from: RowSource, target: number) {
    const { id, computed, type } = columns[target]!.metadata
    if (active.has(id)) {
      throw new EngineError('VALIDATION', 'Циклическая зависимость вычисляемых столбцов.', { fieldId: id },
        'formula, циклическая зависимость')
    }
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
      const { expression } = await compile(computed, from, id)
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
      // Столбцы переиспользуют общие поддеревья на всей странице, в том числе
      // между формулами. Виджеты передают все независимые деревья сразу.
      case 'round': {
        const expression = { ...node, value: input(0) }
        const left = await evaluate(node.value)
        values = await calculateExpressions(tx, left.map(value => ({ expression, inputs: [value] })))
        break
      }
      default: {
        const expression = { ...node, left: input(0), right: input(1) }
        const left = await evaluate(node.left)
        const right = await evaluate(node.right)
        values = await calculateExpressions(tx, left.map((value, i) => ({ expression, inputs: [value, right[i]!] })))
      }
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
      row[target] = at !== undefined && row[at] == null ? null : castCalculatedValue(values[i]!, type)
      if (requiredInput !== undefined) {
        const value = (node: Expression) => node.op === 'input' ? row[node.index] : results.get(JSON.stringify(node))?.[i]
        if (row[target] == null || !usesInput(expression, requiredInput, value)) {
          throw new EngineError('VALIDATION', 'Отметка не влияет на текущее значение. Оно считается из других данных. Запишите разницу действием.')
        }
      }
    }
  }
}
