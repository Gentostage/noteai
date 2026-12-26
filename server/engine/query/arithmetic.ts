import { sql } from 'drizzle-orm'
import { z } from 'zod'
import type { ArithmeticField } from '../../../shared/commands'
import type { ArithmeticOp, Money } from '../../../shared/fields'
import type { CellValue } from '../../../shared/model'
import type { QueryField } from '../../../shared/query'
import type { Tx } from '../../db'
import type { Field } from '../../db/schema'
import { arithmetic } from '../calculate'
import { EngineError } from '../errors'
import type { QuerySource, SourceField } from './source'

function isCount(field: Field) {
  return field.computed && 'aggregate' in field.computed && field.computed.aggregate === 'count'
}

function arithmeticType(op: ArithmeticOp, left: Field, right: Field) {
  const numeric = ['integer', 'decimal', 'money']
  if (!numeric.includes(left.type) || !numeric.includes(right.type)) {
    throw new EngineError('VALIDATION', 'Для арифметики нужны два числовых столбца одной таблицы.')
  }
  const firstMoney = left.type === 'money'
  const secondMoney = right.type === 'money'
  const scalar = { type: 'decimal' as const, unit: null }
  const money = { type: 'money' as const, unit: firstMoney ? left.unit : right.unit }
  // count считает объекты без собственной единицы. В паре с целочисленным
  // количеством он использует его единицу.
  const countPair = (isCount(left) && right.type === 'integer') || (isCount(right) && left.type === 'integer')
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

type Slots = { target: number, left: number, right: number, at?: number }
type Step = { op: ArithmeticOp, type: Field['type'], slots: Slots[] }
const int32 = z.int32()

// Сначала видимые проекции, затем недостающие операнды. Номер проекции остаётся
// внутренним: ни одна дополнительная колонка не попадёт в ответ или сортировку.
export async function planSelection(source: QuerySource, select: { field: QueryField }[]) {
  const columns: SourceField[] = []
  const byPath = new Map<string, number>()
  const steps = new Map<string, Step>()
  const zeroInputs = new Map<number, number>()
  const active = new Set<number>()
  const ready = new Set<number>()

  async function project(field: QueryField, visible: boolean) {
    const key = (field.via ?? '') + '/' + field.fieldId
    const index = byPath.get(key)
    if (!visible && index !== undefined) return index
    const added = columns.length
    columns.push(await source.resolve(field, 'select'))
    byPath.set(key, added)
    return added
  }

  function addStep(id: string, op: ArithmeticOp, type: Field['type'], slot: Slots) {
    const step = steps.get(id) ?? { op, type, slots: [] }
    step.slots.push(slot)
    steps.set(id, step)
  }

  async function visit(target: number, via?: string) {
    const { id, computed, type } = columns[target]!.metadata
    if (!computed || ready.has(target)) return
    if ('aggregate' in computed) {
      if (computed.zeroFieldId) {
        const left = await project({ fieldId: computed.zeroFieldId, via }, false)
        zeroInputs.set(target, left)
        if (computed.baseline) {
          const at = await project({ fieldId: computed.baseline.atFieldId, via }, false)
          addStep(id, computed.baseline.operation, type, { target, left, right: target, at })
        }
      }
      ready.add(target)
      return
    }
    if (active.has(target)) throw new EngineError('VALIDATION', 'Циклическая зависимость вычисляемых столбцов.')
    active.add(target)
    const left = await project({ fieldId: computed.leftFieldId, via }, false)
    const right = await project({ fieldId: computed.rightFieldId, via }, false)
    await visit(left, via)
    await visit(right, via)
    addStep(id, computed.op, type, { target, left, right })
    active.delete(target)
    ready.add(target)
  }

  for (const { field } of select) await project(field, true)
  for (const [index, { field }] of select.entries()) await visit(index, field.via)
  return { columns, steps: [...steps.values()], zeroInputs }
}

export async function validateArithmetic(source: QuerySource, field: ArithmeticField) {
  const { columns } = await planSelection(source, [
    { field: { fieldId: field.leftFieldId } }, { field: { fieldId: field.rightFieldId } },
  ])
  return arithmeticType(field.op, columns[0]!.metadata, columns[1]!.metadata)
}

type Operand = string | number | Money
function operand(value: CellValue): Operand {
  if (typeof value === 'string' || typeof value === 'number' || (value && typeof value === 'object' && 'amount' in value)) {
    return value
  }
  throw new EngineError('VALIDATION', 'Операнд вычисляемого столбца должен быть числом.')
}

export async function calculateColumns(tx: Tx, steps: Step[], page: CellValue[][]) {
  for (const { op, type, slots } of steps) {
    const inputs: { i: number, a: string | number, b: string | number }[] = []
    const outputs: { row: CellValue[], target: number, currency?: string }[] = []
    for (const { target, left, right, at } of slots) {
      for (const row of page) {
        const a = row[left]
        const b = row[right]
        row[target] = null
        if (at !== undefined && row[at] == null) continue
        if (a && typeof a === 'object' && 'error' in a) {
          row[target] = a
          continue
        }
        if (b && typeof b === 'object' && 'error' in b) {
          row[target] = b
          continue
        }
        if (a == null || b == null) continue
        // Масштабирование сохраняет все валюты. Между денежными величинами
        // считаем только однозначную пару одной валюты, без обменного курса.
        if ((Array.isArray(a) && typeof b === 'object') || (Array.isArray(b) && typeof a === 'object')) {
          row[target] = { error: 'MIXED_CURRENCIES' }
          continue
        }
        const pairs: [Operand, Operand][] = Array.isArray(a) ? a.map(amount => [amount, operand(b)])
          : Array.isArray(b) ? b.map(amount => [operand(a), amount]) : [[operand(a), operand(b)]]
        for (const [l, r] of pairs) {
          const lc = typeof l === 'object' ? l.currency : undefined
          const rc = typeof r === 'object' ? r.currency : undefined
          if (lc && rc && lc !== rc) {
            row[target] = { error: 'MIXED_CURRENCIES' }
            continue
          }
          inputs.push({ i: inputs.length, a: typeof l === 'object' ? l.amount : l, b: typeof r === 'object' ? r.amount : r })
          outputs.push({ row, target, currency: type === 'money' ? lc ?? rc : undefined })
        }
      }
    }
    if (!inputs.length) continue
    const { rows } = await tx.execute<{ i: number, result: string | null }>(sql`
      select i, ${arithmetic(op, sql`a`, sql`b`)} as result
      from jsonb_to_recordset(${JSON.stringify(inputs)}::jsonb) as cells(i integer, a numeric, b numeric)
      order by i
    `)
    for (const { i, result } of rows) {
      const { row, target, currency } = outputs[i]!
      if (result === null) row[target] = { error: 'DIVISION_BY_ZERO' }
      else if (type === 'integer') {
        const integer = int32.safeParse(Number(result))
        if (!/^-?\d+$/.test(result) || !integer.success) {
          throw new EngineError('CONSTRAINT', 'Результат вычисления выходит за диапазон целого числа или содержит дробную часть.')
        }
        row[target] = integer.data
      }
      else if (!currency) row[target] = result
      else {
        const previous = row[target]
        const amount = { amount: result, currency }
        if (Array.isArray(previous)) previous.push(amount)
        else if (previous && typeof previous === 'object' && 'amount' in previous) row[target] = [previous, amount]
        else row[target] = amount
      }
    }
  }
}
