import { and, sql, type SQL } from 'drizzle-orm'
import { selectRecordLabels, transferLabel } from '../../shared/record-labels'
import { options, type Field } from '../db/schema'
import { column, currencyColumn, table } from './names'
import type { EventTable } from './obligation-query'
import { formatDate } from './query/labels'
import { baseAlias } from './query/source'

// Настройка свода хранится у владельца, а отметки лежат в таблице-источнике.
// NULL не является отметкой, в том числе при markerValue: false.
export function excludeMarkers(catalog: Map<string, EventTable>) {
  const filters = new Map<string, SQL>()
  for (const { fields } of catalog.values()) {
    for (const { computed } of fields.values()) {
      if (!computed || !('sinceLast' in computed) || !computed.sinceLast) continue
      const { sourceCollectionId, sinceLast: { markerFieldId, markerValue } } = computed
      const ordinary = sql`${baseAlias}.${column(markerFieldId)} IS DISTINCT FROM ${markerValue}`
      filters.set(sourceCollectionId, and(filters.get(sourceCollectionId), ordinary)!)
    }
  }
  return filters
}

function displayLabel(field: Field, alias: typeof baseAlias, index: number, joins: SQL[]) {
  const value = sql`${alias}.${column(field.id)}`
  switch (field.type) {
    case 'choice': {
      const option = sql.identifier(`label_option_${index}`)
      joins.push(sql`LEFT JOIN ${options} AS ${option} ON ${option}.id = ${value}
        AND ${option}.field_id = ${field.id} AND NOT ${option}.archived`)
      return sql`${option}.name`
    }
    case 'money': return sql`${value}::text || ' ' || ${alias}.${currencyColumn(field.id)}`
    case 'date':
    case 'datetime': return formatDate(value, field.type)
    default: return sql`${value}::text`
  }
}

export function previewFieldLabel(field: Field, index: number, joins: SQL[], targetTitle?: Field) {
  if (field.type !== 'link') return displayLabel(field, baseAlias, index, joins)
  if (!field.targetCollectionId || !targetTitle || targetTitle.computed || targetTitle.type === 'link') return

  const linked = sql.identifier(`label_record_${index}`)
  joins.push(sql`LEFT JOIN ${table(field.targetCollectionId)} AS ${linked}
    ON ${linked}.id = ${baseAlias}.${column(field.id)} AND NOT ${linked}.deleted`)
  return displayLabel(targetTitle, linked, index, joins)
}

// Подпись выбираем по всей видимой группе строк, как в таблице и виджете.
// Идентификаторы ссылок и варианты не уходят на клиент вместо названия.
export function previewColumns(collection: EventTable, catalog: Map<string, EventTable>) {
  const joins: SQL[] = []
  const keys: SQL[] = []
  const labels: SQL[] = []
  for (const field of collection.fields.values()) {
    if (field.computed || !['text', 'link', 'choice'].includes(field.type)) continue
    const index = keys.length
    const target = field.targetCollectionId && catalog.get(field.targetCollectionId)
    const title = target && target.meta.sectionId === collection.meta.sectionId && target.meta.titleFieldId
      ? target.fields.get(target.meta.titleFieldId) : undefined
    const label = previewFieldLabel(field, index, joins, title)
    if (!label) continue
    labels.push(label)
    keys.push(sql`${field.id}`)
  }
  return {
    cells: keys.length
      ? sql`jsonb_object(ARRAY[${sql.join(keys, sql`, `)}]::text[], ARRAY[${sql.join(labels, sql`, `)}]::text[])`
      : sql`'{}'::jsonb`,
    joins: sql.join(joins, sql` `),
  }
}

export type PreviewRow = { id: string, collectionId: string, cells: Record<string, string | null> }

export function previewLabels(rows: PreviewRow[], catalog: Map<string, EventTable>) {
  const labels = new Map<string, string>()
  for (const [collectionId, group] of Object.entries(Object.groupBy(rows, row => row.collectionId))) {
    const { meta, fields } = catalog.get(collectionId)!
    const records = group!.map(({ id, cells }) => ({ ...cells, id }))
    const names = selectRecordLabels(records, [...fields.values()], meta.titleFieldId, meta.event?.labelFieldId)
    for (const row of records) {
      const name = transferLabel(row, meta.event?.transfer) ?? names.get(row.id)?.text
      labels.set(row.id, name || meta.name)
    }
  }
  return labels
}
