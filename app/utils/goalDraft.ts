import type { FormulaPreviewRequest } from '#shared/formula-preview'
import { goalPeriodSchema, type GoalPeriod } from '#shared/goal-period'
import { goalDue, type GoalView } from '#shared/goals'

export const goalPeriods = [
  { value: 'day', label: 'День' }, { value: 'week', label: 'Неделя' },
  { value: 'month', label: 'Месяц' }, { value: 'year', label: 'Год' },
  { value: 'all', label: 'Всё время' }, { value: 'custom', label: 'Произвольный период' },
] as const
export const goalKinds = [
  { value: 'up', label: 'Накопить' }, { value: 'down', label: 'Снизить' }, { value: 'period', label: 'За период' },
] as const
export const goalDirections = [
  { value: 'atMost', label: 'Не больше' }, { value: 'atLeast', label: 'Не меньше' },
] as const

type Settings = NonNullable<FormulaPreviewRequest['goal']>

export type GoalDraft = {
  kind: typeof goalKinds[number]['value']
  period: typeof goalPeriods[number]['value']
  direction: GoalView['direction']
  name: string
  target: string
  due: string
  from: string
  to: string
  currency: string
}

export function goalDraft(goal?: GoalView): GoalDraft {
  const period = goal?.kind === 'current' ? 'month' : goal?.period ?? 'month'
  return {
    kind: goal ? goal.kind === 'current' ? goal.direction === 'atLeast' ? 'up' : 'down' : 'period' : 'up',
    period: typeof period === 'string' ? period : 'custom',
    direction: goal?.kind === 'current' ? 'atMost' : goal?.direction ?? 'atMost',
    name: goal?.name ?? '', target: goal?.target.replace('.', ',') ?? '',
    due: goal?.kind === 'current' ? goal.due ?? '' : '',
    from: typeof period === 'string' ? '' : period.from,
    to: typeof period === 'string' ? '' : period.to,
    currency: goal?.currency ?? '',
  }
}

function draftPeriod(draft: GoalDraft): GoalPeriod {
  if (draft.kind !== 'period') return 'all'
  return draft.period === 'custom' ? { from: draft.from, to: draft.to } : draft.period
}

export function goalDateProblem(draft: GoalDraft) {
  if (draft.kind !== 'period') {
    return draft.due && !goalDue.safeParse(draft.due).success ? 'Укажите дату срока.' : ''
  }
  if (draft.period !== 'custom') return ''
  if (!draft.from || !draft.to) return 'Укажите начало и конец периода.'
  if (draft.from > draft.to) return 'Конец периода должен быть не раньше начала.'
  return goalPeriodSchema.safeParse(draftPeriod(draft)).success ? '' : 'Укажите даты периода.'
}

export function goalPreviewSettings(draft: GoalDraft, goal?: GoalView, initializing = false): Settings {
  const period = goalPeriodSchema.safeParse(draftPeriod(draft))
  const current = draft.kind !== 'period'
  return {
    goalId: goal?.id, expectedVersion: goal?.version, name: draft.name.trim(),
    kind: current ? 'current' : 'period', period: period.success ? period.data : 'month',
    direction: current ? draft.kind === 'down' ? 'atMost' : 'atLeast' : draft.direction,
    target: draft.target.replace(/\s/gu, ''),
    due: current && goalDue.safeParse(draft.due).success ? draft.due : undefined,
    currency: (!current || initializing) && draft.currency ? draft.currency : undefined,
  }
}
