import { sql } from 'drizzle-orm'
import type { RollupField } from '../../../shared/commands'
import type { Money } from '../../../shared/fields'
import type { CellValue } from '../../../shared/model'
import type { Tx } from '../../db'
import { incompatibleUnits } from './aggregates'
import { computedQuery, queryFieldIds, type RowQuery } from './computed'
import { atSeriesEnds, type QueryCalendar } from './events'
import { currencyName, formatValue, knownFromName, valueName, type Projection } from './projection'
import { prepareRows } from './rows'
import { loadComputedSources, type ComputedSources } from './source'

async function computedValues(tx: Tx, calendar: QueryCalendar, query: RowQuery, sources: ComputedSources) {
  const { statements, resultTable, dimensions, aggregates, unitGuard, timing } = await prepareRows(tx, query, calendar, { computed: sources })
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

export async function fillRollups(tx: Tx, calendar: QueryCalendar, projections: Projection[], page: CellValue[][], zeroInputs: Map<number, number>) {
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
