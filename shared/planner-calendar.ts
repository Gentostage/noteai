import { z } from 'zod'
import type { EntryPreview } from './planner'
import type { OverdueSelection } from './planner-tasks'

const calendarDate = z.iso.date().refine(date => !date.startsWith('0000-'), 'Укажите дату нашей эры.')
const oneYear = 365 * 24 * 60 * 60 * 1000

export const plannerCalendarSchema = z.strictObject({ from: calendarDate, to: calendarDate })
  .refine(({ from, to }) => from <= to, { path: ['to'], message: 'Конец периода должен быть не раньше начала.' })
  .refine(({ from, to }) => Date.parse(to) - Date.parse(from) <= oneYear,
    { path: ['to'], message: 'Выберите не более 366 дней календаря за один запрос.' })

export type PlannerCalendarEntry = { kind: 'entry', entry: EntryPreview, contextLabel: string | null }
export type PlannerCalendarBoardTarget = { boardId: string, cardId: string }
export type PlannerCalendarBoardCard = PlannerCalendarBoardTarget & { kind: 'boardCard', title: string, boardTitle: string }
export type PlannerCalendarItem = PlannerCalendarEntry | PlannerCalendarBoardCard

export type PlannerCalendar = {
  overdue: PlannerCalendarEntry[]
  overdueSelection: OverdueSelection
  days: { date: string, items: PlannerCalendarItem[] }[]
  undatedTasks: EntryPreview[]
}
