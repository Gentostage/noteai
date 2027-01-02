import { sql, type SQL } from 'drizzle-orm'
import type { Pool } from 'pg'
import type { ComputedField } from '../../shared/commands'
import type { QueryResult } from '../../shared/model'
import { querySchema, tableQuerySchema, type Query } from '../../shared/query'
import { withTransaction, type Tx } from '../db'
import type { ToolScope } from './agent-access'
import { getCollection, getField, type CatalogLookup } from './catalog'
import { EngineError, parse } from './errors'
import { isNumeric } from './query/aggregates'
import { validateFormula } from './query/arithmetic'
import { computedQuery } from './query/computed'
import { atSeriesEnds, refreshBoundary, type QueryCalendar as Calendar } from './query/events'
import { queryCalendar } from './query/filters'
import { referenceLabel } from './query/labels'
import { compileOrder } from './query/order'
import { partPreviews } from './query/part-previews'
import { formatValue, isReference, knownFromName, labelName, resultColumns, valueName } from './query/projection'
import { finishQuery, type ResultRow } from './query/result'
import { prepareRows, type QueryOptions } from './query/rows'
import { QuerySource } from './query/source'
import { chatAccess, type ChatAccess } from './scope'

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
  const { dimensions, aggregates } = await prepareRows(tx, query, queryCalendar('UTC', new Date()), { catalog })
  if (dimensions[0]?.targetCollectionId !== collectionId) {
    throw new EngineError('VALIDATION', 'linkFieldId должен ссылаться из исходной таблицы на таблицу вычисляемого столбца.', {
      collectionId, linkFieldId: field.linkFieldId,
    }, 'commands[].computed.linkFieldId, нет ссылки на таблицу свода')
  }
  const { type, unit } = aggregates[0]!.column
  if (field.zeroFieldId) {
    await access?.field(field.zeroFieldId, 'zeroFieldId')
    const target = catalog?.field(field.zeroFieldId) ?? await getField(tx, field.zeroFieldId)
    const compatible = isNumeric(target.type) && (target.type === 'money') === (type === 'money') && target.unit === (unit ?? null)
    if (target.collectionId !== collectionId || target.computed || !compatible) {
      throw new EngineError('VALIDATION', 'Выберите вводимое числовое поле той же таблицы с совместимым типом и единицей.', {
        fieldId: field.zeroFieldId,
      }, 'commands[].computed.zeroFieldId, несовместимый столбец')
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

export async function prepareQuery(
  tx: Tx, query: Query, calendar: Calendar, access?: ChatAccess, options: QueryOptions = {},
) {
  const labelOnly = await access?.query(query)
  const knownMarker = query.sinceLast && access?.hasActiveMarker(query.sinceLast)
  const prepared = await prepareRows(tx, query, calendar, { ...options, labelOnly, knownMarker })
  const { statements, source, dimensions, projections, visible, grouped } = prepared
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
  const orderBy = compileOrder(query, visible, dimensions, grouped, prepared.tableGrouped)
  const guard = prepared.currencyCheck ? { cte: sql`currency_guard`, on: sql`NOT guard.mixed`, column: sql`guard.mixed` }
    : prepared.totals ? { cte: sql`table_totals`, on: sql`TRUE`, column: sql`guard.totals` } : undefined
  const selected = guard ? [guard.column, sql`result.present`] : [sql`TRUE AS present`]
  // Полный список групп передаём один раз, включая ответ с пустой страницей.
  if (prepared.tableGrouped) {
    selected.push(sql`CASE WHEN row_number() OVER (${orderBy}) = 1 THEN guard.groups END AS groups`)
  }
  if (prepared.unitGuard) selected.push(sql`${prepared.unitGuard} AS incompatible`)
  if (!grouped) {
    selected.push(sql`result.record_id`, sql`result.record_version`)
    if (prepared.fileMode) selected.push(sql`result.record_files`)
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

  return {
    statement: grouped ? atSeriesEnds(selectPage, calendar) : selectPage,
    finish: (rows: ResultRow[]) => finishQuery(tx, calendar, prepared, rows),
  }
}

export async function validateQueryColumns(tx: Tx, query: Query, calendar: Calendar, catalog: CatalogLookup, labelOnly?: Set<string>) {
  const { source, grouped, dimensions, projections, visible } = await prepareRows(tx, query, calendar, {
    labelOnly, splitCurrencies: true, catalog,
  })
  for (const projection of projections.filter(isReference)) {
    await referenceLabel(source, sql`NULL`, projection.index, projection.targetCollectionId, projection.labelOnly)
  }
  compileOrder(query, visible, dimensions, grouped)
  return resultColumns(visible)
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
  { pool, timeZone = 'UTC', now = new Date(), scope }: { pool: Pool, timeZone?: string, now?: Date, scope?: ToolScope },
): Promise<QueryResult> {
  const { tableFilter, includeParts, includeFiles, ...query } = scope
    ? { ...parse(querySchema, input), tableFilter: undefined, includeParts: undefined, includeFiles: undefined }
    : parse(tableQuerySchema, input)
  const calendar = queryCalendar(timeZone, now)
  return withTransaction(pool, async (tx) => {
    const fileMode = scope ? 'names' : includeFiles ? 'full' : undefined
    const result = await executeQuery(tx, query, calendar, await chatAccess(tx, scope), { tableFilter, fileMode })
    if (includeParts) {
      if (query.groupBy.length || query.aggregates.length || query.ratios.length) {
        throw new EngineError('VALIDATION', 'Строки внутри записи доступны в запросе записей.')
      }
      result.parts = await partPreviews(tx, query.collectionId, result.rows.flatMap(row => typeof row.id === 'string' ? [row.id] : []))
    }
    const relative = tableFilter && [...(tableFilter.conditions ?? []), ...query.filters].some(
      condition => condition.op === 'inDateRange' && condition.value.kind !== 'all',
    )
    const refresh = relative ? await refreshBoundary(tx, calendar, true) : await refreshBoundary(tx, calendar)
    return { ...result, ...refresh }
  }, 'read')
}
