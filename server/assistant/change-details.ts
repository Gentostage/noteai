import { isDeepStrictEqual } from 'node:util'
import { boardColorNames } from '../../shared/boards'
import type { ChangeDetail } from '../../shared/chat'
import type { RollupField } from '../../shared/commands'
import type { EventSpec } from '../../shared/events'
import { fieldTypeLabels } from '../../shared/fields'
import { formatCell } from '../../shared/format'
import type { ChartMeta } from '../../shared/model'
import type { Field, FormulaChange, GoalSnapshot, Snapshot, Widget } from '../db/schema'
import { chartMeta } from '../engine/charts'
import { describeMemory, describeRecordOrLink, describeTreeEntry, transition, verbs } from './change-content-details'
import type { Entry, History } from './change-history'
import { changeAction } from './change-summary'

type Action = ReturnType<typeof changeAction>

const object = {
  section: 'раздел', collection: 'таблицу', table_filter: 'отбор', field: 'столбец', option: 'вариант',
  relation: 'тип связи', edge: 'связь', chart: 'график', rule: 'запись в памяти', record: 'запись',
  widget: 'виджет', template: 'шаблон', entry: 'запись в ежедневнике', goal: 'цель', tag: 'тег',
}
const chartNames = { number: 'Число', line: 'Линия', bar: 'Столбцы', table: 'Таблица' }
const sizes = { small: 'Маленький', medium: 'Средний', wide: 'Широкий', full: 'Во всю ширину' }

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

function describeGoal(after: GoalSnapshot, before: Snapshot | null, action: Action): ChangeDetail[] {
  const value = goalAmount(after)
  if (action === 'edit' && before && 'targets' in before) {
    const source = before.direction !== after.direction || !isDeepStrictEqual(before.period, after.period)
      || !isDeepStrictEqual(before.query, after.query)
    const label = source || before.name !== after.name ? `Изменил цель «${after.name}»` : `Изменил число цели «${after.name}»`
    return [{ label, value: goalAmount(before) === value ? value : transition(goalAmount(before), value) }]
  }
  return [{ label: `${verbs[action]} ${object.goal} «${after.name}»`, value }]
}

function describeWidget(after: Widget, before: Snapshot | null, action: Action, history: History): ChangeDetail[] {
  const label = `виджет «${after.title}»`
  if (action !== 'edit' || !before || !('bindings' in before)) {
    return [{ label: `${verbs[action]} ${label}`, value: history.name(after.sectionId) }]
  }
  const details: ChangeDetail[] = []
  if ('homeRemoval' in after) return [{ label: `Убрал виджет «${after.homeRemoval}» с Главной` }]
  if ('homeResize' in after) {
    const width = (size: Widget['homeSize']) => size ? sizes[size] : 'Автоматически'
    details.push({ label: `Ширина «${after.title}» на Главной`, value: transition(width(before.homeSize), width(after.homeSize)) })
  }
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

function describeChart(after: ChartMeta, before: Snapshot | null, action: Action, history: History): ChangeDetail[] {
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
  return [{ label: `${verbs[action]} график «${after.title}»`, value: chartNames[after.type] }]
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

function describeStructure(after: Extract<Snapshot, { name: string }>, before: Snapshot | null,
  action: Action, kind: Entry['kind'], history: History): ChangeDetail[] {
  if (kind === 'tag' && action === 'edit' && before && 'name' in before && 'color' in before && 'color' in after) {
    const details: ChangeDetail[] = []
    if (before.name !== after.name) details.push({ label: 'Название тега', value: transition(before.name, after.name) })
    if (before.color !== after.color) details.push({ label: `Изменил цвет тега «${after.name}»` })
    return details
  }
  if (action === 'edit' && before && 'name' in before) {
    if ('columns' in after && !isDeepStrictEqual('columns' in before ? before.columns : null, after.columns)) {
      return [{ label: `Настроил столбцы таблицы «${after.name}»` }]
    }
    if (kind === 'option' && 'color' in after && after.color && 'color' in before && before.color !== after.color) {
      return [{ label: `Цвет варианта «${after.name}»`, value: transition(before.color ? boardColorNames[before.color] : '—', boardColorNames[after.color]) }]
    }
    if (kind === 'table_filter' && before.name === after.name) {
      return [{ label: `Обновил отбор «${after.name}»` }]
    }
    if ('computed' in before && 'computed' in after && before.type !== after.type) {
      return [{ label: `Вид столбца «${after.name}»`, value: transition(fieldTypeLabels[before.type], fieldTypeLabels[after.type]) }]
    }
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
    if ('inside' in after && !isDeepStrictEqual('inside' in before ? before.inside : null, after.inside)) {
      return [{ label: after.inside
        ? `Настроил показ строк внутри записи по ссылке «${after.name}»`
        : `Отключил показ строк внутри записи по ссылке «${after.name}»` }]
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
  return [{ label: `${verbs[action]} ${object[kind]} «${after.name}»${location ? ' в «' + location + '»' : ''}` }]
}

export function describeEntry(entry: Entry, history: History, timeZone: string): ChangeDetail[] {
  const { kind, parentId } = entry
  const after = kind === 'chart' && 'bindings' in entry.after ? chartMeta(entry.after) ?? entry.after : entry.after
  const before = kind === 'chart' && entry.before && 'bindings' in entry.before ? chartMeta(entry.before) ?? entry.before : entry.before
  const action = changeAction(entry)

  if ('expiresAt' in after) {
    return describeTreeEntry(after, before && 'expiresAt' in before ? before : null, action, history, timeZone)
  }
  if ('targets' in after) return describeGoal(after, before, action)
  if ('values' in after || 'sourceId' in after) return describeRecordOrLink(after, before, action, history, parentId, timeZone)
  if ('text' in after) return describeMemory(after, before, action, history)
  if ('bindings' in after) return describeWidget(after, before, action, history)
  if ('query' in after) return describeChart(after, before, action, history)
  return describeStructure(after, before, action, kind, history)
}
