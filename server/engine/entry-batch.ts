import { and, eq, getTableColumns, isNull, sql } from 'drizzle-orm'
import type { EntryPeriod } from '../../shared/planner'
import { movePeriod } from '../../shared/planner-move'
import type { BlockedTask, EntryBatch } from '../../shared/planner-tasks'
import type { Tx } from '../db'
import { entries, type PlannerEntry } from '../db/schema'
import { checkVersion } from './catalog'
import { invalidEntry } from './entry-content'
import { journalRow } from './entry-order'
import { entryPeriod, reminderFor, rescheduled, shiftedPeriod, type EntryShift } from './entry-time'
import { outside } from './entry-tree'
import { EngineError } from './errors'
import { overdueEntries } from './planner-tasks'
import { queryCalendar } from './query/filters'
import { scopeViolation, type ChatAccess } from './scope'

type Clock = { now: Date, timeZone: string }
type Row = PlannerEntry
type Selection = NonNullable<EntryBatch['entries']>

function conflict(): never {
  throw new EngineError('CONFLICT', 'Состав или сроки дел изменились. Обновите список и повторите выбор.')
}

async function selection(tx: Tx, cmd: EntryBatch, clock: Clock, access?: ChatAccess) {
  if (cmd.entries) return cmd.entries
  const filter = cmd.overdue!
  const calendar = queryCalendar(clock.timeZone, clock.now)
  const result = await overdueEntries(tx, calendar, filter, access)
  if (result.overdue.today !== filter.today || result.overdue.revision !== filter.revision || !result.entries.length) conflict()
  return result.entries
}

// Потомки нужны для единственного сдвига ветки. Предки выше выбора нужны для проверки границ.
async function readBranches(tx: Tx, selected: Selection, action: EntryBatch['action'], access?: ChatAccess) {
  const ids = selected.map(item => item.id)
  if (new Set(ids).size !== ids.length) invalidEntry('Выберите каждую запись один раз.', null, 'повтор записи')
  const roots = sql`${entries.id} = any(${sql.param(ids)}::uuid[])`
  const rows = await tx.select().from(entries).where(and(
    eq(entries.area, 'planner'), eq(entries.archived, false), isNull(entries.expiresAt), access?.entryFilter(),
    action === 'complete' ? roots : sql`${entries.id} in (
      with recursive selected as (select id, parent_id from app.entries where ${roots}),
      branch(id) as (
        select id from selected
        union
        select e.id from app.entries e join branch b on e.parent_id = b.id where not e.archived
      ), parents(id) as (
        select parent_id from selected
        union
        select e.parent_id from app.entries e join parents p on p.id = e.id where e.parent_id is not null
      )
      select id from branch union all select id from parents
    )`,
  ))
  const map = new Map(rows.map(row => [row.id, row]))
  if (ids.some(id => !map.has(id))) {
    if (access?.sectionId) scopeViolation()
    conflict()
  }
  for (const { id, expectedVersion } of selected) checkVersion(map.get(id)!, expectedVersion)
  return map
}

function ancestors(row: Row, rows: Map<string, Row>) {
  const parents: Row[] = []
  while (row.parentId) {
    const parent = rows.get(row.parentId)
    if (!parent || parents.length >= 4) conflict()
    parents.push(parent)
    row = parent
  }
  return parents
}

function proposedPeriod(row: Row, cmd: EntryBatch, { now, timeZone }: Clock) {
  let period: EntryPeriod
  try {
    period = movePeriod(row, {
      kind: 'date', date: cmd.date ?? cmd.overdue!.today, overdueAt: cmd.overdue && now.toISOString(),
    }, timeZone)
  }
  catch (error) {
    if (!(error instanceof Error)) throw error
    invalidEntry(error.message, null, 'неверное местное время')
  }
  const update = { op: 'update', id: row.id, ...period } as const
  const timing = entryPeriod(update, row, timeZone)
  return { ...timing, reminder: reminderFor(update, timing.period, 'planner', row) }
}

function name(row: Row) {
  return row.title || row.body.slice(0, 80) || 'Без названия'
}

function dated(row: EntryPeriod) {
  return !!(row.startDate || row.startAt)
}

