import { parseDate, type CalendarDate } from '@internationalized/date'
import { sql } from 'drizzle-orm'
import { formatCell } from '../../shared/format'
import type { GoalRange } from '../../shared/goal-period'
import type { CurrentGoalQuery, CurrentGoalView, GoalQuery } from '../../shared/goals'
import type { WidgetCell } from '../../shared/widgets'
import type { Tx } from '../db'
import type { GoalSnapshot } from '../db/schema'
import { EngineError } from './errors'
import { readFormulaValues } from './formula-values'
import { localDay } from './goal-period'
import type { QueryCalendar } from './query/events'

export type CurrentGoal = GoalSnapshot & { query: CurrentGoalQuery }
export type PeriodGoal = GoalSnapshot & { query: GoalQuery }
export function isCurrentGoal(goal: GoalSnapshot): goal is CurrentGoal {
  return 'kind' in goal.query
}
export function isPeriodGoal(goal: GoalSnapshot): goal is PeriodGoal {
  return !isCurrentGoal(goal)
}

export function currentNumber(cell: WidgetCell | EngineError, currency?: string | null) {
  if (cell instanceof EngineError) throw cell
  const { value, column } = cell
  if (value === null || value === undefined) return null
  if (typeof value === 'string' || typeof value === 'number') return String(value)
  if (typeof value === 'object' && 'currency' in value) {
    if (currency !== undefined && currency !== value.currency) {
      throw new EngineError('MIXED_CURRENCIES', 'Валюта результата отличается от валюты цели.')
    }
    return value.amount
  }
  throw new EngineError('VALIDATION', formatCell(value, column))
}

function distance(from: CalendarDate, to: CalendarDate) {
  return to.calendar.toJulianDay(to) - from.calendar.toJulianDay(from)
}

// Срок включает указанную дату. Неполный месяц делим на длину именно
// оставшегося календарного месяца, отсчитывая месяцы от сегодняшнего дня.
function interval(today: CalendarDate, due?: string): {
  range: GoalRange, length?: number, duration?: number, period?: 'week' | 'month'
} {
  if (!due) return { range: {} }
  const last = parseDate(due)
  const daysLeft = distance(today, last) + 1
  if (daysLeft < 1) return { range: { to: due } }
  const range = { to: due, daysLeft }
  if (daysLeft <= 7) return { range }
  if (last.compare(today.add({ months: 1 })) <= 0) return { range, length: 7, duration: daysLeft, period: 'week' as const }
  let months = (last.year - today.year) * 12 + last.month - today.month
  if (last.compare(today.add({ months })) < 0) months--
  const from = today.add({ months })
  const length = distance(from, today.add({ months: months + 1 })) || from.calendar.getDaysInMonth(from)
  return { range, length, duration: months * length + distance(from, last) + 1, period: 'month' as const }
}

type Progress = Pick<CurrentGoalView, 'remaining' | 'over' | 'percent' | 'met'> & { index: number, rate: string | null }

export async function measureCurrentGoals(tx: Tx, goals: CurrentGoal[], calendar: QueryCalendar, prepared?: WidgetCell[]) {
  if (!goals.length) return []
  const cells = prepared ?? await readFormulaValues(tx, goals.map(g => ({ sectionId: g.sectionId, binding: g.query.binding })), calendar)
  const today = parseDate(localDay(calendar.timeZone, new Date(calendar.now)))
  const inputs = goals.map(({ query: { due, start }, currency, direction, targets }, index) => {
    const { range, length, duration, period } = interval(today, due)
    if (range.daysLeft) calendar.clocks.set('goalDue', sql`SELECT NULL::timestamptz AS instant`)
    let current = null
    let error
    try { current = currentNumber(cells[index]!, currency) }
    catch (e) {
      if (!(e instanceof EngineError) || ['BUSY', 'DATABASE'].includes(e.code)) throw e
      error = e.message
    }
    return { current, error, index, range, length, duration, period, start: start ?? '0', target: targets[0]!.amount, down: direction === 'atMost' }
  })
  // И расстояния, и дроби считаются в numeric одним запросом на все цели страницы.
  const { rows } = await tx.execute<Progress>(sql`
    WITH amounts AS (
      SELECT *, CASE WHEN down THEN current - target ELSE target - current END AS rest,
        CASE WHEN down THEN start - target ELSE target END AS span
      FROM jsonb_to_recordset(${JSON.stringify(inputs)}::jsonb) AS a(
        index int, current numeric, start numeric, target numeric, down boolean, length int, duration int)
    )
    SELECT index, coalesce(rest <= 0, false) AS met,
      CASE WHEN rest IS NOT NULL THEN trim_scale(greatest(rest, 0))::text END AS remaining,
      CASE WHEN rest IS NOT NULL THEN trim_scale(greatest(-rest, 0))::text END AS over,
      CASE WHEN rest IS NULL THEN 0 WHEN rest <= 0 THEN 100 WHEN span <= 0 THEN 0
        ELSE round(greatest(0, (span - rest) * 100 / span), 2) END::float8 AS percent,
      CASE WHEN rest > 0 AND duration IS NOT NULL
        THEN trim_scale(round(rest * length / duration, greatest(2, scale(rest))))::text END AS rate
    FROM amounts ORDER BY index`)
  return rows.map(({ index, rate, ...progress }): CurrentGoalView => {
    const { id, sectionId, name, version, currency, unit, direction, query: { start, due } } = goals[index]!
    const { current, error, range, period, target } = inputs[index]!
    return {
      id, sectionId, name, version, currency, unit, direction, target, range, current, ...progress,
      kind: 'current', period: 'all', ...(due && { due }), ...(start && { start }), ...(error && { error }),
      ...(period && rate && { pace: { period, amount: rate } }),
    }
  })
}
