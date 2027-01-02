import { parseDate } from '@internationalized/date'
import { and, eq, sql } from 'drizzle-orm'
import type { EntryExtension, EntryPeriod } from '../../shared/planner'
import type { Tx } from '../db'
import { entries, type Change } from '../db/schema'
import { boardParentMessage, validBoardParent } from './entry-content'
import { localDay } from './entry-time'
import { EngineError } from './errors'

type Node = EntryPeriod & {
  id: string, parentId: string | null, labelSectionId: string | null, title: string, version: number, expiresAt: string | null
}

function newBounds(before: EntryPeriod, after: EntryPeriod) {
  const instant = (at: string | null) => at ? Date.parse(at) : null
  return before.startDate !== after.startDate || before.endDate !== after.endDate
    || instant(before.startAt) !== instant(after.startAt) || instant(before.endAt) !== instant(after.endAt)
}

function bounds(row: EntryPeriod, timeZone: string) {
  if (row.startDate) {
    const start = parseDate(row.startDate).toDate(timeZone).getTime()
    const end = parseDate(row.endDate ?? row.startDate).add({ days: 1 }).toDate(timeZone).getTime() - 1
    return { start, end }
  }
  return { start: Date.parse(row.startAt!), end: Date.parse(row.endAt ?? row.startAt!) }
}

export function outside(parent: EntryPeriod, child: EntryPeriod, timeZone: string) {
  if (parent.startDate && child.startDate) {
    return child.startDate < parent.startDate || (child.endDate ?? child.startDate) > (parent.endDate ?? parent.startDate)
  }
  const whole = bounds(parent, timeZone)
  // У момента допустима подзапись без указанного часа на тот же местный день.
  if (whole.start === whole.end && child.startDate) {
    return child.startDate !== localDay(parent.startAt!, timeZone) || (child.endDate ?? child.startDate) !== child.startDate
  }
  const part = bounds(child, timeZone)
  // Конец ровно в полночь завершает предыдущий день. Момент на 00:00 относится к новому.
  const limit = parent.startDate && part.start < part.end ? whole.end + 1 : whole.end
  return part.start < whole.start || part.end > limit
}

