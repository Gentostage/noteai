import { and, eq, inArray } from 'drizzle-orm'
import type { CellValue } from '../../../shared/model'
import { querySchema } from '../../../shared/query'
import { selectRecordLabels, transferLabel } from '../../../shared/record-labels'
import { widgetBlocks, type WidgetView } from '../../../shared/widgets'
import type { Tx } from '../../db'
import { collections, fields, type Field } from '../../db/schema'
import { executeQuery } from '../query'
import type { ChatAccess } from '../scope'

function label(cell: CellValue | undefined) {
  return typeof cell === 'string' && cell.trim()
}

type PendingList = { view: WidgetView, ids: string[], missing: Set<string> }

// Этот же слот может использовать другой блок. Подпись хранится отдельно от его данных.
export async function fillListLabels(
  tx: Tx, views: WidgetView[], calendar: Parameters<typeof executeQuery>[2], access: Map<string, ChatAccess>,
) {
  const groups = new Map<string, { scope: ChatAccess, lists: PendingList[] }>()
  for (const view of views) {
    const list = widgetBlocks(view.root).find(block => block.kind === 'list')
    if (!list || view.errors[list.slot]) continue
    const result = view.data[list.slot]
    const first = result?.columns[0]
    const binding = view.bindings[list.slot]
    if (!result || !first || binding?.kind !== 'query' || !binding.query.select.length) continue
    const { collectionId } = binding.query
    const displayed = result.rows.slice(0, 5).filter(row => typeof row.id === 'string' && typeof row.version === 'number')
    const ids = displayed.map(row => String(row.id))
    if (!ids.length) continue
    const unnamed = new Set(displayed.filter(row => first.type !== 'text' || !label(row[first.key])).map(row => String(row.id)))
    const group = groups.get(collectionId) ?? { scope: access.get(view.sectionId)!, lists: [] }
    group.lists.push({ view, ids, missing: unnamed })
    groups.set(collectionId, group)
  }
  if (!groups.size) return
  const catalog = calendar.page?.catalog
  const configs = catalog?.collections.filter(c => groups.has(c.id)).map(c => ({ id: c.id, title: c.titleFieldId, event: c.event }))
    ?? await tx.select({ id: collections.id, title: collections.titleFieldId, event: collections.event })
    .from(collections).where(inArray(collections.id, [...groups.keys()]))
  const needed = configs.filter(config => config.event?.transfer || groups.get(config.id)!.lists.some(list => list.missing.size))
  if (!needed.length) return
  const ids = new Set(needed.map(config => config.id))
  const candidates = catalog?.fields.filter(field => ids.has(field.collectionId) && ['text', 'link', 'choice'].includes(field.type))
    ?? await tx.select().from(fields).where(and(eq(fields.archived, false),
      inArray(fields.collectionId, [...ids]), inArray(fields.type, ['text', 'link', 'choice'])))
  const byCollection = new Map<string, Field[]>()
  for (const field of candidates) {
    const list = byCollection.get(field.collectionId) ?? []
    list.push(field)
    byCollection.set(field.collectionId, list)
  }

  for (const { id: collectionId, title, event } of needed) {
    const { scope, lists } = groups.get(collectionId)!
    const fields = byCollection.get(collectionId)
    if (!fields?.length) continue
    const select = fields.map(f => ({ key: f.id, field: { fieldId: f.id } }))
    const ids = [...new Set(lists.flatMap(list => list.ids))]
    const rows = new Map<string, Record<string, CellValue> & { id: string }>()
    for (let i = 0; i < ids.length; i += 1000) {
      const query = querySchema.parse({ collectionId, recordIds: ids.slice(i, i + 1000), select, limit: 1000 })
      const result = await executeQuery(tx, query, calendar, scope)
      for (const row of result.rows) {
        if (typeof row.id === 'string') rows.set(row.id, { ...row, id: row.id })
      }
    }
    for (const { view, ids, missing } of lists) {
      const visible = ids.flatMap(id => rows.get(id) ?? [])
      const labels = missing.size ? selectRecordLabels(visible, fields, title, event?.labelFieldId) : undefined
      for (const id of missing) {
        const name = labels?.get(id)?.text
        if (name) {
          view.listLabels ??= {}
          view.listLabels[id] = name
        }
      }
      for (const row of visible) {
        const direction = transferLabel(row, event?.transfer)
        if (direction) {
          view.listDirections ??= {}
          view.listDirections[row.id] = direction
        }
      }
    }
  }
}
