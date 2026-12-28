import { z } from 'zod'
import type { Money } from './fields'
import type { EntryPreview } from './planner'

export const upcomingSchema = z.strictObject({
  sectionId: z.uuid().toLowerCase().optional(),
  limit: z.int().min(1).max(100).default(20),
  includeCompleted: z.boolean().default(false),
})

export type UpcomingItem = {
  id: string
  version: number
  sectionId: string
  collectionId: string
  label: string
  date: string
  dateType: 'date' | 'datetime'
  priority: number | null
  status: 'upcoming' | 'open' | 'overdue' | 'completed'
  unit: string | null
  value: string | Money | null
  done: string | Money | null
  remaining: string | Money | null
  reserved: string | Money | null
}

export type UpcomingResult = { items: UpcomingItem[] }

export type PlannerUpcomingItem = Omit<UpcomingItem, 'collectionId'> & {
  collectionId: null
  entry: EntryPreview
  contextLabel: string | null
}
