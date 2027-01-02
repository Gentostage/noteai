import { sql, type SQL } from 'drizzle-orm'
import type { TableFilter } from '../../../shared/query'
import type { Tx } from '../../db'
import { getCollection, type CatalogLookup } from '../catalog'
import { EngineError } from '../errors'
import { excludeMarkers } from '../event-preview'
import { table } from '../names'
import { eventCatalog } from '../obligation-query'
import {
  aggregateValue, compileCurrencyGuard, groupedCurrencyAmounts, isNumeric, prepareAggregate, prepareRatios, ratioValue,
  validateAggregateReference, type Aggregation,
} from './aggregates'
import { planSelection } from './arithmetic'
import type { RowQuery } from './computed'
import { afterBaseline, movementJoin, timeSelection, type QueryCalendar } from './events'
import { compileFilter, filtersBySign, groupField } from './filters'
import { formatDate } from './labels'
import { currencyName, fieldProjection, knownFromName, project, projectionNames, valueName, type Projection } from './projection'
import { compileSinceLast } from './since-last'
import { baseAlias, QuerySource, type ComputedSources } from './source'
import { compileTableConditions, compileTableFilter } from './table-filter'
import { prepareGroupedTableTotals, prepareTableGroup } from './table-groups'
import { preparePlainTableTotals, tableMeasures, type TableMeasure } from './table-totals'

export type QueryOptions = {
  splitCurrencies?: boolean
  tableFilter?: TableFilter
  fileMode?: 'names' | 'full'
  requireInput?: { fieldId: string, inputId: string }
}
type RowOptions = QueryOptions & { computed?: ComputedSources, labelOnly?: Set<string>, catalog?: CatalogLookup, knownMarker?: boolean }
type RowRequest = { tx: Tx, query: RowQuery, calendar: QueryCalendar, options: RowOptions }

function validateShape(query: RowQuery) {
  const grouped = query.groupBy.length > 0 || query.aggregates.length > 0 || query.ratios.length > 0
  if (grouped && query.select.length > 0) {
    throw new EngineError('VALIDATION', 'Поля агрегированного запроса нужно перечислить в groupBy', {}, 'select, несовместим с группировкой')
  }
  const keys = new Set<string>()
  for (const part of ['select', 'groupBy', 'aggregates', 'ratios'] as const) {
    for (const { key } of query[part]) {
      if (keys.has(key)) {
        throw new EngineError('VALIDATION', 'Ключ результата должен быть уникальным', { key }, `${part}[].key, повтор ключа`)
      }
      keys.add(key)
    }
  }
  return grouped
}

async function prepareSource({ tx, query, calendar, options }: RowRequest) {
  const { computed, catalog, tableFilter } = options
  const grouped = validateShape(query)
  const metadata = computed ?? calendar.page?.tables ?? calendar.series?.tables
  const collection = catalog?.collection(query.collectionId) ?? metadata?.get(query.collectionId)?.meta ?? await getCollection(tx, query.collectionId)
  const activePeriod = collection.event?.dateFieldId && (tableFilter?.from || tableFilter?.to)
  const activeTableFilter = tableFilter?.text || activePeriod || tableFilter?.conditions?.length || tableFilter?.groupBy || tableFilter?.metric
    ? tableFilter : undefined
  if (activeTableFilter && grouped) throw new EngineError('VALIDATION', 'Отбор и группы таблицы доступны в запросе записей.')
  const sectionTables = query.excludeMarkers || activeTableFilter
    ? calendar.page?.tables.has(collection.id)
      ? new Map([...calendar.page.tables].filter(([, item]) => item.meta.sectionId === collection.sectionId))
      : await eventCatalog(tx, collection.sectionId)
    : undefined
  const ordinary = sectionTables && excludeMarkers(sectionTables).get(collection.id)
  const source = new QuerySource(tx, collection, metadata ?? sectionTables, query.movements, catalog)
  const movement = await movementJoin(query, collection.event, source)
  const timing = await timeSelection(query, collection.event, source, calendar, grouped || !!activeTableFilter?.metric, !!computed)
  // Для детализации движения отбор идёт по сторонам, но редактируется одна исходная строка.
  const raw = query.movements && !grouped ? new QuerySource(tx, collection, metadata ?? sectionTables, false, catalog) : source
  return { source, raw, collection, grouped, movement, timing, sectionTables, activeTableFilter, ordinary, fileMode: grouped ? undefined : options.fileMode }
}

