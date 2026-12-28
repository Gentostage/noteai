import { and, eq, getTableColumns, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import { entryFileTokens } from '../../shared/entry-links'
import { entryCheckedLines, entryLines, type EntryArea, type EntryCommand, type EntryPeriod } from '../../shared/planner'
import { effectiveReminder, reminderOptions } from '../../shared/reminders'
import type { Tx } from '../db'
import { entries, sections, type Change, type PlannerEntry } from '../db/schema'
import { checkVersion, getSection } from './catalog'
import { quickExpiry } from './entry-life'
import { arrangeNoteFolders, legacyPlacement } from './entry-folders'
import { linkTitle, syncEntryLinks } from './entry-links'
import { entryPeriod, shiftedPeriod, type EntryShift } from './entry-time'
import { checkEntryTree } from './entry-tree'
import { activeEntry, archiveUntil } from './entry-read'
import { EngineError } from './errors'
import { scopeViolation, type ChatAccess } from './scope'

type Clock = { now: Date, timeZone: string, photoNames?: string[] }
type Row = PlannerEntry
type Content = Extract<EntryCommand, { op: 'create' | 'update' }>

function invalid(message: string): never {
  throw new EngineError('VALIDATION', message)
}

function checkAttachments(before: string, after: string, photoNames: string[] = []) {
  if (!before.includes('![[') && !after.includes('![[') && !photoNames.length) return
  const available = new Map<string, number>()
  for (const { name } of entryFileTokens(after)) available.set(name, (available.get(name) ?? 0) + 1)
  for (const { name } of entryFileTokens(before)) {
    const count = available.get(name)
    if (!count) invalid('Сохраните вложения ![[…]] без изменений. Убрать файл можно в самой записи.')
    available.set(name, count - 1)
  }
  for (const name of photoNames) {
    if (available.get(name) !== 1) invalid('Не удалось вставить фото. Проверьте разметку в конце записи.')
    available.delete(name)
  }
  if ([...available.values()].some(count => count > 0)) invalid('Добавляйте только фото сообщения через photos:true, без имён файлов.')
}

async function current(tx: Tx, id: string, access?: ChatAccess) {
  const [row] = await tx.select().from(entries).where(and(eq(entries.id, id), access?.entryFilter()))
  if (!row) {
    if (access?.sectionId) scopeViolation()
    throw new EngineError('NOT_FOUND', 'Запись не найдена.')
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

function values(cmd: Content, before: Row | null) {
  const title = cmd.title ?? before?.title ?? ''
  let body = cmd.body ?? before?.body ?? ''
  if (cmd.op === 'update' && (cmd.append !== undefined || cmd.replace)) {
    if (cmd.replace) {
      const { from, to } = cmd.replace
      const start = body.indexOf(from)
      if (start < 0 || body.indexOf(from, start + 1) !== -1) {
        invalid('Нужен один точный фрагмент. Перечитайте запись и укажите текст вместе с соседними словами.')
      }
      body = body.slice(0, start) + to + body.slice(start + from.length)
    }
    else {
      const lineBreak = body.match(/\r\n?|\n/)?.[0] ?? '\n'
      body += (body && !/[\r\n]$/.test(body) && !/^[\r\n]/.test(cmd.append!) ? lineBreak : '') + cmd.append
    }
    if (Array.from(body).length > 100000) invalid('Текст записи должен содержать не более 100 000 символов.')
  }
  if (!title && !body.trim()) invalid('Укажите заголовок или текст записи.')
  const done = cmd.done === undefined ? before?.done ?? null : cmd.done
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
  return { title, body, done, checkedLines }
}

function checkArea(area: EntryArea, row: Partial<Row>) {
  if (row.folder && area !== 'notes') invalid('Папка может быть только в «Заметках». В ежедневник можно перенести отдельную заметку.')
  if (row.folder && (!row.title?.trim() || row.body)) invalid('Для папки нужно название без текста и ссылок.')
  if (area === 'notes' && (row.startDate || row.startAt || row.endDate || row.endAt
    || row.done != null || row.checkedLines || row.expiresAt)) {
    invalid('В заметках нет дат, дел и сроков хранения. Сначала уберите их у записи и её подзаписей или оставьте ветку в ежедневнике.')
  }
}

function reminderFor(cmd: Content, period: EntryPeriod, area: EntryArea, before?: Row) {
  const setting = cmd.reminder === undefined ? before?.reminder : cmd.reminder
  if (!setting) return null
  if (area === 'notes') invalid('Напоминание можно установить только у записи ежедневника.')
  if (setting === 'off') return setting
  if ((period.startAt || period.startDate) && reminderOptions(!!period.startAt).includes(setting)) return setting
  if (cmd.reminder === undefined) return null
  if (!period.startAt && !period.startDate) invalid('Для напоминания укажите дату записи.')
  invalid(period.startAt ? 'Для записи со временем выберите срок относительно начала.'
    : 'Для записи без времени выберите утро этого дня или вечер накануне.')
}

function rescheduled(before: Row, after: Row) {
  return before.startDate !== after.startDate
    || (before.startAt && Date.parse(before.startAt)) !== (after.startAt && Date.parse(after.startAt))
    || effectiveReminder(before.reminder, !!before.startAt) !== effectiveReminder(after.reminder, !!after.startAt)
}

async function save(tx: Tx, before: Row, patch: Partial<Row>, now: Date) {
  if (patch.area === 'notes') patch.reminder = null
  const next = { ...before, ...patch }
  checkArea(next.area, next)
  // Отмена восстанавливает номер прежнего срока из снимка, включая его закрытие или отсрочку.
  if (patch.reminderVersion === undefined && rescheduled(before, next)) {
    patch.reminderVersion = before.version + 1
    patch.reminderSetAt = next.startAt || next.startDate ? now.toISOString() : null
  }
  const [after] = await tx.update(entries).set({ ...patch, version: before.version + 1, updatedAt: now.toISOString() })
    .where(eq(entries.id, before.id)).returning()
  return after!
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

async function changeBranch(tx: Tx, section: string, ids: string[], patch: Pick<Partial<Row>, 'labelSectionId' | 'archived' | 'area'>,
  { now, timeZone }: Clock, access?: ChatAccess, shift?: EntryShift) {
  if (!ids.length) return []
  const before = await tx.select().from(entries).where(inArray(entries.id, ids))
  for (const row of before) {
    access?.entryLabel(row.labelSectionId)
    access?.requireArea(row.area)
    if (patch.area) checkArea(patch.area, row)
  }
  const originals = new Map(before.map(row => [row.id, row]))
  const common = { ...patch, ...(patch.area === 'notes' && { reminder: null }), updatedAt: now.toISOString(), version: sql`version + 1` }
  if (!shift) {
    const after = await tx.update(entries).set(common).where(inArray(entries.id, ids)).returning()
    return after.map(row => journalRow(section, originals.get(row.id)!, row, !patch.archived))
  }
  // Передаём каждой подзаписи сдвиг исходного родителя ровно один раз независимо от глубины.
  const periods = before.flatMap((row) => {
    if (!row.startDate && !row.startAt && !('labelSectionId' in patch)) return []
    return [{ entry_id: row.id, ...shiftedPeriod(row, shift, timeZone) }]
  })
  if (!periods.length) return []
  const moved = sql`start_date is distinct from p."startDate" or start_at is distinct from p."startAt"`
  const after = await tx.update(entries).set({
    ...common, startDate: sql`p."startDate"`, endDate: sql`p."endDate"`,
    startAt: sql`p."startAt"`, endAt: sql`p."endAt"`,
    reminderVersion: sql`case when ${moved} then version + 1 else reminder_version end`,
    reminderSetAt: sql`case when ${moved} then ${now.toISOString()}::timestamptz else reminder_set_at end`,
  }).from(sql`jsonb_to_recordset(${JSON.stringify(periods)}::jsonb)
    as p(entry_id uuid, "startDate" date, "endDate" date, "startAt" timestamptz, "endAt" timestamptz)`)
    .where(sql`${entries.id} = p.entry_id`).returning(getTableColumns(entries))
  return after.map(row => journalRow(section, originals.get(row.id)!, row))
}

async function reposition(tx: Tx, section: string, area: EntryArea, row: Row, parentId: string | null, beforeId: string | null,
  now: Date, access?: ChatAccess) {
  const changes: Change[] = []
  if (!beforeId) {
    const result = await tx.execute<{ position: number }>(sql`select nextval('app.entries_position_seq')::int as position`)
    return { position: result.rows[0]!.position, changes }
  }
  await access?.entry(beforeId, 'beforeId')
  const rows = await tx.select({ id: entries.id, position: entries.position }).from(entries).where(and(
    activeEntry(entries, now.toISOString()), parentId ? eq(entries.parentId, parentId) : isNull(entries.parentId),
    eq(entries.area, area), access?.entryFilter(),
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
  const builtin = await tx.select({ id: sections.id, area: sections.builtin }).from(sections).where(isNotNull(sections.builtin))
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
    const folder = cmd.op === 'create' ? !!cmd.folder : before!.folder
    if (clock.photoNames?.length && (before?.expiresAt || before?.checkedLines
      || (cmd.op === 'create' && (cmd.quick || cmd.checkedLines)))) {
      invalid('Фото можно прикрепить к обычной заметке или делу. Для новой записи укажите quick:false без checkedLines.')
    }
    const area = ('area' in cmd ? cmd.area : undefined) ?? before?.area ?? (folder ? 'notes' : parent?.area ?? access?.entryArea ?? 'planner')
    access?.requireArea(area)
    if (parent && parent.area !== area) invalid('Подзаписи должны быть в одном разделе с родителем. Перенесите ветку в нужный раздел.')
    if (parent?.area === 'notes' && !parent.folder) invalid('В «Заметках» можно положить запись только в папку. Выберите папку или корень.')
    if (folder && (cmd.op === 'create' || cmd.op === 'update')) {
      if (cmd.links?.length || (cmd.op === 'update' && (cmd.append || cmd.replace || cmd.linkTo))) {
        invalid('В папке нет текста и ссылок. Сохраните их в отдельной заметке.')
      }
      if (!(cmd.title ?? before?.title)) invalid('Укажите название папки.')
    }
    const section = builtin.find(row => row.area === area)?.id
    if (!section) throw new EngineError('NOT_FOUND', 'Встроенный раздел не найден. Примените миграции.')
    if (parent?.expiresAt) invalid('Сначала перенесите быструю заметку в дела, затем добавляйте подзаписи.')
    const label = await labelFor(tx, 'labelSectionId' in cmd ? cmd.labelSectionId : undefined, parent,
      before ? before.labelSectionId : access?.entrySection ?? null, access)
    let links = 'links' in cmd ? cmd.links?.map(link => ({ ...link, targetId: resolve(link.targetId) })) : undefined
    if (cmd.op === 'create') {
      if (cmd.ref && refs.has(cmd.ref)) invalid('Имя локальной ссылки уже занято.')
      if (cmd.quick && area === 'notes') invalid('Быстрые записи со сроком хранения доступны только в ежедневнике.')
      const data = { folder, ...values(cmd, null), ...entryPeriod(cmd, null, timeZone).period }
      if (access) checkAttachments('', data.body, clock.photoNames)
      checkArea(area, data)
      const [after] = await tx.insert(entries).values({
        ...data, area, parentId, labelSectionId: label, createdAt: at, updatedAt: at, createdBy: access ? 'ai' : 'user',
        reminder: reminderFor(cmd, data, area),
        reminderSetAt: data.startAt || data.startDate ? at : null,
        expiresAt: cmd.quick && !parentId ? quickExpiry(data, now, timeZone) : null, doneAt: data.done ? at : null,
      }).returning()
      if (cmd.ref) refs.set(cmd.ref, after!.id)
      await syncEntryLinks(tx, null, after!, at, links, access)
      changes.push(journalRow(section, null, after!))
      return
    }
    if (!before) invalid('Выберите запись.')
    let patch: Partial<Row> = {}
    let shift: EntryShift | undefined
    const extra: Change[] = []
    if (cmd.op === 'move') {
      if (parentId === before.id || (parentId && (await descendants(tx, before.id)).includes(parentId))) {
        invalid('Нельзя перенести запись в саму себя или в её подзапись.')
      }
      checkArea(area, before)
      if (area === 'notes' && cmd.beforeId) {
        await access?.entry(resolve(cmd.beforeId), 'beforeId')
        invalid('В «Заметках» порядок определяется названием. Укажите только папку или корень.')
      }
      patch = { area, parentId, labelSectionId: label }
      if (area === 'planner') {
        const moved = await reposition(tx, section, area, before, parentId, cmd.beforeId ? resolve(cmd.beforeId) : null, now, access)
        extra.push(...moved.changes)
        patch.position = moved.position
      }
    }
    if (cmd.op === 'update') {
      if (!Object.keys(cmd).some(key => !['op', 'id', 'expectedVersion'].includes(key))) invalid('Укажите, что изменить.')
      if ([cmd.body, cmd.append, cmd.replace, cmd.linkTo].filter(value => value !== undefined).length > 1) {
        invalid('Для текста выберите одно действие: append, replace, linkTo или body.')
      }
      if (access && area === 'notes' && cmd.body !== undefined) {
        invalid('Сохраните остальной текст заметки. Для дополнения используйте append, для замены фрагмента — replace:{from,to}.')
      }
      let data = cmd
      if (cmd.linkTo) {
        const targetId = resolve(cmd.linkTo)
        const title = await linkTitle(tx, targetId, at, access)
        data = { ...cmd, append: `[[${title}]]` }
        const text = before.body.replace(/\r\n?/g, '\n')
        links = [...(links ?? []), { at: text.length + (text && !text.endsWith('\n') ? 1 : 0), targetId }]
      }
      const timing = entryPeriod(cmd, before, timeZone)
      shift = timing.shift
      patch = { ...values(data, before), ...timing.period, labelSectionId: label,
        reminder: reminderFor(cmd, timing.period, area, before) }
      if (access && patch.body !== undefined) checkAttachments(before.body, patch.body, clock.photoNames)
    }
    if (cmd.op === 'mark') patch.done = cmd.done
    if (cmd.op === 'delete') patch.archived = true
    if ((cmd.op === 'keep' || cmd.op === 'archiveQuick') && !before.expiresAt) invalid('Эта запись уже хранится без срока.')
    if (cmd.op === 'keep' && cmd.area === 'planner') patch.done = before.done ?? false
    if (cmd.op === 'keep' && cmd.area === 'notes') {
      patch.area = area
      if (!before.title) patch.title = Array.from(entryLines(before.body)[0] ?? '').slice(0, 300).join('')
      if (before.checkedLines) {
        const checked = new Set(before.checkedLines)
        let line = 0
        patch.body = before.body.replace(/[^\r\n]+/g, text =>
          text.trim() ? `- [${checked.has(line++) ? 'x' : ' '}] ${text}` : text)
        if (Array.from(patch.body).length > 100000) invalid('После добавления галочек текст длиннее 100 000 знаков. Разделите список.')
        patch.checkedLines = null
      }
    }
    if (patch.done !== undefined) patch.doneAt = patch.done ? before.doneAt ?? at : null
    if (before.expiresAt && !patch.archived) {
      if (cmd.op === 'archiveQuick') patch.expiresAt = at
      else patch.expiresAt = cmd.op === 'keep' || parentId ? null : quickExpiry({ ...before, ...patch }, now, timeZone, cmd.op === 'restore')
    }
    if (patch.archived || before.labelSectionId !== label || before.area !== area || shift) {
      const ids = await descendants(tx, before.id)
      const cascade = patch.archived ? { archived: true } : {
        ...(before.labelSectionId !== label && { labelSectionId: label }),
        ...(before.area !== area && { area }),
      }
      extra.push(...await changeBranch(tx, section, ids, cascade, clock, access, shift))
    }
    const after = await save(tx, before, patch, now)
    if (cmd.op === 'update' || before.body !== after.body) await syncEntryLinks(tx, before, after, at, links, access)
    const branch = [journalRow(section, before, after), ...extra]
    if (area === 'notes' && before.area !== area && extra.length) {
      branch.push(...await arrangeNoteFolders(tx, branch, now, access))
    }
    changes.push(...branch)
  }
  for (const [index, command] of commands.entries()) {
    try { await run(command) }
    catch (error) {
      if (error instanceof EngineError) Object.assign(error.details, { commandIndex: index + 1, command: command.op })
      throw error
    }
  }
  await checkEntryTree(tx, changes, timeZone)
  return { changes, refs: Object.fromEntries(refs) }
}

export async function restoreEntry(tx: Tx, change: Change, expectedVersion?: number, access?: ChatAccess, now = new Date()) {
  const { before, after, parentId } = change
  if (!parentId || !('body' in after) || (before && !('body' in before))) throw new EngineError('DATABASE', 'Повреждена запись в журнале.')
  const row = await current(tx, after.id, access)
  checkVersion(row, expectedVersion)
  if (before) {
    access?.entryLabel(before.labelSectionId)
    if (before.parentId) await access?.entry(before.parentId, 'parentId')
  }
  const { links, ...patch } = before ?? { archived: true }
  // Старая правка текста не должна уводить заметку из созданной миграцией папки.
  if ('parentId' in patch && !Object.hasOwn(patch, 'folder') && !legacyPlacement(change)) patch.parentId = row.parentId
  const saved = await save(tx, row, before ? {
    ...patch, reminder: before.reminder ?? null, reminderVersion: before.reminderVersion ?? 1, reminderSetAt: before.reminderSetAt ?? null,
  } : patch, now)
  if (before) await syncEntryLinks(tx, row, saved, now.toISOString(), links, access, links !== undefined)
  if (saved.area === after.area) return journalRow(parentId, row, saved)
  // При переносе и для старых снимков без area владельца определяет восстановленная запись.
  const [target] = await tx.select({ id: sections.id }).from(sections).where(eq(sections.builtin, saved.area))
  return journalRow(target!.id, row, saved)
}
