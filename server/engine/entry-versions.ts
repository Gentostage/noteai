import { and, eq, sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import type { NotebookVersion, NotebookVersionDetail, NotebookVersions } from '../../shared/planner'
import { withTransaction, type Tx } from '../db'
import { entries, type EntryLinkSnapshot } from '../db/schema'
import { EngineError } from './errors'

async function entryVersion(tx: Tx, id: string) {
  const [entry] = await tx.select({ version: entries.version }).from(entries).where(and(
    eq(entries.id, id), eq(entries.area, 'notes'), eq(entries.archived, false), eq(entries.folder, false),
  ))
  if (!entry) throw new EngineError('NOT_FOUND', 'Заметка не найдена или удалена.')
  return entry.version
}

function history(id: string) {
  // Индекс journal_object_position находит строки до чтения снимков. Сравниваем
  // начало и конец группы, в том числе если план несколько раз менял заметку.
  return sql`
    with positions as (
      select group_id, min(position) as first, max(position) as last
      from app.journal where kind = 'entry' and "after"->>'id' = ${id}
      group by group_id
    ), steps as (
      select p.group_id, first_change."before" as original, last_change."after" as snapshot,
        (last_change."after"->>'version')::int as version
      from positions p
      join app.journal first_change on (first_change.group_id, first_change.position) = (p.group_id, p.first)
      join app.journal last_change on (last_change.group_id, last_change.position) = (p.group_id, p.last)
    ), versions as (
      select version, snapshot, group_id, false as chat
      from steps where original is null or original->>'title' is distinct from snapshot->>'title'
        or original->>'body' is distinct from snapshot->>'body'
      union all
      select (original->>'version')::int, original, null,
        coalesce((original->>'version')::int = 1 and original->>'createdBy' = 'ai', false)
      from (select original from steps order by version limit 1) first_step where original is not null
      union all
      select version, jsonb_build_object('title', title, 'body', body, 'editedAt', coalesce(edited_at, updated_at)),
        null, version = 1 and created_by = 'ai'
      from app.entries where id = ${id}::uuid and not exists (select 1 from steps)
    )`
}

export function readNotebookVersions(id: string, before: number | undefined, limit: number, { pool }: { pool: Pool }): Promise<NotebookVersions> {
  return withTransaction(pool, async (tx) => {
    const version = await entryVersion(tx, id)
    const { rows } = await tx.execute<NotebookVersion>(sql`
      ${history(id)}
      select page.version,
        coalesce((select message_id is not null from app.change_groups where id = page.group_id), page.chat) as chat,
        to_char(
          coalesce(snapshot->>'editedAt', snapshot->>'updatedAt', snapshot->>'createdAt')::timestamptz at time zone 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
        ) as at
      from (
        select * from versions
        ${before === undefined ? sql`` : sql`where version < ${before}`}
        order by version desc limit ${limit + 1}
      ) page order by page.version desc`)
    return { items: rows.slice(0, limit), more: rows.length > limit, entryVersion: version }
  }, 'read')
}

export function readNotebookVersion(id: string, version: number, { pool }: { pool: Pool }): Promise<NotebookVersionDetail> {
  return withTransaction(pool, async (tx) => {
    await entryVersion(tx, id)
    const { rows: [detail] } = await tx.execute<NotebookVersionDetail>(sql`
      ${history(id)}
      select v.version, v.snapshot->>'title' as title, v.snapshot->>'body' as body,
        (select jsonb_build_object('title', snapshot->>'title', 'body', snapshot->>'body')
          from versions where version < v.version order by version desc limit 1) as previous
      from versions v where v.version = ${version}`)
    if (!detail) throw new EngineError('NOT_FOUND', 'Версия заметки не найдена.')
    return detail
  }, 'read')
}

export async function savedNotebookContent(tx: Tx, id: string, version: number) {
  // Последняя строка группы может менять только метаданные. Привязки в таком
  // случае лежат в предыдущем снимке той же группы с тем же текстом.
  // После импорта первым шагом бывает закрепление без links. Начальные ID
  // берём из «до» первой правки текста или ссылок, не подбираем по названию.
  const { rows: [saved] } = await tx.execute<{
    title: string, body: string, links: EntryLinkSnapshot[], latest: boolean,
  }>(sql`
    ${history(id)}
    select v.snapshot->>'title' as title, v.snapshot->>'body' as body,
      not exists(select 1 from versions where version > v.version) as latest,
      coalesce(v.snapshot->'links', (
        select j."after"->'links' from app.journal j
        where j.group_id = v.group_id and j.kind = 'entry' and j."after"->>'id' = ${id}
          and j."after" ? 'links' and j."after"->>'body' = v.snapshot->>'body'
        order by j.position desc limit 1
      ), case when v.group_id is null and strpos(v.snapshot->>'body', '[[') > 0 then (
        select j."before"->'links' from app.journal j
        where j.kind = 'entry' and j."after"->>'id' = ${id}
          and (j."before" ? 'links' or j."before"->>'body' is distinct from j."after"->>'body')
        order by (j."after"->>'version')::int limit 1
      ) end, '[]'::jsonb) as links
    from versions v where v.version = ${version}`)
  // Последней версии текста может соответствовать более поздняя версия записи
  // после закрепления или переноса. Сравниваем с историей, а не с expectedVersion.
  if (!saved) throw new EngineError('NOT_FOUND', 'Версия заметки не найдена.')
  if (saved.latest) throw new EngineError('VALIDATION', 'Эта версия уже используется в заметке.')
  return saved
}
