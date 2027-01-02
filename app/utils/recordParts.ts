import type { Command } from '#shared/commands'
import { formatCell } from '#shared/format'
import type { Catalog, CellValue, FieldMeta, RecordRow } from '#shared/model'
import { calculationFields } from '#shared/record-labels'
import { parseValue, recordChanged, recordChanges, recordCopyEdit, recordEdit, type RecordEdit } from './recordForm'
import { formatRecordReference } from './recordLabels'
import { hasRecordValue } from './recordPreview'

export type PartTable = {
  link: FieldMeta
  name: string
  group?: FieldMeta
  orderId?: string
  fields: FieldMeta[]
  calculations: FieldMeta[]
}

export type PartLine = {
  key: string
  table: PartTable
  groupId: string
  groupName: string
  order: number | null
  edit: RecordEdit
  row?: RecordRow
}

export function recordPartTables(catalog: Catalog, collectionId: string): PartTable[] {
  const links = catalog.fields.filter(field => field.targetCollectionId === collectionId && field.inside)
  if (!links.length) return []
  const hidden = calculationFields(catalog)
  return catalog.collections.flatMap((source) => {
    const link = links.find(field => field.collectionId === source.id)
    if (!link?.inside) return []
    const fields = catalog.fields.filter(field => field.collectionId === source.id && !hidden.has(field.id))
    const { groupFieldId, orderFieldId } = link.inside
    return [{
      link, name: source.name, group: fields.find(field => field.id === groupFieldId), orderId: orderFieldId,
      fields: fields.filter(field => !field.computed && ![link.id, groupFieldId, orderFieldId].includes(field.id)),
      calculations: fields.filter(field => field.computed),
    }]
  })
}

function reference(catalog: Catalog, field: FieldMeta, value: CellValue | undefined, timeZone: string) {
  if (!value || typeof value !== 'object' || !('id' in value)) return
  const titleId = catalog.collections.find(item => item.id === field.targetCollectionId)?.titleFieldId
  return { id: value.id, label: formatRecordReference(value, catalog.fields.find(item => item.id === titleId), timeZone) }
}

export function partLine(table: PartTable, row: RecordRow, catalog: Catalog, timeZone: string, currency: string, copyTime?: Date): PartLine {
  const { group, orderId, fields } = table
  const selected = group && reference(catalog, group, row[group.id], timeZone)
  const order = orderId && row[orderId]
  const collection = catalog.collections.find(item => item.id === table.link.collectionId)
  const edit = copyTime ? recordCopyEdit(fields, row, timeZone, currency, copyTime, collection?.event?.dateFieldId)
    : recordEdit(fields, row, timeZone, currency)
  for (const field of fields) {
    if (field.type === 'link') edit.draft[field.id]!.label = reference(catalog, field, row[field.id], timeZone)?.label
  }
  return {
    key: copyTime ? newUuid() : row.id, row: copyTime ? undefined : row,
    table, edit, groupId: selected?.id ?? '', groupName: selected?.label ?? 'Без группы',
    order: typeof order === 'number' ? order : null,
  }
}

export function partValues(line: PartLine, catalog: Catalog, timeZone: string) {
  const values: { text: string, unit?: string | null }[] = []
  for (const field of [...line.table.fields, ...line.table.calculations]) {
    const input = line.edit.draft[field.id]
    let value = line.row?.[field.id]
    if (input) {
      if (!input.value.trim()) continue
      if (field.type === 'choice') value = catalog.options.find(option => option.id === input.value)?.name
      else if (field.type === 'link') value = input.label
      else {
        try {
          const copiedTime = line.edit.copiedTimes[field.id]
          value = copiedTime?.input === input.value ? copiedTime.value : parseValue(field, input, timeZone)
        }
        catch {
          value = input.value
        }
      }
    }
    if (!hasRecordValue(value)) continue
    const unit = field.type === 'decimal' || field.type === 'integer' ? field.unit : undefined
    values.push({ text: formatCell(value, { type: field.type }, timeZone), unit })
  }
  if (!values.length) values.push({ text: 'Заполнить' })
  return values
}

export function partChanged(line: PartLine) {
  return !line.row || recordChanged(line.edit)
}

export function lineCommand(line: PartLine, recordId: string, timeZone: string): {
  command?: Command, error?: { name: string, message: string }
} {
  const { table, row } = line
  const collectionId = table.link.collectionId
  const { values, errors } = recordChanges(table.fields, line.edit, timeZone)
  if (errors.length) return { error: errors[0] }
  if (row) {
    if (!Object.keys(values).length) return {}
    return { command: { op: 'updateRecord', collectionId, recordId: row.id, expectedVersion: row.version, values } }
  }
  values[table.link.id] = recordId
  if (table.group && line.groupId) values[table.group.id] = line.groupId
  if (table.orderId) values[table.orderId] = line.order
  return { command: { op: 'createRecord', collectionId, values } }
}
