import type { EventSpec } from '#shared/events'
import type { FieldMeta } from '#shared/model'

type Column = { field: FieldMeta, width: number }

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
