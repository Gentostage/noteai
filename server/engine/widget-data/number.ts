import { parseDate } from '@internationalized/date'
import { sql } from 'drizzle-orm'
import type { QueryResult } from '../../../shared/model'
import type { Query } from '../../../shared/query'
import { canCompareNumber, widgetCell, type WidgetView } from '../../../shared/widgets'
import type { Tx } from '../../db'
import { localDay } from '../goal-period'
import { column, table } from '../names'
import { comparison } from '../period-summary'
import { executeQueryBatch } from '../query/batch'
import { registerClock, type QueryCalendar } from '../query/events'
import { calculateExpressions } from '../query/number-batch'
import type { ChatAccess } from '../scope'
import type { NumberPlan } from '../widget-settings'
import { measure } from './history'

type Filter = Query['filters'][number]
type Dated = NumberPlan & { date: NonNullable<NumberPlan['date']> }
type Listener = (result: QueryResult) => void
type Request = { query: Query, access: ChatAccess, listeners: Listener[] }

function daily(plan: Dated, query: Query): Query {
  const key = query.groupBy[0]?.key ?? (plan.metric.key === 'day' ? 'date' : 'day')
  const filters: Filter[] = [...query.filters, { op: 'isNotNull', field: plan.date.field }]
  if ('field' in plan.metric) filters.push({ op: 'isNotNull', field: plan.metric.field })
  return {
    ...query, filters, groupBy: [{ key, field: plan.date.field, period: 'day' }],
    orderBy: [{ key, direction: 'desc' }], limit: 100,
  }
}

export function numberQuery(plan: NumberPlan, saved: Query, calendar: QueryCalendar, plot = false): Query {
  const { date, number, period } = plan
  if (!date) return saved
  const comparing = number.comparison && canCompareNumber(number)
  const last = number.method === 'last'
  const query = { ...saved }
  if (comparing && !query.sinceLast) query.excludeMarkers = true
  const { field, date: meta } = date
  if (last || plot || number.period !== 'all') {
    registerClock(calendar, meta.collectionId, meta.id, meta.type, 'value/' + meta.id)
  }
  if ((comparing || last || plot) && query.timeline !== 'future'
    && period?.value.kind !== 'nextDays' && query.timeline !== 'all') {
    const value = meta.type === 'date' ? localDay(calendar.timeZone, new Date(calendar.now)) : calendar.now
    query.filters = [...query.filters, { field, op: 'lte', value }]
  }
  if (plot || last) {
    const days = daily({ ...plan, date }, query)
    return { ...days, limit: plot ? Math.min(saved.limit, 100) : saved.limit }
  }
  return query
}

// В течение дня в равную часть прошлого месяца могут войти новые строки.
// Общая граница кеша Главной должна учитывать и эту местную дату.
function previousClock({ date: { date } }: Dated, calendar: QueryCalendar, day: string, through: string) {
  const key = `comparison/${date.id}/${day}`
  if (calendar.clocks.has(key)) return
  const at = column(date.id)
  const time = sql`(${at} AT TIME ZONE ${calendar.timeZone})`
  const instant = sql`((${calendar.now}::timestamptz AT TIME ZONE ${calendar.timeZone})::date + ${time}::time)
    AT TIME ZONE ${calendar.timeZone}`
  calendar.clocks.set(key, sql`SELECT min(${instant}) AS instant FROM ${table(date.collectionId)}
    WHERE NOT deleted AND ${at} > ${through}::timestamptz AND ${time}::date = ${day}::date
      AND (${instant}) > ${calendar.now}::timestamptz`)
}

function previousPeriod(plan: Dated, calendar: QueryCalendar) {
  const range = plan.period?.value
  if (!range || range.kind === 'all') return
  const { field, date } = plan.date
  const { timeZone } = calendar
  const now = new Date(calendar.now)
  const midnight = (day: string) => date.type === 'date' ? day : parseDate(day).toDate(timeZone).toISOString()
  const filters: Filter[] = []
  if (range.kind === 'lastDays' || range.kind === 'nextDays') {
    const end = parseDate(localDay(timeZone, now)).subtract({ days: range.kind === 'lastDays' ? range.days - 1 : 0 })
    filters.push({ field, op: 'gte', value: midnight(end.subtract({ days: range.days }).toString()) },
      { field, op: 'lt', value: midnight(end.toString()) })
    return { filters, label: `к прошлым ${range.days} дням` }
  }
  const periods = { today: 'day', thisWeek: 'week', lastWeek: 'week', thisMonth: 'month', lastMonth: 'month', thisYear: 'year' } as const
  const period = periods[range.kind]
  const { previous } = comparison({ period, previous: range.kind === 'lastWeek' || range.kind === 'lastMonth' }, timeZone, now)
  filters.push({ field, op: 'gte', value: midnight(previous.from) })
  if (date.type === 'datetime' && previous.through) {
    filters.push({ field, op: 'lte', value: previous.through })
    previousClock(plan, calendar, previous.to, previous.through)
  }
  else filters.push({ field, op: 'lt', value: midnight(parseDate(previous.to).add({ days: 1 }).toString()) })
  const labels = { day: 'ко вчерашнему', week: 'к прошлой неделе', month: 'к прошлому месяцу', year: 'к прошлому году' }
  return { filters, label: labels[period] }
}

