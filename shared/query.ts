import { z } from 'zod'
import { aggregateSchema, moneySchema } from './fields'
import { timelineSchema } from './events'

const resultKeySchema = z.string().trim().min(1).max(100)
  .refine((key) => !['__proto__', 'constructor', 'prototype'].includes(key), 'Недопустимый ключ результата')
const idSchema = z.uuid().toLowerCase()

const fieldReference = (id: z.ZodType<string>) => z.strictObject({ fieldId: id, via: id.optional() })
const fieldReferenceSchema = fieldReference(idSchema)

const relativeDateSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.enum(['all', 'today', 'thisWeek', 'lastWeek', 'thisMonth', 'lastMonth', 'thisYear']) }),
  z.strictObject({ kind: z.literal('lastDays'), days: z.int32().positive() }),
  z.strictObject({ kind: z.literal('nextDays'), days: z.int32().positive() }),
])

const comparisonValueSchema = z.union([z.string(), z.int32(), z.boolean(), moneySchema])

export function queryFilter(id: z.ZodType<string>) {
  const field = fieldReference(id)
  return z.discriminatedUnion('op', [
    z.strictObject({
      field,
      op: z.enum(['eq', 'ne', 'lt', 'lte', 'gt', 'gte']),
      value: comparisonValueSchema,
    }),
    z.strictObject({
      field,
      op: z.literal('contains'),
      value: z.string(),
    }),
    z.strictObject({
      field,
      op: z.literal('in'),
      value: z.array(comparisonValueSchema),
    }),
    z.strictObject({
      field,
      op: z.enum(['isNull', 'isNotNull']),
    }),
    z.strictObject({
      field,
      op: z.literal('inDateRange'),
      value: relativeDateSchema,
    }),
  ])
}

export const sinceLastSchema = (id: z.ZodType<string>) => z.strictObject({
  dateFieldId: id,
  partitionFieldId: id,
  markerFieldId: id,
  markerValue: z.union([z.boolean(), id]),
  orderWithinDate: z.boolean().optional(),
})

const selectionSchema = z.strictObject({
  key: resultKeySchema,
  field: fieldReferenceSchema,
})

const aggregateQuerySchema = z.union([
  z.strictObject({
    key: resultKeySchema,
    op: aggregateSchema,
    field: fieldReferenceSchema,
  }),
  z.strictObject({
    key: resultKeySchema,
    op: z.literal('count'),
  }),
  z.strictObject({
    key: resultKeySchema,
    op: z.literal('relatedCount'),
    linkFieldId: idSchema,
  }),
  z.strictObject({
    key: resultKeySchema,
    op: z.literal('relatedCount'),
    relationId: idSchema,
  }),
])

export const querySchema = z.strictObject({
  collectionId: idSchema,
  timeline: timelineSchema.optional(),
  movements: z.boolean().optional(),
  excludeMarked: z.boolean().optional(),
  recordIds: z.array(idSchema).max(1000).optional(),
  sinceLast: sinceLastSchema(idSchema).optional(),
  select: z.array(selectionSchema.extend({
    key: resultKeySchema.refine(
      key => !['id', 'version', 'createdAt', 'updatedAt'].includes(key),
      'Служебное имя нельзя использовать как ключ select',
    ),
  })).default([]),
  filters: z.array(queryFilter(idSchema)).default([]),
  groupBy: z.array(selectionSchema.extend({
    period: z.enum(['day', 'week', 'month', 'year']).optional(),
  })).default([]),
  aggregates: z.array(aggregateQuerySchema).default([]),
  ratios: z.array(z.strictObject({
    key: resultKeySchema,
    numerator: resultKeySchema,
    denominator: resultKeySchema,
  })).default([]),
  orderBy: z.array(z.strictObject({
    key: resultKeySchema,
    direction: z.enum(['asc', 'desc']),
  })).default([]),
  limit: z.number().int().min(1).max(1000).default(100),
  offset: z.int().nonnegative().optional(),
})

const tableDate = z.iso.date().refine(date => !date.startsWith('0000-'), 'Укажите дату нашей эры.')
const tableFilterSchema = z.strictObject({
  text: z.string().trim().optional(),
  from: tableDate.optional(),
  to: tableDate.optional(),
}).refine(({ from, to }) => !from || !to || from <= to, 'Начало периода должно быть раньше окончания или совпадать с ним.')

export const tableQuerySchema = querySchema.extend({
  tableFilter: tableFilterSchema.optional(),
  includeParts: z.boolean().optional(),
  excludeMarkers: z.boolean().optional(),
})

export type Query = z.infer<typeof querySchema> & { excludeMarkers?: boolean }
export type TableFilter = z.infer<typeof tableFilterSchema>
export type QueryField = z.infer<typeof fieldReferenceSchema>
