import { parseDate, startOfWeek } from '@internationalized/date'
import { formulaFields } from '../../../shared/formula'
import type { CellValue, QueryResult } from '../../../shared/model'
import type { Query } from '../../../shared/query'
import { singleNumberCell, type WidgetCell, type WidgetInput, type WidgetView } from '../../../shared/widgets'
import type { Tx } from '../../db'
import { logFailure } from '../../log'
import { EngineError } from '../errors'
import { goalPeriods, lastInstant, localDay } from '../goal-period'
import { eventCatalog, type EventTable } from '../obligation-query'
import { executeQueryBatch } from '../query/batch'
import { computedQuery, type RowQuery } from '../query/computed'
import { historyDate, type QueryCalendar } from '../query/events'
import type { ChatAccess } from '../scope'
import type { WidgetFormulaPlan } from './formula'

type Tables = Map<string, EventTable>
type Measure = { value: string, currency?: string }
type Part = { query: Query, key: string, current: Measure, recordId?: string, values?: CellValue[] }
type Card = { view: WidgetView, parts: Part[], plan?: WidgetFormulaPlan, cell: WidgetCell }
type Request = { query: Query, access: ChatAccess, parts: Part[] }

export function measure(value: CellValue | undefined): Measure | undefined {
  if (typeof value === 'string' || typeof value === 'number') return { value: String(value) }
  if (value && typeof value === 'object' && 'amount' in value) return { value: value.amount, currency: value.currency }
}

function source(binding: WidgetInput, cell: WidgetCell): Part | undefined {
  const current = measure(cell.value)
  if (!current) return
  const key = cell.column.key
  if (binding.kind === 'query' && binding.query.aggregates.length) {
    const { query } = binding
    // Порядок групп может меняться, а у связанных счётчиков нет собственной границы времени.
    if (query.groupBy.length || query.aggregates.some(agg => agg.op === 'relatedCount')) return
    return { query, key, current }
  }
  // Сворачиваем в общий запрос лишь выборки одного объекта без дополнительного отбора.
  if (binding.kind === 'query' && (binding.query.filters.length || binding.query.timeline
    || binding.query.sinceLast || binding.query.excludeMarked || binding.query.movements)) return
  const record = binding.kind === 'record' ? binding : binding.query
  const recordId = 'recordId' in record ? record.recordId : record.recordIds?.length === 1 && record.recordIds[0]
  const field = 'recordId' in record ? record : record.select.find(s => s.key === key)?.field
  if (!recordId || !field?.fieldId || ('via' in field && field.via)) return
  return {
    key: 'value', recordId, current,
    query: {
      collectionId: record.collectionId, select: [{ key: 'value', field: { fieldId: field.fieldId } }],
      filters: [], groupBy: [], aggregates: [], ratios: [], orderBy: [], limit: 1000,
    },
  }
}

function collect(views: WidgetView[], formulas: WidgetFormulaPlan[]) {
  const plans = Map.groupBy(formulas, plan => plan.view)
  const cards: Card[] = []
  for (const view of views) {
    const cell = singleNumberCell(view)
    if (!cell || view.errors[cell.slot]) continue
    const binding = view.bindings[cell.slot]
    if (!binding) continue
    if (binding.kind === 'formula') {
      const plan = plans.get(view)?.find(plan => plan.slot === cell.slot)
      if (!plan?.names.length) continue
      const parts = plan.names.map((name, i) => source(binding.inputs[name]!, plan.cells[i]!))
      if (parts.every(p => p !== undefined)) cards.push({ view, parts, plan, cell })
    }
    else {
      const part = source(binding, cell)
      if (part) cards.push({ view, parts: [part], cell })
    }
  }
  return cards
}

function requestsFor(cards: Card[], access: Map<string, ChatAccess>) {
  const requests = new Map<string, Request>()
  for (const { view, parts } of cards) {
    for (const part of parts) {
      const key = view.sectionId + JSON.stringify(part.query)
      const request = requests.get(key) ?? { query: part.query, access: access.get(view.sectionId)!, parts: [] as Part[] }
      request.parts.push(part)
      requests.set(key, request)
    }
  }
  for (const { query, parts } of requests.values()) {
    if (parts[0]!.recordId) query.recordIds = [...new Set(parts.map(part => part.recordId!))]
  }
  return [...requests.values()]
}

// Формула допускает константы и своды, в том числе по ссылкам. У обычного
// вводимого числа нет известного значения на конец прошлой недели.
function inputs(query: Query, fields: EventTable['fields']) {
  if (query.aggregates.length) return [query]
  const seen = new Set<string>()
  const rows: RowQuery[] = []
  function add(id: string): boolean {
    if (seen.has(id)) return true
    seen.add(id)
    const computed = fields.get(id)?.computed
    if (!computed) return false
    if ('op' in computed) return formulaFields(computed).every(ref => add(ref.fieldId))
    rows.push(computedQuery(computed))
    return true
  }
  return add(query.select[0]!.field.fieldId) ? rows : []
}

