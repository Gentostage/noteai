import { z } from 'zod'

const searchGroup = z.enum(['notes', 'planner', 'cards', 'records', 'help'])

export const searchSchema = z.strictObject({
  query: z.string().trim().min(1).max(300),
  group: searchGroup.optional(),
  offset: z.int().nonnegative().default(0),
  limit: z.int().min(1).max(100).default(4),
})

export type SearchGroup = z.infer<typeof searchGroup>
export type SearchInput = z.input<typeof searchSchema>

type SearchItem = { id: string, title: string, excerpt?: string }
export type SearchNote = SearchItem & { parentId: string | null }
export type SearchTask = SearchItem & { date: string | null, done: boolean }
export type SearchCard = SearchItem & { boardId: string, boardTitle: string }
export type SearchRecord = SearchItem & { sectionId: string, collectionId: string, collectionName: string }
export type SearchPage<T> = { items: T[], more: boolean }
export type SearchResult = {
  notes?: SearchPage<SearchNote>
  planner?: SearchPage<SearchTask>
  cards?: SearchPage<SearchCard>
  records?: SearchPage<SearchRecord>
  help?: SearchPage<{ slug: string, title: string }>
}
