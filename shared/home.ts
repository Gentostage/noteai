import type { Catalog } from './model'
import type { UpcomingItem } from './upcoming'
import type { WidgetView } from './widgets'

export type HomeSection = {
  id: string
  latest?: { date: string, text: string }
  items: WidgetView[]
}

export type HomePage = {
  serverNow: string
  nextChangeAt: string
  catalog: Catalog
  sections: HomeSection[]
  upcoming: UpcomingItem[]
}
