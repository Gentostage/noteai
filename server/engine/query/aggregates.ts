import { sql, type SQL } from 'drizzle-orm'
import type { Aggregate, FieldType } from '../../../shared/fields'
import type { Query, QueryField } from '../../../shared/query'
import { EngineError } from '../errors'
import { currencyName, fieldProjection, project, type Projection, type projectionNames, valueName } from './projection'
import type { QuerySource } from './source'

export type Aggregation = Projection & { op: Aggregate | 'relatedCount' }
type Ratio = Projection & { numerator: Aggregation, denominator: Aggregation }

export const aggregateOperations = {
  count: sql`count`,
  sum: sql`sum`,
  avg: sql`avg`,
  min: sql`min`,
  max: sql`max`,
}

export function isNumeric(type: FieldType) {
  return type === 'decimal' || type === 'integer' || type === 'money'
}

export function validateAggregateReference(op: Aggregate, field: QueryField) {
  if (field.via && (op === 'sum' || op === 'avg')) {
    throw new EngineError(
      'INVALID_AGGREGATE',
      'Выполняйте расчёт от коллекции-владельца поля и используйте relatedCount для подсчёта связанных записей',
      { fieldId: field.fieldId, operation: op },
    )
  }
}

export async function prepareAggregate(
  selection: Query['aggregates'][number],
  source: QuerySource,
  index: number,
  magnitude = false,
): Promise<Aggregation> {
  const { key, op } = selection
  if (op === 'relatedCount') {
    return { column: { key, type: 'decimal' }, index, op, value: await source.relatedCount(selection) }
  }
  if (!('field' in selection)) {
    return { column: { key, type: 'decimal' }, index, op }
  }

  validateAggregateReference(op, selection.field)
  const field = await source.resolve(selection.field)
  const { type, aggregates, id } = field.metadata
  if (!aggregates.includes(op)) {
    throw new EngineError('INVALID_AGGREGATE', 'Агрегат не разрешён для поля', { fieldId: id, operation: op })
  }
  if (op === 'count') {
    return { column: { key, type: 'decimal' }, index, op, value: field.value }
  }
  const projection = fieldProjection(key, field, index)
  if (magnitude) projection.value = sql`abs((${field.value})::numeric)`
  if (op === 'avg' || op === 'sum') {
    if (!isNumeric(type)) {
      throw new EngineError('INVALID_AGGREGATE', 'Агрегату требуется числовое поле', { fieldId: id, operation: op })
    }
    if (type !== 'money') {
      projection.column.type = 'decimal'
    }
  }
  return { ...projection, op }
}

export function prepareRatios(ratios: Query['ratios'], aggregates: Aggregation[], startIndex: number): Ratio[] {
  const byKey = new Map(aggregates.map((item) => [item.column.key, item]))
  return ratios.map(({ key, numerator: numeratorKey, denominator: denominatorKey }, offset) => {
    const numerator = byKey.get(numeratorKey)
    const denominator = byKey.get(denominatorKey)
    if (!numerator || !denominator || !isNumeric(numerator.column.type) || !isNumeric(denominator.column.type)) {
      throw new EngineError('INVALID_AGGREGATE', 'Для отношения нужны два числовых агрегата запроса', { key })
    }
    const monetaryRatio = numerator.column.type === 'money' && denominator.column.type !== 'money'
    if (numerator.column.type !== 'money' && denominator.column.type === 'money') {
      throw new EngineError('INVALID_AGGREGATE', 'Отношение с денежным делителем требует денежный числитель', { key })
    }
    const index = startIndex + offset
    return {
      column: { key, type: monetaryRatio ? 'money' : 'decimal' },
      index,
      currency: monetaryRatio && !numerator.currencyAmounts ? sql`${sql.identifier(currencyName(numerator.index))}` : undefined,
      currencyAmounts: monetaryRatio && numerator.currencyAmounts,
      numerator,
      denominator,
    }
  })
}

export function compileCurrencyGuard(aggregates: Aggregation[], ratios: Ratio[], groupBy: SQL) {
  const disagreements = aggregates.filter((item) => item.currency).map(({ index }) =>
    sql`count(DISTINCT ${sql.identifier(currencyName(index))}) > 1`,
  )
  for (const { numerator, denominator } of ratios) {
    if (numerator.currency && denominator.currency) {
      const numeratorCurrency = sql.identifier(currencyName(numerator.index))
      const denominatorCurrency = sql.identifier(currencyName(denominator.index))
      disagreements.push(sql`min(${numeratorCurrency}) <> min(${denominatorCurrency})`)
    }
  }
  if (!disagreements.length) return
  return sql`
    SELECT EXISTS (
      SELECT 1 FROM source_rows ${groupBy}
      HAVING ${sql.join(disagreements, sql` OR `)}
    ) AS mixed
  `
}

