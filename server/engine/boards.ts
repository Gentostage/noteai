import { sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import { z } from 'zod'
import { boardMarkdown } from '../../shared/board-markdown'
import type { Board, BoardCard, BoardColor, BoardColumn, BoardList, BoardRelation, BoardSummary, BoardTag } from '../../shared/boards'
import { fileKey, isPicture } from '../../shared/files'
import { db } from '../db'
import { resolveFiles } from '../files'
import { EngineError, parse } from './errors'
import { formatDate } from './query/labels'

const fromBoards = sql`from app.entries b
  left join app.entries c on c.parent_id = b.id and c.area = 'boards' and c.folder and not c.archived
  left join app.entries k on k.parent_id = c.id and k.area = 'boards' and not k.folder and not k.archived
  where b.area = 'boards' and b.folder and b.parent_id is null and not b.archived`
const maxCoverSize = 5 * 1024 * 1024

export async function readBoards({ pool }: { pool: Pool }): Promise<BoardList> {
  const { rows } = await db(pool).execute<BoardSummary>(sql`
    select b.id, b.title, b.version, count(distinct c.id)::int as "columnCount",
      count(k.id) filter (where k.shelved_at is null)::int as "cardCount", count(k.shelved_at)::int as "shelvedCount"
    ${fromBoards}
    group by b.id order by b.position, b.id`)
  return { items: rows }
}

type BoardRow = {
  id: string, title: string, version: number
  columnId: string | null, columnTitle: string, columnVersion: number, columnColor: BoardColor | null
  cardId: string | null, cardTitle: string, cardVersion: number
  cardTags: string[], dueDate: string | null, shelvedAt: string | null, markdownBody: string | null
  related: BoardRelation[]
  tags: BoardTag[] | null
}

// В снимке сохраняем пустые колонки. Каталог тегов передаём из базы только в первой строке.
export async function readBoard(id: string, { pool, now = new Date() }: { pool: Pool, now?: Date }): Promise<Board> {
  const boardId = parse(z.uuid(), id)
  const database = db(pool)
  const { rows } = await database.execute<BoardRow>(sql`
    with tag_counts as (
      select assigned.id, count(distinct card.id)::int as count
      from app.entries card
      cross join lateral unnest(card.tags) as assigned(id)
      where card.area = 'boards' and not card.folder and not card.archived and cardinality(card.tags) > 0
      group by assigned.id
    )
    select b.id, b.title, b.version,
      c.id as "columnId", c.title as "columnTitle", c.version as "columnVersion", c.color as "columnColor",
      k.id as "cardId", k.title as "cardTitle", k.version as "cardVersion",
      k.tags as "cardTags", ${formatDate(sql`k.due_date`, 'date')} as "dueDate",
      ${formatDate(sql`k.shelved_at`, 'datetime')} as "shelvedAt",
      case when k.shelved_at is not null then null
        when strpos(k.body, '![[') > 0 or k.body ~ ${'\\[[ xX]\\][ \t]'} then k.body end as "markdownBody",
      case when row_number() over (order by c.position, c.id, k.position, k.id) = 1 then (
        select coalesce(json_agg(json_build_object(
          'id', t.id, 'name', t.name, 'color', t.color, 'version', t.version, 'cardCount', coalesce(tc.count, 0)
        ) order by lower(t.name), t.id), '[]')
        from app.tags t left join tag_counts tc on tc.id = t.id
        where not t.archived
      ) end as tags,
      coalesce((select json_agg(json_build_object(
        'id', e.id, 'title', e.title, 'area', e.area, 'done', e.done, 'version', e.version,
        'startDate', e.start_date, 'endDate', e.end_date, 'startAt', e.start_at, 'endAt', e.end_at
      ) order by r.ordinal)
      from unnest(k.related) with ordinality r(id, ordinal)
      join app.entries e on e.id = r.id
      where not e.archived and not e.folder and e.area in ('notes', 'planner')
        and (e.expires_at is null or e.expires_at > ${now.toISOString()}::timestamptz)), '[]') as related
    ${fromBoards} and b.id = ${boardId}
    order by c.position, c.id, k.position, k.id`)
  const first = rows[0]
  if (!first) throw new EngineError('NOT_FOUND', 'Доска не найдена или удалена.')
  const tags = first.tags ?? []
  const activeTags = new Set(tags.map(tag => tag.id))
  const columns: BoardColumn[] = []
  const archive: BoardCard[] = []
  const coverCandidates: { card: BoardCard, names: string[] }[] = []
  for (const row of rows) {
    if (!row.columnId) continue
    let column = columns.at(-1)
    if (column?.id !== row.columnId) {
      column = { id: row.columnId, title: row.columnTitle, version: row.columnVersion, color: row.columnColor, cards: [] }
      columns.push(column)
    }
    if (row.cardId) {
      const markdown = row.markdownBody === null ? null : boardMarkdown(row.markdownBody)
      const card: BoardCard = {
        id: row.cardId, parentId: row.columnId, title: row.cardTitle, version: row.cardVersion, related: row.related,
        tags: row.cardTags.filter(id => activeTags.has(id)), dueDate: row.dueDate, shelvedAt: row.shelvedAt,
        checklist: markdown?.checklist ?? null, coverId: null,
      }
      if (markdown?.attachments.length) coverCandidates.push({ card, names: markdown.attachments })
      if (card.shelvedAt) archive.push(card)
      else column.cards.push(card)
    }
  }
  const files = await resolveFiles(database, coverCandidates.flatMap(candidate => candidate.names))
  const pictures = new Map(files.filter(file => file.size <= maxCoverSize && isPicture(file))
    .map(file => [fileKey(file.name), file.id]))
  for (const { card, names } of coverCandidates) {
    for (const name of names) {
      const id = pictures.get(fileKey(name))
      if (!id) continue
      card.coverId = id
      break
    }
  }
  archive.sort((a, b) => b.shelvedAt!.localeCompare(a.shelvedAt!))
  return { id: first.id, title: first.title, version: first.version, columns, tags, archive }
}
