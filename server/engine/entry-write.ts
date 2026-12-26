import { and, eq, getTableColumns, inArray, isNull, sql } from 'drizzle-orm'
import { entryCheckedLines, entryLines, type EntryCommand } from '../../shared/planner'
import type { Tx } from '../db'
import { entries, sections, type Change, type PlannerEntry } from '../db/schema'
import { checkVersion, getSection } from './catalog'
import { entryTime, quickExpiry } from './entry-life'
import { activeEntry, archiveUntil } from './entry-read'
import { EngineError } from './errors'
import { scopeViolation, type ChatAccess } from './scope'

type Clock = { now: Date, timeZone: string }
type Row = PlannerEntry
type Content = Extract<EntryCommand, { op: 'create' | 'update' }>

function invalid(message: string): never {
  throw new EngineError('VALIDATION', message)
}

async function current(tx: Tx, id: string, access?: ChatAccess) {
  const [row] = await tx.select().from(entries).where(and(eq(entries.id, id),
    access?.entrySection ? eq(entries.labelSectionId, access.entrySection) : undefined))
  if (!row) {
    if (access?.entrySection) scopeViolation()
    throw new EngineError('NOT_FOUND', 'Запись в ежедневнике не найдена.')
  }
  if (row.clearedAt) throw new EngineError('CONFLICT', 'Срок хранения быстрой заметки истёк. Восстановить её нельзя.')
  return row
}

async function writable(tx: Tx, id: string, { now, timeZone }: Clock, access?: ChatAccess, restore = false) {
  const entry = await current(tx, id, access)
  if (entry.archived) throw new EngineError('NOT_FOUND', 'Запись уже удалена.')
  const expired = entry.expiresAt !== null && Date.parse(entry.expiresAt) <= now.getTime()
  if (expired !== restore) invalid(expired ? 'Сначала верните быструю заметку из архива.' : 'Запись не в архиве.')
  if (restore) {
    const [available] = await tx.select({ id: entries.id }).from(entries).where(and(
      eq(entries.id, id), sql`${archiveUntil(timeZone)} > ${now.toISOString()}::timestamptz`,
    ))
    if (!available) throw new EngineError('CONFLICT', 'Срок хранения быстрой заметки истёк.')
  }
  return entry
}

function values(cmd: Content, before: Row | null, timeZone: string) {
  const title = cmd.title ?? before?.title ?? ''
  let body = cmd.body ?? before?.body ?? ''
  if (cmd.op === 'update' && cmd.append !== undefined) {
    if (cmd.body !== undefined) invalid('Для дополнения выберите append без замены текста.')
    body += (body && !body.endsWith('\n') && !cmd.append.startsWith('\n') ? '\n' : '') + cmd.append
    if (Array.from(body).length > 100000) invalid('Текст записи должен содержать не более 100 000 символов.')
  }
  if (!title && !body.trim()) invalid('Укажите заголовок или текст записи.')
  const done = cmd.done === undefined ? before?.done ?? null : cmd.done
  const startDate = cmd.startDate === undefined ? before?.startDate ?? null : cmd.startDate
  const endDate = cmd.endDate === undefined ? before?.endDate ?? null : cmd.endDate
  const startAt = cmd.startAt === undefined ? before?.startAt ?? null : entryTime(cmd.startAt, timeZone)
  const endAt = cmd.endAt === undefined ? before?.endAt ?? null : entryTime(cmd.endAt, timeZone)
  if ((startDate && startAt) || (endDate && !startDate) || (endAt && !startAt)) {
    invalid('Выберите даты без времени или укажите начало и конец со временем. Очистите прежний вид даты.')
  }
  if ((endDate && startDate && endDate < startDate) || (endAt && startAt && Date.parse(endAt) < Date.parse(startAt))) {
    invalid('Конец периода не может быть раньше начала.')
  }
  const lines = entryLines(body)
  const quick = cmd.op === 'create' ? cmd.quick : !!before?.expiresAt
  let checkedLines = cmd.checkedLines === undefined ? before?.checkedLines ?? null : cmd.checkedLines
  if (cmd.checkedLines === undefined && before?.checkedLines && body !== before.body) {
    checkedLines = entryCheckedLines(before.body, lines, before.checkedLines)
  }
  if (quick && lines.length > 1 && checkedLines === null) checkedLines = []
  if (checkedLines && (checkedLines.some(index => index >= lines.length) || new Set(checkedLines).size !== checkedLines.length)) {
    invalid('В списке нет такого пункта или галочка указана дважды.')
  }
  return { title, body, done, startDate, endDate, startAt, endAt, checkedLines }
}

async function save(tx: Tx, before: Row, patch: Partial<Row>, now: Date) {
  const [after] = await tx.update(entries).set({ ...patch, version: before.version + 1, updatedAt: now.toISOString() })
    .where(eq(entries.id, before.id)).returning()
  return after!
}

