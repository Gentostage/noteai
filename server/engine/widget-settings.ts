import { isDeepStrictEqual } from 'node:util'
import type { Query, QueryField } from '../../shared/query'
import {
  canCompareNumber, widgetBlocks, widgetMethods, type ConfigureWidget, type WidgetCommand, type WidgetInput,
  type WidgetMeta, type WidgetNumber,
} from '../../shared/widgets'
import type { Tx } from '../db'
import { eventCatalog, type EventTable } from './obligation-query'
import { historyDate } from './query/events'
import type { ChatAccess } from './scope'
import { editDefinition, invalid } from './widget-layout'

type Tables = Map<string, EventTable>
type Binding = Extract<WidgetInput, { kind: 'query' }>
type DateFilter = Extract<Query['filters'][number], { op: 'inDateRange' }>
type Edit = Extract<WidgetCommand, { op: 'edit' }>
export type NumberPlan = NonNullable<ReturnType<typeof numberPlan>>

function periodSettings(value?: DateFilter['value']): Pick<WidgetNumber, 'period' | 'customPeriod'> {
  if (!value || value.kind === 'all') return { period: 'all' }
  if (value.kind === 'thisMonth') return { period: 'month' }
  if (value.kind === 'lastDays' && (value.days === 30 || value.days === 90)) return { period: value.days === 30 ? '30' : '90' }
  const names = { today: 'Сегодня', thisWeek: 'Эта неделя', lastWeek: 'Прошлая неделя', lastMonth: 'Прошлый месяц', thisYear: 'Этот год' }
  const customPeriod = value.kind === 'lastDays' ? `Последние ${value.days} дн.`
    : value.kind === 'nextDays' ? `Следующие ${value.days} дн.` : names[value.kind]
  return { period: 'custom', customPeriod }
}

function dateSource(table: EventTable, tables: Tables, query: Query, selected?: QueryField) {
  function resolve(field: QueryField) {
    const target = field.via ? tables.get(table.fields.get(field.via)?.targetCollectionId ?? '') : table
    const date = target?.fields.get(field.fieldId)
    if (target?.meta.sectionId === table.meta.sectionId && date && !date.computed && (date.type === 'date' || date.type === 'datetime')) {
      return { field, date }
    }
  }
  if (selected) return resolve(selected)
  const local = historyDate(query, table)
  if (local) return resolve({ fieldId: local })
  if ([...table.fields.values()].some(f => f.type === 'date' || f.type === 'datetime')) return
  const dates = []
  for (const link of table.fields.values()) {
    if (!link.targetCollectionId) continue
    const target = tables.get(link.targetCollectionId)
    if (!target || target.meta.sectionId !== table.meta.sectionId) continue
    const fieldId = historyDate({ ...query, sinceLast: undefined }, target)
    const source = fieldId && resolve({ fieldId, via: link.id })
    if (source) dates.push(source)
  }
  if (dates.length === 1) return dates[0]
}

function sameMeasure(a: Query, b: Query) {
  const shape = ({ groupBy, orderBy, limit, aggregates, ...rest }: Query) => {
    const { key, ...metric } = aggregates[0]!
    return { ...rest, metric }
  }
  return b.aggregates.length === 1 && isDeepStrictEqual(shape(a), shape(b))
}

// Два источника допустимы только для числа и ряда того же показателя.
// У чужой группировки, отбора или дополнительного слота нет аналога в форме.
export function numberPlan(widget: WidgetMeta, tables: Tables) {
  const blocks = widgetBlocks(widget.root)
  const values = blocks.filter(b => b.kind === 'value')
  const lines = blocks.filter(b => b.kind === 'sparkline')
  const value = values[0]
  if (!value || values.length !== 1 || lines.length > 1 || blocks.some(b =>
    b.kind !== 'stack' && b.kind !== 'icon' && b.kind !== 'value' && b.kind !== 'sparkline'
    && !((b.kind === 'title' || b.kind === 'caption') && !b.slot))) return
  const binding = widget.bindings[value.slot]
  if (binding?.kind !== 'query') return
  const { query } = binding
  const table = tables.get(query.collectionId)
  const metric = query.aggregates[0]
  if (!table || table.meta.sectionId !== widget.sectionId || !metric || metric.op === 'relatedCount'
    || query.movements || query.aggregates.length !== 1 || query.ratios.length || query.select.length || query.offset
    || query.groupBy.length > 1 || (binding.key && binding.key !== metric.key)) return
  const group = query.groupBy[0]
  if (group && (!binding.key || query.orderBy.length !== 1 || query.orderBy[0]?.key !== group.key
    || query.orderBy[0].direction !== 'desc')) return
  if (!group && query.orderBy.length) return
  const line = lines[0]
  const series = line && widget.bindings[line.slot]
  if (line && (series?.kind !== 'query' || line.slot === value.slot || !sameMeasure(query, series.query)
    || series.query.groupBy.length !== 1 || series.query.orderBy.length > 1
    || (series.query.orderBy.length && series.query.orderBy[0]?.key !== series.query.groupBy[0]?.key)
    || (series.key && series.key !== series.query.aggregates[0]?.key))) return
  const plot = series?.kind === 'query' ? series : undefined
  const periods = query.filters.filter(f => f.op === 'inDateRange')
  const period = periods[0]
  if (periods.length > 1) return
  const axis = plot?.query.groupBy[0]
  const reference = group?.field ?? period?.field ?? axis?.field
  const date = dateSource(table, tables, query, reference)
  if ((reference && !date) || (period && !isDeepStrictEqual(period.field, reference))) return
  for (const dimension of [group, axis]) {
    if (dimension && (!isDeepStrictEqual(dimension.field, reference)
      || (dimension.period ?? (date?.date.type === 'date' ? 'day' : undefined)) !== 'day')) return
  }
  if ('field' in metric) {
    const field = table.fields.get(metric.field.fieldId)
    if (!field || metric.field.via || !widgetMethods(field, !!date).includes(metric.op)) return
  }
  const number: WidgetNumber = {
    collectionId: query.collectionId, fieldId: 'field' in metric ? metric.field.fieldId : null,
    method: group ? 'last' : metric.op, ...(group && metric.op !== 'count' && { dayMethod: metric.op }),
    ...periodSettings(period?.value), dated: !!date,
    view: value.view ?? (line ? 'line' : 'number'), comparison: !!value.comparison,
  }
  // Период или группировка иногда единственное место, где указана нужная из нескольких дат.
  const keepDate = !!reference && !plot && !isDeepStrictEqual(reference, dateSource(table, tables, query)?.field)
  return { value, number, binding, metric, table, period, date, line, plot, keepDate }
}

