import { sql } from 'drizzle-orm'
import type { Query } from '../../../shared/query'
import { EngineError } from '../errors'
import { isReference, labelName, projectionNames, valueName, type Projection } from './projection'

export function compileOrder(query: Query, projections: Projection[], dimensions: Projection[], grouped: boolean, tableGrouped = false) {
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
      throw new EngineError('VALIDATION', 'Для сортировки нужен ключ поля результата', { key }, 'orderBy[].key, нет в результате')
    }
    if (projection.computed) {
      throw new EngineError('VALIDATION', 'Сортировка по вычисляемому столбцу не поддерживается.', { key }, 'orderBy[].key, вычисляемый столбец')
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
  if (tableGrouped) projectionsForOrder.unshift(sql`result.table_group_order ASC`)
  return projectionsForOrder.length ? sql`ORDER BY ${sql.join(projectionsForOrder, sql`, `)}` : sql``
}
