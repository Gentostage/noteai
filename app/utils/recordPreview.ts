import type { CellValue, FieldMeta, RecordRow } from '../../shared/model'
import type { FieldType } from '../../shared/fields'
import type { EventSpec } from '../../shared/events'

const priority: Record<FieldType, number> = {
  date: 5, datetime: 5, integer: 4, decimal: 4, money: 4, link: 3, choice: 3, text: 2, boolean: 1,
}

export function hasRecordValue(value: CellValue | undefined): boolean {
  return value !== undefined && value !== null && (typeof value !== 'string' || value.trim().length > 0)
}

export function previewFields(fields: FieldMeta[], rows: RecordRow[], titleFieldId: string | null): FieldMeta[] {
  const populated = fields.map(field => ({ field, count: rows.filter(row => hasRecordValue(row[field.id])).length }))
  return populated.filter(({ count }) => count > 0)
    .sort((left, right) => Number(right.field.id === titleFieldId) - Number(left.field.id === titleFieldId)
      || right.count - left.count
      || priority[right.field.type] - priority[left.field.type]
      || left.field.position - right.field.position)
    .map(({ field }) => field)
}

function referenceId(value: CellValue | undefined) {
  return value && typeof value === 'object' && 'id' in value ? value.id : undefined
}

export function mobilePreviewFields(fields: FieldMeta[], rows: RecordRow[]): FieldMeta[] {
  if (rows.length < 2) return fields
  return fields.filter((field) => {
    if (field.type !== 'link') return true
    const target = referenceId(rows[0]?.[field.id])
    return !target || rows.some(row => referenceId(row[field.id]) !== target)
  })
}

export function mobileRecordPreview(row: RecordRow, fields: FieldMeta[], titleFieldId: string | null) {
  const available = fields.filter(field => hasRecordValue(row[field.id]))
  const title = available.find(field => field.id === titleFieldId)
    ?? available.find(field => field.type === 'date' || field.type === 'datetime')
    ?? available.find(field => field.type === 'text' || field.type === 'choice')
  const remaining = available.filter(field => field !== title)
  const isMeasured = (field: FieldMeta) => field.type === 'integer' || field.type === 'decimal' || field.type === 'money'
  const measured = remaining.filter(isMeasured)
  const other = remaining.filter(field => !isMeasured(field))
  return { title, facts: [...measured, ...other].slice(0, 2) }
}

export function tablePreviewFields(fields: FieldMeta[], limit: number, event?: EventSpec | null, hasDirections = false) {
  const candidates = fields.filter(field => field.id !== event?.transfer?.toFieldId)
  // При нехватке места показываем назначение и целое, не обрывая разбивку на первой части.
  const available = candidates.length > limit && event?.parts
    ? candidates.filter(field => !event.parts!.fieldIds.includes(field.id)) : candidates
  const roles = new Set([event?.dateFieldId, event?.valueFieldId, event?.labelFieldId, hasDirections ? event?.transfer?.fromFieldId : undefined])
  const required = available.filter(field => roles.has(field.id))
  const keepFirst = available[0] && !roles.has(available[0].id)
  const optional = available.filter(field => !roles.has(field.id)).slice(0, Math.max(keepFirst ? 1 : 0, limit - required.length))
  return available.filter(field => required.includes(field) || optional.includes(field))
}

export function eventRecordPreview(row: RecordRow, fields: FieldMeta[], event: EventSpec, hasLabel: boolean) {
  const available = fields.filter(field => hasRecordValue(row[field.id]))
  const parts = new Set([...(event.parts?.fieldIds ?? []), event.transfer?.receivedFieldId, event.transfer?.lossFieldId])
  const date = event.dateFieldId ? available.find(field => field.id === event.dateFieldId)
    : available.find(field => field.type === 'date' || field.type === 'datetime')
  const measures = available.filter(field => ['integer', 'decimal', 'money'].includes(field.type) && !parts.has(field.id))
  const value = event.valueFieldId ? measures.find(field => field.id === event.valueFieldId) : measures[0]
  const title = hasLabel ? undefined : date
  const second = title && value ? measures.find(field => field !== value) : undefined
  return { title, facts: [date === title ? undefined : date, value, second].filter((field): field is FieldMeta => !!field) }
}
