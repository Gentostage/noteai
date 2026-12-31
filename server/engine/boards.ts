import { sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import { z } from 'zod'
import type { Board, BoardColumn, BoardList, BoardRelation, BoardSummary } from '../../shared/boards'
import { db } from '../db'
import { EngineError, parse } from './errors'

const fromBoards = sql`from app.entries b
  left join app.entries c on c.parent_id = b.id and c.area = 'boards' and c.folder and not c.archived
  left join app.entries k on k.parent_id = c.id and k.area = 'boards' and not k.folder and not k.archived
  where b.area = 'boards' and b.folder and b.parent_id is null and not b.archived`

export async function readBoards({ pool }: { pool: Pool }): Promise<BoardList> {
  const { rows } = await db(pool).execute<BoardSummary>(sql`
    select b.id, b.title, b.version, count(k.id)::int as "cardCount"
    ${fromBoards}
    group by b.id order by b.position, b.id`)
  return { items: rows }
}

type BoardRow = {
  id: string, title: string, version: number
  columnId: string | null, columnTitle: string, columnVersion: number
  cardId: string | null, cardTitle: string, cardVersion: number
  related: BoardRelation[]
}

// Один снимок с пустыми колонками и без текстов карточек. Порядок связей задаёт сам массив.
export async function readBoard(id: string, { pool, now = new Date() }: { pool: Pool, now?: Date }): Promise<Board> {
  const boardId = parse(z.uuid(), id)
  const { rows } = await db(pool).execute<BoardRow>(sql`
    select b.id, b.title, b.version,
      c.id as "columnId", c.title as "columnTitle", c.version as "columnVersion",
      k.id as "cardId", k.title as "cardTitle", k.version as "cardVersion",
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
  const columns: BoardColumn[] = []
  for (const row of rows) {
    if (!row.columnId) continue
    let column = columns.at(-1)
    if (column?.id !== row.columnId) {
      column = { id: row.columnId, title: row.columnTitle, version: row.columnVersion, cards: [] }
      columns.push(column)
    }
    if (row.cardId) {
      column.cards.push({ id: row.cardId, parentId: row.columnId, title: row.cardTitle, version: row.cardVersion, related: row.related })
    }
  }
  return { id: first.id, title: first.title, version: first.version, columns }
}
