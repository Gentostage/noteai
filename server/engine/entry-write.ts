import { and, eq, getTableColumns, inArray, isNotNull, sql } from 'drizzle-orm'
import { isNoteAction, maxEntryRelations, type EntryCommand, type NotebookCommand } from '../../shared/planner'
import type { Tx } from '../db'
import { entries, sections, type Change, type PlannerEntry } from '../db/schema'
import { checkVersion, getSection } from './catalog'
import { boardParentMessage, checkArea, checkAttachments, entryValues, invalidEntry, keptNote, validBoardParent } from './entry-content'
import { quickExpiry } from './entry-life'
import { arrangeNoteFolders, legacyPlacement } from './entry-folders'
import { entryLinkTargets, linkTitle, syncEntryLinks } from './entry-links'
import { entryPeriod, reminderFor, rescheduled, shiftedPeriod, type EntryShift } from './entry-time'
import { checkEntryTree } from './entry-tree'
import { archiveUntil } from './entry-read'
import { journalRow, nextPosition, reposition } from './entry-order'
import { changeColumnCards, destinationColumn } from './board-write'
import { copyEntry } from './entry-copy'
import { batchEntries } from './entry-batch'
import { savedNotebookContent } from './entry-versions'
import { writeNoteSelection } from './note-merge'
import { writeNoteTemplate } from './note-template'
import { EngineError } from './errors'
import { scopeViolation, type ChatAccess } from './scope'
import { entryTags, writeTag } from './tags'

type Clock = { now: Date, timeZone: string, photoNames?: string[], agent?: boolean }
type Row = PlannerEntry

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
  if (expired !== restore) {
    invalidEntry(expired ? 'Сначала верните быструю заметку из архива.' : 'Запись не в архиве.', 'id', 'состояние архива не подходит')
  }
  if (restore) {
    const [available] = await tx.select({ id: entries.id }).from(entries).where(and(
      eq(entries.id, id), sql`${archiveUntil(timeZone)} > ${now.toISOString()}::timestamptz`,
    ))
    if (!available) throw new EngineError('CONFLICT', 'Срок хранения быстрой заметки истёк.')
  }
  return entry
}

async function save(tx: Tx, before: Row, patch: Partial<Row>, now: Date) {
  if (patch.area === 'notes') Object.assign(patch, { reminder: null, important: false })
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
  if (parent && requested !== undefined && requested !== label) {
    invalidEntry('Подзаписи наследуют метку родителя. Измените метку корня или перенесите запись.', 'labelSectionId', 'наследуется от родителя')
  }
  if (label && label !== fallback && (await getSection(tx, label)).builtin) {
    invalidEntry('Выберите метку пользовательского раздела.', 'labelSectionId', 'нужен пользовательский раздел')
  }
  return label
}

