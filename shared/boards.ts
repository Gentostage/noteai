import type { EntryPeriod } from './planner'

export type BoardItem = { id: string, title: string, version: number }
export type BoardSummary = BoardItem & { cardCount: number }
export type BoardList = { items: BoardSummary[] }
export type BoardRelation = BoardItem & EntryPeriod & { area: 'planner' | 'notes', done: boolean | null }
export type BoardCard = BoardItem & { parentId: string, related: BoardRelation[] }
export type BoardColumn = BoardItem & { cards: BoardCard[] }
export type Board = BoardItem & { columns: BoardColumn[] }

const plural = new Intl.PluralRules('ru')
export function boardCardCount(count: number) {
  const form = plural.select(count)
  return count + (form === 'one' ? ' карточка' : form === 'few' ? ' карточки' : ' карточек')
}