function rejectBounds(parent: Node, children: Node[], timeZone: string, shortening: boolean): never {
  const whole = bounds(parent, timeZone)
  const name = '«' + parent.title + '»'
  const date = new Intl.DateTimeFormat('ru-RU', { timeZone, day: 'numeric', month: 'long', year: 'numeric' })
  const hour = new Intl.DateTimeFormat('ru-RU', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  const format = (at: number) => parent.startDate ? date.format(at) : date.format(at) + ', ' + hour.format(at)
  const sameDay = (at: number) => date.format(at) === date.format(whole.start)
  const onlyHours = !parent.startDate && sameDay(whole.end) && children.every((child) => {
    const part = bounds(child, timeZone)
    return sameDay(part.start) && sameDay(part.end)
  })
  const point = (at: number) => onlyHours ? hour.format(at) : format(at)
  const interval = parent.startDate ? '— ' + date.formatRange(whole.start, whole.end)
    : whole.start === whole.end ? 'в ' + point(whole.start)
    : 'идёт с ' + point(whole.start) + ' до ' + point(whole.end)
  const names = children.slice(0, 5).map(row => '«' + row.title + '»').join(', ')
  const extra = children.length > 5 ? ' и ещё ' + (children.length - 5) : ''
  const message = name + ' ' + interval.replace(/\.$/, '') + '. ' + names + extra + (children.length === 1 ? ' не помещается.' : ' не помещаются.')
  const details = {
    parent: { id: parent.id, title: parent.title, version: parent.version, startDate: parent.startDate, endDate: parent.endDate,
      startAt: parent.startAt && new Date(parent.startAt).toISOString(), endAt: parent.endAt && new Date(parent.endAt).toISOString() },
    outside: children.map(child => ({ id: child.id, title: child.title })),
  }
  if (shortening) throw new EngineError('VALIDATION', message, details, 'commands[], подзапись выходит за новые границы')
  let { start, end } = whole
  for (const child of children) {
    const part = bounds(child, timeZone)
    start = Math.min(start, part.start)
    end = Math.max(end, parent.startDate && part.start < part.end && child.endAt ? part.end - 1 : part.end)
  }
  const startAt = new Date(start).toISOString()
  const endAt = new Date(end).toISOString()
  const period = parent.startDate
    ? { startDate: localDay(startAt, timeZone), endDate: localDay(endAt, timeZone) }
    : { startAt, endAt }
  const until = (at: number) => !parent.startDate && sameDay(at) ? hour.format(at) : format(at)
  const label = start < whole.start
    ? 'Расширить ' + name + ' с ' + until(start) + (end > whole.end ? ' до ' + until(end) : '')
    : 'Продлить ' + name + ' до ' + until(end)
  const extension: EntryExtension = {
    label, command: { op: 'update', id: parent.id, expectedVersion: parent.version, ...period },
  }
  throw new EngineError('VALIDATION', message, { ...details, extension }, 'commands[], подзапись вне периода родителя')
}

// Финальное состояние после всех команд группы, в том числе после обратного хода.
// Старое несовпадение дат не препятствует правке текста или перестановке соседей.
export async function checkEntryTree(tx: Tx, changes: Change[] | 'archive', timeZone: string) {
  const all = changes === 'archive'
  const roots = new Set<string>()
  const relocated = new Set<string>()
  const resized = new Set<string>()
  const shortened = new Set<string>()
  for (const { kind, before, after } of all ? [] : changes) {
    if (kind !== 'entry' || !('body' in after) || (before && !('body' in before))) continue
    const location = !before || before.parentId !== after.parentId || before.area !== after.area || before.archived !== after.archived
    const time = !before || newBounds(before, after)
    if (location || time || before?.labelSectionId !== after.labelSectionId || before?.expiresAt !== after.expiresAt
      || before?.dueDate !== after.dueDate || before?.shelvedAt !== after.shelvedAt || before?.color !== after.color
      || before?.tags?.join() !== after.tags?.join()) roots.add(after.id)
    if (location) relocated.add(after.id)
    if (time) resized.add(after.id)
    if (before && time && (before.startAt || before.startDate) && (after.startAt || after.startDate)) {
      const was = bounds(before, timeZone)
      const now = bounds(after, timeZone)
      if (now.end - now.start < was.end - was.start) shortened.add(after.id)
    }
  }
  if (!all && !roots.size) return
  const rows = await tx.select({
    id: entries.id, area: entries.area, folder: entries.folder, parentId: entries.parentId,
    version: entries.version, labelSectionId: entries.labelSectionId,
    dueDate: entries.dueDate, shelvedAt: entries.shelvedAt, color: entries.color, tags: entries.tags,
    knownTags: sql<boolean>`cardinality(${entries.tags}) = 0 or cardinality(${entries.tags}) =
      (select count(*) from app.tags t where t.id = any(${entries.tags}))`,
    startDate: entries.startDate, endDate: entries.endDate, startAt: entries.startAt, endAt: entries.endAt,
    expiresAt: entries.expiresAt, title: sql<string>`coalesce(nullif(${entries.title}, ''), left(${entries.body}, 80))`,
  }).from(entries).where(and(eq(entries.archived, false), all ? undefined : sql`${entries.id} in (
    with recursive affected(id) as (
      select unnest(${sql.param([...roots])}::uuid[])
      union
      select e.id from app.entries e join affected a on e.parent_id = a.id where not e.archived
    ), branch(id) as (
      select id from affected
      union
      select e.parent_id from app.entries e join branch b on e.id = b.id where e.parent_id is not null
    ) select id from branch
  )`)).orderBy(entries.position, entries.id)
  const byId = new Map(rows.map(row => [row.id, row]))
  const invalid = new Map<Node, Node[]>()
  for (const row of rows) {
    const card = row.area === 'boards' && !row.folder
    const acceptsTags = !row.folder && (row.area !== 'planner' || !row.expiresAt)
    if (!row.knownTags || (row.tags.length && !acceptsTags)) {
      throw new EngineError('DEPENDENCY', 'Проверьте теги записи.')
    }
    if ((row.dueDate || row.shelvedAt) && !card) {
      throw new EngineError('DEPENDENCY', 'Проверьте срок и архив карточки доски.')
    }
    if (row.color && (row.area !== 'boards' || !row.folder || !row.parentId)) {
      throw new EngineError('DEPENDENCY', 'Цвет можно выбрать только у колонки доски.')
    }
    if (row.area === 'boards' && !validBoardParent(row.folder, byId.get(row.parentId ?? '') ?? null)) {
      throw new EngineError('DEPENDENCY', boardParentMessage)
    }
    let check = !!(row.startDate || row.startAt)
    let affected = relocated.has(row.id) || resized.has(row.id)
    let id = row.parentId
    for (let depth = 1; id; depth++) {
      const parent = byId.get(id)
      if (parent && parent.area !== row.area) {
        throw new EngineError('DEPENDENCY', 'Подзаписи должны быть в одном разделе с родителем. Сначала верните родителя в прежний раздел.')
      }
      if (row.area === 'notes' && parent && !parent.folder) {
        throw new EngineError('DEPENDENCY', 'В «Заметках» родителем может быть только папка.')
      }
      const maxParents = row.area === 'notes' && !row.folder ? 5 : 4
      if (!parent || depth > maxParents || parent.expiresAt || parent.labelSectionId !== row.labelSectionId) {
        throw new EngineError('DEPENDENCY', 'Проверьте подзаписи. Нужен доступный родитель с той же меткой, без циклов и не более пяти уровней.')
      }
      if (check && (parent.startAt || parent.startDate)) {
        if ((affected || resized.has(id)) && outside(parent, row, timeZone)) {
          if (!invalid.has(parent)) invalid.set(parent, [])
          invalid.get(parent)!.push(row)
        }
        check = false
      }
      affected ||= relocated.has(id) || resized.has(id)
      id = parent.parentId
    }
  }
  for (const [parent, children] of invalid) rejectBounds(parent, children, timeZone, shortened.has(parent.id))
}