function periodStart(query: RowQuery, dateFieldId: string, calendar: QueryCalendar, today: string) {
  let start = ''
  for (const filter of query.filters) {
    if (filter.field.via || filter.field.fieldId !== dateFieldId) continue
    let day = ''
    if (filter.op === 'inDateRange') {
      const { timeZone, now } = calendar
      const range = filter.value
      switch (range.kind) {
        case 'today':
        case 'nextDays': return today
        case 'lastDays': day = parseDate(today).subtract({ days: range.days - 1 }).toString(); break
        case 'thisWeek': day = goalPeriods('week', timeZone, new Date(now))[0]!.from!; break
        case 'thisMonth': day = goalPeriods('month', timeZone, new Date(now))[0]!.from!; break
        case 'thisYear': day = goalPeriods('year', timeZone, new Date(now))[0]!.from!; break
        case 'lastWeek': day = goalPeriods('week', timeZone, new Date(now), 2)[1]!.from!; break
        case 'lastMonth': day = goalPeriods('month', timeZone, new Date(now), 2)[1]!.from!; break
      }
    }
    else if ((filter.op === 'gte' || filter.op === 'gt' || filter.op === 'eq') && typeof filter.value === 'string') {
      if (filter.value.length === 10) day = parseDate(filter.value).add({ days: filter.op === 'gt' ? 1 : 0 }).toString()
      else day = localDay(calendar.timeZone, new Date(filter.value))
    }
    if (day > start) start = day
  }
  return start
}

function schedule(card: Card, fields: EventTable['fields'], tables: Tables, calendar: QueryCalendar, today: string) {
  let start = ''
  for (const part of card.parts) {
    const sources = inputs(part.query, fields)
    if (!sources.length) return
    for (const row of sources) {
      const item = tables.get(row.collectionId)
      if (!item || item.meta.sectionId !== card.view.sectionId || row.timeline === 'future') return
      const dateId = historyDate(row, item)
      if (!dateId) return
      const from = periodStart(row, dateId, calendar, today)
      if (!card.plan && from && start && from !== start) return
      // Общий отрезок начинается, когда уже начались все периоды.
      if (from > start) start = from
    }
  }
  const last = parseDate(today)
  if (!start) {
    const monday = startOfWeek(last, 'ru-RU', 'mon')
    const days = Array.from({ length: 7 }, (_, index) => monday.subtract({ weeks: 6 - index, days: 1 }).toString())
    return [...days, today]
  }
  const first = parseDate(start)
  const span = last.compare(first)
  if (span < 2) return
  const steps = Math.min(span, 11)
  return Array.from({ length: steps + 1 }, (_, i) => first.add({ days: Math.round(span * i / steps) }).toString())
}

function normal(value: string) {
  return value.includes('.') ? value.replace(/0+$/, '').replace(/\.$/, '') : value
}

export function setCardHistory(view: WidgetView, value: CellValue | undefined, days: string[], values: CellValue[]) {
  const current = measure(value)
  if (!current) return
  const points: NonNullable<WidgetView['sparkline']> = []
  for (const [i, raw] of values.entries()) {
    if (!points.length && raw == null) continue
    const point = measure(raw)
    if (!point || point.currency !== current.currency) return
    points.push({ date: days[i]!, value: point.value })
  }
  const end = points.at(-1)
  if (!end || points.length < 3 || end.date !== days.at(-1) || normal(end.value) !== normal(current.value)) return
  if (points.every(point => normal(point.value) === normal(current.value))) return
  end.value = current.value
  view.sparkline = points
}

function distribute(result: QueryResult, parts: Part[], days: string[]) {
  const byId = parts[0]!.recordId ? Map.groupBy(result.rows, row => row.id) : undefined
  for (const part of parts) {
    const { key, recordId, current } = part
    const rows = recordId ? byId?.get(recordId) : result.rows
    if (!rows || rows.length !== days.length) continue
    const values = rows.map(row => row[key] ?? null)
    const last = measure(values.at(-1))
    if (!last || normal(last.value) !== normal(current.value)) continue
    if (values.some(value => value != null && (!measure(value) || measure(value)?.currency !== current.currency))) continue
    part.values = values
  }
}

export async function fillCardHistory(
  tx: Tx, views: WidgetView[], calendar: QueryCalendar, access: Map<string, ChatAccess>, formulas: WidgetFormulaPlan[],
) {
  const cards = collect(views, formulas)
  if (!cards.length) return
  const tables = calendar.page?.tables ?? await eventCatalog(tx, [...access.keys()])
  const today = localDay(calendar.timeZone, new Date(calendar.now))
  const fields = new Map([...tables.values()].flatMap(table => [...table.fields]))
  const batches = new Map<string, { days: string[], cards: Card[] }>()
  for (const card of cards) {
    const days = schedule(card, fields, tables, calendar, today)
    if (!days) continue
    const key = days.join()
    const batch = batches.get(key) ?? { days, cards: [] as Card[] }
    batch.cards.push(card)
    batches.set(key, batch)
  }
  for (const { days, cards } of batches.values()) {
    const requests = requestsFor(cards, access)
    const ends = days.map(day => day === today ? calendar.now : lastInstant(day, calendar.timeZone))
    // Невозможность рассчитать историю не должна скрывать текущий показатель.
    try {
      const results = await tx.transaction(part => executeQueryBatch(part, {
        ...calendar, clocks: new Map(), series: { tables, days, ends },
      }, requests))
      for (const [i, result] of results.entries()) {
        if (!(result instanceof EngineError)) distribute(result, requests[i]!.parts, days)
      }
      for (const { view, parts, plan, cell } of cards) {
        if (!parts.every(part => part.values)) continue
        if (plan) {
          // Отсутствие известной точки нельзя заполнить через firstOf.
          const rows = days.map((_, i) => {
            const values = parts.map(part => part.values![i] ?? null)
            return values.includes(null) ? undefined : values
          })
          plan.history = { days, rows }
        }
        else setCardHistory(view, cell.value, days, parts[0]!.values!)
      }
    }
    catch (error) { logFailure('история карточек', error) }
  }
}
