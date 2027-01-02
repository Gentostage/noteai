import { and, inArray, sql, type SQL } from 'drizzle-orm'
import type { Pool } from 'pg'
import { z } from 'zod'
import type { Plan } from '../../shared/commands'
import type { GoalRange } from '../../shared/goal-period'
import type { GoalDetail, GoalPoint, GoalView, PeriodGoalView } from '../../shared/goals'
import { withTransaction, type Tx } from '../db'
import { collections, fields, type Change, type GoalSnapshot } from '../db/schema'
import type { ToolScope } from './agent-access'
import { isCurrentGoal, isPeriodGoal, measureCurrentGoals, type PeriodGoal } from './current-goals'
import { formulaCatalog } from './formula-records'
import { EngineError, parse } from './errors'
import { excludeMarkers, previewColumns, previewLabels, type PreviewRow } from './event-preview'
import { goalPeriods, lastInstant } from './goal-period'
import { getGoal, goalSnapshots } from './goals'
import { table } from './names'
import { eventCatalog, type EventTable } from './obligation-query'
import { aggregateCall, prepareAggregate } from './query/aggregates'
import { goalRows } from './query/computed'
import { refreshBoundary, throughNow, registerClock, type QueryCalendar } from './query/events'
import { compileFilter, queryCalendar } from './query/filters'
import { formatDate } from './query/labels'
import { baseAlias, QuerySource } from './query/source'
import { compileTableFilter } from './query/table-filter'
import { chatAccess } from './scope'

type Context = { pool: Pool, timeZone?: string, now?: Date, scope?: ToolScope }
type Tables = Map<string, EventTable>

// Для значений, детализации и итогов периода действуют одинаковые исключения.
export async function actionSource(
  tx: Tx, catalog: Tables, item: EventTable, calendar: QueryCalendar, ordinary?: SQL,
) {
  const { meta } = item
  const source = new QuerySource(tx, meta, catalog)
  const dateId = meta.event?.dateFieldId
  const date = dateId ? await source.resolve({ fieldId: dateId }) : undefined
  const filters = [sql`NOT ${baseAlias}.deleted`, ...await source.excludeMarked(catalog)]
  if (ordinary) filters.push(ordinary)
  if (date) {
    registerClock(calendar, meta.id, date.metadata.id, date.metadata.type)
    filters.push(sql`${date.value} <= ${throughNow(date.metadata.type, calendar)}`)
  }
  return { source, filters, date }
}

async function measure(goal: PeriodGoal, range: GoalRange, source: QuerySource, calendar: QueryCalendar) {
  const query = goalRows(goal.query)
  const aggregate = await prepareAggregate(query.aggregates[0]!, source, 0, query.magnitude)
  const filters: SQL[] = []
  if (aggregate.currency) filters.push(sql`${aggregate.currency} = ${goal.currency}`)
  if (aggregate.value) filters.push(sql`${aggregate.value} IS NOT NULL`)
  const at = range.to && !range.daysLeft && query.filters.some(f => f.op === 'inDateRange')
    ? lastInstant(range.to, calendar.timeZone) : calendar.now
  for (const filter of query.filters) {
    const field = await source.resolve(filter.field)
    filters.push(compileFilter(field, filter, at, calendar.timeZone))
  }
  return { aggregate, filters }
}

type Reading = { index: number, goal: PeriodGoal, range: GoalRange, target: string }
type Value = Pick<GoalPoint, 'current' | 'remaining' | 'over' | 'percent' | 'met'> & { index: number }

function readings(goals: PeriodGoal[], calendar: QueryCalendar, periods: number) {
  const result: Reading[] = []
  const now = new Date(calendar.now)
  for (const goal of goals) {
    for (const range of goalPeriods(goal.period, calendar.timeZone, now, periods)) {
      const target = goal.targets.findLast(t => !range.to || t.from <= range.to)!.amount
      result.push({ index: result.length, goal, range, target })
    }
  }
  return result
}