type SourcePlan = Awaited<ReturnType<typeof prepareSource>>

async function selectColumns({ query, calendar, options }: RowRequest, input: SourcePlan) {
  const { source, raw, movement, grouped } = input
  const { labelOnly, splitCurrencies, catalog } = options
  const dimensions: Projection[] = []
  const { columns, steps, zeroInputs } = await planSelection(raw, query.select, !catalog)
  const required = options.requireInput
  if (required) {
    const indexOf = (id: string) => query.select.findIndex(({ field }) => !field.via && field.fieldId === id)
    const target = indexOf(required.fieldId)
    const step = steps.find(s => s.target === target)
    if (!step) throw new EngineError('VALIDATION', 'Укажите вычисляемый столбец для проверки отметки.')
    step.requiredInput = indexOf(required.inputId)
  }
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
  const visible = grouped ? projections : projections.slice(0, query.select.length)
  return { dimensions, aggregates, ratios, projections, visible, separateCurrencies, steps, zeroInputs }
}

type ColumnPlan = Awaited<ReturnType<typeof selectColumns>>

async function tableMetric(
  metric: NonNullable<TableFilter['metric']>, { source, collection, movement }: SourcePlan, movements?: boolean,
) {
  if (movements && (metric.op !== 'sum' || metric.field.via || metric.field.fieldId !== collection.event?.valueFieldId)) {
    throw new EngineError('INVALID_AGGREGATE', 'В двух направлениях суммируйте только основную величину события.')
  }
  if (metric.op === 'count') return
  validateAggregateReference(metric.op, metric.field)
  const { metadata, value, currency } = await source.resolve(metric.field)
  if (!isNumeric(metadata.type) || !metadata.aggregates.includes(metric.op) || (metric.currency && !currency)) {
    throw new EngineError('INVALID_AGGREGATE', 'Выберите числовой столбец, для которого доступен этот итог.',
      { fieldId: metadata.id })
  }
  const measure: TableMeasure = { field: metadata, value, currency, unit: movement.measures ? sql`sides.unit` : sql`${metadata.unit}::text` }
  return measure
}

