import { and, eq, inArray, ne, or, sql } from 'drizzle-orm'
import type { Tx } from '../db'
import { entries, entryLinks, sections, type EntryLinkSnapshot } from '../db/schema'
import { snapshotLink } from './entry-links'
import { journalRow } from './entry-order'
import { EngineError } from './errors'

export async function noteBindings(tx: Tx, ids: string[]) {
  const rows = await tx.select({
    source: entryLinks.sourceId, at: entryLinks.at, targetId: entryLinks.targetId, headingAt: entryLinks.headingAt,
  }).from(entryLinks).where(sql`${entryLinks.sourceId} = any(${sql.param(ids)}::uuid[])`).orderBy(entryLinks.sourceId, entryLinks.at)
  const result = new Map<string, EntryLinkSnapshot[]>()
  for (const { source, at, targetId, headingAt } of rows) {
    const snapshot = snapshotLink({ at, targetId, headingAt })
    if (!snapshot) continue
    const links = result.get(source) ?? []
    links.push(snapshot)
    result.set(source, links)
  }
  return result
}

export function redirectBindings(links: EntryLinkSnapshot[], from: string, to: string): EntryLinkSnapshot[] {
  return links.map(link => link.targetId === from ? { ...link, targetId: to } : link)
}

export async function redirectNoteSources(tx: Tx, from: string, to: string, at: string) {
  const before = await tx.select().from(entries).where(and(
    eq(entries.archived, false), ne(entries.id, from), ne(entries.id, to), or(
      sql`${entries.related} @> array[${from}::uuid]`,
      sql`exists (select 1 from ${entryLinks} where ${entryLinks.sourceId} = ${entries.id} and ${entryLinks.targetId} = ${from})`,
    ),
  ))
  if (!before.length) return []

  const ids = before.map(row => row.id)
  const affected = sql.param(ids)
  const snapshots = new Map(before.map(row => [row.id, row]))
  const bindings = await noteBindings(tx, ids)
  const owners = await tx.select({ id: sections.id, area: sections.builtin }).from(sections)
    .where(inArray(sections.builtin, [...new Set(before.map(row => row.area))]))
  const byArea = new Map(owners.map(row => [row.area, row.id]))

  // Две связи на исходную и целевую заметки дают одну на первом из прежних мест.
  const after = await tx.update(entries).set({
    related: sql`array(
      select target from (
        select case when r.id = ${from} then ${to}::uuid else r.id end as target, min(r.pos) as pos
        from unnest(${entries.related}) with ordinality r(id, pos)
        group by 1
      ) mapped order by pos
    )`,
    updatedAt: at, version: sql`version + 1`,
  }).where(sql`${entries.id} = any(${affected}::uuid[])`).returning()
  await tx.update(entryLinks).set({ targetId: to }).where(and(
    eq(entryLinks.targetId, from), sql`${entryLinks.sourceId} = any(${affected}::uuid[])`,
  ))

  return after.map((row) => {
    const owner = byArea.get(row.area)
    if (!owner) throw new EngineError('DATABASE', 'Отсутствует область записи со ссылкой.')
    const links = bindings.get(row.id) ?? []
    const updated = { ...row, links: redirectBindings(links, from, to), noteMergeSource: true }
    return journalRow(owner, { ...snapshots.get(row.id)!, links }, updated, true)
  })
}