// Все изменения сериализуются блокировкой catalog_state. Проверка после плана
// охватывает и потомков перемещённой ветки, и детей, добавленных перед отменой.
export async function checkEntryTree(tx: Tx, changes: Change[]) {
  const ids = [...new Set(changes.filter(c => c.kind === 'entry').map(c => c.after.id))]
  if (!ids.length) return
  const { rows } = await tx.execute(sql`
    with recursive affected(id) as (
      select unnest(${sql.param(ids)}::uuid[])
      union
      select e.id from app.entries e join affected a on e.parent_id = a.id where not e.archived
    ), parents as (
      select e.id, e.parent_id, e.label_section_id, 1 depth
      from app.entries e join affected a on a.id = e.id where not e.archived
      union all
      select e.id, e.parent_id, e.label_section_id, p.depth + 1
      from parents p join app.entries e on e.id = p.parent_id where p.depth < 5
    )
    select 1 from parents p left join app.entries e on e.id = p.parent_id
    where p.parent_id is not null and (p.depth = 5 or e.id is null or e.archived
      or e.expires_at is not null or e.label_section_id is distinct from p.label_section_id) limit 1`)
  if (rows.length) throw new EngineError('DEPENDENCY', 'Проверьте подзаписи. Нужен доступный родитель с той же меткой, без циклов и не более пяти уровней.')
}

async function descendants(tx: Tx, id: string) {
  const { rows } = await tx.execute<{ id: string }>(sql`
    with recursive subtree(id) as (
      select id from app.entries where parent_id = ${id} and not archived
      union
      select e.id from app.entries e join subtree s on e.parent_id = s.id where not e.archived
    ) select id from subtree`)
  return rows.map(row => row.id)
}

async function labelFor(tx: Tx, requested: string | null | undefined, parent: Row | null, fallback: string | null, access?: ChatAccess) {
  if (requested !== undefined) access?.entryLabel(requested)
  const label = parent ? parent.labelSectionId : requested === undefined ? fallback : requested
  access?.entryLabel(label)
  if (parent && requested !== undefined && requested !== label) invalid('Подзаписи наследуют метку родителя. Измените метку корня или перенесите запись.')
  if (label && label !== fallback && (await getSection(tx, label)).builtin) invalid('Выберите метку пользовательского раздела.')
  return label
}

function journalRow(parentId: string, before: Row | null, after: Row, technical = false): Change {
  return { kind: 'entry', parentId, before, after: technical ? Object.assign({}, after, { setupStep: true }) : after }
}

async function changeBranch(tx: Tx, section: string, ids: string[], patch: Pick<Partial<Row>, 'labelSectionId' | 'archived'>,
  now: Date, access?: ChatAccess) {
  if (!ids.length) return []
  const before = await tx.select().from(entries).where(inArray(entries.id, ids))
  for (const row of before) access?.entryLabel(row.labelSectionId)
  const after = await tx.update(entries).set({ ...patch, updatedAt: now.toISOString(), version: sql`version + 1` })
    .where(inArray(entries.id, ids)).returning()
  const originals = new Map(before.map(row => [row.id, row]))
  return after.map(row => journalRow(section, originals.get(row.id)!, row, !patch.archived))
}

async function reposition(tx: Tx, section: string, row: Row, parentId: string | null, beforeId: string | null,
  now: Date, access?: ChatAccess) {
  const changes: Change[] = []
  if (!beforeId) {
    const result = await tx.execute<{ position: number }>(sql`select nextval('app.entries_position_seq')::int as position`)
    return { position: result.rows[0]!.position, changes }
  }
  await access?.entry(beforeId, 'beforeId')
  const rows = await tx.select({ id: entries.id, position: entries.position }).from(entries).where(and(
    activeEntry(entries, now.toISOString()), parentId ? eq(entries.parentId, parentId) : isNull(entries.parentId),
    access?.entrySection ? eq(entries.labelSectionId, access.entrySection) : undefined,
  )).orderBy(entries.position, entries.id)
  const others = rows.filter(r => r.id !== row.id)
  const index = others.findIndex(r => r.id === beforeId)
  if (index < 0) invalid('Укажите соседнюю запись у выбранного родителя.')
  // Берём существующие позиции, не меняя относительный порядок остальных записей.
  const places = [...others.map(r => r.position), row.position].sort((a, b) => a - b)
  const shifted = others.flatMap((item, i) => {
    const position = places[i < index ? i : i + 1]!
    return position === item.position ? [] : [{ entry_id: item.id, new_position: position }]
  })
  if (shifted.length) {
    const ids = shifted.map(item => item.entry_id)
    const old = await tx.select().from(entries).where(inArray(entries.id, ids))
    const previous = new Map(old.map(item => [item.id, item]))
    const next = await tx.update(entries).set({
      position: sql`p.new_position`,
      version: sql`version + 1`, updatedAt: now.toISOString(),
    }).from(sql`jsonb_to_recordset(${JSON.stringify(shifted)}::jsonb) as p(entry_id uuid, new_position int)`)
      .where(sql`${entries.id} = p.entry_id`).returning(getTableColumns(entries))
    for (const item of next) changes.push(journalRow(section, previous.get(item.id)!, item, true))
  }
  return { position: places[index]!, changes }
}

