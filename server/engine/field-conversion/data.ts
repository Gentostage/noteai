import { and, eq, sql } from 'drizzle-orm'
import type { FieldConversionRequest } from '../../../shared/field-conversion'
import type { Tx } from '../../db'
import { fields, options, type Field, type FieldConversion } from '../../db/schema'
import { getCollection } from '../catalog'
import { EngineError } from '../errors'
import { formulaCatalog, recordNames } from '../formula-records'
import { table } from '../names'
import type { EventTable } from '../obligation-query'
import { recordFieldValue } from '../records'

type Tables = Map<string, EventTable>
type RecordName = { id: string, name: string | null }

export function readCells(tx: Tx, field: Field) {
  return tx.execute<FieldConversion['rows'][number]>(sql`
    select id, version, deleted, ${recordFieldValue(field)} as value
    from ${table(field.collectionId)} order by created_at, id`).then(result => result.rows)
}

export async function titles(tx: Tx, tables: Tables, id: string, includeDeleted: boolean) {
  const names = recordNames(formulaCatalog(tables), tables, id, includeDeleted ? 'includingDeleted' : 'title')
  const { rows } = await tx.execute<RecordName>(sql`select id, name from (${names}) t order by id`)
  return new Map(rows.flatMap(r => r.name?.trim() ? [[r.id, r.name.trim()] as const] : []))
}

export async function sourceLabels(tx: Tx, tables: Tables, field: Field) {
  if (field.type === 'link') {
    const id = field.targetCollectionId!
    if (tables.has(id)) return titles(tx, tables, id, true)
    // В ручном переводе читаем подписи по уже сохранённой ссылке.
    // Таблица из другого раздела доступна только для этого чтения.
    const meta = await getCollection(tx, id)
    const columns = await tx.select().from(fields).where(and(eq(fields.collectionId, id), eq(fields.archived, false)))
    const targets = new Map([[id, { meta, fields: new Map(columns.map(column => [column.id, column])) }]])
    return titles(tx, targets, id, true)
  }
  if (field.type === 'choice') {
    const rows = await tx.select({ id: options.id, name: options.name }).from(options).where(eq(options.fieldId, field.id))
    return new Map(rows.map(row => [row.id, row.name]))
  }
  return new Map<string, string>()
}

export function nameKey(value: string) {
  return value.trim().toLowerCase()
}

// У одинаковых имён нет победителя. Вставка новой записи с таким именем
// тоже поменяет состав совпадений, который мы сверяем перед сохранением.
export async function destinations(tx: Tx, tables: Tables, request: FieldConversionRequest) {
  const names = new Map<string, string[]>()
  const targetId = request.targetCollectionId
  if (!targetId) return { names }
  const target = tables.get(targetId)
  if (!target || targetId === request.collectionId) {
    throw new EngineError('VALIDATION', 'Выберите другую таблицу этого раздела.')
  }
  const title = target.meta.titleFieldId && target.fields.get(target.meta.titleFieldId)
  if (!title) return { names, reason: `Назначьте столбец для названия записи в таблице «${target.meta.name}».` }
  const required = [...target.fields.values()].find(field => field.required && field.id !== title?.id)
  const blocked = title.type !== 'text'
    ? `Для создания недостающих записей назначьте текстовый столбец названием записи в таблице «${target.meta.name}».`
    : required && `В «${target.meta.name}» нужен ещё обязательный столбец «${required.name}». Добавьте недостающие записи в ней заранее.`
  for (const [id, label] of await titles(tx, tables, targetId, false)) {
    const key = nameKey(label)
    const matches = names.get(key) ?? []
    matches.push(id)
    names.set(key, matches)
  }
  return { names, titleId: title.id, blocked }
}
