import { formatCell } from '#shared/format'
import type { Catalog, CollectionMeta, FieldMeta, RecordRow } from '#shared/model'
import { transferLabel } from '#shared/record-labels'
import { formatRecordReference } from '~/utils/recordLabels'
import { hasRecordValue, previewFields } from '~/utils/recordPreview'

export function useRecordPreview(
  props: { collection: CollectionMeta, catalog: Catalog, fields: FieldMeta[], timeZone: string },
  page: Pick<ReturnType<typeof useCollectionRows>, 'rows' | 'storedFields'>,
) {
  const { rows, storedFields } = page
  const visibleFields = computed(() => storedFields.value.filter(field => field.id !== props.collection.excludeFromTotalsFieldId))
  const computedFields = computed(() => props.fields.filter(field => field.computed))
  const linkedTitles = computed(() => {
    const allFields = new Map(props.catalog.fields.map(field => [field.id, field]))
    return new Map(props.catalog.collections.map(collection => [
      collection.id, collection.titleFieldId ? allFields.get(collection.titleFieldId) : undefined,
    ]))
  })
  const usefulFields = computed(() => previewFields(visibleFields.value, rows.value, props.collection.titleFieldId))
  const event = computed(() => props.collection.event)
  const directions = computed(() => new Map(rows.value.flatMap((row) => {
    const direction = transferLabel(row, event.value?.transfer)
    return direction ? [[row.id, direction] as const] : []
  })))

  function display(row: RecordRow, field: FieldMeta) {
    const value = row[field.id]
    if (field.type === 'link' && value && typeof value === 'object' && 'label' in value) {
      const title = field.targetCollectionId ? linkedTitles.value.get(field.targetCollectionId) : undefined
      return formatRecordReference(value, title, props.timeZone)
    }
    return formatCell(value, field, props.timeZone)
  }

  function recordTitle(row: RecordRow) {
    const title = usefulFields.value.find(field => hasRecordValue(row[field.id]))
    return directions.value.get(row.id) ?? (title ? display(row, title) : 'Запись')
  }

  return { usefulFields, computedFields, directions, display, recordTitle }
}