function previousQuery(view: WidgetView, plan: Dated, calendar: QueryCalendar) {
  const { query } = plan.binding
  const filters = query.filters.filter(f => f.op !== 'inDateRange') as Filter[]
  const base = { ...query, filters, ...(!query.sinceLast && { excludeMarkers: true }) }
  if (plan.number.method === 'last') {
    const day = view.data[plan.value.slot]?.rows[0]?.[query.groupBy[0]!.key]
    if (typeof day !== 'string') return
    const { field, date } = plan.date
    filters.push({ field, op: 'lt', value: date.type === 'date' ? day : parseDate(day).toDate(calendar.timeZone).toISOString() })
    return { query: { ...daily(plan, base), limit: 1 }, label: 'к прошлому' }
  }
  const previous = previousPeriod(plan, calendar)
  if (previous) return { query: { ...base, filters: [...filters, ...previous.filters] }, label: previous.label }
}

function setPoints(view: WidgetView, result: QueryResult, query: Query, currency?: string) {
  const key = query.groupBy[0]!.key
  const metric = query.aggregates[0]!.key
  const points = []
  for (const row of result.rows) {
    const date = row[key]
    const point = measure(row[metric])
    if (typeof date !== 'string' || !point || point.currency !== currency) return
    points.push({ date, value: point.value })
  }
  if (points.length) view.sparkline = points.reverse()
}

export async function fillNumberDetails(
  tx: Tx, plans: Map<WidgetView, NumberPlan>, calendar: QueryCalendar, access: Map<string, ChatAccess>,
) {
  const requests = new Map<string, Request>()
  const comparisons: { view: WidgetView, inputs: string[], label: string }[] = []
  for (const [view, plan] of plans) {
    const { date, value, number, line, plot, binding, metric } = plan
    if (!date || view.errors[value.slot]) continue
    const current = measure(widgetCell(view, value.slot)?.value)
    if (!current) continue
    const dated = { ...plan, date }
    function request(query: Query, done: Listener) {
      const key = view.sectionId + '/' + JSON.stringify(query)
      const other = requests.get(key)
      if (other) other.listeners.push(done)
      else requests.set(key, { query, access: access.get(view.sectionId)!, listeners: [done] })
    }
    if (number.view !== 'number') {
      if (line && plot) {
        const result = view.data[line.slot]
        if (result) setPoints(view, result, plot.query, current.currency)
      }
      else {
        const query = numberQuery(plan, { ...binding.query, limit: 100 }, calendar, true)
        request(query, result => setPoints(view, result, query, current.currency))
      }
    }
    if (!number.comparison || !canCompareNumber(number)) continue
    const previous = previousQuery(view, dated, calendar)
    if (!previous) continue
    request(previous.query, result => {
      const prior = measure(result.rows[0]?.[metric.key])
      if (!prior || prior.currency !== current.currency || (metric.op === 'count' && prior.value === '0')) return
      comparisons.push({ view, inputs: [current.value, prior.value], label: previous.label })
    })
  }
  const batch = [...requests.values()]
  const results = await executeQueryBatch(tx, calendar, batch)
  for (const [i, job] of batch.entries()) {
    const result = results[i]!
    if (result instanceof Error) continue
    for (const done of job.listeners) done(result)
  }
  const differences = await calculateExpressions(tx, comparisons.map(({ inputs }) => ({
    inputs, expression: { op: 'subtract', left: { op: 'input', index: 0 }, right: { op: 'input', index: 1 } },
  })))
  for (const [i, { view, label }] of comparisons.entries()) {
    const difference = differences[i]
    if (typeof difference === 'string') view.comparison = { difference, label }
  }
}
