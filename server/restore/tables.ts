import { sql, type SQL } from 'drizzle-orm'
import type { Tx } from '../db'
import { collections, fields, relations, sections, type Field } from '../db/schema'
import { addColumn, createRelationTable, createTable } from '../engine/ddl'
import { fieldTypes } from '../engine/field-types'
import { column, currencyColumn, relationTable, table } from '../engine/names'
import { pages } from '../export/staging'
import { calculatedPages } from '../export/tables'
import { invalid, type Header } from './format'

async function validateCells(tx: Tx, columns: Map<string, Field[]>, signal: AbortSignal) {
  const sources = new Map(Array.from(columns, ([id, list]) => [id, new Map(list.map(field => [field.id, field]))]))
  const query = sql`select item->>'collectionId' as id, item->'values' as cells from restore_rows where kind = 'records'`
  for await (const batch of pages<{ id: string, cells: Record<string, unknown> }>(tx, signal, query, 32)) {
    for (const { id, cells } of batch) {
      const byId = sources.get(id)
      if (!byId || Object.keys(cells).length !== byId.size) invalid('Столбцы записи не совпадают с описанием таблицы.')
      for (const [key, value] of Object.entries(cells)) {
        const field = byId.get(key)
        if (!field || (value !== null && !fieldTypes[field.type].schema.safeParse(value).success)) {
          invalid('Значение в архиве не подходит типу столбца.')
        }
      }
    }
  }
}

function storedColumns(field: Field) {
  const value = sql`s.item->'values'->${field.id}::text`
  if (field.type === 'money') return [
    { column: column(field.id), value: sql`(${value}->>'amount')::numeric` },
    { column: currencyColumn(field.id), value: sql`${value}->>'currency'` },
  ]
  const scalar = sql`(s.item->'values'->>${field.id}::text)`
  return [{ column: column(field.id), value: sql`${scalar}::${fieldTypes[field.type].sqlType}` }]
}

const separate = (parts: SQL[]) => sql.join(parts, sql`, `)

export async function restoreTables(tx: Tx, signal: AbortSignal) {
  const tables = await tx.select({ id: collections.id }).from(collections)
  const columns = Map.groupBy((await tx.select().from(fields)).filter(f => !f.computed), f => f.collectionId)
  for (const { id } of tables) if (!columns.has(id)) columns.set(id, [])
  await validateCells(tx, columns, signal)
  const missingFiles = await tx.execute(sql`select from restore_rows s
    cross join lateral jsonb_array_elements_text(s.item->'fileIds') as f(id)
    where s.kind = 'records' and not exists (select from app.files where id = f.id::uuid) limit 1`)
  if (missingFiles.rows.length) invalid('В записи указано вложение, которого нет в архиве.')
  for (const { id } of tables) await createTable(tx, id)
  for (const [id, list] of columns) {
    signal.throwIfAborted()
    for (const field of list) await addColumn(tx, field)
    const plain = list.filter(f => f.type !== 'link').flatMap(storedColumns)
    const names = [sql`id, version, created_at, updated_at, file_ids`, ...plain.map(f => f.column)]
    const fileIds = sql`array(select f.id::uuid from jsonb_array_elements_text(item->'fileIds') with ordinality as f(id, position)
      order by f.position)`
    const values = [sql`(item->>'id')::uuid, (item->>'version')::int,
      (item->>'createdAt')::timestamptz, (item->>'updatedAt')::timestamptz`, fileIds, ...plain.map(f => f.value)]
    await tx.execute(sql`insert into ${table(id)} (${separate(names)})
      select ${separate(values)} from restore_rows s where kind = 'records' and item->>'collectionId' = ${id}`)
    for (const field of list.filter(f => f.type === 'choice')) {
      const c = column(field.id)
      const bad = await tx.execute(sql`select from ${table(id)} t join app.options o on o.id = t.${c}
        where o.field_id <> ${field.id} limit 1`)
      if (bad.rows.length) invalid('В строке указан вариант из другого столбца.')
    }
  }

  // К этому моменту все ID на месте. Работают и взаимные ссылки, и ссылки
  // строки на себя. Внешние ключи ни на секунду не отключаются.
  for (const [id, list] of columns) {
    const links = list.filter(f => f.type === 'link').flatMap(storedColumns)
    if (!links.length) continue
    await tx.execute(sql`update ${table(id)} t set ${separate(links.map(f => sql`${f.column} = ${f.value}`))}
      from restore_rows s where kind = 'records' and item->>'collectionId' = ${id} and t.id = (item->>'id')::uuid`)
  }
  const orphan = await tx.execute(sql`select from restore_rows s where kind = 'edges'
    and not exists (select from app.relations r where r.id = (s.item->>'relationId')::uuid) limit 1`)
  if (orphan.rows.length) invalid('В архиве отсутствует описание связи.')
  for (const relation of await tx.select().from(relations)) {
    await createRelationTable(tx, relation)
    await tx.execute(sql`insert into ${relationTable(relation.id)} (id, version, source_id, target_id)
      select (item->>'id')::uuid, (item->>'version')::int, (item->>'sourceId')::uuid, (item->>'targetId')::uuid
      from restore_rows where kind = 'edges' and item->>'relationId' = ${relation.id}`)
  }
}

export async function verifyComputed(tx: Tx, info: Header, signal: AbortSignal) {
  const live = await tx.select({ id: collections.id }).from(collections)
    .innerJoin(sections, sql`${sections.id} = ${collections.sectionId}`)
    .where(sql`not ${sections.archived} and not ${collections.archived}`)
  const byTable = Map.groupBy((await tx.select().from(fields)).filter(f => f.computed && !f.archived), f => f.collectionId)
  let checked = 0
  for (const { id } of live) {
    const columns = byTable.get(id)
    if (!columns) continue
    for await (const batch of calculatedPages(tx, signal, id, columns, new Date(info.exportedAt), info.timeZone)) {
      // Для старых выгрузок проверяем выполнимость расчёта. В CSV сверять
      // нечего: данные отформатированы для чтения и могут быть отредактированы.
      if (info.formatVersion === 1 || !batch.length) continue
      const result = await tx.execute(sql`select 1 from jsonb_array_elements(${JSON.stringify(batch)}::jsonb) value
        left join restore_rows r on r.kind = 'computed' and r.item->>'collectionId' = ${id} and r.item->>'id' = value->>'id'
        where (value - 'id' - 'version') is distinct from r.item->'values' limit 1`)
      if (result.rows.length) invalid('После восстановления результат формулы не совпал с архивом. Данные не заменены.')
      checked += batch.length
    }
  }
  const size = await tx.execute<{ n: number }>(sql`select count(*)::int as n from restore_rows where kind = 'computed'`)
  if (size.rows[0]!.n !== checked) invalid('В архиве неверный набор вычисленных значений.')
}
