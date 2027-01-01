import { and, eq, sql, type SQL } from 'drizzle-orm'
import type { Query } from '../../../shared/query'
import type { Tx } from '../../db'
import { options } from '../../db/schema'
import type { Field } from '../../db/schema'
import { getCollection, inUse } from '../catalog'
import { EngineError } from '../errors'
import { column, currencyColumn, table } from '../names'
import type { timeSelection } from './events'
import { baseAlias, type QuerySource } from './source'

async function validateMarker(tx: Tx, field: Field, value: boolean | string, historical: boolean) {
  if (field.type === 'boolean' && typeof value === 'boolean') return
  if (typeof value !== 'string' || (field.type !== 'link' && field.type !== 'choice')) {
    throw new EngineError('VALIDATION', 'Тип значения маркера не соответствует его полю', { fieldId: field.id },
      'sinceLast.markerValue, неверный тип')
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
  timing?: Awaited<ReturnType<typeof timeSelection>>,
  unit?: { fieldId: string, value: SQL },
  historical = false,
) {
  const date = await source.resolve({ fieldId: dateFieldId })
  if (date.metadata.type !== 'date' && date.metadata.type !== 'datetime') {
    throw new EngineError('VALIDATION', 'Для границы периода требуется поле даты или времени', { fieldId: dateFieldId },
      'sinceLast.dateFieldId, нужна дата или время')
  }
  const partition = await source.resolve({ fieldId: partitionFieldId })
  if (partition.metadata.type !== 'link' && partition.metadata.type !== 'choice') {
    throw new EngineError('VALIDATION', 'Ключ периода должен быть полем ссылки или выбора', { fieldId: partitionFieldId },
      'sinceLast.partitionFieldId, нужна ссылка или поле выбора')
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
      ${orderWithinDate || timing?.markerDay ? sql`AND ${dateColumn} IS NOT NULL` : sql``}
      ${timing?.markerFilter ?? sql``}
  `
  // Для истории нужна и первая отметка в той же группе. При DISTINCT ON
  // окно видит все её отметки до выбора последней строки.
  const firstMarker = timing?.markerDay
    ? sql`, min(${timing.markerDay})${orderWithinDate ? sql` OVER (PARTITION BY ${key})` : sql``} AS first_marker`
    : sql``
  const markerDate = timing?.samples
    ? sql`ARRAY[${sql.join(timing.samples.map(({ marker }) => sql`max(${dateColumn}) FILTER (WHERE ${marker})`), sql`, `)}]`
    : sql`max(${dateColumn})`
  const start = orderWithinDate ? sql`
    SELECT DISTINCT ON (${key}) ${partitionColumn} AS partition_key ${projectedUnit}, ${dateColumn} AS marker_date,
      created_at AS marker_created_at, id AS marker_id ${firstMarker}
    ${markerRows}
    ORDER BY ${key}, ${dateColumn} DESC, created_at DESC, id DESC
  ` : sql`
    SELECT ${partitionColumn} AS partition_key ${projectedUnit}, ${markerDate} AS marker_date ${firstMarker}
    ${markerRows}
    GROUP BY ${key}
  `
  const predicate = (i?: number) => {
    const mark = i === undefined ? sql`period_start.marker_date` : sql`period_start.marker_date[${i + 1}]`
    const inPeriod = orderWithinDate ? sql`
      (${date.value}, ${baseAlias}.created_at, ${baseAlias}.id)
        >= (${mark}, period_start.marker_created_at, period_start.marker_id)
    ` : sql`${date.value} >= ${mark}`
    return sql`(${mark} IS NULL OR ${inPeriod})`
  }
  return {
    join: sql`LEFT JOIN (${start}) AS period_start ON period_start.partition_key = ${partition.value}
      ${unit ? sql`AND period_start.marker_unit = ${unit.value}` : sql``}`,
    predicate,
  }
}
