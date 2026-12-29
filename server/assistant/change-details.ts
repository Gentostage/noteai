import { isDeepStrictEqual } from 'node:util'
import type { ChangeDetail } from '../../shared/chat'
import type { RollupField } from '../../shared/commands'
import type { EventSpec } from '../../shared/events'
import type { FieldValue } from '../../shared/fields'
import { formatCell } from '../../shared/format'
import { entryLines } from '../../shared/planner'
import { effectiveReminder, reminderLabels } from '../../shared/reminders'
import type { Field, FormulaChange, GoalSnapshot, PlannerEntry, RecordSnapshot } from '../db/schema'
import { chartMeta } from '../engine/charts'
import type { Entry, History } from './change-history'
import { changeAction, entryArea } from './change-summary'

const object = {
  section: 'раздел', collection: 'таблицу', field: 'столбец', option: 'вариант',
  relation: 'тип связи', edge: 'связь', chart: 'график', rule: 'запись в памяти', record: 'запись',
  widget: 'виджет', template: 'шаблон', entry: 'запись в ежедневнике', goal: 'цель',
}
const verbs = {
  add: 'Добавил', edit: 'Изменил', delete: 'Удалил', archive: 'Перенёс в архив', restore: 'Восстановил',
  mark: 'Отметил', unmark: 'Вернул в работу', move: 'Переместил', keep: 'Оставил без срока хранения',
}
const chartNames = { number: 'Число', line: 'Линия', bar: 'Столбцы', table: 'Таблица' }
const sizes = { small: 'Маленький', medium: 'Средний', wide: 'Широкий', full: 'Во всю ширину' }
const transition = (from: string, to: string) => `${from} → ${to}`

function goalAmount({ targets, currency, unit }: GoalSnapshot) {
  const amount = targets.at(-1)?.amount
  if (currency && amount !== undefined) return formatCell({ amount, currency }, { type: 'money', unit: null })
  return formatCell(amount, { type: 'decimal', unit })
}

function changedRows(field: Field, rows: FormulaChange['rows']) {
  return rows.flatMap((row, i) => row.changed ? [{
    label: row.label ?? (rows.length === 1 ? '' : 'Строка ' + (i + 1)),
    value: transition(formatCell(row.before, field), formatCell(row.after, field)),
  }] : [])
}

// Опираемся на сверку внутри транзакции, даже если модель ответила только «Готово».
export function formulaSummary(entries: Entry[]) {
  const lines: string[] = []
  for (const { after, undone } of entries) {
    if (undone || !('formulaChange' in after) || !after.formulaChange || after.formulaChange.created) continue
    const { rows, name } = after.formulaChange
    if (!rows.length) continue
    const changes = changedRows(after, rows)
    const shown = changes.slice(0, 20).map(({ label, value }) => label ? label + ' ' + value : value)
    const rest = changes.length > shown.length ? ` и ещё ${changes.length - shown.length} в подробностях` : ''
    lines.push(`«${name}» — ` + (shown.length ? shown.join(', ') + rest : 'числа прежние') + '.')
  }
  return lines.join('\n')
}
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

const entrySectionNames = { planner: 'Ежедневник', notes: 'Заметки' }

