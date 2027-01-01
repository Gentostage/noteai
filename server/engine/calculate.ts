import { sql, type SQL } from 'drizzle-orm'
import type { Pool } from 'pg'
import { z } from 'zod'
import { arithmeticOp, decimalSchema, type ArithmeticOp } from '../../shared/fields'
import { withTransaction } from '../db'
import { EngineError, parse } from './errors'

export const calculationSchema = z.strictObject({
  op: arithmeticOp,
  left: decimalSchema,
  right: decimalSchema,
  scale: z.int().min(0).max(12).optional(),
})

const operators = { add: sql`+`, subtract: sql`-`, multiply: sql`*`, divide: sql`/` }

export function arithmetic(op: ArithmeticOp, left: SQL, right: SQL, scale?: number) {
  const second = op === 'divide' ? sql`nullif((${right})::numeric, 0)` : sql`(${right})::numeric`
  const result = sql`(${left})::numeric ${operators[op]} ${second}`
  const rounded = scale === undefined ? result : sql`round(${result}, ${scale}::integer)`
  return sql`trim_scale(${rounded})::text`
}

export async function calculate(input: unknown, { pool }: { pool: Pool }) {
  const { op, left, right, scale } = parse(calculationSchema, input)
  return withTransaction(pool, async (tx) => {
    const { rows } = await tx.execute<{ value: string | null }>(
      sql`select ${arithmetic(op, sql`${left}`, sql`${right}`, scale)} as value`,
    )
    const value = rows[0]!.value
    if (value === null) throw new EngineError('VALIDATION', 'На ноль делить нельзя.', {}, 'right, деление на ноль')
    return { value }
  }, 'read')
}
