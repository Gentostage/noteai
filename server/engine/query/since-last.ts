import { and, eq, sql, type SQL } from 'drizzle-orm'
import type { Query } from '../../../shared/query'
import type { Tx } from '../../db'
import { options } from '../../db/schema'
import type { Field } from '../../db/schema'
import { getCollection, inUse } from '../catalog'
import { EngineError } from '../errors'
import { column, currencyColumn, table } from '../names'
import { baseAlias, type QuerySource } from './source'

async function validateMarker(tx: Tx, field: Field, value: boolean | string, historical: boolean) {
  if (field.type === 'boolean' && typeof value === 'boolean') return
  if (typeof value !== 'string' || (field.type !== 'link' && field.type !== 'choice')) {
    throw new EngineError('VALIDATION', 'Тип значения маркера не соответствует его полю', { fieldId: field.id })
  }
  if (field.type === 'choice') {
    const [option] = await tx.select({ id: options.id }).from(options).where(and(
      eq(options.id, value), eq(options.fieldId, field.id), historical ? undefined : eq(options.archived, false),
    ))
    if (option) return
  }
  if (field.type === 'link' && field.targetCollectionId) {
    if (historical) return
    const target = await getCollection(tx, field.targetCollectionId)
    if (await inUse(tx, table(target.id), sql`id = ${value}`)) return
  }
  throw new EngineError('NOT_FOUND', 'Значение маркера недоступно для этого поля', { fieldId: field.id, value })
}

export async function compileSinceLast(
  tx: Tx,
  source: QuerySource,
  collectionId: string,
  { dateFieldId, partitionFieldId, markerFieldId, markerValue, orderWithinDate }: NonNullable<Query['sinceLast']>,
  markerAlreadyValidated = false,
  markerFilter?: SQL,
  unit?: { fieldId: string, value: SQL },
  historical = false,
) {
  const date = await source.resolve({ fieldId: dateFieldId })
  if (date.metadata.type !== 'date' && date.metadata.type !== 'datetime') {
    throw new EngineError('VALIDATION', 'Для границы периода требуется поле даты или времени', { fieldId: dateFieldId })
  }
  const partition = await source.resolve({ fieldId: partitionFieldId })
  if (partition.metadata.type !== 'link' && partition.metadata.type !== 'choice') {
    throw new EngineError('VALIDATION', 'Ключ периода должен быть полем ссылки или выбора', { fieldId: partitionFieldId })
  }
  const marker = await source.resolve({ fieldId: markerFieldId })
  // Сохранённое определение проверено при создании / восстановлении. Удаление маркера защищено зависимостью.
  if (!markerAlreadyValidated) await validateMarker(tx, marker.metadata, markerValue, historical)

  const partitionColumn = column(partition.metadata.id)
  const key = unit ? sql`${partitionColumn}, ${currencyColumn(unit.fieldId)}` : partitionColumn
  const projectedUnit = unit ? sql`, ${currencyColumn(unit.fieldId)} AS marker_unit` : sql``
  const dateColumn = column(date.metadata.id)
  const markerRows = sql`
    FROM ${table(collectionId)}
    WHERE deleted = FALSE AND ${partitionColumn} IS NOT NULL AND ${column(marker.metadata.id)} = ${markerValue}
      ${markerFilter ?? sql``}
  `
  const start = orderWithinDate ? sql`
    SELECT DISTINCT ON (${key}) ${partitionColumn} AS partition_key ${projectedUnit}, ${dateColumn} AS marker_date,
      created_at AS marker_created_at, id AS marker_id
    ${markerRows} AND ${dateColumn} IS NOT NULL
    ORDER BY ${key}, ${dateColumn} DESC, created_at DESC, id DESC
  ` : sql`
    SELECT ${partitionColumn} AS partition_key ${projectedUnit}, max(${dateColumn}) AS marker_date
    ${markerRows}
    GROUP BY ${key}
  `
  const inPeriod = orderWithinDate ? sql`
    (${date.value}, ${baseAlias}.created_at, ${baseAlias}.id)
      >= (period_start.marker_date, period_start.marker_created_at, period_start.marker_id)
  ` : sql`${date.value} >= period_start.marker_date`
  return {
    join: sql`LEFT JOIN (${start}) AS period_start ON period_start.partition_key = ${partition.value}
      ${unit ? sql`AND period_start.marker_unit = ${unit.value}` : sql``}`,
    predicate: sql`(period_start.marker_date IS NULL OR ${inPeriod})`,
  }
}
