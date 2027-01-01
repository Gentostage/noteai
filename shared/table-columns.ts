import { z } from 'zod'
import type { CollectionMeta, FieldMeta } from './model'

export const tableColumnMinWidth = 88
export const tableColumnMaxWidth = 640

export const tableColumnSchema = z.strictObject({
  fieldId: z.uuid().toLowerCase(),
  hidden: z.boolean().optional(),
  width: z.int().min(tableColumnMinWidth).max(tableColumnMaxWidth).optional(),
})

export type TableColumn = z.infer<typeof tableColumnSchema>

type ColumnCollection = Pick<CollectionMeta, 'id' | 'sectionId'>
type ColumnField = Pick<FieldMeta, 'collectionId' | 'type' | 'computed' | 'inside' | 'targetCollectionId' | 'archived'>

export function isTableColumnField(collection: ColumnCollection, field: ColumnField, source: ColumnCollection, historical = false) {
  if (field.collectionId !== source.id || source.sectionId !== collection.sectionId || (!historical && field.archived)) return false
  return source.id === collection.id || (field.type === 'link' && field.targetCollectionId === collection.id
    && (historical || (!!field.inside && !field.computed)))
}

export function tableTitleFieldId(collection: Pick<CollectionMeta, 'titleFieldId'>,
  fields: readonly Pick<FieldMeta, 'id' | 'type' | 'computed' | 'position' | 'archived'>[]) {
  const active = fields.filter(field => !field.archived).sort((a, b) => a.position - b.position || a.id.localeCompare(b.id))
  return active.find(field => field.id === collection.titleFieldId)?.id
    ?? active.find(field => field.type === 'text' && !field.computed)?.id
    ?? active[0]?.id
}
