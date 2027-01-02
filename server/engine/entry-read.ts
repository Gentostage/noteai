import { and, desc, eq, gt, isNotNull, isNull, lte, or, sql } from 'drizzle-orm'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'
import type { Pool } from 'pg'
import { z } from 'zod'
import { entryFileTokens, entryPreview } from '../../shared/entry-links'
import {
  entryLines, findEntriesSchema, type CardDetails, type EntryDetail, type EntryPage, type EntryPreview,
  type NotebookPage, type NotebookPageItem, type NotebookTag, type NotebookTree,
} from '../../shared/planner'
import { db, withTransaction, type Tx } from '../db'
import { entries } from '../db/schema'
import { resolveFiles } from '../files'
import type { ToolScope } from './agent-access'
import { EngineError, parse } from './errors'
import { entryRelations, readRelatedEntries } from './entry-links'
import { chatAccess, scopeViolation } from './scope'

type Context = { pool: Pool, timeZone?: string, now?: Date, scope?: ToolScope }

export function activeEntry(t: { archived: AnyPgColumn, expiresAt: AnyPgColumn }, now: string) {
  return and(eq(t.archived, false), or(isNull(t.expiresAt), gt(t.expiresAt, now)))!
}

export function listedEntry(now: string) {
  return and(activeEntry(entries, now), isNull(entries.shelvedAt))!
}

export function archiveUntil(timeZone: string) {
  return sql`((${entries.expiresAt} AT TIME ZONE ${timeZone}) + interval '30 days') AT TIME ZONE ${timeZone}`
}

function instant(t: AnyPgColumn) {
  return sql<string | null>`to_char(${t} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`
}

export const entryPreviewColumns = {
  area: entries.area, folder: entries.folder, pinned: entries.pinned, important: entries.important, updatedAt: entries.updatedAt,
  id: entries.id, parentId: entries.parentId, position: entries.position,
  title: entries.title, preview: sql<string>`left(${entries.body}, 520)`.mapWith(entryPreview),
  labelSectionId: entries.labelSectionId, done: entries.done, reminder: entries.reminder,
  startDate: entries.startDate, endDate: entries.endDate,
  startAt: instant(entries.startAt), endAt: instant(entries.endAt),
  expiresAt: instant(entries.expiresAt), version: entries.version,
}

export function countedEntries(tx: Tx, now: string) {
  return tx.select({
    parentId: entries.parentId,
    childCount: sql<number>`count(*)::int`.as('child_count'),
    taskCount: sql<number>`count(${entries.done})::int`.as('task_count'),
    doneCount: sql<number>`count(*) filter (where ${entries.done})::int`.as('done_count'),
  }).from(entries).where(and(isNotNull(entries.parentId), listedEntry(now)))
    .groupBy(entries.parentId).as('child_totals')
}

export function entryCounts(totals: ReturnType<typeof countedEntries>) {
  return {
    childCount: sql<number>`coalesce(${totals.childCount}, 0)`,
    taskCount: sql<number>`coalesce(${totals.taskCount}, 0)`,
    doneCount: sql<number>`coalesce(${totals.doneCount}, 0)`,
  }
}

function expiredEntry(now: string, timeZone: string) {
  return and(eq(entries.archived, false), lte(entries.expiresAt, now), sql`${archiveUntil(timeZone)} > ${now}::timestamptz`)
}

const entryTagNames = sql<string[]>`array(select t.name from unnest(${entries.tags}) with ordinality r(id, pos)
  join app.tags t on t.id = r.id where not t.archived order by r.pos)`

const entryDetails = sql<Partial<CardDetails> | null>`case when ${entries.area} = 'boards' and not ${entries.folder} then
  json_build_object('dueDate', ${entries.dueDate}, 'shelved', ${entries.shelvedAt} is not null,
    'tags', ${entryTagNames})
  when cardinality(${entries.tags}) > 0 then json_build_object('tags', ${entryTagNames})
  end`

function preview({ card, ...item }: EntryPreview & { card?: Partial<CardDetails> | null }): EntryPreview {
  return card ? { ...item, ...card } : item
}

export function entryPreviews(tx: Tx, now: string, withTags = false) {
  const totals = countedEntries(tx, now)
  return tx.select({
    ...entryPreviewColumns, ...entryCounts(totals), ...(withTags && { card: entryDetails }),
    checkedLines: entries.checkedLines,
    lineCount: sql<number>`case when ${entries.checkedLines} is null then 0 else
      (select count(*)::int from regexp_split_to_table(${entries.body}, E'[\\n\\r]+') line where line ~ '[^[:space:]]') end`,
  }).from(entries).leftJoin(totals, eq(totals.parentId, entries.id))
}

