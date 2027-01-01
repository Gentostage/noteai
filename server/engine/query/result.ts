import type { CellValue, QueryResult, QueryTotals, TableGroup } from '../../../shared/model'
import type { Tx } from '../../db'
import { EngineError } from '../errors'
import { incompatibleUnits } from './aggregates'
import { calculateColumns } from './arithmetic'
import type { QueryCalendar } from './events'
import { knownFromName, resultColumns, valueName, type Projection } from './projection'
import { fillRollups } from './rollups'
import type { PreparedRows } from './rows'

export type ResultRow = {
  mixed?: boolean
  present: boolean | null
  record_id?: string
  record_version?: number
  totals?: QueryTotals
  groups?: TableGroup[]
} & Record<string, CellValue>

function limitRowHistory(
  values: CellValue[][], steps: PreparedRows['steps'], ends: string[], unknownPoints?: Set<number>,
) {
  // Это отсутствие истории, а не пустая ячейка. firstOf не может подставить другое число.
  for (const i of unknownPoints ?? []) values[i]!.fill(null)
  for (const { at } of steps) {
    if (at === undefined) continue
    // На объекте хранится только последняя отметка. Раньше неё
    // неизвестен весь результат, даже если у формулы есть firstOf.
    for (const [i, row] of values.entries()) {
      if (Date.parse(String(row[at])) > Date.parse(ends[i % ends.length]!)) row.fill(null)
    }
  }
}

function limitAggregateHistory(values: CellValue[][], visible: Projection[], days: string[], current?: ResultRow) {
  // У агрегата карточки нет GROUP BY, на каждую дату приходится одна строка.
  for (const { index } of visible) {
    const from = current?.[knownFromName(index)]
    if (typeof from !== 'string') continue
    for (const [i, row] of values.entries()) {
      if (days[i]! < from) row[index] = null
    }
  }
}

function resultRows(page: ResultRow[], values: CellValue[][], { visible, grouped }: PreparedRows) {
  return page.map((row, i) => {
    const record = Object.fromEntries(visible.map(({ column, index }) => [column.key, values[i]![index]!]))
    return grouped ? record : { id: row.record_id!, version: row.record_version!, ...record }
  })
}

export async function finishQuery(tx: Tx, calendar: QueryCalendar, prepared: PreparedRows, rows: ResultRow[]): Promise<QueryResult> {
  const { grouped, projections, visible } = prepared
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
  if (series) limitRowHistory(values, prepared.steps, series.ends, unknownPoints)
  else if (prepared.timing?.markerDay && calendar.series) {
    limitAggregateHistory(values, visible, calendar.series.days, page.at(-1))
  }
  return {
    ...(!grouped && prepared.timing ? { plannedIds: page.filter(row => row.record_planned).map(row => row.record_id!) } : {}),
    ...(rows[0]?.totals ? { totals: rows[0].totals } : {}),
    ...(rows[0]?.groups ? { groups: rows[0].groups } : {}),
    columns: resultColumns(visible),
    rows: resultRows(page, values, prepared),
  }
}
