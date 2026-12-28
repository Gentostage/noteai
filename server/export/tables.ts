import { sql } from 'drizzle-orm'
import type { Tx } from '../db'
import { collections, fields, relations, sections, type Field } from '../db/schema'
import { relationTable, table } from '../engine/names'
import { prepareQuery } from '../engine/query'
import { queryCalendar } from '../engine/query/filters'
import { recordProjection } from '../engine/records'
import { csvTable } from './csv'
import { array, chunks, pages, type Staging } from './staging'

async function* csv(tx: Tx, signal: AbortSignal, id: string, columns: Field[], now: Date, timeZone: string) {
  const format = csvTable(columns, timeZone)
  yield format.header
  // Тот же расчёт, что у обычной таблицы. Порциями управляет курсор PostgreSQL.
  const query = await prepareQuery(tx, {
    collectionId: id, select: columns.map(({ id }) => ({ field: { fieldId: id }, key: id })),
    filters: [], groupBy: [], aggregates: [], ratios: [], orderBy: [], limit: Number.MAX_SAFE_INTEGER,
  }, queryCalendar(timeZone, now))
  type Page = Parameters<typeof query.finish>[0]
  for await (const batch of pages<Page[number]>(tx, signal, query.statement)) {
    const { rows } = await query.finish(batch)
    yield* chunks(rows, format.row)
  }
}

async function* records(tx: Tx, signal: AbortSignal, tables: string[], byTable: Map<string, Field[]>) {
  for (const collectionId of tables) {
    // Здесь нужны исходные ID ссылок и сохранённые значения, в том числе у
    // архивных столбцов. Производные значения при восстановлении даст формула.
    const statement = sql`select ${recordProjection(byTable.get(collectionId) ?? [])},
      to_json(created_at) as "createdAt", to_json(updated_at) as "updatedAt"
      from ${table(collectionId)} where not deleted`
    for await (const batch of pages(tx, signal, statement)) {
      yield batch.map(({ id, version, createdAt, updatedAt, deleted: _deleted, ...values }) =>
        ({ collectionId, id, version, createdAt, updatedAt, values }))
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
      where not e.deleted`
    yield* pages(tx, signal, statement)
  }
}

export async function* exportTables(tx: Tx, stage: Staging, now: Date, timeZone: string) {
  const groups = await tx.select().from(sections).orderBy(sections.position)
  const tables = await tx.select().from(collections).orderBy(collections.position)
  const columns = await tx.select().from(fields).orderBy(fields.position)
  const links = await tx.select().from(relations).orderBy(relations.position)
  const byTable = Map.groupBy(columns, field => field.collectionId)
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

  const builtins = { notes: 'Заметки/', planner: 'Ежедневник/' }
  yield ',"sections":' + JSON.stringify(groups.map(group => ({
    ...group, path: group.builtin ? builtins[group.builtin] : directories.has(group.id) ? directories.get(group.id) + '/' : null,
  })))
  yield ',"collections":' + JSON.stringify(tables.map(item => ({ ...item, path: paths.get(item.id) ?? null })))
  yield ',"fields":' + JSON.stringify(columns)
  yield ',"relations":' + JSON.stringify(links)
  yield* array('records', records(tx, stage.signal, tables.map(t => t.id), byTable))
  yield* array('edges', edges(tx, stage.signal, links))
}
