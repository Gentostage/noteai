import { createHash } from 'node:crypto'
import { and, eq, or, sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import { z } from 'zod'
import type { BoardTag } from '../../shared/boards'
import { entryPreview } from '../../shared/entry-links'
import { entryTitle, type EntryPreview } from '../../shared/planner'
import { plannerTasksSchema, taskGroups, type OverdueSelection, type PlannerTasks, type TaskGroup, type TaskPage, type TaskRow } from '../../shared/planner-tasks'
import { withTransaction, type Tx } from '../db'
import { entries } from '../db/schema'
import type { ToolScope } from './agent-access'
import { entryPreviewColumns, listedEntry } from './entry-read'
import { EngineError, parse } from './errors'
import { beforePlannerToday, entryDates, isPlannerOverdue, plannerToday } from './planner-dates'
import type { QueryCalendar } from './query/events'
import { queryCalendar } from './query/filters'
import { formatDate } from './query/labels'
import { chatAccess, type ChatAccess } from './scope'

type Filter = { tag?: string, query?: string }
type SelectedEntry = { id: string, expectedVersion: number }
type PageRequest = { after?: string, limit?: number }
type Ancestor = Pick<EntryPreview, 'title' | 'preview'>
type PageRow = Omit<TaskRow, 'path'> & {
  path: Ancestor[], lane: string, priority: number, sortTime: string, assigned: Pick<BoardTag, 'name' | 'color'>[] | null
}

const cursorSchema = z.tuple([z.string(), z.int().min(0).max(1), z.string().regex(/^-?\d{1,15}(?:\.\d{1,6})?$/), z.int32(), z.uuid()])

function pageRequest(lane: string, { after, limit = 50 }: PageRequest = {}, parent?: string) {
  let cursor: z.infer<typeof cursorSchema> | undefined
  if (after) {
    try { cursor = cursorSchema.parse(JSON.parse(Buffer.from(after, 'base64url').toString('utf8'))) }
    catch { throw new EngineError('VALIDATION', 'Некорректное продолжение списка дел.') }
    if (cursor[0] !== lane) throw new EngineError('VALIDATION', 'Продолжение относится к другому списку дел.')
  }
  return { lane, parent, take: limit, after_priority: cursor?.[1], after_time: cursor?.[2], after_position: cursor?.[3], after_id: cursor?.[4] }
}

function taskVisibility(calendar: QueryCalendar, access?: ChatAccess) {
  access?.requireArea('planner')
  return and(eq(entries.area, 'planner'), listedEntry(calendar.now), access?.entryFilter())!
}

function taskFilter({ tag, query }: Filter) {
  const text = sql`${entries.title} || ' ' || ${entries.body}`
  return and(
    tag ? sql`exists (select 1 from app.tags t where not t.archived and t.id = any(${entries.tags}) and lower(t.name) = lower(${tag}))` : undefined,
    query ? or(sql`to_tsvector('russian', ${text}) @@ plainto_tsquery('russian', ${query})`,
      sql`strpos(lower(${text}), lower(${query})) > 0`) : undefined,
  )
}

export function overdueSelection(today: string, filter: Filter, items: ReadonlyArray<{ id: string, version: number }>): OverdueSelection {
  const selected: SelectedEntry[] = items.map(({ id, version }) => ({ id, expectedVersion: version }))
  selected.sort((a, b) => a.id.localeCompare(b.id))
  const revision = createHash('sha256').update(JSON.stringify(selected)).digest('hex')
  return { ...filter, today, revision }
}

export async function overdueEntries(tx: Tx, calendar: QueryCalendar, filter: Filter, access?: ChatAccess) {
  const today = plannerToday(calendar)
  const rows = await tx.select({ id: entries.id, version: entries.version }).from(entries).where(and(
    taskVisibility(calendar, access), taskFilter(filter), isPlannerOverdue(entryDates(calendar).endDay, today),
  )).orderBy(entries.id)
  return { entries: rows.map(({ id, version }) => ({ id, expectedVersion: version })), overdue: overdueSelection(today, filter, rows) }
}

const taskColumns = sql.join(Object.entries({
  ...entryPreviewColumns, updatedAt: formatDate(sql`${entries.updatedAt}`, 'datetime'),
  parentId: sql`parent.id`,
  assigned: sql`(select json_agg(json_build_object('name', t.name, 'color', t.color) order by r.pos)
    from unnest(${entries.tags}) with ordinality r(id, pos) join app.tags t on t.id = r.id where not t.archived)`,
  checkedLines: entries.checkedLines,
  lineCount: sql`case when ${entries.checkedLines} is null then 0 else
    (select count(*)::int from regexp_split_to_table(${entries.body}, E'[\\n\\r]+') line where line ~ '[^[:space:]]') end`,
}).map(([key, value]) => sql`${value} as ${sql.identifier(key)}`), sql`, `)

function taskLane(today: string, flatten: boolean, shelf: boolean) {
  if (shelf) return sql`case when expires_at is null and done is false and start_day is null then 'undated' end`
  return sql`case
    when expires_at is not null then 'quick'
    ${flatten ? sql`` : sql`when start_day is null and parent_id is not null then parent_id::text`}
    when done is true or (done is null and ${beforePlannerToday(sql`end_day`, today)}) then 'history'
    when start_day is null then 'undated'
    when overdue then 'overdue'
    when start_day <= ${today}::date then 'today'
    when start_day = ${today}::date + 1 then 'tomorrow'
    else 'later' end`
}

function readPages(tx: Tx, calendar: QueryCalendar, today: string, filter: Filter, shelf: boolean, requests: ReturnType<typeof pageRequest>[], access?: ChatAccess) {
  const dates = entryDates(calendar)
  return tx.execute<{ page: PageRow[], branches: string[], overdue: { id: string, version: number }[] }>(sql`
    with recursive visible as (
      select id, parent_id, position, important, done, done_at, updated_at, expires_at, version,
        ${dates.startDay} as start_day, ${dates.endDay} as end_day, ${dates.startAt} as first_at, ${dates.endAt} as last_at,
        (${isPlannerOverdue(dates.endDay, today)}) as overdue, (${taskFilter(filter) ?? sql`true`}) as matches
      from ${entries} where ${taskVisibility(calendar, access)}
    ), requested as (
      select r.* from json_to_recordset(${JSON.stringify(requests)}::json)
        as r(lane text, parent uuid, take integer, after_priority integer, after_time numeric, after_position integer, after_id uuid)
      where r.parent is null or exists (select 1 from visible p where p.id = r.parent)
    ), classified as (
      select id, position, important, done_at, updated_at, start_day, end_day, first_at, last_at,
        ${taskLane(today, Boolean(filter.tag || filter.query), shelf)} as lane
      from visible where matches
    ), ordered as (
      select c.id, c.position, c.lane, r.take, r.after_priority, r.after_time, r.after_position, r.after_id,
        case when c.important and c.lane not in ('history', 'quick') then 0 else 1 end as priority,
        case c.lane
          when 'history' then -extract(epoch from coalesce(done_at, last_at, (end_day + 1)::timestamp at time zone ${calendar.timeZone}, updated_at))
          when 'quick' then -extract(epoch from updated_at)
          else coalesce(extract(epoch from coalesce(first_at, start_day::timestamp at time zone ${calendar.timeZone})), 0)
        end as sort_time
      from classified c join requested r using (lane)
    ), numbered as (
      select id, lane, take, position, priority, sort_time,
        row_number() over (partition by lane order by priority, sort_time, position, id) as ordinal
      from ordered where after_id is null or (priority, sort_time, position, id) > (after_priority, after_time, after_position, after_id)
    ), page as (
      select * from numbered where ordinal <= take + 1
    ), counts as (
      select parent_id, count(*)::int as children, count(done)::int as tasks,
        count(*) filter (where done)::int as completed,
        count(*) filter (where start_day is null and expires_at is null)::int as undated
      from visible where parent_id in (select id from page) group by parent_id
    ), ancestors as (
      select p.id, v.parent_id, '[]'::jsonb as path, 0 as depth from page p join visible v using (id)
      union all
      select a.id, v.parent_id, jsonb_build_array(jsonb_build_object('title', e.title, 'preview', left(e.body, 520))) || a.path, a.depth + 1
      from ancestors a join visible v on v.id = a.parent_id join app.entries e on e.id = v.id
      where a.depth < 4
    ), paths as (
      select distinct on (id) id, path from ancestors order by id, depth desc
    ), shown as (
      select ${taskColumns}, p.lane, p.priority, p.sort_time::text as "sortTime", paths.path,
        coalesce(c.children, 0) as "childCount", coalesce(c.tasks, 0) as "taskCount",
        coalesce(c.completed, 0) as "doneCount", coalesce(c.undated, 0) as "undatedCount"
      from ${entries} join page p on p.id = ${entries.id} join paths on paths.id = p.id
      left join counts c on c.parent_id = p.id left join visible parent on parent.id = ${entries.parentId}
      order by p.lane, p.ordinal
    )
    select coalesce((select json_agg(shown) from shown), '[]'::json) as page,
      array(select parent from requested where parent is not null) as branches,
      coalesce((select json_agg(json_build_object('id', v.id, 'version', v.version)) from visible v where v.overdue and v.matches), '[]'::json) as overdue
  `)
}

export async function plannerTasks(input: unknown, {
  pool, scope, timeZone, now = new Date(),
}: { pool: Pool, scope?: ToolScope, timeZone: string, now?: Date }): Promise<PlannerTasks> {
  const { groups, expanded, shelf = false, ...filter } = parse(plannerTasksSchema, input)
  const groupKeys: readonly TaskGroup[] = shelf ? ['undated'] : taskGroups.filter(group => groups ? group in groups : group !== 'history')
  const branchKeys = filter.tag || filter.query || shelf ? [] : Object.keys(expanded ?? {})
  const requests = [
    ...groupKeys.map(group => pageRequest(group, groups?.[group])),
    ...branchKeys.map(id => pageRequest(id, expanded?.[id], id)),
  ]
  const calendar = queryCalendar(timeZone, now)
  const today = plannerToday(calendar)
  return withTransaction(pool, async (tx) => {
    const access = await chatAccess(tx, scope)
    const { rows } = await readPages(tx, calendar, today, filter, shelf, requests, access)
    const { page: items, overdue, branches } = rows[0]!
    const result: PlannerTasks = { today, overdue: overdueSelection(today, filter, overdue), overdueCount: overdue.length, groups: {}, branches: {} }
    const pages = new Map<string, TaskPage>([
      ...groupKeys.map(group => [group, result.groups[group] = { items: [] }] as const),
      ...branches.map(id => [id, result.branches[id] = { items: [] }] as const),
    ])
    const limits = new Map(requests.map(({ lane, take }) => [lane, take]))
    let previousCursor: string | undefined
    for (const { lane, priority, sortTime, path, assigned, ...row } of items) {
      const page = pages.get(lane)!
      if (page.items.length === limits.get(lane)) {
        // Лишняя строка подтверждает продолжение, курсор указывает на последнюю возвращённую.
        page.next = previousCursor
        continue
      }
      previousCursor = Buffer.from(JSON.stringify([lane, priority, sortTime, row.position, row.id])).toString('base64url')
      page.items.push({
        ...row, preview: entryPreview(row.preview), path: path.map(parent => entryTitle({ ...parent, preview: entryPreview(parent.preview) })),
        tags: assigned?.map(tag => tag.name) ?? [], ...(assigned && { tagColors: assigned.map(tag => tag.color) }),
      })
    }
    return result
  }, 'read', scope)
}
