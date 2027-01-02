import type { EventSpec } from './events'
import type { Catalog, CellValue, FieldMeta } from './model'

type Row = Record<string, CellValue> & { id: string }
type LabelField = Pick<FieldMeta, 'id' | 'type' | 'position'>
type RecordLabel = { text: string, fieldId: string }

function valueLabel(value: CellValue | undefined) {
  if (typeof value === 'string') return value.trim()
  if (value && typeof value === 'object' && 'label' in value) return value.label.trim()
}

export function selectRecordLabels(rows: readonly Row[], fields: readonly LabelField[], titleFieldId: string | null, labelFieldId?: string) {
  const ordered = fields.toSorted((a, b) => a.position - b.position)
  const titles = ordered.filter(field => field.type === 'text' || field.id === titleFieldId && ['link', 'choice'].includes(field.type))
    .sort((a, b) => Number(b.id === titleFieldId) - Number(a.id === titleFieldId))
  const refs = ordered.filter(field => field.type === 'link' || field.type === 'choice')
    .sort((a, b) => Number(b.id === labelFieldId) - Number(a.id === labelFieldId))
  const options = ordered.length ? rows.map(row => ({
    row,
    refs: refs.flatMap(field => {
      const text = valueLabel(row[field.id])
      return text && text !== 'Без названия' ? [{ text, fieldId: field.id }] : []
    }),
  })) : []
  const frequencies = new Map<string, number>()
  for (const { refs } of options) {
    for (const text of new Set(refs.map(ref => ref.text))) frequencies.set(text, (frequencies.get(text) ?? 0) + 1)
  }
  const labels = new Map<string, RecordLabel>()
  for (const { row, refs } of options) {
    const title = titles.find(field => valueLabel(row[field.id]))
    const name = title ? { text: valueLabel(row[title.id])!, fieldId: title.id }
      : refs.toSorted((a, b) => frequencies.get(a.text)! - frequencies.get(b.text)!)[0]
    if (name) labels.set(row.id, name)
  }
  return labels
}

export function transferLabel(row: Record<string, CellValue>, transfer?: EventSpec['transfer']) {
  if (!transfer) return undefined
  const from = valueLabel(row[transfer.fromFieldId])
  const to = valueLabel(row[transfer.toFieldId])
  return from && to ? `${from} → ${to}` : undefined
}

export function calculationFields(catalog: Pick<Catalog, 'collections' | 'fields'>) {
  const hidden = new Set<string>()
  for (const collection of catalog.collections) {
    const estimate = collection.event?.parts?.estimate
    if (estimate) hidden.add(estimate.flagFieldId)
  }
  for (const { id, computed } of catalog.fields) {
    if (!computed || !('aggregate' in computed)) continue
    if (computed.technicalFor) hidden.add(id)
    if (computed.baseline) {
      hidden.add(computed.baseline.valueFieldId)
      hidden.add(computed.baseline.atFieldId)
    }
  }
  return hidden
}

export function hiddenPreviewFields(catalog: Pick<Catalog, 'collections' | 'fields'>) {
  const hidden = calculationFields(catalog)
  for (const collection of catalog.collections) {
    if (collection.excludeFromTotalsFieldId) hidden.add(collection.excludeFromTotalsFieldId)
  }
  return hidden
}

export function recordChoiceSource(catalog: Pick<Catalog, 'collections' | 'fields'>, collectionId: string | null) {
  const target = catalog.collections.find(collection => collection.id === collectionId && !collection.archived)
  if (!target) return
  const hidden = calculationFields(catalog)
  const fields = catalog.fields.filter(field => field.collectionId === target.id && !field.archived && !field.computed && !hidden.has(field.id))
  const configuredTitle = fields.find(field => field.id === target.titleFieldId)
  const title = configuredTitle ?? fields.find(field => field.type === 'text' || field.type === 'date' || field.type === 'datetime') ?? fields[0]
  return { collectionId: target.id, title, detail: fields.find(field => field.id !== title?.id), configuredTitle }
}
