import { z } from 'zod'
import type { BoardColor } from './boards'
import type { EntryPreview } from './planner'

export const taskGroups = ['overdue', 'today', 'tomorrow', 'later', 'undated', 'quick', 'history'] as const
export type TaskGroup = typeof taskGroups[number]
const filter = {
  query: z.string().trim().min(1).max(300).optional(),
  tag: z.string().trim().min(1).max(80).optional(),
}
const id = z.uuid().toLowerCase()
const date = z.iso.date().refine(day => !day.startsWith('0000-'))
const page = z.strictObject({
  after: z.string().min(1).max(256).optional(),
  limit: z.int().min(1).max(5000).optional(),
})
export const plannerTasksSchema = z.strictObject({
  ...filter,
  groups: z.partialRecord(z.enum(taskGroups), page).optional(),
  expanded: z.record(id, page).optional(),
  shelf: z.boolean().optional(),
})
export type TaskRequest = z.input<typeof plannerTasksSchema>
export type TaskRow = EntryPreview & { path: string[], undatedCount: number, tagColors?: BoardColor[] }
export type TaskPage = { items: TaskRow[], next?: string }
const overdueSchema = z.strictObject({
  ...filter, today: date, revision: z.string().min(1).max(80),
})
export type OverdueSelection = z.infer<typeof overdueSchema>
export type PlannerTasks = {
  today: string
  overdue: OverdueSelection
  overdueCount: number
  groups: Partial<Record<TaskGroup, TaskPage>>
  branches: Record<string, TaskPage>
}

const selected = z.strictObject({ id, expectedVersion: z.int().positive() })
export const entryBatchSchema = z.strictObject({
  op: z.literal('batch'),
  action: z.enum(['move', 'complete', 'delete']),
  entries: z.array(selected).min(1).max(10000).optional(),
  overdue: overdueSchema.optional(),
  date: date.optional(),
  except: z.array(id).min(1).max(10000).optional(),
}).refine(cmd => {
  if (!!cmd.entries === !!cmd.overdue) return false
  if (cmd.action !== 'move') return !cmd.overdue && !cmd.except && !cmd.date
  return cmd.overdue ? !cmd.date : !!cmd.date
}, 'Выберите записи и дату переноса либо все просроченные дела на сегодня.')
export type EntryBatch = z.infer<typeof entryBatchSchema>
export type BlockedTask = { id: string, title: string, reason: string }