export async function writeEntries(tx: Tx, commands: EntryCommand[], clock: Clock, access?: ChatAccess) {
  const { now, timeZone } = clock
  const at = now.toISOString()
  const [planner] = await tx.select({ id: sections.id }).from(sections).where(eq(sections.builtin, 'planner'))
  if (!planner) throw new EngineError('NOT_FOUND', 'Ежедневник не найден. Примените миграции.')
  const section = planner.id
  const changes: Change[] = []
  const refs = new Map<string, string>()
  function resolve(value: string) {
    if (!value.startsWith('$')) return value
    const id = refs.get(value.slice(1))
    if (!id) invalid('Локальная ссылка ещё не объявлена.')
    return id
  }
  async function run(cmd: EntryCommand) {
    const before = cmd.op === 'create' ? null : await writable(tx, resolve(cmd.id), clock, access, cmd.op === 'restore')
    if (before && 'expectedVersion' in cmd) checkVersion(before, cmd.expectedVersion)
    const parentId = cmd.op === 'create' || cmd.op === 'move'
      ? cmd.parentId ? resolve(cmd.parentId) : null : before?.parentId ?? null
    const parent = parentId ? await writable(tx, parentId, clock, access) : null
    if (parent?.expiresAt) invalid('Сначала нажмите «Оставить» у быстрой заметки, затем добавляйте подзаписи.')
    const label = await labelFor(tx, 'labelSectionId' in cmd ? cmd.labelSectionId : undefined, parent,
      before ? before.labelSectionId : access?.entrySection ?? null, access)
    if (cmd.op === 'create') {
      if (cmd.ref && refs.has(cmd.ref)) invalid('Имя локальной ссылки уже занято.')
      const data = values(cmd, null, timeZone)
      const [after] = await tx.insert(entries).values({
        ...data, parentId, labelSectionId: label, createdAt: at, updatedAt: at, createdBy: access ? 'ai' : 'user',
        expiresAt: cmd.quick && !parentId ? quickExpiry(data, now, timeZone) : null, doneAt: data.done ? at : null,
      }).returning()
      if (cmd.ref) refs.set(cmd.ref, after!.id)
      changes.push(journalRow(section, null, after!))
      return
    }
    if (!before) invalid('Выберите запись.')
    let patch: Partial<Row> = {}
    const extra: Change[] = []
    if (cmd.op === 'move') {
      if (parentId === before.id || (parentId && (await descendants(tx, before.id)).includes(parentId))) {
        invalid('Нельзя перенести запись в саму себя или в её подзапись.')
      }
      const moved = await reposition(tx, section, before, parentId, cmd.beforeId ? resolve(cmd.beforeId) : null, now, access)
      extra.push(...moved.changes)
      patch = { parentId, position: moved.position, labelSectionId: label }
    }
    if (cmd.op === 'update') {
      if (!Object.keys(cmd).some(key => !['op', 'id', 'expectedVersion'].includes(key))) invalid('Укажите, что изменить.')
      patch = { ...values(cmd, before, timeZone), labelSectionId: label }
    }
    if (cmd.op === 'mark') patch.done = cmd.done
    if (cmd.op === 'delete') patch.archived = true
    if (cmd.op === 'keep' && !before.expiresAt) invalid('Эта запись уже хранится без срока.')
    if (patch.done !== undefined) patch.doneAt = patch.done ? before.doneAt ?? at : null
    if (before.expiresAt && !patch.archived) {
      patch.expiresAt = cmd.op === 'keep' || parentId ? null : quickExpiry({ ...before, ...patch }, now, timeZone, cmd.op === 'restore')
    }
    if (patch.archived || before.labelSectionId !== label) {
      const ids = await descendants(tx, before.id)
      extra.push(...await changeBranch(tx, section, ids, patch.archived ? { archived: true } : { labelSectionId: label }, now, access))
    }
    changes.push(journalRow(section, before, await save(tx, before, patch, now)), ...extra)
  }
  for (const [index, command] of commands.entries()) {
    try { await run(command) }
    catch (error) {
      if (error instanceof EngineError) Object.assign(error.details, { commandIndex: index + 1, command: command.op })
      throw error
    }
  }
  await checkEntryTree(tx, changes)
  return { changes, refs: Object.fromEntries(refs) }
}

export async function restoreEntry(tx: Tx, change: Change, expectedVersion?: number, access?: ChatAccess, now = new Date()) {
  const { before, after, parentId } = change
  if (!parentId || !('body' in after) || (before && !('body' in before))) throw new EngineError('DATABASE', 'Повреждён журнал ежедневника.')
  const row = await current(tx, after.id, access)
  checkVersion(row, expectedVersion)
  if (before) {
    access?.entryLabel(before.labelSectionId)
    if (before.parentId) await access?.entry(before.parentId, 'parentId')
  }
  const saved = await save(tx, row, before ?? { archived: true }, now)
  return journalRow(parentId, row, saved)
}
