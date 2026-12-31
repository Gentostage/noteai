import { sql } from 'drizzle-orm'
import type { PartPreview } from '../../../shared/record-parts'
import type { Tx } from '../../db'
import { getCollection } from '../catalog'
import { column, table } from '../names'
import { eventCatalog } from '../obligation-query'
import { referenceLabel } from './labels'
import { QuerySource } from './source'

export async function partTables(tx: Tx, collectionId: string) {
  const parent = await getCollection(tx, collectionId)
  const catalog = await eventCatalog(tx, parent.sectionId)
  const parts = [...catalog.values()].flatMap(({ meta, fields }) => {
    const link = [...fields.values()].find(field => field.targetCollectionId === collectionId && field.inside)
    if (!link?.inside) return []
    const { groupFieldId, orderFieldId } = link.inside
    return [{ meta, fields, link, group: groupFieldId ? fields.get(groupFieldId) : undefined, orderFieldId }]
  }).sort((a, b) => a.meta.position - b.meta.position)
  return { parts, catalog }
}

export async function partPreviews(tx: Tx, collectionId: string, ids: string[]): Promise<PartPreview[]> {
  if (!ids.length) return []
  const { parts, catalog } = await partTables(tx, collectionId)
  if (!parts.length) return []
  const statements = []
  for (const { meta, link, group, orderFieldId } of parts) {
    const parent = sql`r.${column(link.id)}`
    const where = sql`NOT r.deleted AND ${parent} = ANY(${sql.param(ids)}::uuid[])`
    if (!group) {
      statements.push(sql`SELECT ${parent} AS "recordId", ${link.id}::uuid AS "fieldId", to_jsonb(count(*)) AS value
        FROM ${table(meta.id)} r WHERE ${where} GROUP BY ${parent}`)
      continue
    }
    const key = sql`r.${column(group.id)}`
    const reference = await referenceLabel(new QuerySource(tx, meta, catalog), key, 0, group.targetCollectionId ?? undefined)
    const order = orderFieldId ? sql`r.${column(orderFieldId)} NULLS LAST,` : sql``
    // Первое появление определяется тем же порядком, что и в окне. Совпадающие подписи выводим один раз.
    statements.push(sql`SELECT parent AS "recordId", ${link.id}::uuid AS "fieldId", to_jsonb(array_agg(label ORDER BY first_row)) AS value
      FROM (
        SELECT parent, label, min(position) AS first_row FROM (
          SELECT ${parent} AS parent, CASE WHEN ${key} IS NULL THEN 'Без группы'
            ELSE coalesce(nullif(${reference.label}, ''), 'Без названия') END AS label,
            row_number() OVER (PARTITION BY ${parent} ORDER BY ${key} IS NULL, ${order} r.created_at, r.id) AS position
          FROM ${table(meta.id)} r ${sql.join(reference.joins, sql` `)} WHERE ${where}
        ) ranked GROUP BY parent, label
      ) distinct_labels GROUP BY parent`)
  }
  return (await tx.execute<PartPreview>(sql.join(statements, sql` UNION ALL `))).rows
}