const notebookOrder = [desc(entries.folder), sql`${entries.title} collate app.notebook_title`, entries.id]

export async function readNotebookTree({ pool, scope }: Context): Promise<NotebookTree> {
  return withTransaction(pool, async (tx) => {
    const access = await chatAccess(tx, scope)
    access?.requireArea('notes')
    const items = await tx.select({
      id: entries.id, parentId: entries.parentId, folder: entries.folder, title: entries.title, version: entries.version,
      pinned: entries.pinned,
    }).from(entries).where(and(eq(entries.area, 'notes'), eq(entries.archived, false), access?.entryFilter()))
      .orderBy(...notebookOrder)
    return { items: items.map(({ pinned, ...item }) => pinned ? { ...item, pinned } : item) }
  }, 'read')
}

export async function readNotebookPage(limit: number, { pool }: Pick<Context, 'pool'>, tag?: string): Promise<NotebookPage> {
  const tagId = tag === undefined ? undefined : parse(z.uuid().toLowerCase(), tag)
  const activeNotes = sql`area = 'notes' and not folder and not archived`
  const notes = sql`select id, parent_id, title, version, pinned, tags, coalesce(edited_at, updated_at) as edited_at
    from app.entries where ${activeNotes}`
  const shown = tagId ? sql`
    ${notes} and ${tagId}::uuid = any(tags) and exists (select 1 from app.tags where id = ${tagId} and not archived)
    order by pinned desc, edited_at desc, id limit ${limit + 1}
  ` : sql`
    ${notes} and pinned
    union all
    (${notes} and not pinned order by edited_at desc, id limit ${limit + 1})
  `
  const { rows: [page] } = await db(pool).execute<{ items: NotebookPageItem[], tags: NotebookTag[] }>(sql`
    with shown as (${shown}), used_tags as (
      select distinct assigned.id from app.entries cross join lateral unnest(tags) as assigned(id)
      where ${activeNotes} and cardinality(tags) > 0
    )
    select coalesce((
      select json_agg(json_build_object(
        'id', n.id, 'title', n.title, 'version', n.version, 'pinned', n.pinned, 'folderName', p.title,
        'editedAt', to_char(n.edited_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'tags', array(select t.id from unnest(n.tags) with ordinality r(id, pos)
          join app.tags t on t.id = r.id where not t.archived order by r.pos)
      ) order by n.pinned desc, n.edited_at desc, n.id)
      from shown n left join app.entries p on p.id = n.parent_id
    ), '[]') as items, coalesce((
      select json_agg(json_build_object('id', t.id, 'name', t.name, 'color', t.color) order by lower(t.name), t.id)
      from used_tags u join app.tags t on t.id = u.id where not t.archived
    ), '[]') as tags`)
  const items = page!.items.map(({ tags, ...item }) => tags?.length ? { ...item, tags } : item)
  const pinned = (tagId ? items.slice(0, limit) : items).filter(item => item.pinned)
  const end = tagId ? limit : pinned.length + limit
  return { pinned, recent: items.slice(pinned.length, end), more: items.length > end, tags: page!.tags }
}

