import { randomUUID } from 'node:crypto'
import { and, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import type { EntryCommand } from '../../shared/planner'
import type { Tx } from '../db'
import { entries, type Change, type PlannerEntry } from '../db/schema'
import { invalidEntry } from './entry-content'
import { changePositions, journalRow, nextPosition, reposition } from './entry-order'
import { EngineError } from './errors'
import type { ChatAccess } from './scope'

export async function changeColumnCards(tx: Tx, section: string, id: string, now: Date,
  command: Extract<EntryCommand, { op: 'sortColumn' | 'shelveColumn' }>) {
  const active = and(eq(entries.parentId, id), eq(entries.area, 'boards'), eq(entries.folder, false),
    eq(entries.archived, false), isNull(entries.shelvedAt))
  if (command.op === 'shelveColumn') {
    const cards = await tx.select().from(entries).where(active)
    if (cards.length !== command.expectedCardCount) {
      throw new EngineError('CONFLICT', 'Число карточек изменилось. Проверьте колонку перед отправкой в архив.')
    }
    const previous = new Map(cards.map(card => [card.id, card]))
    const at = now.toISOString()
    const changed = await tx.update(entries).set({ shelvedAt: at, updatedAt: at, version: sql`version + 1` }).where(active).returning()
    return changed.map(card => journalRow(section, previous.get(card.id)!, card))
  }
  // Равные ключи, в том числе пустые сроки, сохраняют ручной порядок.
  const order = command.by === 'dueDate' ? sql`${entries.dueDate} nulls last` : sql`${entries.title} collate app.notebook_title`
  const sorted = await tx.select({ id: entries.id, position: entries.position }).from(entries).where(active)
    .orderBy(order, entries.position, entries.id)
  const positions = sorted.map(row => row.position).sort((a, b) => a - b)
  const shifted = sorted.flatMap((row, i) => row.position === positions[i] ? [] : [{ entry_id: row.id, new_position: positions[i]! }])
  return changePositions(tx, section, shifted, now)
}

export async function destinationColumn(tx: Tx, board: PlannerEntry, column: PlannerEntry) {
  if (board.area !== 'boards' || !board.folder || board.parentId || board.id === column.parentId) {
    invalidEntry('Выберите другую доску.', 'boardId', 'нужна другая доска')
  }
  const [target] = await tx.select({ id: entries.id }).from(entries).where(and(
    eq(entries.parentId, board.id), eq(entries.area, 'boards'), eq(entries.folder, true), eq(entries.archived, false),
  )).orderBy(desc(eq(entries.title, column.title)), entries.position, entries.id).limit(1)
  if (!target) invalidEntry('На этой доске нет колонок.', 'boardId', 'нет колонок')
  return target.id
}

function copyTitle(title: string) {
  const suffix = ', копия'
  return (title || 'Без названия').slice(0, 300 - suffix.length).replace(/[\uD800-\uDBFF]$/, '').trimEnd() + suffix
}

export async function copyBoardEntry(tx: Tx, section: string, source: PlannerEntry, now: Date, access?: ChatAccess) {
  if (source.area !== 'boards' || (source.folder && source.parentId)) invalidEntry('Скопировать можно доску или карточку.', 'id', 'нужна доска или карточка')
  const at = now.toISOString()
  const items = [source]
  const changes: Change[] = []
  if (source.folder) {
    const columns = tx.select({ id: entries.id }).from(entries).where(and(
      eq(entries.parentId, source.id), eq(entries.folder, true), eq(entries.archived, false),
    ))
    // Сначала вставляем родителей. Внутри каждой колонки сохраняем ручной порядок.
    const children = await tx.select().from(entries).where(and(
      eq(entries.area, 'boards'), eq(entries.archived, false), isNull(entries.shelvedAt),
      or(eq(entries.parentId, source.id), inArray(entries.parentId, columns)),
    )).orderBy(desc(entries.folder), entries.position, entries.id)
    items.push(...children)
  }
  const ids = new Map(items.map(item => [item.id, randomUUID()]))
  const id = ids.get(source.id)!
  let position: number | undefined
  if (!source.folder && !source.shelvedAt) {
    const place = await reposition(tx, section, 'boards', { ...source, id, position: await nextPosition(tx) },
      source.parentId, { afterId: source.id }, now, access)
    position = place.position
    changes.push(...place.changes)
  }
  const copies = new Map<string, PlannerEntry>()
  for (let start = 0; start < items.length; start += 500) {
    const batch = items.slice(start, start + 500).map(item => ({
      id: ids.get(item.id), area: 'boards' as const, folder: item.folder, parentId: item === source ? source.parentId : ids.get(item.parentId!)!,
      title: item === source ? copyTitle(item.title) : item.title, position: item === source ? position : undefined,
      body: item.body, tags: item.tags, dueDate: item.dueDate, related: item.related, color: item.color,
      createdAt: at, updatedAt: at, editedAt: at, createdBy: access ? 'ai' as const : 'user' as const,
    }))
    const inserted = await tx.insert(entries).values(batch).returning()
    for (const row of inserted) copies.set(row.id, row)
  }
  // Имя цели могло измениться или стать неоднозначным. Не разрешаем ссылки по тексту заново.
  const links = await tx.execute<{ id: string, at: number, target: string | null }>(sql`
    insert into app.entry_links (source_id, at, target_id)
    select c.value::uuid, l.at, l.target_id from jsonb_each_text(${JSON.stringify(Object.fromEntries(ids))}::jsonb) c
    join app.entry_links l on l.source_id = c.key::uuid
    order by l.source_id, l.at returning source_id as id, at, target_id as target`)
  for (const link of links.rows) {
    if (!link.target) continue
    const copy = copies.get(link.id)!
    copy.links ??= []
    copy.links.push({ at: link.at, targetId: link.target })
  }
  for (const item of items) {
    changes.push(journalRow(section, null, copies.get(ids.get(item.id)!)!, item !== source))
  }
  return { id, changes }
}