// Разные отборы одной таблицы становятся FILTER в одном SELECT. Разворачиваем
// массив уже после агрегирования, чтобы число целей не умножало строки источника.
async function measureTable(
  tx: Tx, catalog: Tables, item: EventTable, calendar: QueryCalendar, requests: Reading[], ordinary?: SQL,
) {
  const { source, filters } = await actionSource(tx, catalog, item, calendar, ordinary)
  const metrics: SQL[] = []
  for (const { goal, range } of requests) {
    const metric = await measure(goal, range, source, calendar)
    const dates = await compileTableFilter(range, item, source, calendar.timeZone)
    const where = and(...metric.filters, ...dates)
    const value = aggregateCall(metric.aggregate)
    metrics.push(sql`coalesce(${value} ${where ? sql`FILTER (WHERE ${where})` : sql``}, 0)::numeric`)
  }
  return sql`SELECT indices AS index, trim_scale(actual)::text AS current,
      trim_scale(greatest(0, target - actual))::text AS remaining,
      trim_scale(greatest(0, actual - target))::text AS over,
      CASE WHEN target = 0 THEN CASE WHEN actual > 0 OR NOT upper_limit THEN 100 ELSE 0 END
        ELSE round(least(100, greatest(0, actual * 100 / target)), 2) END::float8 AS percent,
      CASE WHEN upper_limit THEN actual <= target ELSE actual >= target END AS met
    FROM (
      SELECT ARRAY[${sql.join(metrics, sql`, `)}] AS totals
      FROM ${table(item.meta.id)} AS ${baseAlias} ${sql.join(source.joins, sql` `)}
      WHERE ${and(...filters)}
    ) summary CROSS JOIN LATERAL unnest(totals, ${sql.param(requests.map(r => r.index))}::int[],
      ${sql.param(requests.map(r => r.target))}::numeric[],
      ${sql.param(requests.map(r => r.goal.direction === 'atMost'))}::boolean[]
    ) AS amounts(actual, indices, target, upper_limit)`
}

export async function measurePeriodGoals(tx: Tx, goals: PeriodGoal[], calendar: QueryCalendar, periods = 1, tables?: Tables): Promise<PeriodGoalView[]> {
  if (!goals.length) return []
  const catalog = tables ?? calendar.page?.tables ?? await eventCatalog(tx, [...new Set(goals.map(g => g.sectionId))])
  const ordinary = excludeMarkers(catalog)
  const requests = readings(goals, calendar, periods)
  const statements: SQL[] = []
  for (const [id, group] of Map.groupBy(requests, r => r.goal.query.collectionId)) {
    const item = catalog.get(id)
    if (!item) throw new EngineError('DEPENDENCY', 'Таблица цели недоступна.')
    statements.push(await measureTable(tx, catalog, item, calendar, group, ordinary.get(id)))
  }
  const { rows } = await tx.execute<Value>(sql.join(statements, sql` UNION ALL `))
  return rows.sort((a, b) => a.index - b.index).map(({ index, ...value }) => {
    const { goal, range, target } = requests[index]!
    const { id, sectionId, name, period, direction, version, currency, unit, query: { collectionId, aggregate } } = goal
    return { id, sectionId, collectionId, name, aggregate, period, direction, version, unit, currency, range, target, ...value }
  })
}

async function measureGoals(tx: Tx, goals: GoalSnapshot[], calendar: QueryCalendar): Promise<GoalView[]> {
  const formulas = goals.filter(isCurrentGoal)
  if (!formulas.length) return measurePeriodGoals(tx, goals.filter(isPeriodGoal), calendar)
  const tables = calendar.page?.tables ?? await eventCatalog(tx, [...new Set(goals.map(g => g.sectionId))])
  // Не оставляем на календаре планы каталога после записи. Снимки до и после
  // одного плана могут включать разные таблицы и определения столбцов.
  const page = { ...calendar, page: calendar.page ?? { tables, catalog: formulaCatalog(tables) } }
  const current = await measureCurrentGoals(tx, formulas, page)
  const periods = await measurePeriodGoals(tx, goals.filter(isPeriodGoal), page)
  const views = new Map([...periods, ...current].map(goal => [goal.id, goal]))
  return goals.map(goal => views.get(goal.id)!)
}

export async function pageGoals(tx: Tx, sectionIds: string[], calendar: QueryCalendar) {
  return measureGoals(tx, await goalSnapshots(tx, sectionIds), calendar)
}

function isSameError(previous: GoalView | undefined, error: string) {
  return previous?.kind === 'current' && previous.error === error
}

// Сравниваем итог, а не только новую строку. Так учитывается и удаление,
// и уход из отбора, и изменение значения по ссылке на другую таблицу.
export async function planGoalFeedback(tx: Tx, commands: Plan, timeZone: string, now: Date, scope?: ToolScope) {
  const sourceIds = commands.flatMap(c => 'collectionId' in c && c.collectionId && !c.collectionId.startsWith('$')
    && ['createRecord', 'updateRecord', 'deleteRecord', 'asTransfer', 'fulfill', 'allocate'].includes(c.op) ? [c.collectionId] : [])
  // Отметка меняет строку владельца. В команде есть только ID его вычисляемого столбца.
  const marked = commands.flatMap(c => c.op === 'markValue' && !c.fieldId.startsWith('$') ? [c.fieldId] : [])
  if (marked.length) {
    const owners = await tx.selectDistinct({ id: fields.collectionId }).from(fields).where(inArray(fields.id, marked))
    sourceIds.push(...owners.map(row => row.id))
  }
  const settings = commands.some(c => c.op === 'createGoal' || c.op === 'setGoalTarget')
  return goalFeedback(tx, sourceIds, timeZone, now, scope, settings)
}