function describeTreeEntry(after: PlannerEntry, before: PlannerEntry | null, action: ReturnType<typeof changeAction>,
  history: History, timeZone: string): ChangeDetail[] {
  const area = entryArea(after)
  const note = area === 'notes'
  const folder = after.folder
  const cleared = Boolean(after.clearedAt || before?.clearedAt)
  const title = cleared ? '' : after.title || before?.title
  const name = title ? ` «${noteExcerpt(title)}»` : ''
  const caption = (folder ? 'папку' : note ? 'заметку' : 'запись в ежедневнике') + name
  const noun = folder ? 'папки' : note ? 'заметки' : 'записи в ежедневнике'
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
  if (!before || action === 'delete' || action === 'restore' || action === 'archive') {
    const value = [
      after.body && noteExcerpt(after.body), after.done !== null && status(after.done),
      after.parentId && parentLocation(after.parentId, true),
      after.labelSectionId && `Метка «${section(after.labelSectionId)}»`,
      start !== '—' && `Начало ${start}`, end !== '—' && `Конец ${end}`,
      after.reminder && `Напоминание — ${reminder(after)}`,
    ].filter(Boolean).join(' · ')
    return [{ label, value: value || undefined }]
  }

  const details: ChangeDetail[] = []
  if (before.title !== after.title) {
    details.push({ label: `Название ${noun}`, value: noteTransition(before.title || '—', after.title || '—') })
  }
  if (before.body !== after.body) {
    details.push({ label: `Текст ${subject}`, value: noteTransition(before.body || '—', after.body || '—') })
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
  return details.length ? details : [{ label }]
}

const timelines = { current: 'По текущий момент', all: 'Весь период', future: 'Только будущие события' }

function rollupScope({ timeline, movements }: RollupField) {
  return `${timeline ? timelines[timeline] : 'Прежний период'}, ${movements ? 'обе стороны перемещения' : 'обычный свод'}`
}

function eventFields(event: EventSpec, history: History, inferred: string[] = []) {
  const { dateFieldId, valueFieldId, labelFieldId, transfer, parts, obligation } = event
  const name = (id: string) => history.name(id) ?? '—'
  const role = (caption: string, id: string) => `${caption} «${name(id)}»${inferred.includes(id) ? ' (автоматически)' : ''}`
  return [
    dateFieldId && role(obligation ? 'Срок' : 'Дата', dateFieldId),
    valueFieldId && role(obligation ? 'Норма' : 'Величина', valueFieldId),
    labelFieldId && role('Подпись', labelFieldId),
    obligation && `Связь с исполнением «${name(obligation.linkFieldId)}»`,
    obligation?.objectFieldId && `По срокам для «${name(obligation.objectFieldId)}» · ${obligation.includePast ? 'включая прошлые действия' : 'с момента подключения'}`,
    obligation?.priorityFieldId && `Приоритет «${name(obligation.priorityFieldId)}»`,
    obligation?.sourceFieldId && `Источник выделения «${name(obligation.sourceFieldId)}»`,
    obligation?.direction && (obligation.direction === 'negative' ? 'Отрицательные величины исполнения' : 'Положительные величины исполнения'),
    transfer && `Перемещение «${name(transfer.fromFieldId)}» → «${name(transfer.toFieldId)}»`,
    transfer?.receivedFieldId && `Получено «${name(transfer.receivedFieldId)}»`,
    transfer?.unitFieldId && `Единица цели «${name(transfer.unitFieldId)}»`,
    transfer?.lossFieldId && `Потери «${name(transfer.lossFieldId)}»`,
    parts && `Части ${parts.fieldIds.map(id => `«${name(id)}»`).join(', ')}`,
    parts?.requiredWhenFieldId && `Разбивка при «${name(parts.requiredWhenFieldId)}»`,
    parts?.estimate && `Оценка «${name(parts.estimate.flagFieldId)}» по «${name(parts.estimate.baseFieldId)}» и «${name(parts.estimate.rateFieldId)}»`,
  ].filter(Boolean).join(' · ')
}

export function describeEntry(entry: Entry, history: History, timeZone: string): ChangeDetail[] {
  const { kind, parentId } = entry
  const after = kind === 'chart' && 'bindings' in entry.after ? chartMeta(entry.after) ?? entry.after : entry.after
  const before = kind === 'chart' && entry.before && 'bindings' in entry.before ? chartMeta(entry.before) ?? entry.before : entry.before
  const action = changeAction(entry)
  const verb = verbs[action]

  if ('expiresAt' in after) {
    return describeTreeEntry(after, before && 'expiresAt' in before ? before : null, action, history, timeZone)
  }
  if ('targets' in after) {
    const value = goalAmount(after)
    if (action === 'edit' && before && 'targets' in before) {
      return [{ label: `Изменил число цели «${after.name}»`, value: transition(goalAmount(before), value) }]
    }
    return [{ label: `${verb} ${object.goal} «${after.name}»`, value }]
  }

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
      return differences
    }
    const rest = fields.filter(f => f !== title && (title || f.type !== 'link'))
    const main = rest.find(f => f.id === event?.valueFieldId)
      ?? rest.find(f => f.type === 'money')
      ?? rest.find(f => f.type === 'decimal' || f.type === 'integer')
      ?? rest.find(f => f.type === 'date' || f.type === 'datetime')
      ?? rest[0]
    const label = action === 'add' ? caption : `${verb} запись «${caption}»`
    if (!main) return [{ label }]
    const value = display(main, record.values[main.id])
    const positive = action === 'add' && main.type === 'money' && !value.startsWith('−') && /[1-9]/.test(value)
    return [{ label, value: positive ? '+' + value : value }]
  }
  if ('sourceId' in after) {
    const relation = history.name(parentId)
    return [{
      label: `${verb} связь${relation ? ' «' + relation + '»' : ''}`,
      value: `${reference(after.sourceId)} ↔ ${reference(after.targetId)}`,
    }]
  }
  if ('text' in after) {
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
    const label = `${verb} запись в памяти`
    return [{ label: name ? label + ' ' + name : label, value: noteExcerpt(after.text) }]
  }
  if ('bindings' in after) {
    const label = `виджет «${after.title}»`
    if (action !== 'edit' || !before || !('bindings' in before)) {
      return [{ label: `${verb} ${label}`, value: history.name(after.sectionId) }]
    }
    const details: ChangeDetail[] = []
    if (before.title !== after.title) details.push({ label: 'Название виджета', value: transition(before.title, after.title) })
    if (before.pinned !== after.pinned) {
      details.push({ label: after.pinned ? `Закрепил ${label} на Главной` : `Открепил ${label} от Главной` })
    }
    if (before.position !== after.position) details.push({ label: `Переместил ${label}` })
    if ('homeOrder' in after) details.push({ label: `Переместил ${label} на Главной` })
    const { size, ...style } = after.style
    const { size: oldSize, ...oldStyle } = before.style
    if (size !== oldSize) details.push({ label: `Размер «${after.title}»`, value: transition(sizes[oldSize], sizes[size]) })
    if (!isDeepStrictEqual(oldStyle, style) || !isDeepStrictEqual(before.root, after.root)) {
      details.push({ label: `Изменил оформление виджета «${after.title}»` })
    }
    if (!isDeepStrictEqual(before.bindings, after.bindings)) details.push({ label: `Изменил источники виджета «${after.title}»` })
    return details
  }
  if ('query' in after) {
    if (action === 'edit' && before && 'query' in before && 'title' in before) {
      const details: ChangeDetail[] = []
      if (before.title !== after.title) details.push({ label: 'Название графика', value: transition(before.title, after.title) })
      if (before.sectionId !== after.sectionId) {
        details.push({
          label: `Раздел графика «${after.title}»`,
          value: transition(history.name(before.sectionId) ?? '—', history.name(after.sectionId) ?? '—'),
        })
      }
      if (before.type !== after.type) details.push({ label: after.title, value: transition(chartNames[before.type], chartNames[after.type]) })
      if (!isDeepStrictEqual(before.query, after.query)) details.push({ label: `Изменил данные графика «${after.title}»` })
      return details
    }
    return [{ label: `${verb} график «${after.title}»`, value: chartNames[after.type] }]
  }
  if (action === 'edit' && before && 'name' in before) {
    if ('formulaChange' in after && after.formulaChange) {
      const { name, rows } = after.formulaChange
      const title = `Изменил расчёт «${name}»`
      const changes = changedRows(after, rows)
      if (!changes.length) return [{ label: title, ...(rows.length && { value: 'Числа прежние' }) }]
      return changes.map(({ label, value }) => ({ label: label ? `${title} · ${label}` : title, value }))
    }
    if (kind === 'section') {
      const wasHidden = 'hiddenOnHome' in before && before.hiddenOnHome
      const isHidden = 'hiddenOnHome' in after && after.hiddenOnHome
      if (wasHidden !== isHidden) {
        return [{ label: isHidden ? `Скрыл раздел «${after.name}» с Главной` : `Вернул раздел «${after.name}» на Главную` }]
      }
      if ('position' in before && 'position' in after && before.position !== after.position) {
        return [{ label: `Переместил раздел «${after.name}»` }]
      }
    }
    if ('computed' in before && 'computed' in after && Boolean(before.computed) !== Boolean(after.computed)) {
      return [{ label: after.computed ? `Сделал столбец «${after.name}» вычисляемым` : `Вернул ручной ввод в «${after.name}»` }]
    }
    if ('required' in before && 'required' in after && before.required !== after.required) {
      return [{ label: `Сделал столбец «${after.name}» ${after.required ? 'обязательным' : 'необязательным'}` }]
    }
    if ('titleFieldId' in before && 'titleFieldId' in after && before.titleFieldId !== after.titleFieldId) {
      return [{
        label: `Название записи в «${after.name}»`,
        value: transition(history.name(typeof before.titleFieldId === 'string' ? before.titleFieldId : null) ?? '—',
          history.name(after.titleFieldId) ?? '—'),
      }]
    }
    if ('excludeFromTotalsFieldId' in before && 'excludeFromTotalsFieldId' in after
      && before.excludeFromTotalsFieldId !== after.excludeFromTotalsFieldId) {
      return [{
        label: `Флажок исключения из итогов в «${after.name}»`,
        value: transition(
          history.name(typeof before.excludeFromTotalsFieldId === 'string' ? before.excludeFromTotalsFieldId : null) ?? '—',
          history.name(typeof after.excludeFromTotalsFieldId === 'string' ? after.excludeFromTotalsFieldId : null) ?? '—',
        ),
      }]
    }
    const event = 'event' in after ? after.event : null
    const oldEvent = 'event' in before ? before.event as EventSpec | null : null
    if (!isDeepStrictEqual(event ?? null, oldEvent ?? null)) {
      let label = event ? 'Настроил события' : 'Снял настройку событий'
      if (event && !isDeepStrictEqual(event.obligation ?? null, oldEvent?.obligation ?? null)) {
        label = event.obligation ? 'Настроил обязательства' : 'Снял настройку обязательств'
      }
      const inferred = 'inferredRoles' in after ? Object.values(after.inferredRoles ?? {}) : []
      return [{ label: `${label} в «${after.name}»`, value: event ? eventFields(event, history, inferred) : undefined }]
    }
    const computed = 'computed' in after ? after.computed : null
    const oldComputed = kind === 'field' ? (before as Field).computed : null
    if (computed && oldComputed && 'aggregate' in computed && 'aggregate' in oldComputed
      && (computed.timeline !== oldComputed.timeline || computed.movements !== oldComputed.movements)) {
      return [{
        label: `Изменил условия свода «${after.name}»`,
        value: transition(rollupScope(oldComputed), rollupScope(computed)),
      }]
    }
    if (computed && oldComputed && !isDeepStrictEqual(computed, oldComputed)) {
      return [{ label: `Изменил расчёт «${after.name}»` }]
    }
    if (before.name === after.name) return []
    return [{ label: `Переименовал ${object[kind]}`, value: transition(before.name, after.name) }]
  }
  const location = 'collectionId' in after ? history.name(after.collectionId)
    : 'fieldId' in after ? history.name(after.fieldId) : undefined
  return [{ label: `${verb} ${object[kind]} «${after.name}»${location ? ' в «' + location + '»' : ''}` }]
}
