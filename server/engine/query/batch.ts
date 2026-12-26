import { sql } from 'drizzle-orm'
import type { QueryResult } from '../../../shared/model'
import type { Query } from '../../../shared/query'
import type { Tx } from '../../db'
import { EngineError } from '../errors'
import { prepareQuery } from '../query'
import type { ChatAccess } from '../scope'
import type { QueryCalendar } from './events'

type Request = { query: Query, access: ChatAccess }
type Plan = Awaited<ReturnType<typeof prepareQuery>>
type Rows = Parameters<Plan['finish']>[0]

// Показатели одного столбца с одним и тем же отбором можно посчитать за один
// проход. Отдельные группы, сортировки и валютные отношения не объединяем.
function metricKey({ query, access }: Request, calendar: QueryCalendar) {
  const { aggregates, ...source } = query
  const [metric] = aggregates
  if (aggregates.length !== 1 || !metric || !('field' in metric) || metric.field.via
    || query.groupBy.length || query.orderBy.length || query.select.length || query.ratios.length) return
  const field = calendar.page?.tables.get(query.collectionId)?.fields.get(metric.field.fieldId)
  if (!field || field.computed || !field.aggregates.includes(metric.op)) return
  return JSON.stringify([access.sectionId, source, field.id])
}

// Слоты сохраняют исходные ключи и метаданные независимо от внутреннего имени в пакете.
function distribute(result: QueryResult, indices: number[], inputs: Request[], output: (QueryResult | EngineError)[]) {
  if (indices.length === 1) {
    output[indices[0]!] = result
    return
  }
  for (const [i, index] of indices.entries()) {
    const key = inputs[index]!.query.aggregates[0]!.key
    const column = result.columns[i]!
    output[index] = {
      columns: [{ ...column, key }],
      rows: result.rows.map(row => ({ [key]: row[column.key] ?? null })),
    }
  }
}

export async function executeQueryBatch(tx: Tx, calendar: QueryCalendar, inputs: Request[]) {
  const results: (QueryResult | EngineError)[] = []
  const jobs: { indices: number[], plan: Plan }[] = []
  const groups = new Map<string | number, number[]>()
  for (const [index, input] of inputs.entries()) {
    const key = metricKey(input, calendar) ?? index
    const indices = groups.get(key) ?? []
    indices.push(index)
    groups.set(key, indices)
  }
  for (const indices of groups.values()) {
    const { query, access } = inputs[indices[0]!]!
    const combined = indices.length === 1 ? query : {
      ...query, aggregates: indices.map(index => ({ ...inputs[index]!.query.aggregates[0]!, key: 'metric' + index })),
    }
    try {
      const plan = await prepareQuery(tx, combined, calendar, access, { splitCurrencies: true })
      jobs.push({ indices, plan })
    }
    catch (error) {
      if (!(error instanceof EngineError)) throw error
      for (const index of indices) results[index] = error
    }
  }
  // Десятичные значения и деньги уже представлены строками до упаковки в JSON.
  for (let i = 0; i < jobs.length; i += 64) {
    const group = jobs.slice(i, i + 64)
    const selections = group.map(({ plan }, n) => sql`
      (SELECT json_agg(item) FROM (${plan.statement}) AS item) AS ${sql.identifier('rows_' + n)}`)
    const { rows } = await tx.execute<Record<string, Rows>>(sql`SELECT ${sql.join(selections, sql`, `)}`)
    for (const [n, { indices, plan }] of group.entries()) {
      try {
        const result = await plan.finish(rows[0]!['rows_' + n] ?? [])
        distribute(result, indices, inputs, results)
      }
      catch (error) {
        if (!(error instanceof EngineError)) throw error
        for (const index of indices) results[index] = error
      }
    }
  }
  return results
}
