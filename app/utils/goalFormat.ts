import type { GoalView } from '#shared/goals'

export { goalStatus, goalUnit, goalValue } from '#shared/goal-format'

export function goalExceeded(goal: GoalView) {
  return goal.kind !== 'current' && goal.direction === 'atMost' && !goal.met
}
