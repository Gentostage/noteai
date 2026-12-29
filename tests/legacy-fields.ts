import { eq, getTableColumns, sql } from 'drizzle-orm'
import type { Tx } from '../server/db'
import { fields, type Field } from '../server/db/schema'
import { addColumn } from '../server/engine/ddl'
import { allowedAggregates } from '../server/engine/field-types'

// Даже INSERT с пропущенным значением через текущую схему Drizzle упоминает required.
const { required: _required, ...fieldsBefore0025 } = getTableColumns(fields)
export { fieldsBefore0025 }

export async function addInputBefore0025(tx: Tx, field: Pick<Field, 'id' | 'collectionId' | 'name' | 'type'>
  & Partial<Pick<Field, 'aggregates' | 'targetCollectionId'>>) {
  const { id, collectionId, name, type, targetCollectionId = null, aggregates = allowedAggregates(type) } = field
  await tx.execute(sql`insert into app.fields (id, collection_id, name, type, target_collection_id, aggregates)
    values (${id}, ${collectionId}, ${name}, ${type}, ${targetCollectionId}, ${sql.param(aggregates, fields.aggregates)})`)
  const [stored] = await tx.select(fieldsBefore0025).from(fields).where(eq(fields.id, id))
  await addColumn(tx, { ...stored!, required: false })
}
