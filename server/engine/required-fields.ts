import { and, eq, inArray, isNotNull, or, sql } from 'drizzle-orm'
import { hiddenPreviewFields } from '../../shared/record-labels'
import type { Tx } from '../db'
import { collections, fields, type Change, type Field } from '../db/schema'
import { EngineError } from './errors'
import { column, table } from './names'

// Те же пробельные символы, что у String.trim() в форме, независимо от локали PostgreSQL.
const spaces = ' \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff'

export async function validateRequiredFields(
  tx: Tx, collection: typeof collections.$inferSelect, columns: Field[], recordIds?: Set<string>,
  recordSteps?: ReadonlyMap<string, number>,
) {
  const required = columns.filter(field => field.required)
  if (!required.length) return
  const technical = hiddenPreviewFields({ collections: [collection], fields: columns })
  const counts = required.map((field) => {
    if (field.computed || technical.has(field.id)) {
      throw new EngineError('VALIDATION',
        `В таблице «${collection.name}» столбец «${field.name}» служит для расчёта. Обязательным может быть только вводимый столбец.`,
        { collectionId: collection.id, fieldId: field.id }, 'commands[].required, нужен вводимый столбец')
    }
    const value = column(field.id)
    const blank = field.type === 'text' ? sql`or btrim(${value}, ${spaces}) = ''` : sql``
    const empty = sql`filter (where ${value} is null ${blank})`
    const count = sql`count(*) ${empty} as ${sql.identifier(field.id)}`
    // При создании нескольких строк у клиента ещё нет их ID. Нужен номер команды с ошибкой.
    if (!recordIds || !recordSteps?.size) return count
    return sql`${count}, min(id::text) ${empty} as ${sql.identifier('missing_' + field.id)}`
  })
  if (recordIds?.size === 0) return
  const scope = recordIds ? sql`and id = any(${sql.param([...recordIds])}::uuid[])` : sql``
  const { rows } = await tx.execute<Record<string, string>>(sql`
    select ${sql.join(counts, sql`, `)} from ${table(collection.id)} where not deleted ${scope}`)
  for (const field of required) {
    const emptyCount = Number(rows[0]![field.id])
    if (!emptyCount) continue
    const missing = rows[0]!['missing_' + field.id]
    const index = missing && recordSteps?.get(missing)
    const count = recordIds ? '' : ` Пустых строк — ${emptyCount}.`
    throw new EngineError('VALIDATION', `В таблице «${collection.name}» заполните обязательный столбец «${field.name}».${count}`,
      { collectionId: collection.id, fieldId: field.id, emptyCount, ...(index !== undefined && { index }) },
      recordIds ? 'commands[].values, пустой обязательный столбец' : 'commands[].required, есть пустые значения')
  }
}

// Смотрим на состояние после всех команд и автоматических правок. При включении
// или возврате из архива проверяем также строки, которые сам план не менял.
export async function finishRequiredFields(tx: Tx, changes: Change[], recordSteps?: ReadonlyMap<string, number>) {
  const touched = new Map<string, Set<string>>()
  const full = new Set<string>()
  for (const { kind, parentId, before, after } of changes) {
    const id = kind === 'record' ? parentId : kind === 'collection' ? after.id
      : kind === 'field' && 'collectionId' in after ? after.collectionId : null
    if (!id) continue
    if (!touched.has(id)) touched.set(id, new Set())
    if (kind === 'record') touched.get(id)!.add(after.id)
    if (kind === 'field' && 'required' in after && after.required && !after.archived
      && (!before || !('required' in before) || !before.required || before.archived || before.type !== after.type)) full.add(id)
  }
  if (!touched.size) return
  const definitions = await tx.select({ collection: collections, field: fields })
    .from(fields).innerJoin(collections, eq(fields.collectionId, collections.id))
    .where(and(inArray(fields.collectionId, [...touched.keys()]), eq(fields.archived, false),
      or(eq(fields.required, true), isNotNull(fields.computed))))
    .orderBy(fields.position)
  for (const [id, group] of Map.groupBy(definitions, row => row.field.collectionId)) {
    await validateRequiredFields(tx, group[0]!.collection, group.map(row => row.field), full.has(id) ? undefined : touched.get(id), recordSteps)
  }
}
