import { isDeepStrictEqual } from 'node:util'
import { getTableColumns, sql } from 'drizzle-orm'
import type { Tx } from '../db'
import { entries, entryLinks, type Change, type PlannerEntry } from '../db/schema'
import { checkVersion } from './catalog'
import { journalRow } from './entry-order'
import { EngineError } from './errors'
import { noteBindings } from './note-merge-sources'

type Source = { parentId: string, before: PlannerEntry, after: PlannerEntry }

function mergeSources(changes: readonly Change[]) {
  const sources: Source[] = []
  for (const { kind, parentId, before, after } of changes) {
    if (kind !== 'entry' || !('noteMergeSource' in after) || after.noteMergeSource !== true) continue
    if (!parentId || !before || !('body' in before) || !('body' in after)
      || before.id !== after.id || !Array.isArray(before.links) || !Array.isArray(after.links)) {
      throw new EngineError('DATABASE', 'Повреждён снимок записи при объединении заметок.')
    }
    sources.push({ parentId, before, after })
  }
  return sources
}

export async function undoNoteMergeSources(tx: Tx, changes: readonly Change[], now: Date) {
  const restored = new Map<string, Change>()
  const sources = mergeSources(changes)
  if (!sources.length) return restored

  const ids = sources.map(({ after }) => after.id)
  if (new Set(ids).size !== ids.length) throw new EngineError('DATABASE', 'Повторяется снимок записи при объединении заметок.')
  const current = await tx.select().from(entries).where(sql`${entries.id} = any(${sql.param(ids)}::uuid[])`).for('update')
  const byId = new Map(current.map(row => [row.id, row]))
  const actual = await noteBindings(tx, ids)
  const index = sources.flatMap(({ before, after }) => {
    const row = byId.get(after.id)
    if (!row) throw new EngineError('NOT_FOUND', 'Запись со ссылкой не найдена.', { id: after.id })
    checkVersion(row, after.version)
    if (row.archived || row.clearedAt || row.body !== after.body || !isDeepStrictEqual(row.related, after.related)
      || !isDeepStrictEqual(actual.get(after.id) ?? [], after.links)) {
      throw new EngineError('CONFLICT', 'Запись со ссылкой уже изменена.', { id: after.id })
    }
    const targets = new Map(after.links!.map(link => [link.at, link]))
    return before.links!.filter(link => !isDeepStrictEqual(link, targets.get(link.at)))
      .map(link => ({ ...link, id: before.id }))
  })

  if (index.length) {
    // В этих источниках менялись только ID целей. Неразрешённые ссылки остаются на месте.
    await tx.execute(sql`
      update ${entryLinks} as l set target_id = p."targetId", heading_at = p."headingAt"
      from jsonb_to_recordset(${JSON.stringify(index)}::jsonb) as p(id uuid, at int, "targetId" uuid, "headingAt" int)
      where l.source_id = p.id and l.at = p.at`)
  }
  const related = sources.map(({ before }) => ({ id: before.id, related: before.related ?? [] }))
  const saved = await tx.update(entries).set({ related: sql`p.related`, updatedAt: now.toISOString(), version: sql`version + 1` })
    .from(sql`jsonb_to_recordset(${JSON.stringify(related)}::jsonb) as p(id uuid, related uuid[])`)
    .where(sql`${entries.id} = p.id`).returning(getTableColumns(entries))
  const snapshots = new Map(sources.map(step => [step.after.id, step]))
  for (const row of saved) {
    const { parentId, before, after } = snapshots.get(row.id)!
    restored.set(row.id, journalRow(parentId, { ...byId.get(row.id)!, links: after.links }, { ...row, links: before.links }, true))
  }
  return restored
}
