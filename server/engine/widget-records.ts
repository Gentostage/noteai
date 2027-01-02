import { inArray, sql } from 'drizzle-orm'
import type { WidgetInput } from '../../shared/widgets'
import type { Tx } from '../db'
import { fields } from '../db/schema'
import type { CatalogLookup } from './catalog'
import { EngineError } from './errors'
import { fieldTypes } from './field-types'
import { table } from './names'
import type { RowQuery } from './query/computed'

type RecordReference = { recordId: string } & ({ collectionId: string } | { fieldId: string })

type ReferenceInput = Extract<WidgetInput, { kind: 'record' }>
  | { kind: 'query', query: Pick<RowQuery, 'collectionId' | 'recordIds' | 'filters' | 'sinceLast'> }

export function widgetRecordReferences(inputs: ReferenceInput[]): RecordReference[] {
  const references: RecordReference[] = []
  for (const input of inputs) {
    if (input.kind === 'record') {
      references.push({ recordId: input.recordId, collectionId: input.collectionId })
      continue
    }
    const { collectionId, recordIds, filters, sinceLast } = input.query
    for (const recordId of recordIds ?? []) references.push({ recordId, collectionId })
    for (const filter of filters) {
      if (filter.op !== 'eq' && filter.op !== 'ne' && filter.op !== 'in') continue
      const values = filter.op === 'in' ? filter.value : [filter.value]
      for (const value of values) {
        if (typeof value === 'string' && fieldTypes.link.schema.safeParse(value).success) {
          references.push({ recordId: value.toLowerCase(), fieldId: filter.field.fieldId })
        }
      }
    }
    if (typeof sinceLast?.markerValue === 'string') {
      references.push({ recordId: sinceLast.markerValue, fieldId: sinceLast.markerFieldId })
    }
  }
  return references
}

export async function widgetLinkTargets(tx: Tx, references: RecordReference[], catalog?: CatalogLookup) {
  const ids = [...new Set(references.flatMap(ref => 'fieldId' in ref ? [ref.fieldId] : []))]
  if (!ids.length) return new Map<string, string | null>()
  const links = catalog ? ids.map(id => catalog.field(id))
    : await tx.select({ id: fields.id, targetCollectionId: fields.targetCollectionId }).from(fields).where(inArray(fields.id, ids))
  return new Map(links.map(link => [link.id, link.targetCollectionId]))
}

export function widgetRecordTable(reference: RecordReference, targets: Map<string, string | null>) {
  return 'collectionId' in reference ? reference.collectionId : targets.get(reference.fieldId)
}

export async function validateWidgetRecords(tx: Tx, references: RecordReference[], catalog?: CatalogLookup) {
  const targets = await widgetLinkTargets(tx, references, catalog)
  const records = new Map<string, Set<string>>()
  for (const reference of references) {
    const collectionId = widgetRecordTable(reference, targets)
    if (!collectionId) continue
    const ids = records.get(collectionId) ?? new Set<string>()
    ids.add(reference.recordId)
    records.set(collectionId, ids)
  }
  for (const [collectionId, ids] of records) {
    const { rows } = await tx.execute<{ id: string }>(sql`select id from ${table(collectionId)}
      where not deleted and id = any(${sql.param([...ids])}::uuid[])`)
    if (rows.length === ids.size) continue
    for (const row of rows) ids.delete(row.id)
    const recordId = ids.values().next().value
    throw new EngineError('NOT_FOUND', 'Запись, указанная во входе расчёта, не найдена или удалена.', { collectionId, recordId })
  }
}
