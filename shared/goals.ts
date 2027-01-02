import { z } from 'zod'
import { decimalSchema, moneySchema } from './fields'
import type { GoalPeriod, GoalRange } from './goal-period'
import { queryFilter } from './query'
import { widgetFormulaSchema } from './widgets'
import type { TimeBoundary } from './events'

export const goalDirection = z.enum(['atMost', 'atLeast'])
export const goalTarget = z.union([decimalSchema, z.int32(), moneySchema])
export const goalQuery = (id: z.ZodType<string>) => z.strictObject({
  collectionId: id,
  aggregate: z.enum(['sum', 'count']),
  fieldId: id.optional(),
  filters: z.array(queryFilter(id)).max(32).default([]),
  magnitude: z.boolean().optional(),
}).refine(q => q.aggregate === 'sum' ? !!q.fieldId : !q.fieldId && !q.magnitude,
  'Для суммы нужен fieldId. Для количества строк не нужны fieldId и magnitude.')

export const goalDue = z.iso.date().refine(day => !day.startsWith('0000-'), 'Укажите дату нашей эры.')
export const currentGoal = z.strictObject({
  kind: z.literal('current'),
  binding: widgetFormulaSchema.refine(binding => Object.keys(binding.inputs).length <= 16, 'Укажите до 16 источников.'),
  due: goalDue.optional(),
})
// Исходное значение вычисляет сервер. Из команды его принимать нельзя.
export const storedCurrentGoal = currentGoal.extend({ start: decimalSchema.optional() })
export type CurrentGoalQuery = z.infer<typeof storedCurrentGoal>
export type StoredGoalQuery = GoalQuery | CurrentGoalQuery
export type GoalQuery = z.infer<ReturnType<typeof goalQuery>>
export type GoalTarget = z.infer<typeof goalTarget>
export type GoalPoint = {
  range: GoalRange
  current: string
  target: string
  remaining: string
  over: string
  percent: number
  met: boolean
}
type GoalInfo = {
  id: string
  sectionId: string
  version: number
  name: string
  period: GoalPeriod
  direction: z.infer<typeof goalDirection>
  currency: string | null
  unit: string | null
}
export type PeriodGoalView = GoalInfo & GoalPoint & {
  kind?: 'period'
  collectionId: string
  aggregate: GoalQuery['aggregate']
}
export type CurrentGoalView = GoalInfo & Omit<GoalPoint, 'current' | 'remaining' | 'over'> & {
  kind: 'current'
  period: 'all'
  collectionId?: never
  aggregate?: never
  current: string | null
  remaining: string | null
  over: string | null
  due?: string
  start?: string
  pace?: { period: 'week' | 'month', amount: string }
  error?: string
}
export type GoalView = PeriodGoalView | CurrentGoalView
export type GoalRecord = { id: string, label: string, date?: string, value?: string }
export type GoalDetail = TimeBoundary & {
  goal: GoalView
  history: GoalPoint[]
  records: GoalRecord[]
  nextOffset?: number
}
