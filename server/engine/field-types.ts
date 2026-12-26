import { sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import { z } from 'zod'
import type { Aggregate, FieldType, FieldValue } from '../../shared/fields'
import { aggregateSchema, decimalSchema, moneySchema } from '../../shared/fields'
import { EngineError } from './errors'

const numeric = aggregateSchema.options
const temporal: Aggregate[] = ['count', 'min', 'max']

export const fieldTypes: Record<FieldType, {
  sqlType: SQL
  schema: z.ZodType<FieldValue>
  aggregates: Aggregate[]
}> = {
  text: { sqlType: sql`text`, schema: z.string(), aggregates: ['count'] },
  integer: { sqlType: sql`integer`, schema: z.int32(), aggregates: numeric },
  decimal: { sqlType: sql`numeric`, schema: decimalSchema, aggregates: numeric },
  money: { sqlType: sql`numeric`, schema: moneySchema, aggregates: numeric },
  boolean: { sqlType: sql`boolean`, schema: z.boolean(), aggregates: ['count'] },
  date: { sqlType: sql`date`, schema: z.iso.date(), aggregates: temporal },
  datetime: { sqlType: sql`timestamptz`, schema: z.iso.datetime({ offset: true }), aggregates: temporal },
  choice: { sqlType: sql`uuid`, schema: z.uuid(), aggregates: ['count'] },
  link: { sqlType: sql`uuid`, schema: z.uuid(), aggregates: ['count'] },
}

export function allowedAggregates(type: FieldType, requested?: Aggregate[]) {
  const allowed = fieldTypes[type].aggregates
  if (requested?.some(agg => !allowed.includes(agg))) {
    throw new EngineError('INVALID_AGGREGATE', `Для типа ${type} доступны: ${allowed.join(', ')}.`, { allowed })
  }
  return requested ? [...new Set(requested)] : allowed
}
