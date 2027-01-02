import { z } from 'zod'
import { valueSchema } from './fields'

const id = z.uuid().toLowerCase()

function unique<T>(items: T[], key: (item: T) => string) {
  return new Set(items.map(key)).size === items.length
}

const records = z.array(z.strictObject({ id, expectedVersion: z.int().positive() })).min(1).max(500)
  .refine(items => unique(items, item => item.id), 'Записи в выборке должны быть уникальны.')
const target = { collectionId: id, records }
const update = { ...target, op: z.literal('update'), fieldId: id }

export const recordBatchSchema = z.union([
  z.strictObject({ ...update, value: valueSchema }),
  z.strictObject({ ...update, newOption: z.string().trim().min(1).max(200) }),
  z.strictObject({ ...target, op: z.literal('delete'), revision: z.string().regex(/^[a-f0-9]{64}$/) }),
])
export type RecordBatch = z.infer<typeof recordBatchSchema>

export const recordSelectionSchema = z.strictObject({
  collectionId: id,
  recordIds: z.array(id).min(1).max(500).refine(ids => unique(ids, id => id), 'Записи в выборке должны быть уникальны.'),
})

export type RecordSelection = {
  records: { id: string, version: number }[]
  total: number
  revision: string
}
