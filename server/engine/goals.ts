import { and, eq, getTableColumns, inArray, sql } from 'drizzle-orm'
import type { Command } from '../../shared/commands'
import type { Tx } from '../db'
import { goals, goalTargets, sections, type Change, type GoalSnapshot } from '../db/schema'
import { checkVersion, getCustomSection } from './catalog'
import type { CommandContext } from './commands'
import { EngineError } from './errors'
import { goalPeriods, localDay } from './goal-period'
import { goalTargetAmount, prepareGoalSource, prepareGoalTarget } from './goal-source'
import { queryCalendar } from './query/filters'
import { resolveFilters } from './resolve-computed'
import type { ChatAccess } from './scope'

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

function change(before: GoalSnapshot | null, after: GoalSnapshot): Change {
  return { kind: 'goal', parentId: after.sectionId, before, after }
}

// Первое число служит ориентиром и для прошлых периодов, пока нет более новой версии.
export const initialGoalTargetDate = '0001-01-01'

async function definition(ctx: CommandContext, cmd: Omit<Create, 'op'>, before?: GoalSnapshot) {
  const { tx, access, resolve, timeZone, now } = ctx
  const { name, period, direction, query: raw } = cmd
  const query = 'kind' in raw ? raw : {
    ...raw, collectionId: resolve(raw.collectionId), fieldId: raw.fieldId && resolve(raw.fieldId),
    filters: await resolveFilters(ctx, raw.filters),
  }
  const sectionId = cmd.sectionId ? resolve(cmd.sectionId) : access?.sectionId ?? undefined
  const source = await prepareGoalSource(tx, { sectionId, query, period, direction }, queryCalendar(timeZone, now), before, access)
  const { amount, currency } = prepareGoalTarget(source, cmd.target, before)
  return {
    settings: { name, period, direction, currency, sectionId: source.sectionId, query: source.query, unit: source.unit }, amount,
  }
}

export async function createGoal(ctx: CommandContext, cmd: Create) {
  const { settings, amount } = await definition(ctx, cmd)
  const [goal] = await ctx.tx.insert(goals).values(settings).returning()
  await ctx.tx.insert(goalTargets).values({ goalId: goal!.id, from: initialGoalTargetDate, amount })
  return change(null, { ...goal!, targets: [{ from: initialGoalTargetDate, amount }] })
}

async function changeTarget(ctx: CommandContext, before: GoalSnapshot, cmd: Extract<ChangeTarget, { op: 'setGoalTarget' }>) {
  const { tx, timeZone, now } = ctx
  if (cmd.settings && cmd.expectedVersion === undefined) throw new EngineError('VALIDATION', 'Укажите версию изменяемой цели.')
  const { settings, amount } = cmd.settings ? await definition(ctx, { ...cmd.settings, target: cmd.target }, before)
    : { settings: undefined, amount: goalTargetAmount(cmd.target, 'kind' in before.query ? undefined : before.query.aggregate, before.currency) }
  const period = settings?.period ?? before.period
  const range = goalPeriods(period, timeZone, now)[0]!
  let from = range.from ?? initialGoalTargetDate
  // После смены периода прошлые версии остаются на своих датах. Если одна
  // уже внутри нового интервала, новая версия должна действовать позже неё.
  const latest = before.targets.findLast(t => !range.to || t.from <= range.to)!
  if (latest.from > from) {
    const day = localDay(timeZone, now)
    from = day > latest.from && (!range.to || day <= range.to) ? day : latest.from
  }
  if (amount !== latest.amount) {
    await tx.insert(goalTargets).values({ goalId: before.id, from, amount })
      .onConflictDoUpdate({ target: [goalTargets.goalId, goalTargets.from], set: { amount } })
  }
  return settings
}

export async function changeGoal(ctx: CommandContext, cmd: ChangeTarget) {
  const { tx, access, resolve } = ctx
  const before = await getGoal(tx, resolve(cmd.goalId), access)
  checkVersion(before, cmd.expectedVersion)
  const settings = cmd.op === 'setGoalTarget' ? await changeTarget(ctx, before, cmd) : undefined
  await tx.update(goals).set({ ...settings, version: before.version + 1, archived: cmd.op === 'removeGoal' }).where(eq(goals.id, before.id))
  return change(before, await getGoal(tx, before.id, access, true))
}

export async function restoreGoal(
  tx: Tx, { before, after }: Change, expectedVersion?: number, access?: ChatAccess, timeZone = 'UTC', now = new Date(),
) {
  const current = await getGoal(tx, after.id, access, true)
  checkVersion(current, expectedVersion)
  if (before && !('targets' in before)) throw new EngineError('DATABASE', 'Повреждена история цели.')
  if (before) {
    const source = await prepareGoalSource(tx, before, queryCalendar(timeZone, now), before, access)
    if (source.unit !== before.unit || source.monetary !== !!before.currency) {
      throw new EngineError('CONFLICT', 'Вид или единица прежнего источника цели изменились. Сначала верните их.')
    }
    await tx.delete(goalTargets).where(eq(goalTargets.goalId, current.id))
    await tx.insert(goalTargets).values(before.targets.map(target => ({ ...target, goalId: current.id })))
  }
  const { name, query, period, direction, currency, unit } = before ?? current
  await tx.update(goals).set({
    name, query, period, direction, currency, unit, archived: !before || before.archived, version: current.version + 1,
  }).where(eq(goals.id, current.id))
  return change(current, await getGoal(tx, current.id, access, true))
}
