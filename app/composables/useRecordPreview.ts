import { formatCell } from '#shared/format'
import type { Catalog, CollectionMeta, FieldMeta, RecordRow } from '#shared/model'
import { transferLabel } from '#shared/record-labels'
import { formatRecordReference } from '~/utils/recordLabels'
import { fitCollectionColumns, isDateField } from '~/utils/collectionColumns'
import { hasRecordValue, previewFields, tablePreviewFields } from '~/utils/recordPreview'

export function isNumericField(field: Pick<FieldMeta, 'type'>) {
  return field.type === 'money' || field.type === 'decimal' || field.type === 'integer'
}

export function isSingleLineValue(row: RecordRow, field: FieldMeta) {
  const value = row[field.id]
  return (isDateField(field) || isNumericField(field)) && !(value && typeof value === 'object' && 'error' in value)
}

export function useRecordPreview(
  props: { collection: CollectionMeta, catalog: Catalog, fields: FieldMeta[], timeZone: string },
  page: ReturnType<typeof useCollectionRows>,
  layout: ComputedRef<{ width: number, measure?: (value: string) => number } | undefined>,
) {
  const { rows, storedFields, partFields, plannedIds, defaultDateFieldId } = page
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

  function isPlannedDate(row: RecordRow, fieldId: string) {
    return fieldId === event.value?.dateFieldId && plannedIds.value.has(row.id)
  }

  function displayTableCell(row: RecordRow, field: FieldMeta) {
    const direction = field.id === event.value?.transfer?.fromFieldId ? directions.value.get(row.id) : undefined
    return direction ?? display(row, field)
  }

  function minimumWidth(field: FieldMeta, first: boolean) {
    if (!isDateField(field) && !isNumericField(field)) return first || field.type === 'boolean' ? 76 : 108
    let width = 84
    for (const row of rows.value) {
      if (!isSingleLineValue(row, field)) continue
      const text = displayTableCell(row, field)
      const textWidth = layout.value?.measure?.(text) ?? text.length * 8
      width = Math.max(width, textWidth + 26 + (isPlannedDate(row, field.id) ? 20 : 0))
    }
    return width
  }

  const automatic = computed(() => {
    const limit = 5
    const stored = tablePreviewFields(usefulFields.value, limit - computedFields.value.length - partFields.value.length,
      { ...event.value, dateFieldId: defaultDateFieldId.value }, directions.value.size > 0)
    const fields = [...stored, ...computedFields.value]
    if (partFields.value.length) {
      const first = stored[0]
      const beforeText = !first || (first.type === 'text' && first.id !== props.collection.titleFieldId)
      fields.splice(beforeText ? 0 : 1, 0, ...partFields.value)
      fields.splice(limit)
    }
    const columns = fields.map(field => ({ field, width: minimumWidth(field, field === stored[0]) }))
    return fitCollectionColumns(columns, layout.value?.width ?? Infinity, event.value)
  })

  return {
    usefulFields, computedFields, directions, display, recordTitle, isPlannedDate, displayTableCell, automatic,
  }
}
