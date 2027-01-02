import type { EventSpec } from '../../shared/events'
import type { FieldMeta, RecordRow } from '../../shared/model'
import type { TableColumn } from '../../shared/table-columns'

type Column = { field: FieldMeta, width: number }
export const tableDesktopMedia = '(min-width: 768px)'

export function editableTableCell(row: RecordRow, field: FieldMeta, collectionId: string, titleId?: string) {
  return field.id !== titleId && !field.computed && !field.archived && field.collectionId === collectionId
    && !(field.type === 'text' && /[\r\n]/.test(String(row[field.id] ?? '')))
}

export function isDateField(field: FieldMeta) {
  return field.type === 'date' || field.type === 'datetime'
}

export function fitCollectionColumns(columns: Column[], capacity: number, event?: EventSpec | null) {
  const stored = columns.filter(({ field }) => !field.computed)
  const first = stored[0]
  const date = event?.dateFieldId ?? columns.find(({ field }) => isDateField(field))?.field.id
  const value = event?.valueFieldId ?? columns.find(({ field }) => field.type === 'money' || field.type === 'decimal' || field.type === 'integer')?.field.id
  const preferred = new Set([event?.labelFieldId, event?.transfer?.fromFieldId])
  const priority = (column: Column) => {
    if (column === first) return 3
    if (column.field.id === date || column.field.id === value) return 2
    return preferred.has(column.field.id) ? 1 : 0
  }
  const chosen = new Set<string>()
  // Если все вводимые поля скрыты, в первом столбце остаётся кнопка «Запись».
  let used = stored.some(({ width }) => width <= capacity) ? 0 : 88
  for (const { field, width } of [...columns].sort((a, b) => priority(b) - priority(a))) {
    if (used + width > capacity) continue
    chosen.add(field.id)
    used += width
  }
  return columns.filter(({ field }) => chosen.has(field.id)).map(({ field }) => field)
}

export function tableColumnLayout(
  fields: FieldMeta[], automatic: FieldMeta[], saved: TableColumn[] | null | undefined, titleId: string | undefined,
): TableColumn[] {
  const active = new Set(fields.map(field => field.id))
  const initial = new Set(automatic.map(field => field.id))
  const known: TableColumn[] = saved ?? automatic.map(field => ({ fieldId: field.id }))
  const layout = new Map(known.filter(column => active.has(column.fieldId)).map(column => [column.fieldId, column]))
  for (const { id } of fields) {
    if (!layout.has(id)) layout.set(id, { fieldId: id, ...(!saved && !initial.has(id) && { hidden: true }) })
  }
  if (!titleId || !layout.has(titleId)) return [...layout.values()]
  const { hidden: _hidden, ...title } = layout.get(titleId)!
  layout.delete(titleId)
  return [title, ...layout.values()]
}

export function moveTableColumn(
  layout: TableColumn[], fieldId: string, targetId: string, after: boolean, titleId: string | undefined,
) {
  if (fieldId === targetId || fieldId === titleId || (targetId === titleId && !after)) return layout
  const field = layout.find(column => column.fieldId === fieldId)
  if (!field) return layout
  const next = layout.filter(column => column.fieldId !== fieldId)
  const index = next.findIndex(column => column.fieldId === targetId)
  if (index < 0) return layout
  next.splice(index + Number(after), 0, field)
  return next.every((column, i) => column === layout[i]) ? layout : next
}
