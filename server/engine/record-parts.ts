import { sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import { z } from 'zod'
import type { Plan } from '../../shared/commands'
import type { RecordRow } from '../../shared/model'
import { querySchema } from '../../shared/query'
import { calculationFields } from '../../shared/record-labels'
import { partPageSize, type ExpectedParts, type RecordPartGroup, type RecordParts } from '../../shared/record-parts'
import { withTransaction, type Tx } from '../db'
import { EngineError, parse } from './errors'
import { column, table } from './names'
import { executeQuery } from './query'
import { queryCalendar } from './query/filters'
import { partTables } from './query/part-previews'

const target = z.strictObject({ collectionId: z.uuid().toLowerCase(), recordId: z.uuid().toLowerCase() })
const request = target.extend({ offset: z.int().nonnegative().default(0) })
export const expectedPartsSchema = target.extend({
  expectedVersion: z.int().positive(), revision: z.string().regex(/^[a-f0-9]{32}$/),
})

type Tables = Awaited<ReturnType<typeof partTables>>['parts']
type Member = { fieldId: string, collectionId: string, id: string, version: number }
type State = { version: number | null, revision: string, total: number, members: Member[] }

export async function selectedRecordParts(tx: Tx, collectionId: string, ids: string[]) {
  const { parts, catalog } = await partTables(tx, collectionId)
  const living = (await tx.execute<{ id: string, version: number }>(sql`
    SELECT id, version FROM ${table(collectionId)} WHERE NOT deleted AND id = ANY(${sql.param(ids)}::uuid[]) ORDER BY id
  `)).rows
  const owners = living.map(row => row.id)
  const sources = parts.map(({ meta, link }) => sql`
    SELECT ${link.id}::uuid AS "fieldId", ${meta.id}::uuid AS "collectionId", id, version, ${column(link.id)} AS "recordId"
    FROM ${table(meta.id)} WHERE NOT deleted AND ${column(link.id)} = ANY(${sql.param(owners)}::uuid[])`)
  const members = owners.length && sources.length ? (await tx.execute<Member & { recordId: string }>(sql`
    ${sql.join(sources, sql` UNION ALL `)} ORDER BY "collectionId", "fieldId", "recordId", id
  `)).rows : []
  return { living, members, catalog }
}

// Состав проверяем целиком, даже когда окно видело только начало. Сами значения
// читаем движком запросов по ID страницы, при удалении нужны только ID и версии.
async function partState(tx: Tx, parts: Tables, { collectionId, recordId }: z.infer<typeof target>, page: number | 'all' | 'none') {
  const sources = parts.map(({ meta, link, group, orderFieldId }) => sql`
    SELECT ${link.id}::uuid AS "fieldId", ${meta.id}::uuid AS "collectionId", id, version, created_at,
      ${meta.position}::int AS source, ${group ? column(group.id) : sql`NULL::uuid`} IS NULL AS ungrouped,
      ${orderFieldId ? column(orderFieldId) : sql`NULL::integer`} AS ordinal
    FROM ${table(meta.id)} WHERE NOT deleted AND ${column(link.id)} = ${recordId}`)
  const members = sources.length ? sql.join(sources, sql` UNION ALL `) : sql`
    SELECT NULL::uuid AS "fieldId", NULL::uuid AS "collectionId", id, version, created_at,
      0 AS source, TRUE AS ungrouped, NULL::int AS ordinal FROM ${table(collectionId)} WHERE FALSE`
  const limit = typeof page === 'number' ? sql`LIMIT ${partPageSize} OFFSET ${page}` : sql``
  const keys = page === 'none' ? sql`'[]'::json` : sql`(
    SELECT coalesce(json_agg(r), '[]'::json) FROM (
      SELECT "fieldId", "collectionId", id, version FROM members
      ORDER BY source, ungrouped, ordinal NULLS LAST, created_at, id ${limit}
    ) r)`
  const { rows } = await tx.execute<State>(sql`WITH members AS (${members})
    SELECT (SELECT version FROM ${table(collectionId)} WHERE id = ${recordId} AND NOT deleted) AS version,
      count(*)::integer AS total, ${keys} AS members,
      md5(coalesce(string_agg("fieldId"::text || id::text || version::text, ',' ORDER BY "fieldId", id), '')) AS revision
    FROM members`)
  const state = rows[0]!
  if (!state.version) throw new EngineError('CONFLICT', 'Запись удалена или недоступна.')
  return { ...state, version: state.version }
}

// При неполной странице последняя строка и заполненные поля группы могут быть за её границей.
async function groupInfo(tx: Tx, tables: Tables, recordId: string) {
  const statements = tables.map(({ link, group, fields, orderFieldId }) => {
    const key = group ? column(group.id) : sql`NULL::uuid`
    const order = orderFieldId ? column(orderFieldId) : sql`NULL::int`
    const filled = [...fields.values()].filter(field => !field.computed).map((field) => {
      const value = column(field.id)
      const present = field.type === 'text' ? sql`btrim(${value}) <> ''` : sql`${value} IS NOT NULL`
      return sql`CASE WHEN bool_or(${present}) THEN ${field.id}::uuid END`
    })
    return sql`SELECT ${link.id}::uuid AS "fieldId", ${key} AS "groupId", max(${order}) AS maximum,
      (array_agg(id ORDER BY ${order} DESC NULLS FIRST, created_at DESC, id DESC))[1] AS "lastId",
      array_remove(ARRAY[${sql.join(filled, sql`, `)}], NULL) AS filled
      FROM ${table(link.collectionId)} WHERE NOT deleted AND ${column(link.id)} = ${recordId}
      GROUP BY ${key}`
  })
  return (await tx.execute<RecordPartGroup>(sql.join(statements, sql` UNION ALL `))).rows
}

export function readRecordParts(input: unknown, { pool, timeZone = 'UTC' }: { pool: Pool, timeZone?: string }): Promise<RecordParts> {
  const address = parse(request, input)
  return withTransaction(pool, async (tx) => {
    const { parts, catalog } = await partTables(tx, address.collectionId)
    const { members, ...state } = await partState(tx, parts, address, address.offset)
    const groups = state.total > partPageSize && !address.offset ? await groupInfo(tx, parts, address.recordId) : []
    const hidden = calculationFields({
      collections: [...catalog.values()].map(item => item.meta),
      fields: [...catalog.values()].flatMap(item => [...item.fields.values()]),
    })
    const calendar = queryCalendar(timeZone, new Date())
    const rows: RecordParts['rows'] = []
    for (const { link, fields } of parts) {
      const ids = members.filter(item => item.fieldId === link.id).map(item => item.id)
      if (!ids.length) continue
      const select = [...fields.keys()].filter(id => id !== link.id && !hidden.has(id)).map(id => ({ key: id, field: { fieldId: id } }))
      const query = querySchema.parse({ collectionId: link.collectionId, recordIds: ids, select, limit: ids.length })
      const result = await executeQuery(tx, query, calendar)
      const indexed = new Map(result.rows.map(row => [row.id, row as RecordRow]))
      for (const id of ids) rows.push({ fieldId: link.id, row: indexed.get(id)! })
    }
    return { ...state, rows, groups }
  }, 'read')
}

export async function planWithParts(tx: Tx, commands: Plan, expected: ExpectedParts): Promise<Plan> {
  const { collectionId, recordId, revision, expectedVersion } = expected
  const [first] = commands
  const remove = commands.length === 1 && first?.op === 'deleteRecord'
    && first.collectionId === collectionId && first.recordId === recordId
  const { parts } = await partTables(tx, collectionId)
  const state = await partState(tx, parts, expected, remove ? 'all' : 'none')
  if (state.version !== expectedVersion || state.revision !== revision) {
    throw new EngineError('CONFLICT', 'Запись или строки внутри неё изменились. Откройте запись заново.')
  }
  if (!remove) return commands
  return [...state.members.map(item => ({
    op: 'deleteRecord' as const, collectionId: item.collectionId, recordId: item.id, expectedVersion: item.version,
  })), ...commands]
}