async function changeRelations(tx: Tx, before: string[], relate: string[], unrelate: string[], at: string) {
  const removed = new Set(unrelate)
  const added = [...new Set(relate)]
  if (added.some(id => before.includes(id))) invalidEntry('Эта запись уже связана с карточкой.', 'relate', 'связь уже есть')
  if (unrelate.some(id => !before.includes(id))) invalidEntry('У карточки нет такой связи.', 'unrelate', 'связь отсутствует')
  const next = [...new Set([...before.filter(id => !removed.has(id)), ...added])]
  if (next.length > maxEntryRelations) {
    invalidEntry(`К карточке можно привязать до ${maxEntryRelations} записей.`, 'relate', 'превышен предел связей')
  }
  if (added.length) {
    const targets = await tx.select({ id: entries.id }).from(entries).where(and(inArray(entries.id, added), entryLinkTargets(at)))
    if (targets.length !== added.length) invalidEntry('Для связи выберите активную заметку или дело.', 'relate', 'нужна заметка или дело')
  }
  return next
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
  const common = { ...patch, ...(patch.area === 'notes' && { reminder: null, important: false }), updatedAt: now.toISOString(), version: sql`version + 1` }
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

export async function writeEntries(tx: Tx, commands: EntryCommand[] | [NotebookCommand], clock: Clock, access?: ChatAccess) {
  const { now, timeZone } = clock
  const at = now.toISOString()
  const builtin = await tx.select({ id: sections.id, area: sections.builtin }).from(sections).where(isNotNull(sections.builtin))
  const changes: Change[] = []
  const refs = new Map<string, string>()
  function resolve(value: string) {
    if (!value.startsWith('$')) return value
    const id = refs.get(value.slice(1))
    if (!id) invalidEntry('Локальная ссылка ещё не объявлена.', null, 'необъявленная ссылка')
    return id
  }
  async function run(cmd: EntryCommand | NotebookCommand) {
    if (cmd.op === 'batch') {
      if (commands.length !== 1 || clock.photoNames?.length) invalidEntry('Передайте массовую правку отдельно.', null, 'нужна отдельная команда')
      const planner = builtin.find(row => row.area === 'planner')
      if (!planner) throw new EngineError('NOT_FOUND', 'Ежедневник не найден.')
      changes.push(...await batchEntries(tx, planner.id, cmd, clock, access))
      return
    }
    if (cmd.op === 'updateTag' || cmd.op === 'deleteTag') {
      // Чаты назначают теги записям, но не меняют общий справочник.
      if (access) scopeViolation()
      const section = builtin.find(row => row.area === 'boards')
      if (!section) throw new EngineError('NOT_FOUND', 'Раздел «Доски» не найден.')
      changes.push(await writeTag(tx, section.id, cmd))
      return
    }
    if (clock.agent && cmd.op !== 'create' && !cmd.id.startsWith('$') && cmd.expectedVersion === undefined) {
      invalidEntry('Сначала узнайте версию записи и передайте expectedVersion.', 'expectedVersion', 'обязательный параметр')
    }
    const before = cmd.op === 'create' ? null : await writable(tx, resolve(cmd.id), clock, access, cmd.op === 'restore')
    if (before && 'expectedVersion' in cmd) checkVersion(before, cmd.expectedVersion)
    const parentId = cmd.op === 'create' || cmd.op === 'move'
      ? cmd.parentId ? resolve(cmd.parentId) : null : before?.parentId ?? null
    const parent = parentId ? await writable(tx, parentId, clock, access) : null
    const folder = cmd.op === 'create' ? !!cmd.folder : before!.folder
    if (clock.photoNames?.length && (before?.expiresAt || before?.checkedLines
      || (cmd.op === 'create' && (cmd.quick || cmd.checkedLines)))) {
      invalidEntry('Фото можно прикрепить к обычной заметке или делу. Для новой записи укажите quick:false без checkedLines.',
        null, 'невозможно прикрепить фото')
    }
    const inheritedArea = parent?.area ?? access?.entryArea
    const area = ('area' in cmd ? cmd.area : undefined) ?? before?.area
      ?? (folder && inheritedArea !== 'boards' ? 'notes' : inheritedArea ?? 'planner')
    access?.requireArea(area)
    if (before && area !== before.area && (area === 'boards' || before.area === 'boards')) {
      invalidEntry('Перенос между досками и другими разделами недоступен.', 'area', 'перенос недоступен')
    }
    if (parent && parent.area !== area) {
      invalidEntry('Подзаписи должны быть в одном разделе с родителем. Перенесите ветку в нужный раздел.', 'parentId', 'другая область')
    }
    if (parent?.area === 'notes' && !parent.folder) {
      invalidEntry('В «Заметках» можно положить запись только в папку. Выберите папку или корень.', 'parentId', 'нужна папка')
    }
    if (area === 'boards') {
      if (!validBoardParent(folder, parent)) invalidEntry(boardParentMessage, 'parentId', 'неверный уровень доски')
      if (cmd.op === 'move' && folder && Boolean(before!.parentId) !== Boolean(parent)) {
        invalidEntry('При переносе доска остаётся в корне, а колонка внутри доски.', 'parentId', 'неверный уровень доски')
      }
    }
    const section = builtin.find(row => row.area === area)?.id
    if (!section) throw new EngineError('NOT_FOUND', 'Встроенный раздел не найден. Примените миграции.')
    if (isNoteAction(cmd) || 'restoreVersion' in cmd) {
      if (access || clock.agent) scopeViolation()
      if (!before || area !== 'notes' || folder) throw new EngineError('NOT_FOUND', 'Заметка не найдена или удалена.')
      if (cmd.op === 'setTemplate') {
        changes.push(journalRow(section, before, await save(tx, before, { template: cmd.template }, now)))
        return
      }
      if (cmd.op !== 'update') {
        const result = cmd.op === 'applyTemplate'
          ? await writeNoteTemplate(tx, section, before, cmd, now)
          : await writeNoteSelection(tx, section, before, cmd, now)
        changes.push(...result.changes)
        for (const [key, value] of Object.entries(result.refs)) refs.set(key, value)
        return
      }
      const { title, body, links } = await savedNotebookContent(tx, before.id, cmd.restoreVersion)
      const after = await save(tx, before, { title, body }, now)
      await syncEntryLinks(tx, before, after, at, links, undefined, true)
      changes.push(journalRow(section, before, after))
      return
    }
    if (folder && (cmd.op === 'create' || cmd.op === 'update')) {
      if (cmd.links?.length || (cmd.op === 'update' && (cmd.append || cmd.replace || cmd.linkTo))) {
        invalidEntry('В папке нет текста и ссылок. Сохраните их в отдельной заметке.', 'folder', 'текст и ссылки недоступны')
      }
      if (!(cmd.title ?? before?.title)) invalidEntry('Укажите название папки.', 'title', 'обязательный параметр')
    }
    if (cmd.op === 'delete' && cmd.expectedCardCount !== undefined && (area !== 'boards' || !folder)) {
      invalidEntry('Число карточек проверяется только при удалении доски или колонки.', 'expectedCardCount', 'нужна доска или колонка')
    }
    if (clock.agent && cmd.op === 'delete' && area === 'boards' && folder && cmd.expectedCardCount === undefined) {
      invalidEntry('Укажите expectedCardCount — число карточек вместе с архивом по readBoard.', 'expectedCardCount', 'обязательный параметр')
    }
    if (parent?.expiresAt) invalidEntry('Сначала перенесите быструю заметку в дела, затем добавляйте подзаписи.', 'parentId', 'быстрая заметка')
    const label = await labelFor(tx, 'labelSectionId' in cmd ? cmd.labelSectionId : undefined, parent,
      before ? before.labelSectionId : access?.entrySection ?? null, access)
    const metadata: Partial<Pick<Row, 'tags' | 'important' | 'dueDate' | 'related' | 'color'>> = {}
    if ((cmd.op === 'create' || cmd.op === 'update') && cmd.color !== undefined) {
      if (area !== 'boards' || !folder || !parent) invalidEntry('Цвет можно выбрать только у колонки доски.', 'color', 'только для колонки')
      metadata.color = cmd.color
    }
    if (cmd.op === 'create' || cmd.op === 'update') {
      const card = area === 'boards' && !folder
      const regular = area === 'planner' && !(cmd.op === 'create' ? cmd.quick : before?.expiresAt)
      if (cmd.dueDate !== undefined) {
        if (!card) invalidEntry('Срок доступен только в карточке доски.', 'dueDate', 'только для карточки')
        metadata.dueDate = cmd.dueDate
      }
      if (cmd.important !== undefined) {
        if (!regular) invalidEntry('Важность можно отметить у записи ежедневника без срока хранения.', 'important', 'только для ежедневника')
        metadata.important = cmd.important
      }
      if (cmd.addTags || cmd.removeTags) {
        if (!card && !regular && !(area === 'notes' && !folder)) {
          invalidEntry('Теги доступны у заметок, карточек и постоянных записей ежедневника.',
            cmd.addTags ? 'addTags' : 'removeTags', 'нужна заметка, карточка или запись ежедневника')
        }
        if (access?.entrySection && [...cmd.addTags ?? [], ...cmd.removeTags ?? []].some(tag => typeof tag !== 'string')) scopeViolation()
        metadata.tags = await entryTags(tx, section, before?.tags ?? [], cmd, changes)
      }
    }
    if ((cmd.op === 'create' || cmd.op === 'update') && (cmd.relate || cmd.unrelate)) {
      if (area !== 'boards' || folder) {
        invalidEntry('Связь с заметкой или делом доступна только в карточке доски.', cmd.relate ? 'relate' : 'unrelate', 'только для карточки')
      }
      metadata.related = await changeRelations(tx, before?.related ?? [], cmd.relate?.map(resolve) ?? [], cmd.unrelate?.map(resolve) ?? [], at)
    }
    let links = 'links' in cmd ? cmd.links?.map(link => ({ ...link, targetId: resolve(link.targetId) })) : undefined
    if (cmd.op === 'create') {
      if (cmd.ref && refs.has(cmd.ref)) invalidEntry('Имя локальной ссылки уже занято.', 'ref', 'имя занято')
      if (cmd.quick && area !== 'planner') {
        invalidEntry('Быстрые записи со сроком хранения доступны только в ежедневнике.', 'quick', 'только для ежедневника')
      }
      const data = { folder, ...entryValues(cmd, null), ...entryPeriod(cmd, null, timeZone).period }
      if (access || clock.agent) checkAttachments('', data.body, clock.photoNames)
      checkArea(area, { ...data, labelSectionId: label })
      const [after] = await tx.insert(entries).values({
        ...data, area, parentId, labelSectionId: label, createdAt: at, updatedAt: at, createdBy: access ? 'ai' : 'user',
        ...metadata, editedAt: at,
        reminder: reminderFor(cmd, data, area),
        reminderSetAt: data.startAt || data.startDate ? at : null,
        expiresAt: cmd.quick && !parentId ? quickExpiry(data, now, timeZone) : null, doneAt: data.done ? at : null,
      }).returning()
      if (cmd.ref) refs.set(cmd.ref, after!.id)
      await syncEntryLinks(tx, null, after!, at, links, access)
      changes.push(journalRow(section, null, after!))
      return
    }
    if (!before) invalidEntry('Выберите запись.', 'id', 'обязательный параметр')
    if (cmd.op === 'sortColumn' || cmd.op === 'shelveColumn') {
      if (area !== 'boards' || !folder || !parent) invalidEntry('Выберите колонку доски.', 'id', 'нужна колонка')
      const cards = await changeColumnCards(tx, section, before.id, now, cmd)
      // Версия колонки защищает от повторной команды из другого окна даже при прежнем порядке.
      const column = journalRow(section, before, await save(tx, before, {}, now), cmd.op === 'shelveColumn')
      if (cmd.op === 'sortColumn') Object.assign(column.after, { columnSort: cmd.by })
      changes.push(column, ...cards)
      return
    }
    if (cmd.op === 'copy') {
      if (cmd.ref && refs.has(cmd.ref)) invalidEntry('Имя локальной ссылки уже занято.', 'ref', 'имя занято')
      const copy = await copyEntry(tx, section, before, now, access)
      if (cmd.ref) refs.set(cmd.ref, copy.id)
      changes.push(...copy.changes)
      return
    }
    let patch: Partial<Row> = {}
    let shift: EntryShift | undefined
    const extra: Change[] = []
    if (cmd.op === 'shelve' || cmd.op === 'moveToBoard') {
      if (area !== 'boards' || folder || !parent) invalidEntry('Выберите карточку доски.', 'id', 'нужна карточка')
      if (cmd.op === 'moveToBoard') {
        const board = await writable(tx, resolve(cmd.boardId), clock, access)
        patch.parentId = await destinationColumn(tx, board, parent)
      }
      else if (cmd.shelved === Boolean(before.shelvedAt)) {
        invalidEntry(cmd.shelved ? 'Карточка уже в архиве.' : 'Карточка не в архиве.', 'shelved', 'значение не изменилось')
      }
      patch.shelvedAt = cmd.op === 'shelve' && cmd.shelved ? at : null
      if (!patch.shelvedAt) patch.position = await nextPosition(tx)
    }
    if (cmd.op === 'pin') {
      if (area !== 'notes' || folder) invalidEntry('Закрепить можно только заметку.', 'id', 'нужна заметка')
      patch.pinned = cmd.pinned
    }
    if (cmd.op === 'move') {
      if (parentId === before.id || (parentId && (await descendants(tx, before.id)).includes(parentId))) {
        invalidEntry('Нельзя перенести запись в саму себя или в её подзапись.', 'parentId', 'цикл в дереве')
      }
      checkArea(area, before)
      if (area === 'notes' && cmd.beforeId) {
        await access?.entry(resolve(cmd.beforeId), 'beforeId')
        invalidEntry('В «Заметках» порядок определяется названием. Укажите только папку или корень.', 'beforeId', 'порядок по названию')
      }
      patch = { area, parentId, labelSectionId: label }
      if (area !== 'notes') {
        const moved = await reposition(tx, section, area, before, parentId, cmd.beforeId ? { beforeId: resolve(cmd.beforeId) } : null, now, access)
        extra.push(...moved.changes)
        patch.position = moved.position
      }
    }
    if (cmd.op === 'update') {
      if (!Object.keys(cmd).some(key => !['op', 'id', 'expectedVersion'].includes(key))) {
        invalidEntry('Укажите, что изменить.', 'op', 'нет изменений')
      }
      if ([cmd.body, cmd.append, cmd.replace, cmd.linkTo].filter(value => value !== undefined).length > 1) {
        invalidEntry('Для текста выберите одно действие: append, replace, linkTo или body.', 'op', 'несколько правок текста')
      }
      if ((access || clock.agent) && (area === 'notes' || area === 'boards') && cmd.body !== undefined) {
        invalidEntry('Сохраните остальной текст. Для дополнения используйте append, для замены фрагмента — replace:{from,to}.',
          'body', 'нужна частичная правка')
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
      patch = { ...entryValues(data, before), ...timing.period, labelSectionId: label, ...metadata,
        reminder: reminderFor(cmd, timing.period, area, before) }
      if ((access || clock.agent) && patch.body !== undefined) checkAttachments(before.body, patch.body, clock.photoNames)
    }
    if (cmd.op === 'mark') patch.done = cmd.done
    if (cmd.op === 'delete') patch.archived = true
    if ((cmd.op === 'keep' || cmd.op === 'archiveQuick') && !before.expiresAt) {
      invalidEntry('Эта запись уже хранится без срока.', 'id', 'нужна быстрая заметка')
    }
    if (cmd.op === 'keep' && cmd.area === 'planner') patch.done = before.done ?? false
    if (cmd.op === 'keep' && cmd.area === 'notes') patch = keptNote(before)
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
      // Версия родителя не меняется при добавлении и переносе карточек.
      if (cmd.op === 'delete' && cmd.expectedCardCount !== undefined
        && extra.filter(({ after }) => 'folder' in after && !after.folder).length !== cmd.expectedCardCount) {
        throw new EngineError('CONFLICT', 'Число карточек изменилось. Проверьте содержимое перед удалением.')
      }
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