export async function goalFeedback(tx: Tx, sourceIds: string[], timeZone: string, now: Date, scope?: ToolScope, settings = false) {
  if (!sourceIds.length && !settings) return
  const sections = !sourceIds.length ? [] : scope?.sectionId ? [scope.sectionId] :
    (await tx.selectDistinct({ id: collections.sectionId }).from(collections)
      .where(inArray(collections.id, sourceIds))).map(s => s.id)
  const calendar = queryCalendar(timeZone, now)
  const before = new Map((await pageGoals(tx, sections, calendar)).map(g => [g.id, g]))
  if (!before.size && !settings) return
  return async (changes: Change[]) => {
    const receipt = changes.find(c => c.kind === 'record' || c.kind === 'goal')
    if (!receipt) return
    const configured = new Set<string>()
    for (const { kind, after } of changes) {
      if (kind !== 'goal' || !('targets' in after) || after.archived) continue
      configured.add(after.id)
      sections.push(after.sectionId)
    }
    const active = await goalSnapshots(tx, [...new Set(sections)])
    const goals = await measureGoals(tx, active.filter(g => before.has(g.id) || configured.has(g.id)), calendar)
    const changed = goals.filter(g => configured.has(g.id) || before.get(g.id)?.current !== g.current
      || (g.kind === 'current' && g.error && !isSameError(before.get(g.id), g.error)))
    // Как у formulaChange, повтор clientId получает те же числа даже после новых изменений.
    if (changed.length) receipt.after.goalResults = changed
  }
}

export function listGoals({ pool, sectionId, scope, timeZone = 'UTC', now = new Date() }: Context & { sectionId?: string }) {
  return withTransaction(pool, async tx => {
    const access = await chatAccess(tx, scope)
    if (sectionId) access?.section(sectionId)
    const id = sectionId ?? access?.sectionId
    return measureGoals(tx, await goalSnapshots(tx, id ? [id] : undefined), queryCalendar(timeZone, now))
  }, 'read')
}

const detailSchema = z.strictObject({ goalId: z.uuid().toLowerCase(), offset: z.int().nonnegative().default(0) })
const pageSize = 40

export function readGoal(input: unknown, { pool, timeZone = 'UTC', now = new Date(), scope }: Context): Promise<GoalDetail> {
  const request = parse(detailSchema, input)
  return withTransaction(pool, async tx => {
    const calendar = queryCalendar(timeZone, now)
    const goal = await getGoal(tx, request.goalId, await chatAccess(tx, scope))
    if ('kind' in goal.query) {
      const [current] = await measureCurrentGoals(tx, [{ ...goal, query: goal.query }], calendar)
      return { goal: current!, records: [], history: [], ...await refreshBoundary(tx, calendar) }
    }
    const catalog = await eventCatalog(tx, goal.sectionId)
    const periodGoal = { ...goal, query: goal.query }
    const history = await measurePeriodGoals(tx, [periodGoal], calendar, 5, catalog)
    const current = history[0]!
    const item = catalog.get(current.collectionId)!
    const { date, source, filters } = await actionSource(tx, catalog, item, calendar, excludeMarkers(catalog).get(item.meta.id))
    const metric = await measure(periodGoal, current.range, source, calendar)
    filters.push(...metric.filters, ...await compileTableFilter(current.range, item, source, calendar.timeZone))
    const preview = previewColumns(item, catalog)
    const instant = date ? formatDate(date.value, date.metadata.type === 'date' ? 'date' : 'datetime') : sql`NULL`
    const amount = metric.aggregate.value
    const { rows } = await tx.execute<PreviewRow & { date: string | null, value: string | null }>(sql`
      SELECT ${baseAlias}.id, ${item.meta.id}::text AS "collectionId", ${preview.cells} AS cells,
        ${instant} AS date, ${amount ? sql`(${amount})::text` : sql`NULL`} AS value
      FROM ${table(item.meta.id)} AS ${baseAlias} ${preview.joins} ${sql.join(source.joins, sql` `)}
      WHERE ${and(...filters)}
      ORDER BY ${date ? sql`${date.value} DESC,` : sql``} ${baseAlias}.created_at DESC, ${baseAlias}.id
      LIMIT ${pageSize + 1} OFFSET ${request.offset}
    `)
    const labels = previewLabels(rows, catalog)
    const records = rows.slice(0, pageSize).map(({ id, date, value }) =>
      ({ id, label: labels.get(id)!, date: date ?? undefined, value: value ?? undefined }))
    return {
      goal: current, history: history.reverse().map(({ range, current, target, remaining, over, percent, met }) =>
        ({ range, current, target, remaining, over, percent, met })),
      records, ...(rows.length > pageSize && { nextOffset: request.offset + pageSize }),
      ...await refreshBoundary(tx, calendar),
    }
  }, 'read')
}
