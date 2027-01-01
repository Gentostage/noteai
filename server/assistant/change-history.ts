import { and, desc, eq, lte, sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import { entryPreview } from '../../shared/entry-links'
import { entryTitle } from '../../shared/planner'
import { db } from '../db'
import { changeGroups, journal, type Change, type Snapshot } from '../db/schema'

export type Entry = Change & {
  groupPosition: number
  position: number
  undoOf: string | null
  undone: boolean
}

type Version = Pick<Entry, 'parentId' | 'groupPosition' | 'position' | 'after'>
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i

function dependencies(parentId: string | null, snapshot: Snapshot, ids: Set<string>) {
  if (parentId) ids.add(parentId)
  if ('values' in snapshot) {
    for (const [fieldId, value] of Object.entries(snapshot.values)) {
      ids.add(fieldId)
      if (typeof value === 'string' && uuid.test(value)) ids.add(value)
    }
  }
  if ('sourceId' in snapshot) ids.add(snapshot.sourceId).add(snapshot.targetId)
  if ('titleFieldId' in snapshot && snapshot.titleFieldId) ids.add(snapshot.titleFieldId)
  if ('excludeFromTotalsFieldId' in snapshot && typeof snapshot.excludeFromTotalsFieldId === 'string') {
    ids.add(snapshot.excludeFromTotalsFieldId)
  }
  if ('event' in snapshot && snapshot.event) {
    const { dateFieldId, valueFieldId, labelFieldId, transfer, parts, obligation } = snapshot.event
    const fields = [dateFieldId, valueFieldId, labelFieldId, ...Object.values(transfer ?? {}), ...(parts?.fieldIds ?? []),
      parts?.requiredWhenFieldId, parts?.estimate?.flagFieldId, parts?.estimate?.baseFieldId, parts?.estimate?.rateFieldId,
      obligation?.linkFieldId, obligation?.objectFieldId, obligation?.priorityFieldId, obligation?.sourceFieldId]
    for (const id of fields) if (id) ids.add(id)
  }
  if ('collectionId' in snapshot) ids.add(snapshot.collectionId)
  if ('fieldId' in snapshot) ids.add(snapshot.fieldId)
  if ('query' in snapshot || 'root' in snapshot) ids.add(snapshot.sectionId)
  if ('text' in snapshot && snapshot.sectionId) ids.add(snapshot.sectionId)
  if ('expiresAt' in snapshot) {
    if (snapshot.parentId) ids.add(snapshot.parentId)
    if (snapshot.labelSectionId) ids.add(snapshot.labelSectionId)
    for (const id of snapshot.related ?? []) ids.add(id)
    for (const id of snapshot.tags ?? []) ids.add(id)
  }
}

// Номер шага локален для группы. Для старой подписи нужны и порядок групп, и порядок шагов.
export async function changeHistory(pool: Pool, rows: Entry[]) {
  const versions = new Map<string, Version[]>()
  const needed = new Set<string>()
  let last = 0
  for (const row of rows) {
    last = Math.max(last, row.groupPosition)
    dependencies(row.parentId, row.after, needed)
    if (row.before) dependencies(row.parentId, row.before, needed)
  }
  // Второй запрос нужен для названий связанных записей, включая их единицы и варианты выбора.
  for (let pass = 0; pass < 2 && needed.size; pass++) {
    const ids = [...needed]
    needed.clear()
    const history = await db(pool).select({
      parentId: journal.parentId, groupPosition: changeGroups.position, position: journal.position, after: journal.after,
    }).from(journal).innerJoin(changeGroups, eq(changeGroups.id, journal.groupId)).where(and(
      sql`(${journal.after} ->> 'id') = ANY(${sql.param(ids)}::text[])`,
      lte(changeGroups.position, last),
    )).orderBy(desc(changeGroups.position), desc(journal.position))
    for (const row of history) {
      const list = versions.get(row.after.id) ?? []
      list.push(row)
      versions.set(row.after.id, list)
      if (pass === 0 && 'values' in row.after) dependencies(row.parentId, row.after, needed)
    }
    for (const id of versions.keys()) needed.delete(id)
  }
  return ({ groupPosition, position }: Entry) => {
    function lookup(id: string | null) {
      return id ? versions.get(id)?.find(v => v.groupPosition < groupPosition
        || (v.groupPosition === groupPosition && v.position <= position)) : undefined
    }
    function field(id: string) {
      const snapshot = lookup(id)?.after
      if (snapshot && 'aggregates' in snapshot) return snapshot
    }
    function name(id: string | null) {
      const snapshot = lookup(id)?.after
      if (snapshot && 'name' in snapshot) return snapshot.name
      if (snapshot && 'expiresAt' in snapshot) {
        return snapshot.clearedAt ? 'Быстрая заметка' : entryTitle({ title: snapshot.title, preview: entryPreview(snapshot.body.slice(0, 520)) })
      }
    }
    return { lookup, field, name }
  }
}

export type History = ReturnType<Awaited<ReturnType<typeof changeHistory>>>
