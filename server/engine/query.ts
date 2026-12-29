import { sql, type SQL } from 'drizzle-orm'
import type { Pool } from 'pg'
import type { ChatScope } from '../../shared/chat'
import type { ComputedField, RollupField } from '../../shared/commands'
import type { Aggregate, FieldType, Money } from '../../shared/fields'
import type { CellValue, QueryColumn, QueryResult, QueryTotals } from '../../shared/model'
import { querySchema, tableQuerySchema, type Query, type TableFilter } from '../../shared/query'
import { withTransaction, type Tx } from '../db'
import { getCollection, getField, type CatalogLookup } from './catalog'
import { EngineError, parse } from './errors'
import { excludeMarkers } from './event-preview'
import { table } from './names'
import { eventCatalog } from './obligation-query'
import { calculateColumns, planSelection, validateFormula } from './query/arithmetic'
import { computedQuery, queryFieldIds, type RowQuery } from './query/computed'
import { compileFilter, filtersBySign, groupField, queryCalendar } from './query/filters'
import { afterBaseline, atSeriesEnds, movementJoin, refreshBoundary, timeSelection, type QueryCalendar } from './query/events'
import { formatDate, referenceLabel } from './query/labels'
import { compileSinceLast } from './query/since-last'
import { baseAlias, loadComputedSources, QuerySource, type ComputedSources, type SourceField } from './query/source'
import { compileTableFilter, prepareTableTotals } from './query/table-filter'
import { chatAccess, type ChatAccess } from './scope'

type Calendar = QueryCalendar
type QueryOptions = { splitCurrencies?: boolean, tableFilter?: TableFilter }

type Projection = {
  column: QueryColumn
  index: number
  value?: SQL
  currency?: SQL
  ambiguous?: SQL
  currencyAmounts?: boolean
  targetCollectionId?: string
  labelOnly?: boolean
  computed?: { id: string, definition: ComputedField }
}

type Aggregation = Projection & { op: Aggregate | 'relatedCount' }
type Ratio = Projection & { numerator: Aggregation, denominator: Aggregation }

const aggregateOperations = {
  count: sql`count`,
  sum: sql`sum`,
  avg: sql`avg`,
  min: sql`min`,
  max: sql`max`,
}

function isNumeric(type: FieldType) {
  return type === 'decimal' || type === 'integer' || type === 'money'
}

function valueName(index: number) {
  return `value_${index}`
}

function currencyName(index: number) {
  return `currency_${index}`
}

function knownFromName(index: number) {
  return `known_from_${index}`
}

function labelName(index: number) {
  return `label_${index}`
}

function isReference(projection: Projection) {
  return projection.column.type === 'link' || projection.column.type === 'choice'
}

