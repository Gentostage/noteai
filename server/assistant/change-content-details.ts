import { isDeepStrictEqual } from 'node:util'
import { boardColorNames } from '../../shared/boards'
import type { ChangeDetail } from '../../shared/chat'
import type { FieldValue } from '../../shared/fields'
import { formatCell } from '../../shared/format'
import { entryLines } from '../../shared/planner'
import { effectiveReminder, reminderLabels } from '../../shared/reminders'
import type { EdgeSnapshot, Field, PlannerEntry, RecordSnapshot, Snapshot } from '../db/schema'
import type { History } from './change-history'
import { boardEntryKind, entryArea, type changeAction } from './change-summary'

type Action = ReturnType<typeof changeAction>

export const verbs = {
  add: 'Добавил', edit: 'Изменил', delete: 'Удалил', archive: 'Перенёс в архив', restore: 'Восстановил',
  mark: 'Отметил', unmark: 'Вернул в работу', move: 'Переместил', keep: 'Оставил без срока хранения',
}
export const transition = (from: string, to: string) => `${from} → ${to}`

// В ленту попадает фрагмент вокруг первой правки. Снимки в журнале остаются полными.
function noteExcerpt(text: string, changeAt = 0) {
  const size = 240
  if (text.length <= size) return text
  const chars = Array.from(text)
  const start = Math.max(0, Math.min(changeAt - 48, chars.length - size))
  return (start ? '…' : '') + chars.slice(start, start + size).join('') + (chars.length > start + size ? '…' : '')
}

function noteTransition(from: string, to: string) {
  let index = 0
  while (index < from.length && from[index] === to[index]) index++
  const at = Array.from(from.slice(0, index)).length
  return transition(noteExcerpt(from, at), noteExcerpt(to, at))
}

const entrySectionNames = { planner: 'Ежедневник', notes: 'Заметки', boards: 'Доски' }
const boardNouns = { board: ['доску', 'доски'], column: ['колонку', 'колонки'], card: ['карточку', 'карточки'] } as const

