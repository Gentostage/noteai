import { z } from 'zod'
import { decimalSchema, moneySchema } from './fields'
import type { GoalPeriod, GoalRange } from './goal-period'
import { queryFilter } from './query'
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
export type GoalView = GoalPoint & {
  id: string
  sectionId: string
  collectionId: string
  version: number
  name: string
  period: GoalPeriod
  direction: z.infer<typeof goalDirection>
  aggregate: GoalQuery['aggregate']
  currency: string | null
  unit: string | null
}
export type GoalRecord = { id: string, label: string, date?: string, value?: string }
export type GoalDetail = TimeBoundary & {
  goal: GoalView
  history: GoalPoint[]
  records: GoalRecord[]
  nextOffset?: number
}