async function filterRows({ tx, query, calendar, options }: RowRequest, input: SourcePlan, columns: ColumnPlan) {
  const { source, raw, collection, timing, sectionTables, activeTableFilter, ordinary } = input
  const { dimensions, aggregates } = columns
  const { computed, catalog } = options
  const metric = activeTableFilter?.metric
  const measure = metric ? await tableMetric(metric, input, query.movements) : undefined
  let unit: { fieldId: string, value: SQL } | undefined
  if (query.sinceLast && (query.timeline || (!computed && collection.event))) {
    const aggregate = query.aggregates.find((item, index) => 'field' in item && !item.field.via && aggregates[index]?.currency)
    const fieldId = metric && metric.op !== 'count' && !metric.field.via && measure?.currency ? metric.field.fieldId
      : aggregate && 'field' in aggregate ? aggregate.field.fieldId : collection.event?.valueFieldId
    if (fieldId) {
      const { currency } = await source.resolve({ fieldId })
      if (currency) unit = { fieldId, value: currency }
    }
  }
  const period = query.sinceLast
    ? await compileSinceLast(tx, source, collection.id, query.sinceLast, !!computed || options.knownMarker, timing, unit, catalog?.historical)
    : undefined
  const filters = [sql`${baseAlias}.deleted = FALSE`]
  if (timing?.filter) filters.push(timing.filter)
  if (query.excludeMarkers && ordinary) filters.push(ordinary)
  const filteredTable = activeTableFilter ? sectionTables?.get(collection.id) : undefined
  if (activeTableFilter && filteredTable) {
    filters.push(...await compileTableFilter(activeTableFilter, filteredTable, source, calendar.timeZone))
    if (activeTableFilter.conditions?.length) {
      filters.push(...await compileTableConditions(activeTableFilter.conditions, source, calendar))
    }
  }
  if (measure) {
    filters.push(sql`${measure.value} IS NOT NULL`)
    if (metric && metric.op !== 'count' && metric.currency) filters.push(sql`${measure.currency} = ${metric.currency}::text`)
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
  const tables = calendar.page?.tables ?? sectionTables
  const unmarked = skipMarked || (filteredTable && !metric)
    ? await source.excludeMarked(tables?.has(collection.id) ? tables : undefined) : []
  if (skipMarked) filters.push(...unmarked)
  const group = activeTableFilter?.groupBy ? await prepareTableGroup(raw, activeTableFilter.groupBy, calendar.timeZone) : undefined
  const separateRecords = !!metric && raw !== source
  let totals: { columns: SQL[], statements: SQL[] } | undefined
  if (filteredTable && sectionTables) {
    const measures = metric ? (measure ? [measure] : []) : tableMeasures(filteredTable, [...sectionTables.values()], source.joins)
    const eligible = metric ? [] : [
      ...(skipMarked ? [] : unmarked),
      ...(ordinary && !query.excludeMarkers ? [ordinary] : []),
    ]
    const records = separateRecords ? 'table_records' : 'source_rows'
    const operation = metric && metric.op !== 'count' ? metric.op : 'sum'
    if (group) {
      totals = prepareGroupedTableTotals(group, measures, eligible, activeTableFilter?.collapsed ?? [], records, operation)
    } else {
      const { columns, statement } = preparePlainTableTotals(measures, eligible, records, operation)
      totals = { columns, statements: [sql`table_totals AS (${statement})`] }
    }
  }
  return { period, filters, totals, tableGrouped: !!group, separateRecords }
}

type RowFilter = Awaited<ReturnType<typeof filterRows>>

function sourceProjection(input: SourcePlan, columns: ColumnPlan, { totals, period }: RowFilter) {
  const { grouped, timing, movement } = input
  const { dimensions, aggregates, ratios } = columns
  const recordColumns = grouped ? [] : [
    sql`${baseAlias}.version AS record_version`,
    ...(input.fileMode ? [sql`${baseAlias}.file_ids AS record_files`] : []),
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
  return { sourceColumns, samples, historyColumns, compareUnits }
}

function compileRows(input: SourcePlan, columns: ColumnPlan, filter: RowFilter, computed: boolean) {
  const { source, raw, collection, movement, grouped } = input
  const { dimensions, aggregates, ratios, separateCurrencies } = columns
  const { period, filters, totals, tableGrouped, separateRecords } = filter
  const { sourceColumns, samples, historyColumns, compareUnits } = sourceProjection(input, columns, filter)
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
      SELECT ${raw !== source && !separateRecords ? sql`DISTINCT ON (${baseAlias}.id)` : sql``} ${sql.join(sourceColumns, sql`, `)}
      FROM ${table(collection.id)} AS ${baseAlias}
      ${movement.join}
      ${period?.join ?? sql``}
      ${sql.join(source.joins, sql` `)}
      WHERE ${sql.join(filters, sql` AND `)}
    )`,
  ]
  // Величины перемещения считаем по сторонам, страницу и количество записей — по исходным строкам.
  if (separateRecords) statements.push(sql`table_records AS (SELECT DISTINCT ON (record_id) * FROM source_rows)`)
  if (totals) statements.push(...totals.statements)
  if (currencyCheck || separateCurrencies) statements.push(sql`currency_guard AS (${currencyCheck ?? sql`SELECT FALSE AS mixed`})`)
  let resultTable = tableGrouped ? 'table_group_rows' : separateRecords ? 'table_records' : 'source_rows'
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
  return { statements, resultTable, unitGuard, currencyCheck }
}

export async function prepareRows(tx: Tx, query: RowQuery, calendar: QueryCalendar, options: RowOptions = {}) {
  const request = { tx, query, calendar, options }
  const input = await prepareSource(request)
  const columns = await selectColumns(request, input)
  const filter = await filterRows(request, input, columns)
  const ctes = compileRows(input, columns, filter, !!options.computed)
  const { source, grouped, timing } = input
  const { dimensions, aggregates, projections, visible, steps, zeroInputs } = columns
  return { ...ctes, source, grouped, timing, dimensions, aggregates, projections, visible, steps, zeroInputs,
    totals: filter.totals, tableGrouped: filter.tableGrouped, fileMode: input.fileMode }
}

export type PreparedRows = Awaited<ReturnType<typeof prepareRows>>
