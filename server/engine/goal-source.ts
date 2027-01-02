import { isDeepStrictEqual } from 'node:util'
import type { Command } from '../../shared/commands'
import type { GoalPeriod } from '../../shared/goal-period'
import type { GoalQuery, GoalTarget, StoredGoalQuery } from '../../shared/goals'
import { widgetInputs, type WidgetCell } from '../../shared/widgets'
import type { Tx } from '../db'
import type { GoalSnapshot } from '../db/schema'
import { getCollection, getCustomSection, type CatalogLookup } from './catalog'
import { currentNumber, isCurrentGoal } from './current-goals'
import { EngineError } from './errors'
import { readFormulaValues } from './formula-values'
import { prepareAggregate } from './query/aggregates'
import { goalRows } from './query/computed'
import type { QueryCalendar } from './query/events'
import { compileFilter } from './query/filters'
import { QuerySource } from './query/source'
import { ChatAccess } from './scope'
import { validateWidgetRecords, widgetRecordReferences } from './widget-records'

type GoalSettings = Extract<Command, { op: 'createGoal' }>
type Source = {
  query: StoredGoalQuery
  sectionId: string
  unit: string | null
  monetary: boolean
  cell?: WidgetCell
  warning?: string
}

export async function validateGoalQuery(tx: Tx, query: GoalQuery, period: GoalPeriod, access?: ChatAccess, catalog?: CatalogLookup) {
  await access?.collection(query.collectionId)
  const collection = catalog?.collection(query.collectionId) ?? await getCollection(tx, query.collectionId)
  const { sectionId } = collection
  const local = access?.publishedIn(sectionId) ?? new ChatAccess(tx, '', sectionId)
  const rows = goalRows(query)
  await local.query(rows)
  if (period !== 'all' && !collection.event?.dateFieldId && !catalog?.historical) {
    const message = access ? 'Для цели за период сначала назначьте дату действия через setEvent.'
      : `Для цели за период откройте в таблице «${collection.name}» столбец с датой и отметьте «Главная дата».`
    throw new EngineError('VALIDATION', message, {}, 'commands[].period, нужна дата действия')
  }
  const source = new QuerySource(tx, collection, undefined, false, catalog)
  const { column } = await prepareAggregate(rows.aggregates[0]!, source, 0)
  for (const filter of query.filters) {
    compileFilter(await source.resolve(filter.field), filter, new Date().toISOString(), 'UTC')
  }
  return { sectionId, unit: column.unit ?? null, monetary: column.type === 'money' }
}

export function goalTargetAmount(target: GoalTarget, aggregate: GoalQuery['aggregate'] | undefined, currency: string | null) {
  if (typeof target === 'object' && target.currency !== currency) {
    throw new EngineError('VALIDATION', 'Укажите число в валюте цели. Смешивать валюты нельзя.', {},
      'commands[].target.currency, другая валюта')
  }
  const amount = typeof target === 'object' ? target.amount : String(target)
  if (amount.startsWith('-') || (aggregate === 'count' && !/^\d+$/.test(amount))) {
    throw new EngineError('VALIDATION', 'Число цели должно быть неотрицательным, для количества строк — целым.', {},
      'commands[].target, недопустимое число')
  }
  return amount
}

export async function prepareGoalSource(
  tx: Tx, settings: Pick<GoalSettings, 'sectionId' | 'query' | 'period' | 'direction'>, calendar: QueryCalendar,
  before?: GoalSnapshot, access?: ChatAccess,
): Promise<Source> {
  const { query, period, direction } = settings
  const sectionId = before?.sectionId ?? settings.sectionId
  if (before && isCurrentGoal(before) !== ('kind' in query)) {
    throw new EngineError('VALIDATION', 'Для перехода между текущим числом и периодом создайте другую цель.')
  }
  if (!('kind' in query)) {
    const source = await validateGoalQuery(tx, query, period, access)
    if (sectionId && source.sectionId !== sectionId) {
      throw new EngineError('SCOPE_VIOLATION', 'Выберите таблицу из раздела цели.')
    }
    const changed = before && (!isDeepStrictEqual(before.query, query) || !isDeepStrictEqual(before.period, period))
    return { ...source, query, ...(changed && { warning: 'Прошлые периоды пересчитаются по новому источнику.' }) }
  }
  if (period !== 'all') throw new EngineError('VALIDATION', 'Для цели по текущему числу укажите period: all.')
  if (!sectionId) throw new EngineError('VALIDATION', 'Для цели по текущему числу нужен раздел в sectionId.')
  access?.section(sectionId)
  await getCustomSection(tx, sectionId)
  const { binding } = query
  const [cell] = await readFormulaValues(tx, [{ sectionId, binding }], calendar, access, true)
  if (cell instanceof EngineError) throw cell
  if (!cell) throw new EngineError('DATABASE', 'Не получен результат формулы.')
  await validateWidgetRecords(tx, widgetRecordReferences(widgetInputs(binding)))
  const current = currentNumber(cell)
  const previous = before && isCurrentGoal(before) ? before.query : undefined
  const changed = previous && !isDeepStrictEqual(previous.binding, binding)
  const start = direction === 'atMost' ? !changed && previous?.start !== undefined ? previous.start : current : undefined
  if (start === null) throw new EngineError('VALIDATION', 'Чтобы начать снижение, нужно исходное число. В формуле пока нет данных.')
  return {
    query: { ...query, ...(start !== undefined && { start }) }, sectionId, cell,
    monetary: cell.column.type === 'money', unit: cell.column.unit ?? null,
    ...(before?.direction === 'atMost' && direction === 'atMost' && changed
      && { warning: 'При смене формулы полоса начнётся заново от текущего числа.' }),
  }
}

export function prepareGoalTarget({ monetary, unit, cell, query }: Source, target: GoalTarget, before?: GoalSnapshot) {
  const currency = typeof target === 'object' ? target.currency : null
  if (before && !('kind' in query) && (unit !== before.unit || currency !== before.currency || monetary !== !!before.currency)) {
    throw new EngineError('VALIDATION', 'Для другой валюты или единицы создайте новую цель.')
  }
  if (!('kind' in query) && query.aggregate === 'count' && before?.targets.some(t => !/^\d+$/.test(t.amount))) {
    throw new EngineError('VALIDATION', 'В истории цели есть дробные числа. Для количества записей создайте новую цель.')
  }
  if (monetary !== (typeof target === 'object')) {
    throw new EngineError('VALIDATION', monetary ? 'Укажите target с amount и currency для суммы в одной валюте.'
      : 'Для этой цели укажите target без валюты.', {}, 'commands[].target, неверный тип')
  }
  if (cell) currentNumber(cell, currency)
  const amount = goalTargetAmount(target, 'kind' in query ? undefined : query.aggregate, currency)
  return { amount, currency }
}
