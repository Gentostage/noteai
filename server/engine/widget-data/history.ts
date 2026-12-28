import { parseDate, startOfWeek } from '@internationalized/date'
import { formulaFields } from '../../../shared/formula'
import type { CellValue, QueryResult } from '../../../shared/model'
import type { Query } from '../../../shared/query'
import { singleNumberCell, type WidgetView } from '../../../shared/widgets'
import type { Tx } from '../../db'
import { logFailure } from '../../log'
import { EngineError } from '../errors'
import { goalPeriods, lastInstant, localDay } from '../goal-period'
import { eventCatalog, type EventTable } from '../obligation-query'
import { executeQueryBatch } from '../query/batch'
import { computedQuery, type RowQuery } from '../query/computed'
import { historyDate, type QueryCalendar } from '../query/events'
import type { ChatAccess } from '../scope'

type Tables = Map<string, EventTable>
type Measure = { value: string, currency?: string }
type Card = { view: WidgetView, key: string, current: Measure, recordId?: string }
type Request = { query: Query, access: ChatAccess, cards: Card[] }

function measure(value: CellValue | undefined): Measure | undefined {
  if (typeof value === 'string' || typeof value === 'number') return { value: String(value) }
  if (value && typeof value === 'object' && 'amount' in value) return { value: value.amount, currency: value.currency }
}

function collect(views: WidgetView[], access: Map<string, ChatAccess>) {
  const requests = new Map<string, Request>()
  for (const view of views) {
    const cell = singleNumberCell(view)
    if (!cell || view.errors[cell.slot]) continue
    const binding = view.bindings[cell.slot]
    const current = measure(cell.value)
    if (!binding || !current) continue
    const card: Card = { view, current, key: cell.column.key }
    let query: Query
    if (binding.kind === 'query' && binding.query.aggregates.length) {
      query = binding.query
      // Порядок групп может меняться, а у связанных счётчиков нет собственной границы времени.
      if (query.groupBy.length || query.aggregates.some(agg => agg.op === 'relatedCount')) continue
    }
    else {
      // Сворачиваем в общий запрос лишь выборки одного объекта без дополнительного отбора.
      if (binding.kind === 'query' && (binding.query.filters.length || binding.query.timeline
        || binding.query.sinceLast || binding.query.excludeMarked || binding.query.movements)) continue
      const source = binding.kind === 'record' ? binding : binding.query
      const recordId = 'recordId' in source ? source.recordId : source.recordIds?.length === 1 && source.recordIds[0]
      const field = 'recordId' in source ? source : source.select.find(s => s.key === card.key)?.field
      if (!recordId || !field?.fieldId || ('via' in field && field.via)) continue
      card.recordId = recordId
      card.key = 'value'
      query = {
        collectionId: source.collectionId, select: [{ key: card.key, field: { fieldId: field.fieldId } }],
        filters: [], groupBy: [], aggregates: [], ratios: [], orderBy: [], limit: 1000,
      }
    }
    const key = view.sectionId + JSON.stringify(query)
    const request = requests.get(key) ?? { query, access: access.get(view.sectionId)!, cards: [] as Card[] }
    request.cards.push(card)
    requests.set(key, request)
  }
  for (const { query, cards } of requests.values()) {
    if (cards[0]!.recordId) query.recordIds = [...new Set(cards.map(card => card.recordId!))]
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

function schedule(request: Request, sources: RowQuery[], tables: Tables, calendar: QueryCalendar, today: string) {
  if (!sources.length) return
  let start = ''
  for (const row of sources) {
    const item = tables.get(row.collectionId)
    if (!item || item.meta.sectionId !== request.access.sectionId || row.timeline === 'future') return
    const dateId = historyDate(row, item)
    if (!dateId) return
    const from = periodStart(row, dateId, calendar, today)
    if (from && start && from !== start) return
    if (from) start = from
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

function distribute(result: QueryResult, cards: Card[], days: string[]) {
  const byId = cards[0]!.recordId ? Map.groupBy(result.rows, row => row.id) : undefined
  for (const { view, key, current, recordId } of cards) {
    const rows = recordId ? byId?.get(recordId) : result.rows
    if (!rows || rows.length !== days.length) continue
    const points: NonNullable<WidgetView['sparkline']> = []
    for (const [i, row] of rows.entries()) {
      if (!points.length && row[key] == null) continue
      const point = measure(row[key])
      if (!point || point.currency !== current.currency) break
      points.push({ date: days[i]!, value: point.value })
    }
    const end = points.at(-1)
    if (!end || points.length < 3 || end.date !== days.at(-1) || normal(end.value) !== normal(current.value)) continue
    if (points.every(point => normal(point.value) === normal(current.value))) continue
    end.value = current.value
    view.sparkline = points
  }
}

export async function fillCardHistory(tx: Tx, views: WidgetView[], calendar: QueryCalendar, access: Map<string, ChatAccess>) {
  const requests = collect(views, access)
  if (!requests.length) return
  const tables = calendar.page?.tables ?? await eventCatalog(tx, [...access.keys()])
  const today = localDay(calendar.timeZone, new Date(calendar.now))
  const fields = new Map([...tables.values()].flatMap(table => [...table.fields]))
  const batches = new Map<string, { days: string[], requests: Request[] }>()
  for (const request of requests) {
    const days = schedule(request, inputs(request.query, fields), tables, calendar, today)
    if (!days) continue
    const key = days.join()
    const batch = batches.get(key) ?? { days, requests: [] as Request[] }
    batch.requests.push(request)
    batches.set(key, batch)
  }
  for (const { days, requests } of batches.values()) {
    const ends = days.map(day => day === today ? calendar.now : lastInstant(day, calendar.timeZone))
    // Невозможность рассчитать историю не должна скрывать текущий показатель.
    try {
      const results = await tx.transaction(part => executeQueryBatch(part, {
        ...calendar, clocks: new Map(), series: { tables, days, ends },
      }, requests))
      for (const [i, result] of results.entries()) {
        if (!(result instanceof EngineError)) distribute(result, requests[i]!.cards, days)
      }
    }
    catch (error) { logFailure('история карточек', error) }
  }
}
