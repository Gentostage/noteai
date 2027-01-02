import { and, desc, eq, isNull, sql } from 'drizzle-orm'
import type { EntryCommand } from '../../shared/planner'
import type { Tx } from '../db'
import { entries, type PlannerEntry } from '../db/schema'
import { invalidEntry } from './entry-content'
import { changePositions, journalRow } from './entry-order'
import { EngineError } from './errors'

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
