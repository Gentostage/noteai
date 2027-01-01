import { and, eq, gt, inArray, isNull, ne, or, sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import { z } from 'zod'
import { entryLinkExcerpt, entryTokens, type EntryToken } from '../../shared/entry-links'
import type { EntryBacklink, EntryBinding, EntryLink, EntryRelation, EntrySuggestion, EntrySuggestions } from '../../shared/planner'
import { withTransaction, type Tx } from '../db'
import { entries, entryLinks, type PlannerEntry } from '../db/schema'
import type { ToolScope } from './agent-access'
import { EngineError, parse } from './errors'
import { chatAccess, scopeViolation, type ChatAccess } from './scope'

const titleQuery = z.strictObject({
  query: z.string().trim().max(300).default(''),
  offset: z.int().nonnegative().default(0),
})

// Между встроенными разделами разрешены только заголовки и путь.
// В чате пользовательского раздела по-прежнему действует его метка.
function visibleEntries(now: string, access?: ChatAccess) {
  return and(eq(entries.archived, false), or(isNull(entries.expiresAt), gt(entries.expiresAt, now)),
    access?.entrySection ? eq(entries.labelSectionId, access.entrySection) : undefined)
}

const linkableEntry = and(eq(entries.folder, false), ne(entries.area, 'boards'))

export function entryLinkTargets(now: string, access?: ChatAccess) {
  return and(visibleEntries(now, access), linkableEntry)
}

export async function linkTitle(tx: Tx, id: string, now: string, access?: ChatAccess) {
  const [target] = await tx.select({ title: entries.title }).from(entries).where(and(eq(entries.id, id), entryLinkTargets(now, access)))
  if (!target) {
    if (access?.sectionId) scopeViolation()
    throw new EngineError('NOT_FOUND', 'Цель ссылки не найдена.')
  }
  if (!target.title || /[\r\n[\]|]/.test(target.title)) {
    throw new EngineError('VALIDATION', 'Для ссылки нужен заголовок без скобок, вертикальной черты и переносов строк.', {},
      'commands[].linkTo, неподходящий заголовок')
  }
  return target.title
}

export async function findEntryLinks(input: unknown, { pool, scope, now = new Date() }: {
  pool: Pool, scope?: ToolScope, now?: Date,
}): Promise<EntrySuggestions> {
  const { query, offset } = parse(titleQuery, input)
  return withTransaction(pool, async (tx) => {
    const access = await chatAccess(tx, scope)
    const visible = visibleEntries(now.toISOString(), access)
    const { rows } = await tx.execute<EntrySuggestion>(sql`
      with recursive hits as (
        select id, title, area, parent_id, position, done is not null as task, lower(title) = lower(${query}) as exact
        from ${entries} where ${visible} and ${linkableEntry} and title <> '' and strpos(lower(title), lower(${query})) > 0
        order by exact desc, position, id limit 21 offset ${offset}
      ), branch as (
        select id, parent_id, array[]::text[] as path from hits
        union all
        select b.id, e.parent_id, array_prepend(e.title, b.path)
        from branch b join (select id, parent_id, title from ${entries} where ${visible}) e on e.id = b.parent_id
        where cardinality(b.path) < 5
      )
      select h.id, h.title, h.area, h.task, b.path from hits h join branch b on h.id = b.id
      where b.parent_id is null order by h.exact desc, h.position, h.id`)
    // У записи ежедневника галочки может не быть. Признак дела нужен только при выборе связи в интерфейсе.
    const items = rows.slice(0, 20).map(({ task, ...row }) => !scope && task ? { ...row, task } : row)
    return { items, more: rows.length > 20 }
  }, 'read')
}

type Origin = Pick<PlannerEntry, 'id' | 'body' | 'links'>
type Indexed = { at: number, targetId: string | null }

async function bindings(tx: Tx, sourceId: string) {
  return tx.select({ at: entryLinks.at, targetId: entryLinks.targetId }).from(entryLinks)
    .where(eq(entryLinks.sourceId, sourceId)).orderBy(entryLinks.at)
}

function bound(rows: Indexed[]): EntryBinding[] {
  return rows.flatMap(({ at, targetId }) => targetId ? [{ at, targetId }] : [])
}

async function replaceIndex(tx: Tx, sourceId: string, rows: Indexed[]) {
  await tx.delete(entryLinks).where(eq(entryLinks.sourceId, sourceId))
  if (rows.length) await tx.execute(sql`
    insert into ${entryLinks} (source_id, "at", target_id)
    select ${sourceId}::uuid, l."at", l."targetId"
    from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) as l("at" int, "targetId" uuid)`)
}

// У прежних ссылок приоритет над совпадением заголовка. При изменении
// соседнего текста сохраняем привязки общего начала и конца документа.
function preserved(before: Origin | null, body: string, tokens: EntryToken[]) {
  const keep = new Map<number, string>()
  if (!before?.links?.length || !tokens.length) return keep
  const past = before.body.replace(/\r\n?/g, '\n')
  const next = body.replace(/\r\n?/g, '\n')
  let start = 0
  let end = 0
  while (start < past.length && past[start] === next[start]) start++
  while (end < past.length - start && past.at(-end - 1) === next.at(-end - 1)) end++
  const prev = new Map(entryTokens(past).map(token => [token.at, token.title]))
  const current = new Map(tokens.map(token => [token.at, token.title]))
  const unmatched = new Map<string, string[]>()
  for (const { at, targetId } of before.links) {
    const title = prev.get(at)
    if (!title) continue
    const to = at >= past.length - end ? at + next.length - past.length : at
    if (current.get(to) === title && !keep.has(to)) keep.set(to, targetId)
    else {
      const ids = unmatched.get(title) ?? []
      ids.push(targetId)
      unmatched.set(title, ids)
    }
  }
  for (const { at, title } of tokens) {
    if (keep.has(at)) continue
    const id = unmatched.get(title)?.shift()
    if (id) keep.set(at, id)
  }
  return keep
}

export async function syncEntryLinks(tx: Tx, before: Origin | null, after: Origin, at: string,
  explicit?: EntryBinding[], access?: ChatAccess, restoring = false) {
  if (!before?.body.includes('[[') && !after.body.includes('[[') && !explicit?.length) return
  const old = before && before.body.includes('[[') ? await bindings(tx, before.id) : []
  if (before) before.links = bound(old)
  if (before?.body === after.body && !explicit) {
    after.links = before.links
    return
  }
  const tokens = entryTokens(after.body)
  const keep = restoring ? new Map<number, string>() : preserved(before, after.body, tokens)
  const requested = new Map(explicit?.map(link => [link.at, link.targetId]))
  const locations = new Set(tokens.map(token => token.at))
  if (requested.size !== (explicit?.length ?? 0) || [...requested.keys()].some(pos => !locations.has(pos))) {
    throw new EngineError('VALIDATION', 'Укажите начало каждой ссылки [[…]] в тексте один раз.', {}, 'commands[].links[].at, неверная позиция')
  }
  const names = new Set<string>()
  const ids = new Set<string>()
  if (restoring) {
    for (const id of requested.values()) ids.add(id)
  }
  else {
    for (const token of tokens) {
      const id = requested.get(token.at)
      if (id && id !== keep.get(token.at)) ids.add(id)
      else if (!id && !keep.has(token.at)) names.add(token.title.toLowerCase())
    }
  }
  const unique = new Map<string, string | null>()
  const titles = new Map<string, string>()
  if (names.size || ids.size) {
    const eligible = restoring ? linkableEntry : entryLinkTargets(at, access)
    const matches = await tx.select({ id: entries.id, title: entries.title }).from(entries).where(and(eligible,
      or(sql`lower(${entries.title}) = any(${sql.param([...names])}::text[])`, sql`${entries.id} = any(${sql.param([...ids])}::uuid[])`)))
    for (const { title, id } of matches) {
      const key = title.toLowerCase()
      titles.set(id, key)
      unique.set(key, unique.has(key) ? null : id)
    }
  }
  const rows = tokens.map(({ at: pos, title }) => {
    const id = requested.get(pos)
    if (restoring) return { at: pos, targetId: id && titles.has(id) ? id : null }
    if (id && id !== keep.get(pos)) {
      if (!titles.has(id) && access?.sectionId) scopeViolation()
      if (titles.get(id) !== title.toLowerCase()) {
        throw new EngineError('VALIDATION', 'Цель не найдена или переименована. Выберите название заново.', {},
          'commands[].links[].targetId, цель не соответствует тексту')
      }
    }
    return { at: pos, targetId: id ?? keep.get(pos) ?? unique.get(title.toLowerCase()) ?? null }
  })
  after.links = bound(rows)
  await replaceIndex(tx, after.id, rows)
}

function readEntryLinks(tx: Tx, id: string, at: string): Promise<EntryLink[]> {
  return tx.select({
    at: entryLinks.at, targetId: entryLinks.targetId, area: entries.area, title: entries.title,
  }).from(entryLinks).leftJoin(entries, and(eq(entryLinks.targetId, entries.id), entryLinkTargets(at)))
    .where(and(eq(entryLinks.sourceId, id), gt(entryLinks.at, -1))).orderBy(entryLinks.at)
}

// Вставленные текстом ссылки могут получить привязки без выбора в подсказке.
// Отдаём только их цели, пока позиции соответствуют версии открытого текста.
export function savedEntryLinks(pool: Pool, sourceId: string, version: number) {
  return withTransaction(pool, async (tx) => {
    const now = new Date().toISOString()
    const [source] = await tx.select({ id: entries.id }).from(entries)
      .where(and(eq(entries.id, sourceId), eq(entries.version, version), visibleEntries(now), eq(entries.folder, false)))
    return { links: source ? await readEntryLinks(tx, source.id, now) : null }
  }, 'read')
}

export async function readRelatedEntries(tx: Tx, ids: string[], at: string): Promise<EntryRelation[]> {
  if (!ids.length) return []
  const rows = await tx.select({ id: entries.id, title: entries.title, area: entries.area }).from(entries)
    .where(and(inArray(entries.id, ids), entryLinkTargets(at)))
  const byId = new Map(rows.map(row => [row.id, row]))
  return ids.flatMap(id => byId.get(id) ?? [])
}

export async function entryRelations(tx: Tx, id: string, at: string) {
  const links = await readEntryLinks(tx, id, at)
  const { rows } = await tx.execute<EntryRelation & { body: string, positions: number[], boardId: string | null, boardTitle: string | null }>(sql`
    with textual as (
      select source_id as id, array_agg("at" order by "at") as positions from ${entryLinks}
      where target_id = ${id} group by source_id
    ), structured as (
      select id from ${entries} where area = 'boards' and not archived and not folder and related @> array[${id}::uuid]
    )
    select ${entries.id}, ${entries.title}, ${entries.area}, ${entries.body}, coalesce(t.positions, '{}'::int[]) as positions,
      b.id as "boardId", b.title as "boardTitle"
    from textual t full join structured s on t.id = s.id
    join ${entries} on ${entries.id} = coalesce(t.id, s.id)
    left join ${entries} c on ${entries.area} = 'boards' and c.id = ${entries.parentId}
    left join ${entries} b on b.id = c.parent_id
    where ${visibleEntries(at)} and not ${entries.folder}
    order by ${entries.id}`)
  const backlinks: EntryBacklink[] = rows.map(({ body, positions, boardId, boardTitle, ...source }) => ({
    ...source, excerpt: positions.length ? entryLinkExcerpt(body, positions) : '',
    ...(boardId && boardTitle !== null ? { boardId, boardTitle } : undefined),
  }))
  return { links, backlinks }
}

// 0018 отмечает имевшиеся до миграции тексты. Читаем Markdown тем же
// парсером, не меняя текст, версию или историю исходной записи.
export async function indexLegacyLinks(pool: Pool) {
  return withTransaction(pool, async (tx) => {
    const pending = await tx.select({ id: entries.id, body: entries.body }).from(entries)
      .innerJoin(entryLinks, eq(entryLinks.sourceId, entries.id)).where(eq(entryLinks.at, -1))
    const now = new Date().toISOString()
    for (const row of pending) await syncEntryLinks(tx, null, row, now)
  })
}
