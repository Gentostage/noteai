import { sql, type SQL } from 'drizzle-orm'
import { groupField } from './filters'
import { formatDate, referenceLabel } from './labels'
import type { QuerySource } from './source'
import { validateTableGroup } from './table-filter'
import { noTableSums, prepareTableSums, tableTotalsValue, type TableMeasure, type TableOperation } from './table-totals'

export async function prepareTableGroup(source: QuerySource, fieldId: string, timeZone: string) {
  const field = await source.resolve({ fieldId })
  validateTableGroup(field.metadata)
  const { type, targetCollectionId } = field.metadata
  const byDate = type === 'date' || type === 'datetime'
  const key = byDate ? formatDate(groupField(field, 'month', timeZone).value, 'date') : sql`${field.value}::text`
  const groupKey = sql`counts.table_group_key`
  const reference = type === 'choice' || type === 'link'
    ? await referenceLabel(source, sql`nullif(${groupKey}, '')::uuid`, 0, targetCollectionId ?? undefined)
    : undefined
  const title = reference ? sql`coalesce(nullif(${reference.label}, ''), 'Без названия')`
    : type === 'boolean' ? sql`CASE WHEN ${groupKey} = 'true' THEN 'Да' ELSE 'Нет' END` : groupKey
  const label = sql`CASE WHEN ${groupKey} = '' THEN 'Пусто' ELSE ${title} END`
  return { key: sql`coalesce(${key}, '') AS table_group_key`, label, joins: reference?.joins ?? [], byDate }
}

type TableGrouping = Awaited<ReturnType<typeof prepareTableGroup>>

export function prepareGroupedTableTotals(
  group: TableGrouping, measures: TableMeasure[], eligible: SQL[], collapsed: string[], records: string, operation: TableOperation,
) {
  const { columns, statement } = prepareTableSums(measures, eligible, operation, true)
  const totalsSums = sql`(SELECT sums FROM table_group_sums WHERE table_group_key IS NULL)`
  const byMagnitude = operation === 'sum'
    ? sql`CASE WHEN jsonb_array_length(${totalsSums}) = 1 THEN magnitude END DESC NULLS LAST, ` : sql``
  const order = group.byDate ? sql`table_group_key DESC` : sql`${byMagnitude}label, table_group_key`
  const statements = [
    sql`table_group_sums AS (${statement ?? sql`
      SELECT NULL::text AS table_group_key, ${noTableSums} AS sums, NULL::numeric AS magnitude WHERE FALSE
    `})`,
    sql`table_group_labels AS (
      SELECT counts.*, ${group.label} AS label, amounts.sums, amounts.magnitude,
        counts.table_group_key = ANY(${sql.param(collapsed)}::text[]) AS collapsed
      FROM (SELECT table_group_key, count(*) AS count FROM ${sql.identifier(records)} GROUP BY table_group_key) AS counts
      LEFT JOIN table_group_sums AS amounts USING (table_group_key)
      ${sql.join(group.joins, sql` `)}
    )`,
    sql`table_groups AS (
      SELECT *,
        row_number() OVER listed AS position,
        coalesce(sum(count) FILTER (WHERE NOT collapsed) OVER
          (listed ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS page_offset
      FROM table_group_labels
      WINDOW listed AS (ORDER BY (table_group_key = ''), ${order})
    )`,
    sql`table_totals AS (
      SELECT ${tableTotalsValue(sql`coalesce(sum(count), 0)`, totalsSums)} AS totals,
        coalesce(jsonb_agg(
          jsonb_build_object('key', table_group_key, 'label', label, 'offset', page_offset)
          || ${tableTotalsValue(sql`count`, sql`sums`)} ORDER BY position
        ), ${noTableSums}) AS groups
      FROM table_groups
    )`,
    sql`table_group_rows AS (
      SELECT records.*, grouped.position AS table_group_order FROM ${sql.identifier(records)} AS records
      JOIN table_groups AS grouped USING (table_group_key) WHERE NOT grouped.collapsed
    )`,
  ]
  return { columns: [group.key, ...columns], statements }
}
