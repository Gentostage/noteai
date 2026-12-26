import { formatCell } from '#shared/format'
import type { CellValue, FieldMeta } from '#shared/model'

export function formatRecordReference(
  reference: Extract<CellValue, { id: string }>, title: FieldMeta | undefined, timeZone: string,
): string {
  const { label } = reference
  if (!label || label === 'Без названия') return 'Без названия'
  if (!title) return label
  switch (title.type) {
    case 'boolean':
      return label === 'true' ? 'Да' : label === 'false' ? 'Нет' : label
    case 'money': {
      const [, amount, currency] = /^(-?\d+(?:\.\d+)?) ([A-Z]{3})$/.exec(label) ?? []
      return amount && currency ? formatCell({ amount, currency }, title, timeZone) : label
    }
    default:
      return formatCell(label, title, timeZone)
  }
}