export function describeTreeEntry(after: PlannerEntry, before: PlannerEntry | null, action: Action,
  history: History, timeZone: string): ChangeDetail[] {
  const area = entryArea(after)
  const note = area === 'notes'
  const folder = after.folder
  const boardKind = area === 'boards' ? boardEntryKind(after) : undefined
  const cleared = Boolean(after.clearedAt || before?.clearedAt)
  const title = cleared ? '' : after.title || before?.title
  const name = title ? ` «${noteExcerpt(title)}»` : ''
  const caption = (boardKind ? boardNouns[boardKind][0] : folder ? 'папку' : note ? 'заметку' : 'запись в ежедневнике') + name
  const noun = boardKind ? boardNouns[boardKind][1] : folder ? 'папки' : note ? 'заметки' : 'записи в ежедневнике'
  const subject = noun + name
  const label = action === 'keep' ? `Оставил ${caption} без срока хранения` : `${verbs[action]} ${caption}`
  if (cleared) return [{ label, value: 'Текст быстрой заметки очищен' }]

  const status = (done: boolean | null) => done === null ? 'Заметка' : done ? 'Выполнено' : 'Не выполнено'
  const date = (day: string | null, instant: string | null) => day
    ? formatCell(day, { type: 'date', unit: null }, timeZone)
    : formatCell(instant, { type: 'datetime', unit: null }, timeZone)
  function parentLocation(id: string | null, detailed = false) {
    if (!id) return note ? 'В корне заметок' : 'В корне ежедневника'
    const parentName = history.name(id)
    if (parentName && !detailed) return parentName
    if (boardKind) {
      const location = boardKind === 'column' ? 'На доске' : 'В колонке'
      return parentName ? `${location} «${parentName}»` : location
    }
    const snapshot = history.lookup(id)?.after
    // У папок из миграции может ещё не быть снимка в журнале.
    const parentFolder = snapshot && 'expiresAt' in snapshot ? snapshot.folder : note && 'folder' in after
    if (parentFolder && !parentName) return 'В папке'
    const placement = parentFolder ? 'В папке' : note ? 'В заметке' : 'В записи'
    const title = parentName ?? (note ? 'Заметка без названия' : 'Запись без названия')
    return detailed ? `${placement} «${title}»` : title
  }
  const section = (id: string | null) => id ? history.name(id) ?? 'Раздел без названия' : 'Без метки'
  const start = date(after.startDate, after.startAt)
  const end = date(after.endDate, after.endAt)
  const reminder = (item: PlannerEntry) => item.startDate || item.startAt || item.reminder
    ? reminderLabels[effectiveReminder(item.reminder, !!item.startAt)] : '—'
  const relations: ChangeDetail[] = []
  if (boardKind === 'card') {
    if ((after.dueDate ?? null) !== (before?.dueDate ?? null)) {
      relations.push({ label: `Срок ${subject}`, value: transition(date(before?.dueDate ?? null, null), date(after.dueDate ?? null, null)) })
    }
  }
  if (Boolean(after.important) !== Boolean(before?.important)) {
    relations.push({ label: after.important ? `Отметил как важное ${caption}` : `Снял отметку важности у ${subject}` })
  }
  if (after.tags?.length || before?.tags?.length) {
    const tags = (ids: string[] = [], except: string[] = []) => ids.filter(id => !except.includes(id))
      .map(id => history.name(id) ?? 'Тег').join(', ')
    const attached = tags(after.tags, before?.tags)
    const detached = tags(before?.tags, after.tags)
    if (attached) relations.push({ label: `Добавил теги для ${subject}`, value: attached })
    if (detached) relations.push({ label: `Убрал теги у ${subject}`, value: detached })
  }
  if (boardKind === 'card') {
    const previous = new Set(before?.related ?? [])
    const current = new Set(after.related ?? [])
    const relatedTitles = (ids: Iterable<string>, other: Set<string>) => [...ids].filter(id => !other.has(id)).map(id => {
      const target = history.lookup(id)?.after
      return target && 'expiresAt' in target && target.title ? `«${noteExcerpt(target.title)}»` : 'Запись'
    }).join(', ')
    const added = relatedTitles(current, previous)
    const removed = relatedTitles(previous, current)
    if (added) relations.push({ label: `Связал ${caption}`, value: added })
    if (removed) relations.push({ label: `Убрал связи ${subject}`, value: removed })
  }
  if (!before || action === 'delete' || action === 'restore' || action === 'archive') {
    const value = [
      after.body && noteExcerpt(after.body), after.done !== null && status(after.done),
      after.parentId && parentLocation(after.parentId, true),
      after.labelSectionId && `Метка «${section(after.labelSectionId)}»`,
      start !== '—' && `Начало ${start}`, end !== '—' && `Конец ${end}`,
      after.reminder && `Напоминание — ${reminder(after)}`,
    ].filter(Boolean).join(' · ')
    return [{ label, value: value || undefined }, ...relations]
  }

  const details: ChangeDetail[] = []
  if (boardKind === 'column') {
    if ('columnSort' in after) {
      details.push({ label: `Отсортировал ${caption}`, value: after.columnSort === 'dueDate' ? 'Сначала ближайший срок' : 'По названию' })
    }
    if ((before.color ?? null) !== (after.color ?? null)) {
      details.push({ label: `Цвет ${subject}`, value: transition(
        before.color ? boardColorNames[before.color] : 'Без цвета', after.color ? boardColorNames[after.color] : 'Без цвета',
      ) })
    }
  }
  if (before.title !== after.title) {
    details.push({ label: `Название ${noun}`, value: noteTransition(before.title || '—', after.title || '—') })
  }
  if (before.body !== after.body) {
    details.push({ label: `${boardKind ? 'Описание' : 'Текст'} ${subject}`, value: noteTransition(before.body || '—', after.body || '—') })
  }
  if (Boolean(before.pinned) !== Boolean(after.pinned)) {
    details.push({ label: `${after.pinned ? 'Закрепил' : 'Открепил'} ${caption}` })
  }
  if (Boolean(before.template) !== Boolean(after.template)) {
    details.push({ label: after.template ? `Сделал шаблоном ${caption}` : `Убрал из шаблонов ${caption}` })
  }
  if (before.done !== after.done) {
    details.push({ label: `Отметка ${subject}`, value: transition(status(before.done), status(after.done)) })
  }
  if (before.body === after.body && !isDeepStrictEqual(before.checkedLines, after.checkedLines)) {
    const lines = entryLines(after.body)
    const previous = new Set(before.checkedLines)
    const current = new Set(after.checkedLines)
    const added = [...current].filter(index => !previous.has(index)).map(index => lines[index]).filter(Boolean)
    const removed = [...previous].filter(index => !current.has(index)).map(index => lines[index]).filter(Boolean)
    if (added.length) details.push({ label: `Отметил пункты ${subject}`, value: noteExcerpt(added.join('\n')) })
    if (removed.length) details.push({ label: `Снял отметки с пунктов ${subject}`, value: noteExcerpt(removed.join('\n')) })
  }
  if (action === 'move') {
    const from = entryArea(before)
    if (from !== area) {
      details.push({ label: `Переместил запись${name}`, value: transition(entrySectionNames[from], entrySectionNames[area]) })
    } else {
      const value = before.parentId !== after.parentId ? transition(parentLocation(before.parentId), parentLocation(after.parentId)) : undefined
      details.push({ label, value })
    }
  }
  if (before.labelSectionId !== after.labelSectionId) {
    details.push({ label: `Метка ${subject}`, value: transition(section(before.labelSectionId), section(after.labelSectionId)) })
  }
  const previousStart = date(before.startDate, before.startAt)
  const previousEnd = date(before.endDate, before.endAt)
  if (previousStart !== start) details.push({ label: `Начало ${subject}`, value: transition(previousStart, start) })
  if (previousEnd !== end) details.push({ label: `Конец ${subject}`, value: transition(previousEnd, end) })
  if ((before.reminder ?? null) !== (after.reminder ?? null)) {
    details.push({ label: `Напоминание ${subject}`, value: transition(reminder(before), reminder(after)) })
  }
  if (action === 'keep') details.push({ label })
  details.push(...relations)
  return details.length ? details : [{ label }]
}