function changeBinding(plan: NumberPlan, binding: Binding, command: ConfigureWidget, number: WidgetNumber): Binding {
  const query = { ...binding.query }
  const key = query.aggregates[0]!.key
  const keepDate = plan.keepDate && number.method !== 'last'
  if (command.period || (keepDate && plan.number.method === 'last' && !plan.period)) {
    const filters = [...query.filters]
    const index = filters.findIndex(f => f.op === 'inDateRange')
    const period: DateFilter[] = []
    if (number.period !== 'all' || keepDate) {
      const value: DateFilter['value'] = number.period === 'all' ? { kind: 'all' }
        : number.period === 'month' ? { kind: 'thisMonth' } : { kind: 'lastDays', days: Number(number.period) }
      period.push({ op: 'inDateRange', field: plan.date!.field, value })
    }
    filters.splice(index < 0 ? filters.length : index, index < 0 ? 0 : 1, ...period)
    query.filters = filters
  }
  if (command.fieldId !== undefined || command.method) {
    const op = number.method === 'last' ? number.dayMethod ?? 'max' : number.method
    query.aggregates = number.fieldId ? [{ key, op, field: { fieldId: number.fieldId } }] : [{ key, op: 'count' }]
    if (binding === plan.binding && number.method !== plan.number.method) {
      if (number.method === 'last') {
        const day = key === 'day' ? 'date' : 'day'
        query.groupBy = [{ key: day, field: plan.date!.field, period: 'day' }]
        query.orderBy = [{ key: day, direction: 'desc' }]
        query.limit = 1
        return { ...binding, query, key }
      }
      query.groupBy = []
      query.orderBy = []
    }
  }
  return { ...binding, query }
}

export async function configureWidget(tx: Tx, widget: WidgetMeta, command: ConfigureWidget, access?: ChatAccess) {
  const { title, background, fieldId, method, period, view, comparison } = command
  const edit: Edit = { op: 'edit', sectionId: widget.sectionId, widgetId: widget.id, expectedVersion: widget.version, title }
  if (background) {
    if (widgetBlocks(widget.root).some(b => b.kind === 'chart')) {
      invalid('Для полного графика нужен нейтральный фон.', 'commands[].background, у полного графика фон закреплён')
    }
    edit.style = { background }
  }
  if (fieldId !== undefined || method || period || view || comparison !== undefined) {
    if (fieldId) await access?.field(fieldId)
    const plan = numberPlan(widget, await eventCatalog(tx, widget.sectionId))
    if (!plan) invalid('Для этой карточки нельзя изменить настройку числа.', 'commands[].widgetId, настройка числа недоступна')
    const { value, number: original, binding, line, plot } = plan
    const number = {
      ...original, fieldId: fieldId === undefined ? original.fieldId : fieldId,
      method: method ?? (fieldId === null ? 'count' : original.method), period: period ?? original.period,
    }
    const field = number.fieldId && plan.table.fields.get(number.fieldId)
    if (number.fieldId ? !field || !widgetMethods(field, number.dated, number.dayMethod).includes(number.method)
      : number.method !== 'count' && !(number.method === 'last' && number.dated)) {
      invalid('Выберите доступный числовой столбец и способ расчёта этой таблицы.', 'commands[], несовместимые поле и способ расчёта')
    }
    if (!number.dated && (period || (view && view !== 'number'))) {
      invalid('Для периода и графика нужна однозначная дата.',
        period ? 'commands[].period, нужна однозначная дата' : 'commands[].view, нужна однозначная дата')
    }
    if (comparison && !canCompareNumber(number)) {
      invalid('Для сравнения выберите период или последнее значение.', 'commands[].comparison, нужен период или последнее значение')
    }
    if (fieldId !== undefined || method || period) {
      edit.bindings = { [value.slot]: changeBinding(plan, binding, command, number) }
      if (line && plot) edit.bindings[line.slot] = changeBinding(plan, plot, command, number)
    }
    const props = {
      ...(view && { view }),
      ...(comparison !== undefined ? { comparison } : original.comparison && !canCompareNumber(number) && { comparison: false }),
    }
    if (Object.keys(props).length) edit.patches = [{ op: 'set', id: value.id, props }]
  }
  return { title: title ?? widget.title, ...editDefinition(widget, edit) }
}
