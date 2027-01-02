import { z } from 'zod'
import { fieldTypeSchema, moneySchema, type FieldType } from './fields'

const id = z.uuid().toLowerCase()
export const fieldConversionRequest = z.strictObject({
  sectionId: id,
  collectionId: id,
  fieldId: id,
  type: fieldTypeSchema,
  currency: moneySchema.shape.currency.optional(),
  targetCollectionId: id.nullable().optional(),
}).refine(value => (value.type === 'money') === !!value.currency,
  'Только при переводе в деньги укажите валюту.')
  .refine(value => (value.type === 'link') === (value.targetCollectionId !== undefined),
    'Только для связи выберите существующую или новую таблицу.')

export const convertFieldCommand = fieldConversionRequest.safeExtend({
  op: z.literal('convertField'),
  expectedVersion: z.int().positive(),
  revision: z.string().regex(/^[a-f0-9]{64}$/),
})

export type FieldConversionRequest = z.infer<typeof fieldConversionRequest>
export type FieldConversionPreview = {
  schemaVersion: number
  expectedVersion: number
  revision: string
  converted: number
  failed: { id: string, title: string, value: string, deleted?: boolean }[]
  removed: number
  created: string[]
  warnings: string[]
  reason?: string
}

export function canConvertField(from: FieldType, to: FieldType) {
  if (from === to) return false
  if (from === 'text' || to === 'text' || to === 'link' || to === 'choice') return true
  const numeric = ['integer', 'decimal', 'money']
  if (numeric.includes(from) && numeric.includes(to)) return true
  return (from === 'date' && to === 'datetime') || (from === 'datetime' && to === 'date')
}