export function describeRecordOrLink(after: RecordSnapshot | EdgeSnapshot, before: Snapshot | null,
  action: Action, history: History, parentId: string | null, timeZone: string): ChangeDetail[] {
  function columns(row: RecordSnapshot) {
    return Object.keys(row.values).map(history.field)
      .filter((f): f is Field => !!f && row.values[f.id] != null && row.values[f.id] !== '')
      .sort((a, b) => a.position - b.position)
  }

  function primary(collectionId: string | null, fields: Field[]) {
    const table = history.lookup(collectionId)?.after
    const title = table && 'titleFieldId' in table && table.titleFieldId
    return fields.find(f => f.id === title)
      ?? fields.find(f => f.type === 'text')
      ?? fields.find(f => f.type === 'choice')
  }

  function reference(id: string) {
    const match = history.lookup(id)
    if (!match || !('values' in match.after)) return 'Без названия'
    const row = match.after
    const fields = columns(row).filter(f => f.type !== 'link')
    const field = primary(match.parentId, fields) ?? fields[0]
    return field ? display(field, row.values[field.id]) : 'Без названия'
  }

  function display(field: Field, value: FieldValue | undefined): string {
    if (typeof value === 'string') {
      if (field.type === 'choice') return history.name(value) ?? 'Без названия'
      if (field.type === 'link') return reference(value)
    }
    return formatCell(value, field, timeZone)
  }

  if ('values' in after) {
    const previous = before && 'values' in before ? before : null
    const record = previous ?? after
    const fields = columns(record)
    const table = history.lookup(parentId)?.after
    const event = table && 'event' in table ? table.event : null
    const title = fields.find(f => f.id === event?.labelFieldId)
      ?? primary(parentId, fields.filter(f => f.type === 'text' || f.type === 'choice'))
    const links = fields.filter(f => f.type === 'link')
    const caption = title ? display(title, record.values[title.id])
      : links.map(f => display(f, record.values[f.id])).join(' · ') || history.name(parentId) || 'Запись'
    if (previous && action === 'edit') {
      const differences: ChangeDetail[] = []
      const ids = new Set([...Object.keys(previous.values), ...Object.keys(after.values)])
      for (const id of ids) {
        const field = history.field(id)
        const from = previous.values[id]
        const to = after.values[id]
        if (!field || isDeepStrictEqual(from, to)) continue
        differences.push({
          label: `${caption}, ${field.name}`,
          value: transition(display(field, from), display(field, to)),
        })
      }
      const from = previous.fileIds ?? []
      const to = after.fileIds ?? []
      if (!isDeepStrictEqual(from, to)) {
        const value = from.length === to.length ? 'Список изменён' : transition(String(from.length), String(to.length))
        differences.push({ label: `${caption}, файлы`, value })
      }
      return differences
    }
    const rest = fields.filter(f => f !== title && (title || f.type !== 'link'))
    const main = rest.find(f => f.id === event?.valueFieldId)
      ?? rest.find(f => f.type === 'money')
      ?? rest.find(f => f.type === 'decimal' || f.type === 'integer')
      ?? rest.find(f => f.type === 'date' || f.type === 'datetime')
      ?? rest[0]
    const label = action === 'add' ? caption : `${verbs[action]} запись «${caption}»`
    if (!main) return [{ label }]
    const value = display(main, record.values[main.id])
    const positive = action === 'add' && main.type === 'money' && !value.startsWith('−') && /[1-9]/.test(value)
    return [{ label, value: positive ? '+' + value : value }]
  }
  const relation = history.name(parentId)
  return [{
    label: `${verbs[action]} связь${relation ? ' «' + relation + '»' : ''}`,
    value: `${reference(after.sourceId)} ↔ ${reference(after.targetId)}`,
  }]
}

export function describeMemory(after: Extract<Snapshot, { text: string }>, before: Snapshot | null,
  action: Action, history: History): ChangeDetail[] {
  const area = history.name(after.sectionId ?? null) ?? (after.sectionId ? '' : 'Профиль')
  const name = [after.title && `«${after.title}»`, area].filter(Boolean).join(' · ')
  if (action === 'edit' && before && 'text' in before) {
    const details: ChangeDetail[] = []
    if (after.title !== before.title) details.push({ label: 'Название записи в памяти', value: transition(before.title ?? '—', after.title ?? '—') })
    if (after.text !== before.text) details.push({ label: `Изменил запись в памяти ${name}`, value: noteTransition(before.text, after.text) })
    if (after.enabled !== before.enabled) {
      details.push({ label: `Запись в памяти ${name}`, value: after.enabled ? 'Всегда учитывать' : 'Выключено' })
    }
    return details
  }
  const label = `${verbs[action]} запись в памяти`
  return [{ label: name ? label + ' ' + name : label, value: noteExcerpt(after.text) }]
}
