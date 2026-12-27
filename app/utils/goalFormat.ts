import { currencySymbol, formatDecimal } from '#shared/format'
import type { GoalView } from '#shared/goals'

export function goalUnit(goal: GoalView) {
  return goal.currency ? currencySymbol(goal.currency) : goal.unit
}

export function goalValue(goal: GoalView, value = goal.current) {
  const unit = goalUnit(goal)
  return formatDecimal(value) + (unit ? '\u00a0' + unit : '')
}

const plural = new Intl.PluralRules('ru-RU')

export function goalStatus(goal: GoalView) {
  if (goal.direction === 'atLeast' && goal.met) return 'Выполнено'
  if (goal.direction === 'atMost' && !goal.met) return 'Больше предела на ' + goalValue(goal, goal.over)
  const days = goal.range.daysLeft
  const rest = goalValue(goal, goal.remaining)
  if (goal.range.to && !days) return 'До конца периода оставалось ' + rest
  if (!days) return 'Осталось ' + rest
  const form = plural.select(days)
  return `Осталось ${rest} на ${days} ${form === 'one' ? 'день' : form === 'few' ? 'дня' : 'дней'}`
}
