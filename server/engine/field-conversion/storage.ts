import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import type { FieldValue } from '../../../shared/fields'
import type { Tx } from '../../db'
import { fields, type Field } from '../../db/schema'
import { addColumn } from '../ddl'
import { fieldTypes } from '../field-types'
import { column, currencyColumn, table } from '../names'

// Временное имя нужно только пока в транзакции существуют оба набора
// колонок. addColumn создаёт также ограничения денег, внешний ключ и индекс.
export async function replaceColumn(tx: Tx, before: Field, after: Field, cells: Map<string, FieldValue>) {
  const temp = randomUUID()
  const target = table(before.collectionId)
  await addColumn(tx, { ...after, id: temp })
  if (cells.size) {
    const data = [...cells].map(([id, value]) => value && typeof value === 'object'
      ? { id, value: value.amount, currency: value.currency } : { id, value })
    const currency = after.type === 'money' ? sql`, ${currencyColumn(temp)} = p.currency` : sql``
    await tx.execute(sql`
      update ${target} t set ${column(temp)} = p.value::${fieldTypes[after.type].sqlType} ${currency},
        version = case when t.deleted then t.version else t.version + 1 end,
        updated_at = case when t.deleted then t.updated_at else clock_timestamp() end
      from jsonb_to_recordset(${JSON.stringify(data)}::jsonb) p(id uuid, value text, currency text)
      where t.id = p.id`)
  }
  const dropCurrency = before.type === 'money' ? sql`, drop column ${currencyColumn(before.id)}` : sql``
  await tx.execute(sql`alter table ${target} drop column ${column(before.id)} ${dropCurrency}`)
  await tx.execute(sql`alter table ${target} rename column ${column(temp)} to ${column(before.id)}`)
  if (after.type === 'money') {
    await tx.execute(sql`alter table ${target} rename column ${currencyColumn(temp)} to ${currencyColumn(before.id)}`)
  }
  const { type, aggregates, unit, targetCollectionId } = after
  const [field] = await tx.update(fields).set({ type, aggregates, unit, targetCollectionId, version: before.version + 1 })
    .where(eq(fields.id, before.id)).returning()
  return field!
}