export async function findEntries(input: unknown, { pool, timeZone = 'UTC', now = new Date(), scope }: Context): Promise<EntryPage> {
  const filter = parse(findEntriesSchema, input)
  const { query, tag, from, to, labelSectionId, parentId, state, list, offset, limit } = filter
  const at = now.toISOString()
  return withTransaction(pool, async (tx) => {
    const access = await chatAccess(tx, scope)
    const taggedArea = access?.entryArea ?? (access?.entrySection ? 'planner' : 'boards')
    const area = filter.area ?? (tag ? taggedArea : filter.folder && access?.entryArea !== 'boards' ? 'notes' : access?.entryArea ?? (scope ? undefined : 'planner'))
    if (area) access?.requireArea(area)
    if (filter.folder && area !== 'boards') access?.requireArea('notes')
    if (labelSectionId !== undefined) access?.entryLabel(labelSectionId)
    if (parentId) await access?.entry(parentId, 'parentId')
    const text = sql`${entries.title} || ' ' || ${entries.body}`
    const archive = area === 'boards' && list === 'archive'
    const start = area === 'boards' ? entries.dueDate : sql`coalesce(${entries.startDate}, (${entries.startAt} AT TIME ZONE ${timeZone})::date)`
    const end = area === 'boards' ? entries.dueDate : sql`coalesce(${entries.endDate}, (${entries.endAt} AT TIME ZONE ${timeZone})::date, ${start})`
    const order = archive ? [desc(entries.shelvedAt)] : list === 'quick' || list === 'archive' ? [desc(entries.updatedAt)]
      : query && area === 'notes' ? [desc(sql`lower(${entries.title}) = lower(${query})`)] : []
    const items = await entryPreviews(tx, at, true).where(and(
      archive ? and(activeEntry(entries, at), isNotNull(entries.shelvedAt)) : list === 'archive' ? expiredEntry(at, timeZone) : listedEntry(at),
      access?.entryFilter(), area ? eq(entries.area, area) : undefined,
      tag ? sql`exists (select 1 from app.tags t where not t.archived and t.id = any(${entries.tags}) and lower(t.name) = lower(${tag}))` : undefined,
      filter.folder === undefined ? undefined : eq(entries.folder, filter.folder),
      state === 'note' ? eq(entries.folder, false) : undefined,
      list === 'quick' ? isNotNull(entries.expiresAt) : list === 'tree' ? isNull(entries.expiresAt) : undefined,
      labelSectionId === null ? isNull(entries.labelSectionId) : labelSectionId ? eq(entries.labelSectionId, labelSectionId) : undefined,
      parentId === null ? isNull(entries.parentId) : parentId ? eq(entries.parentId, parentId) : undefined,
      state === 'note' ? isNull(entries.done) : state ? eq(entries.done, state === 'done') : undefined,
      query ? or(sql`to_tsvector('russian', ${text}) @@ plainto_tsquery('russian', ${query})`,
        sql`strpos(lower(${text}), lower(${query})) > 0`) : undefined,
      from ? sql`${end} >= ${from}::date` : undefined, to ? sql`${start} <= ${to}::date` : undefined,
    )).orderBy(...order, ...area === 'notes' ? notebookOrder : [entries.position, entries.id])
      .offset(offset).limit(limit + 1)
    return { items: items.slice(0, limit).map(preview), more: items.length > limit }
  }, 'read')
}

export async function readEntry(id: string, { pool, timeZone = 'UTC', now = new Date(), scope }: Context): Promise<EntryDetail> {
  const entryId = parse(z.uuid().toLowerCase(), id)
  const at = now.toISOString()
  return withTransaction(pool, async (tx) => {
    const access = await chatAccess(tx, scope)
    const totals = countedEntries(tx, at)
    const [row] = await tx.select({
      ...entryPreviewColumns, ...entryCounts(totals), card: entryDetails,
      checkedLines: entries.checkedLines, body: entries.body, createdBy: entries.createdBy, doneAt: instant(entries.doneAt),
      related: entries.related, template: entries.template,
    }).from(entries).leftJoin(totals, eq(totals.parentId, entries.id)).where(and(
      eq(entries.id, entryId), access?.entryFilter(), or(activeEntry(entries, at), expiredEntry(at, timeZone)),
    ))
    if (!row) {
      if (access?.sectionId) scopeViolation()
      throw new EngineError('NOT_FOUND', 'Запись не найдена или удалена.')
    }
    const { related: relatedIds, card, template, ...entry } = row
    const path: EntryDetail['path'] = []
    if (entry.parentId) {
      const { rows } = await tx.execute<{ id: string, title: string, label: string | null }>(sql`
        with recursive path as (
          select id, parent_id, title, label_section_id, 1 as depth from app.entries where id = ${entry.parentId} and not archived
          union all
          select e.id, e.parent_id, e.title, e.label_section_id, p.depth + 1 from app.entries e join path p on e.id = p.parent_id
          where not e.archived and p.depth < 5
        )
        select id, title, label_section_id as label from path order by depth desc`)
      for (const row of rows) {
        access?.entryLabel(row.label)
        path.push({ id: row.id, title: row.title })
      }
    }
    const children = entry.childCount ? await entryPreviews(tx, at, true)
      .where(and(eq(entries.parentId, entryId), access?.entryFilter(), listedEntry(at)))
      .orderBy(...entry.area === 'notes' ? notebookOrder : [entries.position, entries.id]) : []
    const relations = scope || entry.folder ? { links: [], backlinks: [] } : await entryRelations(tx, entryId, at)
    const related = entry.area === 'boards' && !entry.folder ? await readRelatedEntries(tx, relatedIds, at) : undefined
    const files = scope || entry.folder || entry.expiresAt || entry.checkedLines
      ? [] : await resolveFiles(tx, entryFileTokens(entry.body).map(token => token.name))
    return { entry: { ...entry, ...card, ...(!scope && template && { template }), lineCount: entry.checkedLines ? entryLines(entry.body).length : 0 },
      path, children: children.map(preview), files, ...relations,
      ...(related && { related }) }
  }, 'read')
}
