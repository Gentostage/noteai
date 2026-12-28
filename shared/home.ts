import type { Catalog } from './model'
import type { GoalView } from './goals'
import type { EntryPreview } from './planner'
import type { PlannerUpcomingItem, UpcomingItem } from './upcoming'
import type { WidgetView } from './widgets'

export type HomeSection = {
  id: string
  goals?: GoalView[]
  latest?: { id: string, version: number, date: string, text: string }
  items: WidgetView[]
}

export type HomeUpcomingItem = UpcomingItem | PlannerUpcomingItem

export type HomePage = {
  serverNow: string
  nextChangeAt: string
  catalog: Catalog
  sections: HomeSection[]
  upcoming: HomeUpcomingItem[]
  quickEntries?: EntryPreview[]
}
