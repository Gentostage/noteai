import { z } from 'zod'
import { aggregateSchema, decimalSchema, moneySchema } from './fields'
import { timelineSchema } from './events'

const resultKeySchema = z.string().trim().min(1).max(100)
  .refine((key) => !['__proto__', 'constructor', 'prototype'].includes(key), 'Недопустимый ключ результата')
const idSchema = z.uuid().toLowerCase()

const fieldReference = (id: z.ZodType<string>) => z.strictObject({ fieldId: id, via: id.optional() })
const fieldReferenceSchema = fieldReference(idSchema)

const relativeDateSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.enum(['all', 'today', 'thisWeek', 'lastWeek', 'thisMonth', 'lastMonth', 'thisYear']) }),
  z.strictObject({ kind: z.enum(['lastDays', 'nextDays']), days: z.int32().positive() }),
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
const tableDates = {
  from: tableDate.optional(),
  to: tableDate.optional(),
}
const currency = moneySchema.shape.currency

export const tableConditionSchema = z.discriminatedUnion('op', [
  z.strictObject({
    field: fieldReferenceSchema,
    op: z.literal('in'),
    values: z.array(idSchema),
    empty: z.boolean().optional(),
  }).refine(({ values, empty }) => values.length > 0 || empty, 'Выберите значения или «Пусто».'),
  z.strictObject({ field: fieldReferenceSchema, op: z.literal('isNull') }),
  z.strictObject({
    field: fieldReferenceSchema,
    op: z.literal('eq'),
    value: z.union([z.boolean(), z.string(), z.number()]),
  }),
  z.strictObject({
    field: fieldReferenceSchema,
    op: z.literal('contains'),
    value: z.string().trim().min(1),
  }),
  z.strictObject({
    field: fieldReferenceSchema,
    op: z.literal('range'),
    from: decimalSchema.optional(),
    to: decimalSchema.optional(),
    currency: currency.optional(),
  }).refine(({ from, to, currency }) => from !== undefined || to !== undefined || currency, 'Укажите границу или валюту.'),
  z.strictObject({
    field: fieldReferenceSchema,
    op: z.literal('dates'),
    ...tableDates,
  }).refine(({ from, to }) => (from || to) && (!from || !to || from <= to),
    'Укажите начало или конец периода в порядке дат.'),
  z.strictObject({
    field: fieldReferenceSchema,
    op: z.literal('inDateRange'),
    value: relativeDateSchema,
  }),
])

export const tableConditionsSchema = z.array(tableConditionSchema).refine((conditions) => {
  const columns = conditions.map(({ field }) => [field.via, field.fieldId].join('/'))
  return new Set(columns).size === columns.length
}, 'Для столбца можно указать одно условие.')

export const tableFilterSchema = z.strictObject({
  text: z.string().trim().optional(),
  ...tableDates,
  conditions: tableConditionsSchema.optional(),
  groupBy: idSchema.optional(),
  collapsed: z.array(z.string()).optional(),
  metric: z.discriminatedUnion('op', [
    z.strictObject({ op: z.literal('count') }),
    z.strictObject({ op: z.enum(['sum', 'avg', 'min', 'max']), field: fieldReferenceSchema, currency: currency.optional() }),
  ]).optional(),
}).refine(({ from, to }) => !from || !to || from <= to, 'Начало периода должно быть раньше окончания или совпадать с ним.')

export const tableQuerySchema = querySchema.extend({
  tableFilter: tableFilterSchema.optional(),
  includeParts: z.boolean().optional(),
  includeFiles: z.boolean().optional(),
  excludeMarkers: z.boolean().optional(),
})

export type Query = z.infer<typeof querySchema> & { excludeMarkers?: boolean }
export type TableCondition = z.infer<typeof tableConditionSchema>
export type TableFilter = z.infer<typeof tableFilterSchema>
export type QueryField = z.infer<typeof fieldReferenceSchema>
