import type { EntryArea } from '../../shared/planner'
import type { Entry } from './change-history'

type Kind = Entry['kind']
type DisplayKind = Kind | 'note' | 'folder' | 'entryToNotes' | 'entryToPlanner' | ReturnType<typeof boardEntryKind>
type Action = 'add' | 'edit' | 'delete' | 'archive' | 'restore' | 'mark' | 'unmark' | 'move' | 'keep'
const forms: Record<DisplayKind, [string, string, string, 'm' | 'f' | 'n']> = {
  record: ['запись', 'записи', 'записей', 'f'],
  entry: ['запись в ежедневнике', 'записи в ежедневнике', 'записей в ежедневнике', 'f'],
  note: ['заметка', 'заметки', 'заметок', 'f'],
  folder: ['папка', 'папки', 'папок', 'f'],
  board: ['доска', 'доски', 'досок', 'f'],
  column: ['колонка', 'колонки', 'колонок', 'f'],
  card: ['карточка', 'карточки', 'карточек', 'f'],
  tag: ['тег', 'тега', 'тегов', 'm'],
  entryToNotes: ['запись из ежедневника в заметки', 'записи из ежедневника в заметки', 'записей из ежедневника в заметки', 'f'],
  entryToPlanner: ['запись из заметок в ежедневник', 'записи из заметок в ежедневник', 'записей из заметок в ежедневник', 'f'],
  section: ['раздел', 'раздела', 'разделов', 'm'],
  collection: ['таблица', 'таблицы', 'таблиц', 'f'],
  table_filter: ['отбор', 'отбора', 'отборов', 'm'],
  field: ['столбец', 'столбца', 'столбцов', 'm'],
  option: ['вариант', 'варианта', 'вариантов', 'm'],
  relation: ['тип связи', 'типа связи', 'типов связи', 'm'],
  edge: ['связь', 'связи', 'связей', 'f'],
  chart: ['график', 'графика', 'графиков', 'm'],
  goal: ['цель', 'цели', 'целей', 'f'],
  widget: ['виджет', 'виджета', 'виджетов', 'm'],
  template: ['шаблон', 'шаблона', 'шаблонов', 'm'],
  rule: ['запись в памяти', 'записи в памяти', 'записей в памяти', 'f'],
}
const verbs = {
  add: { m: 'Добавлен', f: 'Добавлена', n: 'Добавлено', plural: 'Добавлены' },
  edit: { m: 'Изменён', f: 'Изменена', n: 'Изменено', plural: 'Изменены' },
  delete: { m: 'Удалён', f: 'Удалена', n: 'Удалено', plural: 'Удалены' },
  archive: { m: 'В архив перенесён', f: 'В архив перенесена', n: 'В архив перенесено', plural: 'В архив перенесены' },
  restore: { m: 'Восстановлен', f: 'Восстановлена', n: 'Восстановлено', plural: 'Восстановлены' },
  mark: { m: 'Отмечен', f: 'Отмечена', n: 'Отмечено', plural: 'Отмечены' },
  unmark: { m: 'Возвращён в работу', f: 'Возвращена в работу', n: 'Возвращено в работу', plural: 'Возвращены в работу' },
  move: { m: 'Перемещён', f: 'Перемещена', n: 'Перемещено', plural: 'Перемещены' },
  keep: { m: 'Оставлен без срока хранения', f: 'Оставлена без срока хранения', n: 'Оставлено без срока хранения', plural: 'Оставлены без срока хранения' },
}
const plural = new Intl.PluralRules('ru')

function hidden(value: Entry['after']) {
  return 'deleted' in value ? value.deleted : value.archived
}

// В снимках до выделения заметок поле области ещё не записывалось.
export function entryArea({ area }: { area?: EntryArea }): EntryArea {
  return area ?? 'planner'
}

export function boardEntryKind({ folder, parentId }: { folder: boolean, parentId: string | null }) {
  return folder ? (parentId ? 'column' : 'board') : 'card'
}

export function changeAction({ kind, before, after }: Entry): Action {
  if (!before) return 'add'
  if ('expiresAt' in before && 'expiresAt' in after) {
    if (after.archived && !before.archived) return 'delete'
    if (before.archived && !after.archived) return 'restore'
    if (entryArea(before) !== entryArea(after)) return 'move'
    if (after.shelvedAt && !before.shelvedAt) return 'archive'
    if (before.shelvedAt && !after.shelvedAt) return 'restore'
    // Истечение определяется на момент изменения. Старые действия не меняют подпись со временем.
    if (!after.archived && before.expiresAt && after.updatedAt && before.expiresAt !== after.expiresAt) {
      const updated = Date.parse(after.updatedAt)
      if (after.expiresAt && Date.parse(after.expiresAt) <= updated) return 'archive'
      if (Date.parse(before.expiresAt) <= updated && (!after.expiresAt || Date.parse(after.expiresAt) > updated)) return 'restore'
    }
    if (before.parentId !== after.parentId || before.position !== after.position) return 'move'
    if (before.done !== true && after.done === true) return 'mark'
    if (before.done === true && after.done === false) return 'unmark'
    if (before.expiresAt && !after.expiresAt) return 'keep'
    const marks = (after.checkedLines?.length ?? 0) - (before.checkedLines?.length ?? 0)
    if (before.body === after.body && marks) return marks > 0 ? 'mark' : 'unmark'
    return 'edit'
  }
  if (hidden(after)) return 'deleted' in after || ['chart', 'widget', 'template', 'rule', 'goal', 'tag', 'table_filter'].includes(kind) ? 'delete' : 'archive'
  return hidden(before) ? 'restore' : 'edit'
}

function displayKind({ kind, before, after }: Entry, action: Action): DisplayKind {
  if (kind !== 'entry' || !('expiresAt' in after)) return kind
  const area = entryArea(after)
  if (area === 'boards') return boardEntryKind(after)
  if (action === 'move' && before && 'expiresAt' in before && entryArea(before) !== area) {
    return area === 'notes' ? 'entryToNotes' : 'entryToPlanner'
  }
  if (after.folder) return 'folder'
  return area === 'notes' ? 'note' : kind
}

function counted(kind: DisplayKind, count: number) {
  const form = plural.select(count)
  return `${count} ${forms[kind][form === 'one' ? 0 : form === 'few' ? 1 : 2]}`
}

export function changeLabel(entries: Entry[]) {
  if (!entries.length) return 'Ничего не изменено'
  const active = entries.filter(row => !row.undone)
  if (active.every(row => row.undoOf)) return 'Отменено'
  const counts = new Map<Action, Map<DisplayKind, number>>()
  const seen = new Set<string>()
  for (const row of active) {
    const action = changeAction(row)
    // Выбор названия при создании таблицы не добавляет к итогу ещё одну изменённую таблицу.
    if (action === 'edit' && seen.has(row.after.id)) continue
    seen.add(row.after.id)
    const kind = displayKind(row, action)
    const group = counts.get(action) ?? new Map<DisplayKind, number>()
    group.set(kind, (group.get(kind) ?? 0) + 1)
    counts.set(action, group)
  }
  const parts: string[] = []
  if (active.length < entries.length) parts.push('Частично отменено')
  for (const [action, group] of counts) {
    const [kind, count] = group.entries().next().value!
    const form = group.size > 1 ? 'plural' : plural.select(count) === 'one' ? forms[kind][3] : 'n'
    parts.push(verbs[action][form] + ' ' + [...group].map(([key, n]) => counted(key, n)).join(', '))
  }
  return parts.join(' · ')
}
