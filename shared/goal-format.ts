import { currencySymbol, formatDecimal } from './format'
import type { CurrentGoalView, GoalView } from './goals'

export function goalUnit(goal: GoalView) {
  return goal.currency ? currencySymbol(goal.currency) : goal.unit
}

export function goalValue(goal: GoalView, value?: string | null) {
  if (value === undefined && goal.kind === 'current' && goal.error) return goal.error
  const amount = value === undefined ? goal.current : value
  if (amount === null) return 'Нет данных'
  const unit = goalUnit(goal)
  return formatDecimal(amount) + (unit ? '\u00a0' + unit : '')
}

const plural = new Intl.PluralRules('ru-RU')
const deadline = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })

function currentStatus(goal: CurrentGoalView) {
  if (goal.error || goal.current === null) return goal.error || 'Нет данных'
  if (goal.met) return 'Достигнуто'
  if (goal.remaining === null) return 'Нет данных'
  const rest = goalValue(goal, goal.remaining)
  if (!goal.due) return 'Осталось ' + rest
  if (!goal.range.daysLeft) return 'Срок прошёл. Сейчас не хватает ' + rest
  const date = deadline.format(new Date(goal.due + 'T00:00:00Z')).replace(/\sг\.$/, '')
  const pace = goal.pace && `по ${goalValue(goal, goal.pace.amount)} в ${goal.pace.period === 'month' ? 'месяц' : 'неделю'}`
  return [`До ${date}`, `осталось ${rest}`, pace].filter(Boolean).join(' · ')
}

export function goalStatus(goal: GoalView) {
  if (goal.kind === 'current') return currentStatus(goal)
  if (goal.direction === 'atLeast' && goal.met) return 'Выполнено'
  if (goal.direction === 'atMost' && !goal.met) return 'Больше предела на ' + goalValue(goal, goal.over)
  const days = goal.range.daysLeft
  const rest = goalValue(goal, goal.remaining)
  if (goal.range.to && !days) return 'До конца периода оставалось ' + rest
  if (!days) return 'Осталось ' + rest
  const form = plural.select(days)
  return `Осталось ${rest} на ${days} ${form === 'one' ? 'день' : form === 'few' ? 'дня' : 'дней'}`
}