function moveRows(rows: Map<string, Row>, owners: Map<string, string>, cmd: EntryBatch, clock: Clock) {
  const blocked: BlockedTask[] = []
  const except = new Set(cmd.except)
  const shifts = new Map<string, EntryShift>()
  const changes = new Map<string, EntryPeriod & { reminder: Row['reminder'] }>()
  function block(row: Row, reason: string) {
    changes.delete(row.id)
    if (!except.delete(row.id)) blocked.push({ id: row.id, title: name(row), reason })
  }

  for (const [id, root] of owners) {
    if (id !== root) continue
    const row = rows.get(id)!
    const { period, shift, reminder } = proposedPeriod(row, cmd, clock)
    const parent = ancestors(row, rows).find(dated)
    if (parent && outside(parent, period, clock.timeZone)) {
      block(row, 'За пределами записи «' + name(parent) + '».')
      continue
    }
    if (shift) shifts.set(id, shift)
    changes.set(id, { ...period, reminder })
  }
  // Новая дата ограничит ближайших датированных потомков. Если родитель останется
  // без даты, та же подзапись должна поместиться у следующего выбранного предка.
  for (const row of rows.values()) {
    if (!dated(row)) continue
    for (const parent of ancestors(row, rows)) {
      if (dated(parent)) break
      const day = changes.get(parent.id)
      if (day && outside(day, changes.get(row.id) ?? row, clock.timeZone)) {
        block(parent, 'Подзапись «' + name(row) + '» не помещается в выбранный день.')
      }
    }
  }
  if (except.size) conflict()
  if (blocked.length) {
    const canMoveOthers = changes.size > 0
    throw new EngineError('VALIDATION', 'Некоторые дела выходят за границы родительской записи. Ничего не перенесено.',
      { blocked, canMoveOthers }, 'commands[], подзапись вне периода родителя')
  }
  if (!changes.size) invalidEntry('Нет дел для переноса.', null, 'пустой выбор')
  for (const [id, root] of owners) {
    const shift = shifts.get(root)
    if (id === root || !shift) continue
    const row = rows.get(id)!
    if (!dated(row)) continue
    changes.set(id, { ...shiftedPeriod(row, shift, clock.timeZone), reminder: row.reminder })
  }
  return [...changes].map(([id, patch]) => {
    const before = rows.get(id)!
    return { entry_id: id, ...patch, reset: rescheduled(before, { ...before, ...patch }) }
  })
}

export async function batchEntries(tx: Tx, section: string, cmd: EntryBatch, clock: Clock, access?: ChatAccess) {
  access?.requireArea('planner')
  const selected = await selection(tx, cmd, clock, access)
  const rows = await readBranches(tx, selected, cmd.action, access)
  const ids = new Set(selected.map(item => item.id))
  if (cmd.except?.some(id => !ids.has(id))) invalidEntry('Можно исключить только выбранные записи.', null, 'неизвестное исключение')
  const owners = new Map<string, string>()
  for (const row of rows.values()) {
    // У родителя без даты нет сдвига. Его выбранные подзаписи переносятся самостоятельно.
    const parent = cmd.action !== 'complete'
      && ancestors(row, rows).findLast(p => ids.has(p.id) && (cmd.action === 'delete' || dated(p)))
    if (parent) owners.set(row.id, parent.id)
    else if (ids.has(row.id)) owners.set(row.id, row.id)
  }
  const at = clock.now.toISOString()
  const common = { version: sql`version + 1`, updatedAt: at }
  let saved: Row[]
  if (cmd.action === 'move') {
    const patches = moveRows(rows, owners, cmd, clock)
    saved = await tx.update(entries).set({
      ...common, startDate: sql`p."startDate"`, endDate: sql`p."endDate"`,
      startAt: sql`p."startAt"`, endAt: sql`p."endAt"`, reminder: sql`p.reminder`,
      reminderVersion: sql`case when p.reset then version + 1 else reminder_version end`,
      reminderSetAt: sql`case when p.reset then ${at}::timestamptz else reminder_set_at end`,
    }).from(sql`jsonb_to_recordset(${JSON.stringify(patches)}::jsonb)
      as p(entry_id uuid, "startDate" date, "endDate" date, "startAt" timestamptz, "endAt" timestamptz, reminder text, reset boolean)`)
      .where(sql`${entries.id} = p.entry_id`).returning(getTableColumns(entries))
  }
  else {
    if (cmd.action === 'complete' && [...rows.values()].some(e => e.done === null)) {
      invalidEntry('Отметьте только дела с галочкой.', null, 'нужно дело')
    }
    const patch = cmd.action === 'delete' ? { archived: true } : { done: true, doneAt: sql`coalesce(done_at, ${at}::timestamptz)` }
    saved = await tx.update(entries).set({ ...common, ...patch })
      .where(sql`${entries.id} = any(${sql.param([...owners.keys()])}::uuid[])`).returning()
  }
  return saved.map(row => journalRow(section, rows.get(row.id)!, row, !ids.has(row.id) && cmd.action === 'move'))
}