function fieldProjection(key: string, field: SourceField, index: number): Projection {
  const { type, unit } = field.metadata
  return {
    column: { key, type, ...(unit === null ? {} : { unit }) },
    index,
    value: field.value,
    currency: field.currency,
    ambiguous: field.ambiguous,
    targetCollectionId: field.metadata.targetCollectionId ?? undefined,
    computed: field.metadata.computed ? { id: field.metadata.id, definition: field.metadata.computed } : undefined,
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

  if (selection.field.via && (op === 'sum' || op === 'avg')) {
    throw new EngineError(
      'INVALID_AGGREGATE',
      'Выполняйте расчёт от коллекции-владельца поля и используйте relatedCount для подсчёта связанных записей',
      { fieldId: selection.field.fieldId, operation: op },
    )
  }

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

function prepareRatios(ratios: Query['ratios'], aggregates: Aggregation[], startIndex: number): Ratio[] {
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

function validateShape(query: RowQuery) {
  const grouped = query.groupBy.length > 0 || query.aggregates.length > 0 || query.ratios.length > 0
  if (grouped && query.select.length > 0) {
    throw new EngineError('VALIDATION', 'Поля агрегированного запроса нужно перечислить в groupBy')
  }
  const keys = new Set<string>()
  const requested = [...query.select, ...query.groupBy, ...query.aggregates, ...query.ratios]
  for (const { key } of requested) {
    if (keys.has(key)) {
      throw new EngineError('VALIDATION', 'Ключ результата должен быть уникальным', { key })
    }
    keys.add(key)
  }
  return grouped
}

function project(projection: Projection) {
  const { index, value, currency, ambiguous } = projection
  return [
    ...(value ? [sql`${value} AS ${sql.identifier(valueName(index))}`] : []),
    ...(currency ? [sql`${currency} AS ${sql.identifier(currencyName(index))}`] : []),
    ...(ambiguous ? [sql`${ambiguous} AS ${sql.identifier('multiple_' + index)}`] : []),
  ]
}

function projectionNames(projection: Projection) {
  return [
    sql.identifier(valueName(projection.index)),
    ...(projection.currency ? [sql.identifier(currencyName(projection.index))] : []),
  ]
}

function compileCurrencyGuard(aggregates: Aggregation[], ratios: Ratio[], groupBy: SQL) {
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

function aggregateValue(item: Aggregation): Projection {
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

function ratioValue(item: Ratio): Projection {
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

function groupedCurrencyAmounts(aggregates: Aggregation[], keys: ReturnType<typeof projectionNames>, groupBy: SQL, historyColumns: SQL[]) {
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

function formatValue(item: Projection) {
  const name = sql.identifier(valueName(item.index))
  const value = sql`result.${name}`
  if (item.computed) return sql`${value} AS ${name}`
  if (item.currencyAmounts) {
    return sql`CASE WHEN jsonb_array_length(${value}) = 1 THEN ${value} -> 0 ELSE ${value} END AS ${name}`
  }
  const currency = sql`result.${sql.identifier(currencyName(item.index))}`
  let formatted = value
  switch (item.column.type) {
    case 'money':
      formatted = sql`CASE WHEN ${value} IS NOT NULL
        THEN jsonb_build_object('amount', ${value}::text, 'currency', ${currency})
      END`
      break
    case 'decimal':
      formatted = sql`${value}::text`
      break
    case 'date':
    case 'datetime':
      formatted = formatDate(value, item.column.type)
      break
    case 'link':
    case 'choice': {
      const label = sql`result.${sql.identifier(labelName(item.index))}`
      const reference = item.labelOnly ? label : sql`jsonb_build_object('id', ${value}, 'label', ${label})`
      formatted = sql`CASE WHEN ${value} IS NOT NULL THEN ${reference} END`
      break
    }
  }
  return sql`${formatted} AS ${name}`
}

function compileOrder(query: Query, projections: Projection[], dimensions: Projection[], grouped: boolean) {
  const orderedBy = new Set(query.orderBy.map(({ key }) => key))
  const byKey = new Map(projections.map((item) => [item.column.key, item]))
  const sortValues = (item: Projection) => {
    if (item.currencyAmounts) {
      const first = sql`result.${sql.identifier(valueName(item.index))} -> 0`
      return [sql`(${first} ->> 'currency')`, sql`(${first} ->> 'amount')::numeric`]
    }
    const names = isReference(item) ? [sql.identifier(labelName(item.index))] : projectionNames(item).reverse()
    return names.map(name => sql`result.${name}`)
  }
  const projectionsForOrder = query.orderBy.flatMap(({ key, direction }) => {
    const order = direction === 'asc' ? sql`ASC` : sql`DESC`
    if (!grouped && key === 'createdAt') {
      return sql`result.record_created_at ${order}`
    }
    if (!grouped && key === 'updatedAt') {
      return sql`result.record_updated_at ${order}`
    }
    const projection = byKey.get(key)
    if (!projection) {
      throw new EngineError('VALIDATION', 'Для сортировки нужен ключ поля результата', { key })
    }
    if (projection.computed) {
      throw new EngineError('VALIDATION', 'Сортировка по вычисляемому столбцу не поддерживается.', { key })
    }
    return sortValues(projection).map(value => sql`${value} ${order} NULLS LAST`)
  })
  if (grouped) {
    const groupKeys = dimensions.filter(({ column }) => !orderedBy.has(column.key))
    for (const projection of groupKeys) {
      projectionsForOrder.push(...sortValues(projection).map(value => sql`${value} ASC NULLS LAST`))
    }
    for (const reference of dimensions.filter(isReference)) {
      projectionsForOrder.push(sql`result.${sql.identifier(valueName(reference.index))} ASC NULLS LAST`)
    }
  } else {
    if (!projectionsForOrder.length) {
      projectionsForOrder.push(sql`result.record_created_at DESC`)
    }
    projectionsForOrder.push(sql`result.record_id ASC`)
  }
  return projectionsForOrder.length ? sql`ORDER BY ${sql.join(projectionsForOrder, sql`, `)}` : sql``
}

async function prepareRows(
  tx: Tx, query: RowQuery, calendar: Calendar, computed?: ComputedSources, labelOnly?: Set<string>, splitCurrencies = false,
  tableFilter?: TableFilter, catalog?: CatalogLookup,
) {
  const grouped = validateShape(query)
  const metadata = computed ?? calendar.page?.tables ?? calendar.series?.tables
  const collection = catalog?.collection(query.collectionId) ?? metadata?.get(query.collectionId)?.meta ?? await getCollection(tx, query.collectionId)
  const activePeriod = collection.event?.dateFieldId && (tableFilter?.from || tableFilter?.to)
  const activeTableFilter = tableFilter?.text || activePeriod ? tableFilter : undefined
  if (activeTableFilter && grouped) throw new EngineError('VALIDATION', 'Поиск и период таблицы доступны в запросе строк.')
  const sectionTables = query.excludeMarkers || activeTableFilter
    ? calendar.page?.tables.has(collection.id)
      ? new Map([...calendar.page.tables].filter(([, item]) => item.meta.sectionId === collection.sectionId))
      : await eventCatalog(tx, collection.sectionId)
    : undefined
  const ordinary = sectionTables && excludeMarkers(sectionTables).get(collection.id)
  const source = new QuerySource(tx, collection, metadata, query.movements, catalog)
  const movement = await movementJoin(query, collection.event, source)
  const timing = await timeSelection(query, collection.event, source, calendar, grouped, !!computed)
  const dimensions: Projection[] = []
  // Для детализации движения отбор идёт по сторонам, но редактируется одна исходная строка.
  const raw = query.movements && !grouped ? new QuerySource(tx, collection, metadata, false, catalog) : source
  const { columns, steps, zeroInputs } = await planSelection(raw, query.select, !catalog)
  if (raw !== source) source.joins.push(...raw.joins)
  for (const [index, field] of columns.entries()) {
    dimensions.push({
      ...fieldProjection(query.select[index]?.key ?? '', field, index), labelOnly: labelOnly?.has(field.metadata.id),
    })
  }
  for (const selection of query.groupBy) {
    const field = await source.resolve(selection.field)
    const bucket = groupField(field, selection.period, calendar.timeZone)
    dimensions.push(fieldProjection(selection.key, bucket, dimensions.length))
  }
  const aggregates: Aggregation[] = []
  for (const aggregate of query.aggregates) {
    const projection = await prepareAggregate(aggregate, source, dimensions.length + aggregates.length, query.magnitude)
    if (movement.measures) delete projection.column.unit
    if (splitCurrencies && projection.currency) projection.currencyAmounts = true
    aggregates.push(projection)
  }
  const separateCurrencies = aggregates.some(item => item.currencyAmounts)
  const ratios = prepareRatios(query.ratios, aggregates, dimensions.length + aggregates.length)
  const projections = [...dimensions, ...aggregates, ...ratios]

  let unit: { fieldId: string, value: SQL } | undefined
  if (query.sinceLast && (query.timeline || (!computed && collection.event))) {
    const metric = query.aggregates.find((item, index) => 'field' in item && !item.field.via && aggregates[index]?.currency)
    const fieldId = metric && 'field' in metric ? metric.field.fieldId : collection.event?.valueFieldId
    if (fieldId) {
      const { currency } = await source.resolve({ fieldId })
      if (currency) unit = { fieldId, value: currency }
    }
  }
  const period = query.sinceLast
    ? await compileSinceLast(tx, source, collection.id, query.sinceLast, !!computed, timing, unit, catalog?.historical)
    : undefined
  const filters = [sql`${baseAlias}.deleted = FALSE`]
  if (timing?.filter) filters.push(timing.filter)
  if (query.excludeMarkers && ordinary) filters.push(ordinary)
  const filteredTable = activeTableFilter ? sectionTables?.get(collection.id) : undefined
  if (activeTableFilter && filteredTable) {
    filters.push(...await compileTableFilter(activeTableFilter, filteredTable, source, calendar.timeZone))
  }
  if (query.baseline) {
    const { targetCollectionId, value } = dimensions[0] ?? {}
    const dateFieldId = collection.event?.dateFieldId
    if (!targetCollectionId || !value || !dateFieldId) {
      throw new EngineError('VALIDATION', 'Для свода от отметки нужны дата действия и ссылка на таблицу отметок.')
    }
    filters.push(await afterBaseline(query.baseline, { collectionId: targetCollectionId, recordId: value }, dateFieldId, calendar, source))
    filters.push(sql`${aggregates[0]!.value} IS NOT NULL`)
  }
  if (query.recordIds) filters.push(sql`${baseAlias}.id = ANY(${sql.param(query.recordIds)}::uuid[])`)
  if (period && !timing?.samples) filters.push(period.predicate())
  let signedAmounts = false
  for (const condition of query.filters) {
    const field = await source.resolve(condition.field)
    signedAmounts ||= filtersBySign(field, condition, collection.event?.valueFieldId)
    filters.push(compileFilter(field, condition, calendar.now, calendar.timeZone))
  }
  // Тот же отбор применяется к итогам и их детализации, включая ранее
  // сохранённые запросы. История от отметки по умолчанию остаётся полной.
  const skipMarked = query.excludeMarked ?? (signedAmounts && !period)
  const unmarked = skipMarked || filteredTable ? await source.excludeMarked() : []
  if (skipMarked) filters.push(...unmarked)
  const totals = filteredTable && sectionTables && prepareTableTotals(filteredTable, [...sectionTables.values()], [
    ...(skipMarked ? [] : unmarked),
    ...(ordinary && !query.excludeMarkers ? [ordinary] : []),
  ])

  const recordColumns = grouped ? [] : [
    sql`${baseAlias}.version AS record_version`,
    sql`${baseAlias}.created_at AS record_created_at`,
    sql`${baseAlias}.updated_at AS record_updated_at`,
    ...(timing ? [sql`${timing.planned} AS record_planned`] : []),
  ]
  const sourceColumns = [
    sql`${baseAlias}.id AS record_id`, ...recordColumns, ...[...dimensions, ...aggregates].flatMap(project),
    ...(totals?.columns ?? []),
  ]
  const samples = timing?.samples?.map(({ row }, i) => {
    const key = sql.identifier('sample_' + i)
    sourceColumns.push(sql`(${row}${period ? sql` AND ${period.predicate(i)}` : sql``}) AS ${key}`)
    return key
  })
  const historyColumns: SQL[] = []
  if (timing?.markerDay) {
    sourceColumns.push(sql`period_start.first_marker`)
    // В пакетном своде WHERE включает строки всех точек. Для начала истории
    // важны только слагаемые последней точки. В LATERAL отбор уже в WHERE.
    const current = samples?.at(-1) ?? sql`TRUE`
    for (const metric of [...aggregates, ...ratios]) {
      const inputs = 'numerator' in metric ? [metric.numerator, metric.denominator] : [metric]
      const present = inputs.map(item => item.value ? sql`${sql.identifier(valueName(item.index))} IS NOT NULL` : sql`TRUE`)
      const start = sql`max(first_marker) FILTER (WHERE ${current} AND (${sql.join(present, sql` OR `)}))`
      historyColumns.push(sql`${formatDate(start, 'date')} AS ${sql.identifier(knownFromName(metric.index))}`)
    }
  }
  const compareUnits = grouped && movement.measures
  if (compareUnits) sourceColumns.push(sql`sides.unit AS measure_unit`)
  const groupKeys = dimensions.flatMap(projectionNames)
  const grouping = [...groupKeys]
  if (computed) {
    for (const aggregate of aggregates) {
      if (aggregate.currency) grouping.push(sql.identifier(currencyName(aggregate.index)))
    }
  }
  const groupBy = grouping.length > 0 && grouped ? sql`GROUP BY ${sql.join(grouping, sql`, `)}` : sql``
  // Денежное отношение двух мер определено только для одной совпадающей валюты.
  const checkedCurrencies = separateCurrencies
    ? [...new Set(ratios.filter(item => item.numerator.currency && item.denominator.currency)
      .flatMap(item => [item.numerator, item.denominator]))]
    : aggregates
  // И при разных единицах проверка обязана вернуть строку, даже если OFFSET
  // увёл за последнюю группу и в ответе нет данных.
  const currencyCheck = computed ? undefined : compileCurrencyGuard(checkedCurrencies, ratios, groupBy)
    ?? (compareUnits ? sql`SELECT FALSE AS mixed` : undefined)
  const statements = [
    sql`source_rows AS (
      SELECT ${raw !== source ? sql`DISTINCT ON (${baseAlias}.id)` : sql``} ${sql.join(sourceColumns, sql`, `)}
      FROM ${table(collection.id)} AS ${baseAlias}
      ${movement.join}
      ${period?.join ?? sql``}
      ${sql.join(source.joins, sql` `)}
      WHERE ${sql.join(filters, sql` AND `)}
    )`,
  ]
  if (totals) statements.push(sql`table_totals AS (${totals.statement})`)
  if (currencyCheck || separateCurrencies) statements.push(sql`currency_guard AS (${currencyCheck ?? sql`SELECT FALSE AS mixed`})`)
  let resultTable = 'source_rows'
  if (separateCurrencies) {
    statements.push(...groupedCurrencyAmounts(aggregates, groupKeys, groupBy, historyColumns))
    resultTable = 'aggregate_rows'
  }
  else if (grouped) {
    const metrics = aggregates.map(aggregateValue)
    if (samples) {
      // В своде одна мера. FILTER оставляет способ её расчёта тем же, что у текущего числа.
      const metric = metrics[0]!
      const values = samples.map(key => sql`${metric.value!} FILTER (WHERE ${key})`)
      metric.value = sql`unnest(ARRAY[${sql.join(values, sql`, `)}])`
    }
    const aggregatedValues = [...groupKeys, ...metrics.flatMap(project), ...historyColumns]
    if (samples) aggregatedValues.push(sql`generate_series(1, ${samples.length}::int) AS point`)
    statements.push(sql`aggregate_rows AS (
      SELECT ${sql.join(aggregatedValues, sql`, `)}
      FROM source_rows
      ${currencyCheck ? sql`WHERE NOT (SELECT mixed FROM currency_guard)` : sql``}
      ${groupBy}
    )`)
    resultTable = 'aggregate_rows'
  }
  if (ratios.length > 0) {
    const ratioValues = ratios.map(ratioValue).flatMap(project)
    statements.push(sql`ratio_rows AS (
      SELECT aggregate_rows.*, ${sql.join(ratioValues, sql`, `)}
      FROM aggregate_rows
    )`)
    resultTable = 'ratio_rows'
  }

  const unitGuard = compareUnits
    ? sql`EXISTS (SELECT 1 FROM source_rows ${groupBy} HAVING count(DISTINCT coalesce(measure_unit, '')) > 1)`
    : undefined
  return { statements, resultTable, source, dimensions, aggregates, projections, grouped, steps, zeroInputs, timing, unitGuard, currencyCheck, totals }
}

export async function validateComputedField(
  tx: Tx, collectionId: string, field: ComputedField, access?: ChatAccess, replacing?: string, catalog?: CatalogLookup,
) {
  if ('op' in field) {
    await access?.computed(field)
    const collection = catalog?.collection(collectionId) ?? await getCollection(tx, collectionId)
    return validateFormula(new QuerySource(tx, collection, undefined, false, catalog), field, replacing, !catalog)
  }
  const query = computedQuery(field)
  await access?.query(query)
  if (field.movements || catalog?.historical) {
    const { event } = catalog?.collection(field.sourceCollectionId) ?? await getCollection(tx, field.sourceCollectionId)
    if (field.movements && (event?.transfer?.fromFieldId !== field.linkFieldId
      || (catalog?.historical && event?.valueFieldId !== field.fieldId))) {
      if (!catalog?.historical || field.aggregate !== 'sum') {
        throw new EngineError('INVALID_AGGREGATE', 'Для двух направлений группируйте по исходной ссылке fromFieldId.')
      }
      query.movements = false
    }
    // После архивации свода действующая таблица может потерять дату события.
    if (catalog?.historical && !event?.dateFieldId && !query.sinceLast) {
      query.timeline = 'all'
      query.baseline = undefined
    }
  }
  const { dimensions, aggregates } = await prepareRows(tx, query, queryCalendar('UTC', new Date()), undefined, undefined, false, undefined, catalog)
  if (dimensions[0]?.targetCollectionId !== collectionId) {
    throw new EngineError('VALIDATION', 'linkFieldId должен ссылаться из исходной таблицы на таблицу вычисляемого столбца.', {
      collectionId, linkFieldId: field.linkFieldId,
    })
  }
  const { type, unit } = aggregates[0]!.column
  if (field.zeroFieldId) {
    await access?.field(field.zeroFieldId, 'zeroFieldId')
    const target = catalog?.field(field.zeroFieldId) ?? await getField(tx, field.zeroFieldId)
    const compatible = isNumeric(target.type) && (target.type === 'money') === (type === 'money') && target.unit === (unit ?? null)
    if (target.collectionId !== collectionId || target.computed || !compatible) {
      throw new EngineError('VALIDATION', 'Выберите вводимое числовое поле той же таблицы с совместимым типом и единицей.', {
        fieldId: field.zeroFieldId,
      })
    }
    if (field.baseline) {
      const { atFieldId } = field.baseline
      await access?.field(atFieldId, 'atFieldId')
      const date = catalog?.field(atFieldId) ?? await getField(tx, atFieldId)
      if (date.collectionId !== collectionId || date.computed || date.type !== 'datetime') {
        throw new EngineError('VALIDATION', 'Для времени отметки нужно вводимое поле даты и времени той же таблицы.', { fieldId: atFieldId })
      }
      return { type: target.type, unit }
    }
  }
  return { type, unit, ...(field.movements && !query.movements && { previousMovement: true }) }
}

async function computedValues(tx: Tx, calendar: Calendar, query: RowQuery, sources: ComputedSources) {
  const { statements, resultTable, dimensions, aggregates, unitGuard, timing } = await prepareRows(tx, query, calendar, sources)
  const owner = sql.identifier(valueName(dimensions[0]!.index))
  const metric = aggregates[0]!
  const key = valueName(metric.index)
  const order = metric.currency ? sql`ORDER BY result.${sql.identifier(currencyName(metric.index))}` : sql``
  // Страница уже ограничена списком владельцев. LIMIT здесь мог бы потерять часть валют.
  const statement = sql`
    WITH ${sql.join(statements, sql`, `)}
    SELECT ${timing?.samples ? sql`result.point,` : sql``} result.${owner} AS owner, ${formatValue(metric)}
      ${timing?.markerDay ? sql`, result.${sql.identifier(knownFromName(metric.index))} AS known_from` : sql``}
      ${unitGuard ? sql`, ${unitGuard} AS incompatible` : sql``}
    FROM ${sql.identifier(resultTable)} AS result ${order}
  `
  const { rows } = await tx.execute<{ owner: string, point?: number, known_from?: string | null } & Record<string, CellValue>>(
    timing?.samples ? statement : atSeriesEnds(statement, calendar))
  if (rows.some(row => row.incompatible)) incompatibleUnits()
  const values = new Map<string, CellValue>()
  const knownFrom = new Map<string, string>()
  for (const row of rows) {
    // В ранней точке может ещё не быть ни одной строки одной из сегодняшних групп.
    if (row.known_from && row.point === calendar.series?.days.length && row.known_from > (knownFrom.get(row.owner) ?? '')) {
      knownFrom.set(row.owner, row.known_from)
    }
    const ownerKey = row.point ? row.owner + '/' + row.point : row.owner
    const value = row[key]
    if (value == null) {
      // У отфильтрованных строк ещё не было события. Для отметки это нулевое изменение.
      if (timing?.samples && query.baseline) continue
      if (!values.has(ownerKey)) values.set(ownerKey, null)
      continue
    }
    const previous = values.get(ownerKey)
    if (previous && metric.currency) {
      const amounts = Array.isArray(previous) ? previous : [previous as Money]
      amounts.push(value as Money)
      values.set(ownerKey, amounts)
    }
    else values.set(ownerKey, value)
  }
  return { values, knownFrom }
}

function zeroLike(value: CellValue | undefined): CellValue {
  if (typeof value === 'string' || typeof value === 'number') return '0'
  if (value && typeof value === 'object' && 'currency' in value) return { amount: '0', currency: value.currency }
  return null
}

async function fillRollups(tx: Tx, calendar: Calendar, projections: Projection[], page: CellValue[][], zeroInputs: Map<number, number>) {
  if (!page.length) return
  // Один столбец может быть выбран под несколькими именами, в том числе через ссылку.
  const requests = new Map<string, { definition: RollupField, keys: number[] }>()
  for (const { computed, index } of projections) {
    if (!computed || 'op' in computed.definition) continue
    const request = requests.get(computed.id) ?? { definition: computed.definition, keys: [] }
    request.keys.push(index)
    requests.set(computed.id, request)
  }
  const queries: { query: RowQuery, keys: number[], empty: '0' | null }[] = []
  const fieldIds = new Set<string>()
  for (const { definition, keys } of requests.values()) {
    const owners = new Set<string>()
    for (const row of page) {
      for (const key of keys) {
        const owner = row[key]
        if (typeof owner === 'string') owners.add(owner)
      }
    }
    if (!owners.size) continue
    const query = computedQuery(definition, [...owners])
    for (const id of queryFieldIds(query)) fieldIds.add(id)
    queries.push({ query, keys, empty: definition.aggregate === 'count' ? '0' : null })
  }
  if (!queries.length) return
  const sources = calendar.page?.tables ?? calendar.series?.tables ?? await loadComputedSources(tx, fieldIds)
  const days = calendar.series?.days
  const unknownPoints = new Set<number>()
  for (const { query, keys, empty } of queries) {
    const { values, knownFrom } = await computedValues(tx, calendar, query, sources)
    for (const [i, row] of page.entries()) {
      const point = days ? i % days.length : 0
      for (const key of keys) {
        const owner = row[key]
        if (typeof owner !== 'string') continue
        if (days && days[point]! < (knownFrom.get(owner) ?? '')) unknownPoints.add(i)
        const value = values.get(days ? owner + '/' + (point + 1) : owner)
        const zeroInput = zeroInputs.get(key)
        row[key] = value === undefined && zeroInput !== undefined ? zeroLike(row[zeroInput]) : value ?? empty
      }
    }
  }
  return unknownPoints
}

function incompatibleUnits(): never {
  throw new EngineError('INVALID_AGGREGATE', 'В одной группе смешаны разные единицы. Считайте по каждому объекту отдельно.')
}

type ResultRow = {
  mixed?: boolean
  present: boolean | null
  record_id?: string
  record_version?: number
  totals?: QueryTotals
} & Record<string, CellValue>

export async function prepareQuery(
  tx: Tx, query: Query, calendar: Calendar, access?: ChatAccess, { splitCurrencies = false, tableFilter }: QueryOptions = {},
) {
  const labelOnly = await access?.query(query)
  const prepared = await prepareRows(tx, query, calendar, undefined, labelOnly, splitCurrencies, tableFilter)
  const { statements, source, dimensions, projections, grouped } = prepared
  let { resultTable } = prepared
  const labels: SQL[] = []
  const labelJoins: SQL[] = []
  for (const projection of projections.filter(isReference)) {
    const value = sql`result.${sql.identifier(valueName(projection.index))}`
    const reference = await referenceLabel(source, value, projection.index, projection.targetCollectionId, projection.labelOnly)
    labels.push(sql`CASE WHEN ${value} IS NOT NULL THEN COALESCE(NULLIF(${reference.label}, ''), 'Без названия')
      END AS ${sql.identifier(labelName(projection.index))}`)
    labelJoins.push(...reference.joins)
  }
  if (labels.length) {
    statements.push(sql`labeled_rows AS (
      SELECT result.*, ${sql.join(labels, sql`, `)}
      FROM ${sql.identifier(resultTable)} AS result
      ${sql.join(labelJoins, sql` `)}
    )`)
    resultTable = 'labeled_rows'
  }

  const visible = grouped ? projections : projections.slice(0, query.select.length)
  const orderBy = compileOrder(query, visible, dimensions, grouped)
  const guard = prepared.currencyCheck ? { cte: sql`currency_guard`, on: sql`NOT guard.mixed`, column: sql`guard.mixed` }
    : prepared.totals ? { cte: sql`table_totals`, on: sql`TRUE`, column: sql`guard.totals` } : undefined
  const selected = guard ? [guard.column, sql`result.present`] : [sql`TRUE AS present`]
  if (prepared.unitGuard) selected.push(sql`${prepared.unitGuard} AS incompatible`)
  if (!grouped) {
    selected.push(sql`result.record_id`, sql`result.record_version`)
    if (prepared.timing) selected.push(sql`result.record_planned`)
  }
  selected.push(...projections.map(formatValue))
  if (prepared.timing?.markerDay) {
    for (const { index } of projections.slice(dimensions.length)) {
      selected.push(sql`result.${sql.identifier(knownFromName(index))}`)
    }
  }
  for (const { index, ambiguous } of projections) {
    if (ambiguous) selected.push(sql`result.${sql.identifier('multiple_' + index)}`)
  }
  const select = sql`WITH ${sql.join(statements, sql`, `)} SELECT ${sql.join(selected, sql`, `)}`
  const pageSource = sql`FROM ${sql.identifier(resultTable)} AS result ${orderBy}
    LIMIT ${query.limit} OFFSET ${query.offset ?? 0}`
  // Проверка валют и итог доступны, даже если на выбранной странице нет строк.
  const selectPage = guard
    ? sql`${select} FROM ${guard.cte} AS guard
        LEFT JOIN LATERAL (SELECT TRUE AS present, result.* ${pageSource}) AS result ON ${guard.on} ${orderBy}`
    : sql`${select} ${pageSource}`

  async function finish(rows: ResultRow[]): Promise<QueryResult> {
    if (rows.some(row => row.incompatible)) incompatibleUnits()
    if (rows.some(row => row.mixed)) {
      throw new EngineError('MIXED_CURRENCIES', 'В агрегате или отношении смешаны разные валюты')
    }
    const selectedRows = rows.filter(row => row.present)
    // Для формулы повторяем только выбранных владельцев в памяти. Сами
    // своды запрашиваются одним пакетом по всем владельцам и границам.
    const series = !grouped && calendar.series
    const page = series ? selectedRows.flatMap(row => series.ends.map(() => row)) : selectedRows
    const values = page.map(row => projections.map(({ index, ambiguous }): CellValue =>
      ambiguous && row['multiple_' + index] ? { error: 'MULTIPLE_RECORDS' } : row[valueName(index)] ?? null))
    const unknownPoints = await fillRollups(tx, calendar, projections, values, prepared.zeroInputs)
    await calculateColumns(tx, prepared.steps, values)
    if (series) {
      // Это отсутствие истории, а не пустая ячейка. firstOf не может подставить другое число.
      for (const i of unknownPoints ?? []) values[i]!.fill(null)
      for (const { at } of prepared.steps) {
        if (at === undefined) continue
        // На объекте хранится только последняя отметка. Раньше неё
        // неизвестен весь результат, даже если у формулы есть firstOf.
        for (const [i, row] of values.entries()) {
          if (Date.parse(String(row[at])) > Date.parse(series.ends[i % series.ends.length]!)) row.fill(null)
        }
      }
    }
    else if (prepared.timing?.markerDay && calendar.series) {
      // У агрегата карточки нет GROUP BY, на каждую дату приходится одна строка.
      const current = page.at(-1)
      for (const { index } of visible) {
        const from = current?.[knownFromName(index)]
        if (typeof from !== 'string') continue
        for (const [i, row] of values.entries()) {
          if (calendar.series.days[i]! < from) row[index] = null
        }
      }
    }
    return {
      ...(!grouped && prepared.timing ? { plannedIds: page.filter(row => row.record_planned).map(row => row.record_id!) } : {}),
      ...(rows[0]?.totals ? { totals: rows[0].totals } : {}),
      columns: visible.map(({ column, labelOnly }) => labelOnly ? { ...column, type: 'text' } : column),
      rows: page.map((row, i) => {
        const record = Object.fromEntries(visible.map(({ column, index }) => [column.key, values[i]![index]!]))
        return grouped ? record : { id: row.record_id!, version: row.record_version!, ...record }
      }),
    }
  }
  return { statement: grouped ? atSeriesEnds(selectPage, calendar) : selectPage, finish }
}

export async function validateQueryColumns(tx: Tx, query: Query, calendar: Calendar, catalog: CatalogLookup, labelOnly?: Set<string>) {
  const { source, grouped, dimensions, projections } = await prepareRows(tx, query, calendar, undefined, labelOnly, true, undefined, catalog)
  for (const projection of projections.filter(isReference)) {
    await referenceLabel(source, sql`NULL`, projection.index, projection.targetCollectionId, projection.labelOnly)
  }
  const visible = grouped ? projections : projections.slice(0, query.select.length)
  compileOrder(query, visible, dimensions, grouped)
  return visible.map(({ column, labelOnly }) => labelOnly ? { ...column, type: 'text' as const } : column)
}

export async function executeQuery(
  tx: Tx, query: Query, calendar: Calendar, access?: ChatAccess, options: QueryOptions = {},
): Promise<QueryResult> {
  const planned = await prepareQuery(tx, query, calendar, access, options)
  const { rows } = await tx.execute<ResultRow>(planned.statement)
  return planned.finish(rows)
}

export async function runQuery(
  input: unknown,
  { pool, timeZone = 'UTC', now = new Date(), scope }: { pool: Pool, timeZone?: string, now?: Date, scope?: ChatScope },
): Promise<QueryResult> {
  const { tableFilter, ...query } = scope
    ? { ...parse(querySchema, input), tableFilter: undefined }
    : parse(tableQuerySchema, input)
  const calendar = queryCalendar(timeZone, now)
  return withTransaction(pool, async (tx) => {
    const result = await executeQuery(tx, query, calendar, await chatAccess(tx, scope), { tableFilter })
    return { ...result, ...await refreshBoundary(tx, calendar) }
  }, 'read')
}
