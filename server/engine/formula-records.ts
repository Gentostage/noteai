import { sql, type SQL } from 'drizzle-orm'
import type { Pool } from 'pg'
import { z } from 'zod'
import { formulaRecordsSchema } from '../../shared/formula-preview'
import type { FormulaRecord, RecordLookup } from '../../shared/formula-text/types'
import { recordChoiceSource } from '../../shared/record-labels'
import { withTransaction, type Tx } from '../db'
import type { Field } from '../db/schema'
import { getCustomSection } from './catalog'
import { EngineError, parse } from './errors'
import { previewFieldLabel } from './event-preview'
import { table } from './names'
import { eventCatalog, type EventTable } from './obligation-query'
import { baseAlias } from './query/source'

const page = 25
type Tables = Map<string, EventTable>

export function formulaCatalog(tables: Tables) {
  const values = [...tables.values()]
  return {
    collections: values.map(t => t.meta).sort((a, b) => a.position - b.position),
    fields: values.flatMap(t => [...t.fields.values()]).sort((a, b) => a.position - b.position || a.id.localeCompare(b.id)),
  }
}

export function recordNames(catalog: ReturnType<typeof formulaCatalog>, tables: Tables, collectionId: string,
  mode: 'formula' | 'title' | 'includingDeleted' = 'formula') {
  const source = recordChoiceSource(catalog, collectionId)
  const target = tables.get(collectionId)
  if (!target || !source) throw new EngineError('NOT_FOUND', 'Таблица не найдена в этом разделе.')
  const joins: SQL[] = []
  function value(field: Field | undefined, index: number) {
    if (!field) return sql`null::text`
    const linked = field.targetCollectionId && tables.get(field.targetCollectionId)
    const title = linked && linked.meta.titleFieldId ? linked.fields.get(linked.meta.titleFieldId) : undefined
    const expression = previewFieldLabel(field, index, joins, title)
    return expression ? sql`nullif(btrim(${expression}), '')` : sql`null::text`
  }
  const titleId = mode === 'title' ? target.meta.titleFieldId
    : mode === 'includingDeleted' ? target.meta.titleFieldId ?? source.title?.id : source.title?.id
  const title = value(titleId ? target.fields.get(titleId) : undefined, 0)
  const detail = value(mode === 'formula' && source.detail ? target.fields.get(source.detail.id) : undefined, 1)
  const name = mode === 'formula' ? sql`coalesce(${title}, ${detail}, 'Без названия')` : title
  return sql`select ${baseAlias}.id, ${collectionId}::uuid as "collectionId",
    ${name} as name, left(${detail}, 100) as detail
    from ${table(collectionId)} as ${baseAlias} ${sql.join(joins, sql` `)}
    ${mode === 'includingDeleted' ? sql`` : sql`where not ${baseAlias}.deleted`}`
}

function records(rows: FormulaRecord[]): FormulaRecord[] {
  return rows.map(({ collectionId, id, name, detail }) => ({
    collectionId, id, name, ...(detail && detail !== name && { detail }),
  }))
}

export async function searchFormulaRecords(input: unknown, pool: Pool) {
  const { sectionId, collectionId, term, offset } = parse(formulaRecordsSchema, input)
  return withTransaction(pool, async (tx) => {
    await getCustomSection(tx, sectionId)
    const tables = await eventCatalog(tx, sectionId)
    const names = recordNames(formulaCatalog(tables), tables, collectionId)
    const { rows } = await tx.execute<FormulaRecord>(sql`select * from (${names}) candidates
      where strpos(lower(name), lower(${term})) > 0
      order by lower(name) = lower(${term}) desc, lower(name), id
      limit ${page + 1} offset ${offset}`)
    return { records: records(rows.slice(0, page)), more: rows.length > page }
  }, 'read')
}

// Не отбрасываем однофамильцев из-за общей пагинации. Сохранённые ссылки
// разрешаем по ID даже после переименования, остальные — по полному имени.
export async function lookupFormulaRecords(tx: Tx, tables: Tables, lookups: RecordLookup[]) {
  if (!lookups.length) return []
  const catalog = formulaCatalog(tables)
  const parts: SQL[] = []
  for (const [collectionId, group] of Map.groupBy(lookups, item => item.collectionId)) {
    const ids = group.flatMap(item => item.id ? [parse(z.uuid(), item.id)] : [])
    const names = group.flatMap(item => item.id ? [] : [item.name.toLowerCase().trim()])
    const source = recordNames(catalog, tables, collectionId)
    parts.push(sql`select id, "collectionId", name, detail from (
      select *, row_number() over (partition by lower(name) order by id) as pos
      from (${source}) candidates
      where id = any(${sql.param(ids)}::uuid[]) or lower(name) = any(${sql.param(names)}::text[])
    ) matches where pos <= ${page} or id = any(${sql.param(ids)}::uuid[])`)
  }
  return records((await tx.execute<FormulaRecord>(sql.join(parts, sql` union all `))).rows)
}
