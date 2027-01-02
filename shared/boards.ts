import type { EntryPeriod } from './planner'

export const boardColors = ['orange', 'blue', 'green', 'purple', 'red', 'gray'] as const
export type BoardColor = typeof boardColors[number]
export const boardPalette: Record<BoardColor, string> = {
  orange: '#d9822b', blue: '#2264df', green: '#1f8a55', purple: '#b04bb5', red: '#c8404c', gray: '#5f6b7c',
}
export const boardColorNames: Record<BoardColor, string> = {
  orange: 'Оранжевый', blue: 'Синий', green: 'Зелёный', purple: 'Фиолетовый', red: 'Красный', gray: 'Серый',
}
export const maxCardTags = 20
export type BoardTag = { id: string, name: string, color: BoardColor, version: number, cardCount: number, taskCount: number, noteCount: number }
export type BoardItem = { id: string, title: string, version: number }
export type BoardSummary = BoardItem & { cardCount: number, shelvedCount: number, columnCount: number }
export type BoardList = { items: BoardSummary[] }
export type BoardRelation = BoardItem & EntryPeriod & { area: 'planner' | 'notes', done: boolean | null }
export type BoardCard = BoardItem & {
  parentId: string
  related: BoardRelation[]
  tags: string[]
  dueDate: string | null
  shelvedAt: string | null
  coverId: string | null
  checklist: { done: number, total: number } | null
}
export type BoardColumn = BoardItem & { color: BoardColor | null, cards: BoardCard[] }
export type Board = BoardItem & { columns: BoardColumn[], tags: BoardTag[], archive: BoardCard[] }

const plural = new Intl.PluralRules('ru')
export function boardCardCount(count: number) {
  const form = plural.select(count)
  return count + (form === 'one' ? ' карточка' : form === 'few' ? ' карточки' : ' карточек')
}
