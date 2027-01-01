import { and, eq, getTableColumns, inArray, isNull, sql } from 'drizzle-orm'
import type { EntryArea } from '../../shared/planner'
import type { Tx } from '../db'
import { entries, type Change, type PlannerEntry } from '../db/schema'
import { invalidEntry } from './entry-content'
import { listedEntry } from './entry-read'
import type { ChatAccess } from './scope'

export function journalRow(parentId: string, before: PlannerEntry | null, after: PlannerEntry, technical = false): Change {
  return { kind: 'entry', parentId, before, after: technical ? Object.assign({}, after, { setupStep: true }) : after }
}

export async function nextPosition(tx: Tx) {
  const result = await tx.execute<{ position: number }>(sql`select nextval('app.entries_position_seq')::int as position`)
  return result.rows[0]!.position
}

export async function reposition(tx: Tx, section: string, area: EntryArea, row: PlannerEntry, parentId: string | null,
  anchor: { beforeId: string } | { afterId: string } | null,
  now: Date, access?: ChatAccess) {
  if (!anchor) return { position: await nextPosition(tx), changes: [] }
  const neighbor = 'beforeId' in anchor ? anchor.beforeId : anchor.afterId
  await access?.entry(neighbor, 'beforeId')
  const rows = await tx.select({ id: entries.id, position: entries.position }).from(entries).where(and(
    listedEntry(now.toISOString()), parentId ? eq(entries.parentId, parentId) : isNull(entries.parentId),
    eq(entries.area, area), access?.entryFilter(),
  )).orderBy(entries.position, entries.id)
  const others = rows.filter(r => r.id !== row.id)
  let index = others.findIndex(r => r.id === neighbor)
  if (index < 0) invalidEntry('Укажите соседнюю запись у выбранного родителя.', 'beforeId', 'другой родитель')
  if ('afterId' in anchor) index++
  // Берём существующие позиции, не меняя относительный порядок остальных записей.
  const places = [...others.map(r => r.position), row.position].sort((a, b) => a - b)
  const shifted = others.flatMap((item, i) => {
    const position = places[i < index ? i : i + 1]!
    return position === item.position ? [] : [{ entry_id: item.id, new_position: position }]
  })
  return { position: places[index]!, changes: await changePositions(tx, section, shifted, now) }
}

export async function changePositions(tx: Tx, section: string, shifted: { entry_id: string, new_position: number }[], now: Date) {
  if (!shifted.length) return []
  const ids = shifted.map(item => item.entry_id)
  const old = await tx.select().from(entries).where(inArray(entries.id, ids))
  const previous = new Map(old.map(item => [item.id, item]))
  const next = await tx.update(entries).set({
    position: sql`p.new_position`,
    version: sql`version + 1`, updatedAt: now.toISOString(),
  }).from(sql`jsonb_to_recordset(${JSON.stringify(shifted)}::jsonb) as p(entry_id uuid, new_position int)`)
    .where(sql`${entries.id} = p.entry_id`).returning(getTableColumns(entries))
  return next.map(item => journalRow(section, previous.get(item.id)!, item, true))
}