export function aggregateCall(item: Aggregation, input = item.value ?? sql`*`) {
  return item.op === 'relatedCount'
    ? sql`COALESCE(sum(${input}), 0)`
    : sql`${aggregateOperations[item.op]}(${input})`
}

export function aggregateValue(item: Aggregation): Projection {
  const sourceValue = item.value ? sql.identifier(valueName(item.index)) : sql`*`
  return {
    ...item,
    value: aggregateCall(item, sql`${sourceValue}`),
    currency: item.currency ? sql`min(${sql.identifier(currencyName(item.index))})` : undefined,
  }
}

function divide(numerator: SQL, denominator: SQL) {
  return sql`(${numerator})::numeric / NULLIF((${denominator})::numeric, 0)`
}

export function ratioValue(item: Ratio): Projection {
  const numerator = sql.identifier(valueName(item.numerator.index))
  const denominator = sql.identifier(valueName(item.denominator.index))
  if (item.currencyAmounts) {
    const amount = divide(sql`money ->> 'amount'`, sql`${denominator}`)
    return { ...item, value: sql`(
      SELECT jsonb_agg(jsonb_build_object('amount', (${amount})::text, 'currency', money ->> 'currency')
        ORDER BY money ->> 'currency')
      FROM jsonb_array_elements(${numerator}) AS amounts(money)
      WHERE ${denominator} <> 0
    )` }
  }
  const scalar = (operand: Aggregation, name: typeof numerator) =>
    operand.currencyAmounts ? sql`${name} -> 0 ->> 'amount'` : sql`${name}`
  return { ...item, value: divide(scalar(item.numerator, numerator), scalar(item.denominator, denominator)) }
}

export function groupedCurrencyAmounts(aggregates: Aggregation[], keys: ReturnType<typeof projectionNames>, groupBy: SQL, historyColumns: SQL[]) {
  const scalar = aggregates.filter(item => !item.currencyAmounts)
  const columns = [...keys, ...scalar.map(aggregateValue).flatMap(project), ...historyColumns]
  // Агрегат без groupBy возвращает одну строку даже при пустом источнике.
  if (!columns.length) columns.push(sql`count(*) AS group_size`)
  const statements = [sql`scalar_groups AS (
    SELECT ${sql.join(columns, sql`, `)} FROM source_rows
    WHERE NOT (SELECT mixed FROM currency_guard) ${groupBy}
  )`]
  const joins: SQL[] = []
  const monetary: SQL[] = []
  for (const item of aggregates.filter(item => item.currencyAmounts)) {
    const alias = sql.identifier(`money_groups_${item.index}`)
    const value = sql.identifier(valueName(item.index))
    const currency = sql.identifier(currencyName(item.index))
    const packed = sql`jsonb_agg(jsonb_build_object('amount', ${value}::text, 'currency', ${currency})
      ORDER BY ${currency}) AS ${value}`
    statements.push(sql`${alias} AS (
      SELECT ${sql.join([...keys, packed], sql`, `)}
      FROM (
        SELECT ${sql.join([...keys, ...project(aggregateValue(item))], sql`, `)}
        FROM source_rows
        WHERE ${currency} IS NOT NULL AND NOT (SELECT mixed FROM currency_guard)
        GROUP BY ${sql.join([...keys, currency], sql`, `)}
      ) AS amounts ${groupBy}
    )`)
    const sameGroup = keys.map(key => sql`scalar_groups.${key} IS NOT DISTINCT FROM ${alias}.${key}`)
    joins.push(sql`LEFT JOIN ${alias} ON ${sameGroup.length ? sql.join(sameGroup, sql` AND `) : sql`TRUE`}`)
    monetary.push(sql`${alias}.${value}`)
  }
  statements.push(sql`aggregate_rows AS (
    SELECT scalar_groups.*, ${sql.join(monetary, sql`, `)}
    FROM scalar_groups ${sql.join(joins, sql` `)}
  )`)
  return statements
}

export function incompatibleUnits(): never {
  throw new EngineError('INVALID_AGGREGATE', 'В одной группе смешаны разные единицы. Считайте по каждому объекту отдельно.')
}
