import { and, eq, getTableColumns, inArray, sql } from 'drizzle-orm'
import type { Command } from '../../shared/commands'
import type { GoalPeriod } from '../../shared/goal-period'
import type { GoalQuery, GoalTarget } from '../../shared/goals'
import type { Tx } from '../db'
import { goals, goalTargets, sections, type Change, type GoalSnapshot } from '../db/schema'
import { checkVersion, getCollection, getCustomSection, type CatalogLookup } from './catalog'
import type { CommandContext } from './commands'
import { EngineError } from './errors'
import { goalPeriods } from './goal-period'
import { prepareAggregate } from './query/aggregates'
import { goalRows } from './query/computed'
import { compileFilter } from './query/filters'
import { QuerySource } from './query/source'
import { ChatAccess } from './scope'

type Create = Extract<Command, { op: 'createGoal' }>
type ChangeTarget = Extract<Command, { op: 'setGoalTarget' | 'removeGoal' }>

export async function goalSnapshots(tx: Tx, sectionIds?: string[], id?: string): Promise<GoalSnapshot[]> {
  if (!sectionIds?.length && sectionIds) return []
  return tx.select({
    ...getTableColumns(goals),
    targets: sql<GoalSnapshot['targets']>`jsonb_agg(jsonb_build_object(
      'from', ${goalTargets.from}, 'amount', trim_scale(${goalTargets.amount})::text) order by ${goalTargets.from})`,
  }).from(goals)
    .innerJoin(sections, eq(sections.id, goals.sectionId))
    .innerJoin(goalTargets, eq(goalTargets.goalId, goals.id))
    .where(and(id ? eq(goals.id, id) : eq(goals.archived, false), eq(sections.archived, false),
      sectionIds ? inArray(goals.sectionId, sectionIds) : undefined))
    .groupBy(goals.id).orderBy(goals.position)
}

export async function getGoal(tx: Tx, id: string, access?: ChatAccess, archived = false) {
  const [goal] = await goalSnapshots(tx, undefined, id)
  if (access?.sectionId && goal?.sectionId !== access.sectionId) access.reject(id, 'goalId')
  if (!goal || (goal.archived && !archived)) throw new EngineError('NOT_FOUND', 'Цель не найдена или уже удалена.')
  await getCustomSection(tx, goal.sectionId)
  return goal
}

export async function validateGoalQuery(tx: Tx, query: GoalQuery, period: GoalPeriod, access?: ChatAccess, catalog?: CatalogLookup) {
  await access?.collection(query.collectionId)
  const collection = catalog?.collection(query.collectionId) ?? await getCollection(tx, query.collectionId)
  const { sectionId } = collection
  const local = access?.publishedIn(sectionId) ?? new ChatAccess(tx, '', sectionId)
  const rows = goalRows(query)
  await local.query(rows)
  if (period !== 'all' && !collection.event?.dateFieldId && !catalog?.historical) {
    throw new EngineError('VALIDATION', 'Для цели за период сначала назначьте дату действия через setEvent.', {},
      'commands[].period, нужна дата действия')
  }
  const source = new QuerySource(tx, collection, undefined, false, catalog)
  const { column } = await prepareAggregate(rows.aggregates[0]!, source, 0)
  for (const filter of query.filters) {
    compileFilter(await source.resolve(filter.field), filter, new Date().toISOString(), 'UTC')
  }
  return { sectionId, unit: column.unit ?? null, monetary: column.type === 'money' }
}

export function goalTargetAmount(target: GoalTarget, aggregate: GoalQuery['aggregate'], currency: string | null) {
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

function change(before: GoalSnapshot | null, after: GoalSnapshot): Change {
  return { kind: 'goal', parentId: after.sectionId, before, after }
}

// Первое число служит ориентиром и для прошлых периодов, пока нет более новой версии.
export const initialGoalTargetDate = '0001-01-01'

export async function createGoal({ tx, access }: CommandContext, { query, period, name, direction, target }: Create) {
  const { sectionId, unit, monetary } = await validateGoalQuery(tx, query, period, access)
  if (monetary !== (typeof target === 'object')) {
    throw new EngineError('VALIDATION', monetary ? 'Укажите target с amount и currency для суммы в одной валюте.'
      : 'Для этой цели укажите target без валюты.', {}, 'commands[].target, неверный тип')
  }
  const currency = typeof target === 'object' ? target.currency : null
  const amount = goalTargetAmount(target, query.aggregate, currency)
  const [goal] = await tx.insert(goals).values({ sectionId, name, query, period, direction, unit, currency }).returning()
  await tx.insert(goalTargets).values({ goalId: goal!.id, from: initialGoalTargetDate, amount })
  return change(null, { ...goal!, targets: [{ from: initialGoalTargetDate, amount }] })
}

export async function changeGoal({ tx, access, resolve, timeZone, now }: CommandContext, cmd: ChangeTarget) {
  const before = await getGoal(tx, resolve(cmd.goalId), access)
  checkVersion(before, cmd.expectedVersion)
  const goalId = before.id
  if (cmd.op === 'setGoalTarget') {
    const amount = goalTargetAmount(cmd.target, before.query.aggregate, before.currency)
    const from = goalPeriods(before.period, timeZone, now)[0]!.from ?? initialGoalTargetDate
    await tx.insert(goalTargets).values({ goalId, from, amount })
      .onConflictDoUpdate({ target: [goalTargets.goalId, goalTargets.from], set: { amount } })
  }
  await tx.update(goals).set({ version: before.version + 1, archived: cmd.op === 'removeGoal' }).where(eq(goals.id, goalId))
  return change(before, await getGoal(tx, goalId, access, true))
}

export async function restoreGoal(tx: Tx, { before, after }: Change, expectedVersion?: number, access?: ChatAccess) {
  const current = await getGoal(tx, after.id, access, true)
  checkVersion(current, expectedVersion)
  if (before && !('targets' in before)) throw new EngineError('DATABASE', 'Повреждена история цели.')
  if (before) {
    await validateGoalQuery(tx, before.query, before.period, access)
    await tx.delete(goalTargets).where(eq(goalTargets.goalId, current.id))
    await tx.insert(goalTargets).values(before.targets.map(target => ({ ...target, goalId: current.id })))
  }
  await tx.update(goals).set({ archived: !before || before.archived, version: current.version + 1 }).where(eq(goals.id, current.id))
  return change(current, await getGoal(tx, current.id, access, true))
}
