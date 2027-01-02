import { sql } from 'drizzle-orm'
import { isTableColumnField } from '../../shared/table-columns'
import type { Tx } from '../db'
import { collections, fields, relations, sections, type Field } from '../db/schema'
import { retainedFields } from '../engine/formula-inputs'
import { column, relationTable, table } from '../engine/names'
import { prepareQuery } from '../engine/query'
import { queryCalendar } from '../engine/query/filters'
import { recordProjection } from '../engine/records'
import { csvTable } from './csv'
import { documentDirectories } from './paths'
import { array, chunks, pages, type Staging } from './staging'

export async function* calculatedPages(tx: Tx, signal: AbortSignal, id: string, columns: Field[], now: Date, timeZone: string) {
  // Тот же расчёт, что у обычной таблицы. Порциями управляет курсор PostgreSQL.
  const query = await prepareQuery(tx, {
    collectionId: id, select: columns.map(({ id }) => ({ field: { fieldId: id }, key: id })),
    filters: [], groupBy: [], aggregates: [], ratios: [], orderBy: [], limit: Number.MAX_SAFE_INTEGER,
  }, queryCalendar(timeZone, now))
  type Page = Parameters<typeof query.finish>[0]
  for await (const batch of pages<Page[number]>(tx, signal, query.statement)) {
    yield (await query.finish(batch)).rows
  }
}

async function* csv(tx: Tx, signal: AbortSignal, id: string, columns: Field[], now: Date, timeZone: string) {
  const format = csvTable(columns, timeZone)
  yield format.header
  for await (const rows of calculatedPages(tx, signal, id, columns, now, timeZone)) {
    yield* chunks(rows, format.row)
  }
}

async function* computed(tx: Tx, signal: AbortSignal, active: Iterable<string>, byTable: Map<string, Field[]>, now: Date, zone: string) {
  for (const collectionId of active) {
    const columns = byTable.get(collectionId)?.filter(f => f.computed && !f.archived)
    if (!columns?.length) continue
    for await (const batch of calculatedPages(tx, signal, collectionId, columns, now, zone)) {
      yield batch.map(({ id, version: _version, ...values }) => ({ collectionId, id, values }))
    }
  }
}

async function* records(tx: Tx, signal: AbortSignal, tables: string[], byTable: Map<string, Field[]>) {
  for (const collectionId of tables) {
    // Здесь нужны исходные ID ссылок и сохранённые значения, в том числе у
    // архивных столбцов. Производные значения при восстановлении даст формула.
    const fields = byTable.get(collectionId) ?? []
    // Удалить цель можно, если ссылка уже в архиве. После отмены удаления
    // исходной строки старый ID остаётся в БД, но самой цели в ZIP больше нет.
    const columns = [recordProjection(fields.filter(f => !f.archived || f.type !== 'link'))]
    for (const field of fields) {
      if (field.type !== 'link' || !field.archived) continue
      columns.push(sql`(select target.id from ${table(field.targetCollectionId!)} target
        where target.id = source.${column(field.id)} and not target.deleted) as ${sql.identifier(field.id)}`)
    }
    const statement = sql`select ${sql.join(columns, sql`, `)},
      to_json(created_at) as "createdAt", to_json(updated_at) as "updatedAt"
      from ${table(collectionId)} source where not deleted order by id`
    for await (const batch of pages<Record<string, unknown> & { fileIds: string[] }>(tx, signal, statement)) {
      yield batch.map(({ id, version, createdAt, updatedAt, deleted: _deleted, fileIds, ...values }) =>
        ({ collectionId, id, version, createdAt, updatedAt, values, ...(fileIds.length ? { fileIds } : {}) }))
    }
  }
}

async function* edges(tx: Tx, signal: AbortSignal, links: (typeof relations.$inferSelect)[]) {
  for (const link of links) {
    const statement = sql`select e.id, e.version, ${link.id}::uuid as "relationId",
      e.source_id as "sourceId", e.target_id as "targetId"
      from ${relationTable(link.id)} e
      join ${table(link.sourceCollectionId)} s on s.id = e.source_id and not s.deleted
      join ${table(link.targetCollectionId)} t on t.id = e.target_id and not t.deleted
      where not e.deleted order by e.id`
    yield* pages(tx, signal, statement)
  }
}

export async function* exportTables(tx: Tx, stage: Staging, now: Date, timeZone: string) {
  const groups = await tx.select().from(sections).orderBy(sections.position, sections.id)
  const tables = await tx.select().from(collections).orderBy(collections.position, collections.id)
  const columns = retainedFields(await tx.select().from(fields).orderBy(fields.position, fields.id))
  const links = await tx.select().from(relations).orderBy(relations.position, relations.id)
  const byTable = Map.groupBy(columns, field => field.collectionId)
  const byCollectionId = new Map(tables.map(table => [table.id, table]))
  const byFieldId = new Map(columns.map(field => [field.id, field]))
  const directories = new Map<string, string>()
  for (const group of groups) {
    if (!group.builtin && !group.archived) {
      directories.set(group.id, stage.directory(stage.paths.allocate('Таблицы', group.name)))
    }
  }
  const paths = new Map<string, string>()
  for (const item of tables) {
    const directory = directories.get(item.sectionId)
    if (!directory || item.archived) continue
    const path = stage.paths.allocate(directory, item.name, '.csv')
    paths.set(item.id, path)
    const active = byTable.get(item.id)?.filter(field => !field.archived) ?? []
    await stage.write(path, csv(tx, stage.signal, item.id, active, now, timeZone))
  }

  yield ',"sections":' + JSON.stringify(groups.map(group => ({
    ...group, path: group.builtin ? documentDirectories[group.builtin] + '/' : directories.has(group.id) ? directories.get(group.id) + '/' : null,
  })))
  yield ',"collections":' + JSON.stringify(tables.map(item => ({
    ...item, path: paths.get(item.id) ?? null,
    columns: item.columns && item.columns.filter(({ fieldId }) => {
      const field = byFieldId.get(fieldId)
      const source = field && byCollectionId.get(field.collectionId)
      return field && source && isTableColumnField(item, field, source, true)
    }),
  })))
  yield ',"fields":' + JSON.stringify(columns)
  yield ',"relations":' + JSON.stringify(links)
  yield* array('records', records(tx, stage.signal, tables.map(t => t.id), byTable))
  yield* array('computed', computed(tx, stage.signal, paths.keys(), byTable, now, timeZone))
  yield* array('edges', edges(tx, stage.signal, links))
}
