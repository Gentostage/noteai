import { z } from 'zod'
import { querySchema } from './query'

export const chartTypes = ['number', 'line', 'bar', 'table'] as const
export const chartSchema = z.strictObject({
  type: z.enum(chartTypes),
  title: z.string().trim().min(1).max(200),
  sectionId: z.uuid(),
  query: querySchema,
})

export const saveChartSchema = chartSchema.extend({
  chartId: z.uuid().optional(),
  expectedVersion: z.int().positive().optional(),
})
export const removeChartSchema = z.strictObject({
  chartId: z.uuid(),
  expectedVersion: z.int().positive().optional(),
})
export type ChartWrite = z.infer<typeof saveChartSchema> | z.infer<typeof removeChartSchema>
