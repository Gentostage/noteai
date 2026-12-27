import { z } from 'zod'

const calendarDate = z.iso.date().refine(date => !date.startsWith('0000-'), 'Укажите дату нашей эры.')
const dateRange = z.strictObject({ from: calendarDate, to: calendarDate })
  .refine(({ from, to }) => from <= to, { path: ['to'], message: 'Конец периода должен быть не раньше начала.' })

export const goalPeriodSchema = z.union([z.enum(['day', 'week', 'month', 'year', 'all']), dateRange])

export type GoalPeriod = z.infer<typeof goalPeriodSchema>
export type GoalRange = { from?: string, to?: string, daysLeft?: number }
