import { and, eq, ne, sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import { boardColors, maxCardTags, type BoardTag } from '../../shared/boards'
import type { EntryCommand } from '../../shared/planner'
import { db, type Tx } from '../db'
import { tags, type Change, type Tag } from '../db/schema'
import { checkVersion } from './catalog'
import { invalidEntry } from './entry-content'
import { EngineError } from './errors'

type TagChange = Extract<EntryCommand, { op: 'updateTag' | 'deleteTag' }>
type EntryChange = Extract<EntryCommand, { op: 'create' | 'update' }>

function snapshot(parentId: string, before: Tag | null, after: Tag): Change {
  return { kind: 'tag', parentId, before, after }
}

async function current(tx: Tx, id: string, version?: number) {
  const [row] = await tx.select().from(tags).where(eq(tags.id, id))
  if (!row) throw new EngineError('NOT_FOUND', 'Тег не найден.')
  checkVersion(row, version)
  return row
}

// Теги общие. В архиве доски и после выполнения связь с тегом остаётся.
function tagCounts(id?: string) {
  return sql`
    select assigned.id,
      count(*) filter (where e.area = 'boards')::int as cards,
      count(*) filter (where e.area = 'planner')::int as tasks,
      count(*) filter (where e.area = 'notes')::int as notes
    from app.entries e cross join lateral unnest(e.tags) as assigned(id)
    where not e.archived and cardinality(e.tags) > 0 ${id ? sql`and assigned.id = ${id}` : sql``}
    group by assigned.id`
}

export const tagCatalog = sql`
  select t.id, t.name, t.color, t.version,
    coalesce(c.cards, 0) as "cardCount", coalesce(c.tasks, 0) as "taskCount", coalesce(c.notes, 0) as "noteCount"
  from app.tags t left join (${tagCounts()}) c on c.id = t.id
  where not t.archived order by lower(t.name), t.id`

export async function readTags(pool: Pool) {
  return (await db(pool).execute<BoardTag>(tagCatalog)).rows
}

async function usage(tx: Tx, id: string) {
  const { rows } = await tx.execute<{ cards: number, tasks: number, notes: number }>(tagCounts(id))
  return rows[0] ?? { cards: 0, tasks: 0, notes: 0 }
}

async function save(tx: Tx, section: string, before: Tag, patch: Pick<Tag, 'name' | 'color' | 'archived'>) {
  if (!patch.archived && (before.archived || before.name !== patch.name)) {
    const [existing] = await tx.select({ id: tags.id }).from(tags).where(and(
      ne(tags.id, before.id), eq(tags.archived, false), sql`lower(${tags.name}) = lower(${patch.name})`,
    ))
    if (existing) throw new EngineError('CONFLICT', 'Тег с таким названием уже есть. Сначала переименуйте его.')
  }
  const [after] = await tx.update(tags).set({
    name: patch.name, color: patch.color, archived: patch.archived, version: before.version + 1,
  }).where(eq(tags.id, before.id)).returning()
  return snapshot(section, before, after!)
}

export async function writeTag(tx: Tx, section: string, cmd: TagChange) {
  const before = await current(tx, cmd.id, cmd.expectedVersion)
  if (before.archived) throw new EngineError('NOT_FOUND', 'Тег удалён.')
  if (cmd.op === 'deleteTag') {
    const { cards, tasks, notes } = await usage(tx, before.id)
    if (cards !== cmd.expectedCardCount || tasks !== cmd.expectedTaskCount || notes !== (cmd.expectedNoteCount ?? 0)) {
      throw new EngineError('CONFLICT', 'Изменилось число карточек, дел или заметок с тегом. Проверьте их перед удалением.')
    }
    return save(tx, section, before, { ...before, archived: true })
  }
  if (!cmd.name && !cmd.color) invalidEntry('Укажите новое название или цвет тега.', 'op', 'нет изменений')
  return save(tx, section, before, { ...before, name: cmd.name ?? before.name, color: cmd.color ?? before.color })
}

export async function restoreTag(tx: Tx, { parentId, after, before }: Change, expectedVersion?: number) {
  if (!parentId || (before && !('name' in before && 'color' in before && !('fieldId' in before)))) {
    throw new EngineError('DATABASE', 'Повреждён тег в журнале.')
  }
  if (before) return save(tx, parentId, await current(tx, after.id, expectedVersion), before)

  // Записи этой группы уже отменены. Позднейшее использование тега не мешает отмене.
  const row = await current(tx, after.id)
  if (row.archived || row.version !== after.version) return
  const { cards, tasks, notes } = await usage(tx, row.id)
  if (cards || tasks || notes) return
  return save(tx, parentId, row, { ...row, archived: true })
}

// Имена создаём только при добавлении. Список записи хранит и снятые с показа
// теги, чтобы отмена их удаления вернула прежнее место без правки записей.
export async function entryTags(tx: Tx, section: string, before: string[], cmd: EntryChange, changes: Change[]) {
  const active = await tx.select().from(tags).where(eq(tags.archived, false))
  const ids = new Map(active.map(tag => [tag.id, tag]))
  const names = new Map(active.map(tag => [tag.name.toLowerCase(), tag]))
  const colors = new Set(active.map(tag => tag.color))
  const find = (input: string | { id: string }) => typeof input === 'string' ? names.get(input.toLowerCase()) : ids.get(input.id)
  const next = new Set(before)
  for (const input of cmd.removeTags ?? []) {
    const tag = find(input)
    if (!tag || !next.delete(tag.id)) invalidEntry('У записи нет такого тега.', 'removeTags', 'тег отсутствует')
  }
  for (const input of cmd.addTags ?? []) {
    let tag = find(input)
    if (!tag) {
      if (typeof input !== 'string') throw new EngineError('CONFLICT', 'Тег удалён. Обновите список тегов.')
      const color = boardColors.find(color => !colors.has(color)) ?? boardColors[0]
      const [created] = await tx.insert(tags).values({ name: input, color }).returning()
      tag = created!
      names.set(input.toLowerCase(), tag)
      colors.add(color)
      changes.push(snapshot(section, null, tag))
    }
    next.add(tag.id)
  }
  if (next.size > maxCardTags) invalidEntry(`У записи может быть до ${maxCardTags} тегов, включая удалённые.`, 'addTags', 'превышен предел тегов')
  return [...next]
}
