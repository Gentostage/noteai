import { and, desc, eq, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm'
import type { Pool } from 'pg'
import { entryPreview } from '../../shared/entry-links'
import { formatCell } from '../../shared/format'
import { matchHelpTopics } from '../../shared/help'
import { entryTitle, type EntryArea } from '../../shared/planner'
import { searchSchema, type SearchPage, type SearchRecord, type SearchResult } from '../../shared/search'
import { withTransaction, type Tx } from '../db'
import { entries, type Field } from '../db/schema'
import { readHelpContent } from '../help/content'
import { activeEntry } from './entry-read'
import { parse } from './errors'
import { previewFieldLabel } from './event-preview'
import { table } from './names'
import { eventCatalog, type EventTable } from './obligation-query'
import { formatDate } from './query/labels'
import { baseAlias } from './query/source'

type Context = { pool: Pool, timeZone: string, now?: Date }
type Filter = ReturnType<typeof searchSchema.parse>

function fold(value: string | SQLWrapper) {
  return sql`translate(lower(${value}), 'ё', 'е')`
}

function match(value: SQLWrapper, query: SQL) {
  return sql`strpos(${fold(value)}, ${query})`
}

// strpos и substring считают символы, поэтому границы работают и для Unicode.
function excerpt(value: SQLWrapper, position: SQL, query: SQL) {
  const start = sql`greatest(${position} - 40, 1)`
  const length = sql`char_length(${query}) + 80`
  return sql`(case when ${start} > 1 then '…' else '' end
    || trim(substring(${value} from ${start} for ${length}))
    || case when char_length(${value}) >= ${start} + ${length} then '…' else '' end)`
}

function page<T>(items: T[], limit: number): SearchPage<T> {
  return { items: items.slice(0, limit), more: items.length > limit }
}

function foldTitle(text: string) {
  return text.toLowerCase().replaceAll('ё', 'е')
}

const wordMarker = '\u0001'
const headlineOptions = `MaxFragments=1, MinWords=4, MaxWords=12, StartSel=${wordMarker}, StopSel=""`

function wordExcerpt(headline: string | null) {
  if (!headline) return undefined
  const at = headline.indexOf(wordMarker)
  if (at < 0) return undefined

  // В узкой строке без подсветки найденное слово должно остаться на виду.
  const before = headline.slice(0, at)
  const after = Array.from(headline.slice(at).replaceAll(wordMarker, ''))
  const prefix = before.length <= 12 ? before : '…' + before.slice(-12).replace(/^\S*\s*/, '')
  return (prefix + after.slice(0, 120).join('')).trim() + (after.length > 120 ? '…' : '')
}

async function searchEntries(tx: Tx, area: EntryArea, filter: Filter, timeZone: string, now: Date) {
  const query = fold(filter.query)
  const text = sql`${entries.title} || ' ' || ${entries.body}`
  const combinedMatch = match(text, query)
  const bodyMatch = match(entries.body, query)
  const words = sql`plainto_tsquery('russian', ${filter.query})`
  // При отборе нужны все слова, а для фрагмента — любое из найденных в теле.
  const anyWord = sql`replace((${words})::text, ' & ', ' | ')::tsquery`
  // У быстрой заметки без заголовка в списке видна первая непустая строка.
  const firstLine = sql`substring(left(${entries.body}, 180) from '[^[:space:]][^\r\n]*')`
  const visibleTitle = sql`coalesce(nullif(${entries.title}, ''), btrim(${firstLine}), '')`
  const bodyAfterTitle = sql`case when ${entries.title} <> '' or ${firstLine} is null then ${entries.body}
    else substring(${entries.body} from strpos(${entries.body}, ${firstLine}) + char_length(${firstLine})) end`
  const titleMatch = match(visibleTitle, query)
  const rank = sql`case when ${fold(visibleTitle)} = ${query} then 3
    when ${titleMatch} > 0 then 2 when ${bodyMatch} > 0 then 1 else 0 end`
  const date = sql`coalesce(${entries.startDate}, (${entries.startAt} at time zone ${timeZone})::date,
    ${entries.endDate}, (${entries.endAt} at time zone ${timeZone})::date)`
  const rows = await tx.select({
    id: entries.id, parentId: entries.parentId, title: entries.title,
    ...(area === 'boards' && {
      board: sql<{ boardId: string, boardTitle: string }>`(select json_build_object('boardId', b.id, 'boardTitle', b.title)
        from app.entries c join app.entries b on b.id = c.parent_id where c.id = app.entries.parent_id)`,
    }),
    preview: sql<string>`case when ${entries.title} = '' then left(${entries.body}, 520) else '' end`,
    snippet: sql<string | null>`case when ${titleMatch} > 0 then null
      when ${bodyMatch} > 0 then ${excerpt(entries.body, bodyMatch, query)}
      when ${combinedMatch} > 0 then ${excerpt(entries.body, sql`1`, query)} end`,
    headline: sql<string | null>`case when ${titleMatch} = 0 and ${combinedMatch} = 0 and ${entries.body} <> ''
      then ts_headline('russian', ${bodyAfterTitle}, ${anyWord}, ${headlineOptions}) end`,
    date: sql<string | null>`${formatDate(date, 'date')}`, done: sql<boolean>`${entries.done} is true`,
  }).from(entries).where(and(eq(entries.area, area), eq(entries.folder, false), activeEntry(entries, now.toISOString()),
    or(sql`${combinedMatch} > 0`, sql`to_tsvector('russian', ${text}) @@ ${words}`)))
    .orderBy(sql`${entries.done} is true`, desc(rank), desc(entries.updatedAt), entries.id)
    .offset(filter.offset).limit(filter.limit + 1)

  const folded = foldTitle(filter.query)
  return rows.map(({ id, title, preview, snippet, headline, ...fields }) => {
    const name = entryTitle({ title, preview: entryPreview(preview) })
    const context = snippet ?? wordExcerpt(headline)
    return {
      id, title: name, ...fields,
      ...(context && !foldTitle(name).includes(folded) && { excerpt: context }),
    }
  })
}

type SearchColumn = { field: Field, value: SQL, searchable: boolean }
type TableHit = Omit<SearchRecord, 'title'> & { title: string | null, formatField: string | null, snippet: string | null }

function searchColumns(collection: EventTable, catalog: Map<string, EventTable>, joins: SQL[]) {
  const { meta, fields } = collection
  const columns = new Map<string, SearchColumn>()
  for (const field of [...fields.values()].sort((a, b) => a.position - b.position)) {
    if (field.computed) continue
    const searchable = ['text', 'choice', 'link'].includes(field.type)
    if (!searchable && field.id !== meta.titleFieldId && field.type !== 'date' && field.type !== 'datetime') continue
    const target = field.targetCollectionId && catalog.get(field.targetCollectionId)
    const targetTitle = target && target.meta.sectionId === meta.sectionId && target.meta.titleFieldId
      ? target.fields.get(target.meta.titleFieldId) : undefined
    const title = targetTitle && ['text', 'choice'].includes(targetTitle.type) ? targetTitle : undefined
    const label = previewFieldLabel(field, columns.size, joins, title)
    if (label) columns.set(field.id, { field, value: label, searchable })
  }
  return columns
}

function resultTitle(collection: EventTable, columns: Map<string, SearchColumn>) {
  const { titleFieldId, event } = collection.meta
  const fields = [...columns.values()]
  const explicit = titleFieldId ? columns.get(titleFieldId) : undefined
  const dates = fields.filter(({ field }) => field.type === 'date' || field.type === 'datetime')
  const texts = fields.filter(({ field }) => field.type === 'text')
  const choices = fields.filter(({ field }) => field.type === 'choice')
  // В списке запасная подпись зависит от заполненности текущей страницы.
  // Для общего поиска используем роли и порядок столбцов, одинаковые на всех страницах.
  const eventLabels = fields.filter(({ field }) => field.type === 'link' || field.type === 'choice')
    .sort((a, b) => Number(b.field.id === event?.labelFieldId) - Number(a.field.id === event?.labelFieldId))
  const eventDates = event?.dateFieldId ? dates.filter(({ field }) => field.id === event.dateFieldId) : dates
  const candidates = event
    ? new Set([explicit?.searchable ? explicit : undefined, ...texts, ...eventLabels, ...eventDates])
    : new Set([explicit, ...dates, ...choices, ...texts])
  const titles = [...candidates].flatMap(candidate => candidate ? [{
    value: sql`nullif(btrim(${candidate.value}), '')`,
    formatField: candidate.searchable ? sql`NULL::uuid` : sql`${candidate.field.id}::uuid`,
  }] : [])
  if (event?.transfer) {
    const from = columns.get(event.transfer.fromFieldId)?.value
    const to = columns.get(event.transfer.toFieldId)?.value
    if (from && to) titles.unshift({
      value: sql`nullif(btrim(${from}), '') || ' → ' || nullif(btrim(${to}), '')`, formatField: sql`NULL::uuid`,
    })
  }
  if (!titles.length) return sql`select NULL::text as title, NULL::uuid as format_field`
  return sql`select coalesce(${sql.join(titles.map(({ value }) => value), sql`, `)}) as title,
    case ${sql.join(titles.map(({ value, formatField }) => sql`when ${value} is not null then ${formatField}`), sql` `)} end as format_field`
}

function searchTable(collection: EventTable, catalog: Map<string, EventTable>) {
  const joins: SQL[] = []
  const columns = searchColumns(collection, catalog, joins)
  const searchable = [...columns.values()].filter(item => item.searchable)
  if (!searchable.length) return

  const { id, sectionId, name } = collection.meta
  const query = sql`term.query`
  const titleMatch = match(sql`heading.title`, query)
  const valueMatch = match(sql`cell.value`, query)
  const values = searchable.map(({ field, value }, i) => sql`(${i}::int, ${field.name}::text, ${value})`)
  return sql`select ${baseAlias}.id, heading.title, heading.format_field as "formatField",
      ${sectionId}::uuid as "sectionId", ${id}::uuid as "collectionId", ${name}::text as "collectionName",
      matched.snippet, ${baseAlias}.created_at,
      case when heading.format_field is null and ${fold(sql`heading.title`)} = ${query} then 2
        when heading.format_field is null and ${titleMatch} > 0 then 1 else 0 end as rank
    from ${table(id)} as ${baseAlias}
    cross join term
    ${sql.join(joins, sql` `)}
    cross join lateral (${resultTitle(collection, columns)}) as heading
    left join lateral (
      select cell.name || ': ' || ${excerpt(sql`cell.value`, valueMatch, query)} as snippet
      from (values ${sql.join(values, sql`, `)}) as cell(position, name, value)
      where (heading.format_field is not null or coalesce(${titleMatch}, 0) = 0) and ${valueMatch} > 0
      order by cell.position limit 1
    ) as matched on true
    where not ${baseAlias}.deleted
      and ((heading.format_field is null and ${titleMatch} > 0) or matched.snippet is not null)`
}

function formatRecordTitle(value: string, field: Field, timeZone: string) {
  if (field.type === 'money') {
    const [amount, currency] = value.split(' ')
    if (amount && currency) return formatCell({ amount, currency }, field, timeZone)
  }
  return formatCell(field.type === 'boolean' ? value === 'true' : value, field, timeZone)
}

async function searchRecords(tx: Tx, filter: Filter, timeZone: string) {
  const catalog = await eventCatalog(tx)
  const tables = [...catalog.values()].flatMap(collection => searchTable(collection, catalog) ?? [])
  if (!tables.length) return page<SearchRecord>([], filter.limit)

  const query = sql`term.query`
  const title = sql`hits.title`
  const { rows } = await tx.execute<TableHit>(sql`
    with term as (select ${fold(filter.query)} as query)
    select id, case when char_length(${title}) <= 400 then ${title}
      when rank > 0 then ${excerpt(title, match(title, query), query)}
      else left(${title}, 399) || '…' end as title,
      "formatField", "sectionId", "collectionId", "collectionName", snippet
    from (${sql.join(tables, sql` union all `)}) as hits cross join term
    order by rank desc, created_at desc, "collectionId", id
    limit ${filter.limit + 1} offset ${filter.offset}`)
  return page(rows.map(({ title, formatField, snippet, ...record }) => {
    const field = formatField ? catalog.get(record.collectionId)?.fields.get(formatField) : undefined
    return { ...record, title: title && field ? formatRecordTitle(title, field, timeZone) : title ?? 'Запись',
      ...(snippet && { excerpt: snippet }) }
  }), filter.limit)
}

export async function search(input: unknown, { pool, timeZone, now = new Date() }: Context): Promise<SearchResult> {
  const filter = parse(searchSchema, input)
  const result: SearchResult = {}
  if (!filter.group || filter.group === 'help') {
    const topics = matchHelpTopics(readHelpContent().articles, filter.query)
    result.help = page(topics.slice(filter.offset).map(({ slug, title }) => ({ slug, title })), filter.limit)
    if (filter.group === 'help') return result
  }
  return withTransaction(pool, async (tx) => {
    const { group, limit } = filter
    if (!group || group === 'notes') {
      const rows = await searchEntries(tx, 'notes', filter, timeZone, now)
      result.notes = page(rows.map(({ date: _date, done: _done, ...note }) => note), limit)
    }
    if (!group || group === 'planner') {
      const rows = await searchEntries(tx, 'planner', filter, timeZone, now)
      result.planner = page(rows.map(({ parentId: _parentId, ...task }) => task), limit)
    }
    if (!group || group === 'cards') {
      const rows = await searchEntries(tx, 'boards', filter, timeZone, now)
      result.cards = page(rows.map(({ id, title, excerpt, board }) => ({ id, title, excerpt, ...board! })), limit)
    }
    if (!group || group === 'records') result.records = await searchRecords(tx, filter, timeZone)
    return result
  }, 'read')
}
