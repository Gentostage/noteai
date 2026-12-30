import { sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import type { ArithmeticOp } from '../../../shared/fields'
import type { FormulaTree } from '../../../shared/formula'
import type { CellValue } from '../../../shared/model'
import type { Tx } from '../../db'
import type { Field } from '../../db/schema'
import { arithmetic } from '../calculate'
import { EngineError } from '../errors'

export type Expression = FormulaTree<{ op: 'input', index: number }>
type Term = string | number
  | { op: ArithmeticOp, left: Term, right: Term }
  | { op: 'round', value: Term, scale: number }

// Одна ветка SQL на форму выражения, независимо от количества строк,
// виджетов и дат. Сами числа идут одним параметром без преобразования в float.
function shape(term: Term, args: (string | number)[]): string {
  if (typeof term !== 'object') {
    args.push(term)
    return '?'
  }
  if (term.op === 'round') return `round${term.scale}(${shape(term.value, args)})`
  return `${term.op}(${shape(term.left, args)},${shape(term.right, args)})`
}

function expression(term: Term) {
  let index = 0
  function visit(term: Term): SQL {
    if (typeof term !== 'object') return sql`args[${++index}::integer]`
    if (term.op === 'round') return sql`trim_scale(round((${visit(term.value)})::numeric, ${term.scale}::integer))::text`
    return arithmetic(term.op, visit(term.left), visit(term.right))
  }
  return visit(term)
}

async function calculateTerms(tx: Tx, terms: Term[]) {
  const cases = new Map<string, number>()
  const variants: SQL[] = []
  const rows = terms.map((term, i) => {
    const args: (string | number)[] = []
    const key = shape(term, args)
    let variant = cases.get(key)
    if (variant === undefined) {
      variant = variants.length
      cases.set(key, variant)
      variants.push(expression(term))
    }
    return { i, variant, args }
  })
  if (!rows.length) return []
  const value = variants.length === 1 ? variants[0]!
    : sql`case variant ${sql.join(variants.map((part, i) => sql`when ${i}::integer then ${part}`), sql` `)} end`
  const result = await tx.execute<{ value: string | null }>(sql`
    select ${value} as value
    from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) as cells(i integer, variant integer, args numeric[])
    order by i
  `)
  return result.rows.map(row => row.value)
}

const int32 = z.int32()

export function castCalculatedValue(value: CellValue, type: Field['type']): CellValue {
  if (type === 'decimal' && typeof value === 'number') return String(value)
  if (type !== 'integer' || typeof value !== 'string') return value
  const integer = int32.safeParse(Number(value))
  if (!/^-?\d+(?:\.0+)?$/.test(value) || !integer.success) {
    return { error: 'INVALID_INTEGER' }
  }
  return integer.data
}

type Amount = { term: Term, currency?: string }
type Prepared = { amounts: Amount[] } | Extract<CellValue, { error: string }> | null

function operand(value: CellValue): Prepared {
  if (value == null || (typeof value === 'object' && 'error' in value)) return value
  if (typeof value === 'string' || typeof value === 'number') return { amounts: [{ term: value }] }
  if (Array.isArray(value) || (typeof value === 'object' && 'amount' in value)) {
    const amounts = (Array.isArray(value) ? value : [value]).map(({ amount, currency }) => ({ term: amount, currency }))
    return amounts.length ? { amounts } : null
  }
  throw new EngineError('VALIDATION', 'Операнд вычисляемого столбца должен быть числом.')
}

type Calculation = { expression: Expression, type?: Field['type'], inputs: CellValue[] }

function prepareCalculation({ expression, inputs }: Calculation, terms: Term[]) {
  // Деление на ноль станет известно только после выполнения пакета. Ошибка
  // важнее пустого соседнего значения и не должна включать запасной firstOf.
  const checks: number[] = []
  function check(value: Prepared) {
    if (value && 'amounts' in value) {
      for (const { term } of value.amounts) {
        if (typeof term === 'object') checks.push(terms.push(term) - 1)
      }
    }
  }

  function evaluate(node: Expression): Prepared {
    switch (node.op) {
      case 'input': return operand(inputs[node.index] ?? null)
      case 'value': return operand(node.value)
      case 'firstOf': {
        for (const item of node.items) {
          const value = evaluate(item)
          if (value != null) return value
        }
        return null
      }
      case 'round': {
        const value = evaluate(node.value)
        if (!value || 'error' in value) return value
        return { ...value, amounts: value.amounts.map(({ term, currency }) =>
          ({ term: { op: 'round', value: term, scale: node.scale }, currency })) }
      }
      default: {
        const a = evaluate(node.left)
        if (a && 'error' in a) return a
        const b = evaluate(node.right)
        if (b && 'error' in b) { check(a); return b }
        if (!a || !b) { check(a ?? b); return null }
        const lc = a.amounts[0]!.currency
        const rc = b.amounts[0]!.currency
        // Масштабирование сохраняет все валюты. Между денежными величинами
        // считаем только однозначную пару одной валюты, без обменного курса.
        if (lc && rc && (lc !== rc || a.amounts.length > 1 || b.amounts.length > 1)) {
          check(a)
          check(b)
          return { error: 'MIXED_CURRENCIES' }
        }
        const amounts: Amount[] = []
        for (let i = 0; i < Math.max(a.amounts.length, b.amounts.length); i++) {
          const left = a.amounts[i] ?? a.amounts[0]!
          const right = b.amounts[i] ?? b.amounts[0]!
          amounts.push({
            term: { op: node.op, left: left.term, right: right.term },
            currency: node.op === 'divide' && rc ? undefined : left.currency ?? right.currency,
          })
        }
        return { amounts }
      }
    }
  }

  const result = evaluate(expression)
  if (!result || 'error' in result) return { checks, result }
  const amounts = result.amounts.map(({ term, currency }) => ({
    currency, literal: typeof term === 'object' ? undefined : term,
    index: typeof term === 'object' ? terms.push(term) - 1 : -1,
  }))
  return { checks, result: { amounts } }
}

export async function calculateExpressions(tx: Tx, jobs: Calculation[]): Promise<CellValue[]> {
  const terms: Term[] = []
  const prepared = jobs.map(job => prepareCalculation(job, terms))
  const numbers = await calculateTerms(tx, terms)
  return prepared.map(({ checks, result }, i): CellValue => {
    const { type } = jobs[i]!
    if (checks.some(index => numbers[index] == null)) return { error: 'DIVISION_BY_ZERO' }
    if (!result || 'error' in result) return result
    const values = []
    for (const { literal, index, currency } of result.amounts) {
      const amount = literal ?? numbers[index]
      if (amount == null) return { error: 'DIVISION_BY_ZERO' }
      if (!currency) return type ? castCalculatedValue(amount, type) : amount
      values.push({ amount: String(amount), currency })
    }
    return values.length === 1 ? values[0]! : values
  })
}
