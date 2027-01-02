import { randomUUID } from 'node:crypto'
import { and, desc, eq, getTableColumns, inArray, isNull, or, sql } from 'drizzle-orm'
import type { Tx } from '../db'
import { entries, type Change, type PlannerEntry } from '../db/schema'
import { invalidEntry } from './entry-content'
import { snapshotLink } from './entry-links'
import { journalRow, nextPosition, reposition } from './entry-order'
import type { ChatAccess } from './scope'

function copyTitle(title: string) {
  const suffix = ', копия'
  return (title || 'Без названия').slice(0, 300 - suffix.length).replace(/[\uD800-\uDBFF]$/, '').trimEnd() + suffix
}

function boardChildren(tx: Tx, boardId: string) {
  const columns = tx.select({ id: entries.id }).from(entries).where(and(
    eq(entries.parentId, boardId), eq(entries.folder, true), eq(entries.archived, false),
  ))
  return tx.select().from(entries).where(and(
    eq(entries.area, 'boards'), eq(entries.archived, false), isNull(entries.shelvedAt),
    or(eq(entries.parentId, boardId), inArray(entries.parentId, columns)),
  )).orderBy(desc(entries.folder), entries.position, entries.id)
}

function plannerChildren(tx: Tx, rootId: string) {
  return tx.select(getTableColumns(entries)).from(entries).innerJoin(sql`(
    with recursive branch(id, depth) as (
      select ${rootId}::uuid, 0
      union all
      select e.id, p.depth + 1 from app.entries e join branch p on e.parent_id = p.id
      where not e.archived and e.expires_at is null and e.cleared_at is null and e.id <> ${rootId}::uuid
    )
    select id, depth from branch where depth > 0
  ) b`, sql`b.id = ${entries.id}`).orderBy(sql`b.depth`, entries.position, entries.id)
}

async function copyLinks(tx: Tx, ids: Map<string, string>, copies: Map<string, PlannerEntry>, remapTargets: boolean) {
  // Сохраняем исходную привязку по ID, даже если название цели изменилось или стало неоднозначным.
  const { rows } = await tx.execute<{ id: string, at: number, target: string | null, heading_at: number | null }>(sql`
    with copies as (
      select key::uuid as source_id, value::uuid as copy_id from jsonb_each_text(${JSON.stringify(Object.fromEntries(ids))}::jsonb)
    ), inserted as (
      insert into app.entry_links (source_id, at, target_id, heading_at)
      select c.copy_id, l.at, coalesce(t.copy_id, l.target_id), l.heading_at
      from copies c join app.entry_links l on l.source_id = c.source_id
      left join copies t on t.source_id = l.target_id and ${remapTargets}
      returning source_id as id, at, target_id as target, heading_at
    )
    select id, at, target, heading_at from inserted order by id, at`)
  for (const link of rows) {
    const snapshot = snapshotLink({ at: link.at, targetId: link.target, headingAt: link.heading_at })
    if (!snapshot) continue
    const copy = copies.get(link.id)!
    copy.links ??= []
    copy.links.push(snapshot)
  }
}

export async function copyEntry(tx: Tx, section: string, source: PlannerEntry, now: Date, access?: ChatAccess) {
  if (source.area === 'notes' && source.folder) invalidEntry('Скопировать можно заметку.', 'id', 'нужна заметка')
  if (source.expiresAt) invalidEntry('Сначала перенесите быструю заметку в дела.', 'id', 'быстрая заметка')
  if (source.area === 'boards' && source.folder && source.parentId) {
    invalidEntry('Скопировать можно доску или карточку.', 'id', 'нужна доска или карточка')
  }
  const children = source.area === 'planner' ? await plannerChildren(tx, source.id) : source.folder ? await boardChildren(tx, source.id) : []
  // Родители идут до подзаписей, соседние подзаписи сохраняют исходный порядок.
  const items = [source, ...children]
  for (const item of items) {
    access?.requireArea(item.area)
    access?.entryLabel(item.labelSectionId)
    if (item.area !== source.area) {
      invalidEntry('Подзаписи должны быть в одном разделе с родителем.', 'id', 'другая область')
    }
  }
  const ids = new Map(items.map(item => [item.id, randomUUID()]))
  const id = ids.get(source.id)!
  const changes: Change[] = []
  let position: number | undefined
  if (source.area === 'boards' && !source.folder && !source.shelvedAt) {
    const place = await reposition(tx, section, 'boards', { ...source, id, position: await nextPosition(tx) },
      source.parentId, { afterId: source.id }, now, access)
    position = place.position
    changes.push(...place.changes)
  }
  const at = now.toISOString()
  const createdBy = access ? 'ai' : 'user'
  const copies = new Map<string, PlannerEntry>()
  for (let start = 0; start < items.length; start += 500) {
    const batch = items.slice(start, start + 500).map((item): typeof entries.$inferInsert => ({
      id: ids.get(item.id), area: item.area, folder: item.folder, parentId: item === source ? source.parentId : ids.get(item.parentId!)!,
      title: item === source ? copyTitle(item.title) : item.title, position: item === source ? position : undefined,
      body: item.body, tags: item.tags, labelSectionId: item.labelSectionId, dueDate: item.dueDate, related: item.related, color: item.color,
      createdAt: at, updatedAt: at, editedAt: at, createdBy,
      ...(item.area === 'planner' && {
        important: item.important, done: item.done === null ? null : false,
        checkedLines: item.checkedLines && [],
        startDate: item.startDate, endDate: item.endDate, startAt: item.startAt, endAt: item.endAt, reminder: item.reminder,
        reminderSetAt: item.startAt || item.startDate ? at : null,
      }),
    }))
    const inserted = await tx.insert(entries).values(batch).returning()
    for (const row of inserted) copies.set(row.id, row)
  }
  await copyLinks(tx, ids, copies, source.area !== 'notes')
  for (const item of items) {
    changes.push(journalRow(section, null, copies.get(ids.get(item.id)!)!, item !== source))
  }
  return { id, changes }
}
