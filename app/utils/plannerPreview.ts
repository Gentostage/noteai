import { parseDate } from '@internationalized/date'
import type { EntryPreview } from '#shared/planner'
import type { PlannerCalendar, PlannerCalendarEntry, PlannerCalendarItem } from '#shared/planner-calendar'
import { localDay } from '#shared/planner-move'
import type { TaskPage, TaskRow } from '#shared/planner-tasks'
import type { PlannerDrop } from '~/composables/usePlannerArrange'
import { plannerDayBounds, plannerEntryInDay } from './plannerDay'

export function calendarEntries(snapshot: PlannerCalendar, shelf: TaskPage) {
  const entries = new Map<string, EntryPreview>()
  for (const { items } of snapshot.days) {
    for (const item of items) {
      if (item.kind === 'entry') entries.set(item.entry.id, item.entry)
    }
  }
  for (const { entry } of snapshot.overdue) entries.set(entry.id, entry)
  for (const entry of [...snapshot.undatedTasks, ...shelf.items]) entries.set(entry.id, entry)
  return entries
}

// До ответа меняем только показываемую страницу. Все версии и курсоры остаются от чтения сервера.
export function previewPage(page: TaskPage, move: PlannerDrop | undefined, lane: string, today: string, zone: string, shelf = false): TaskPage {
  if (!move) return page
  const { entry, period } = move
  const items = page.items.filter(row => row.id !== entry.id)
  const day = period.startDate ?? (period.startAt && localDay(period.startAt, zone))
  const target = !day ? 'undated' : day === today ? 'today' : 'tomorrow'
  if (lane === target && (shelf ? entry.done === false : entry.done !== true)) {
    const next: TaskRow = { path: [], undatedCount: 0, ...entry, ...period }
    items.unshift(next)
  }
  return { ...page, items }
}

export function previewCalendar(snapshot: PlannerCalendar, dates: string[], zone: string, move?: PlannerDrop) {
  const items = new Map(snapshot.days.map(({ date, items }) => [date, items]))
  if (!move) return { snapshot, items }
  const { entry, period } = move
  const time = { ...entry, ...period }
  const moved: PlannerCalendarEntry = { kind: 'entry', entry: time, contextLabel: null }
  const keep = (item: PlannerCalendarItem) => item.kind !== 'entry' || item.entry.id !== entry.id
  for (const date of dates) {
    const rows = (items.get(date) ?? []).filter(keep)
    if (plannerEntryInDay(time, date, plannerDayBounds(parseDate(date), zone))) rows.push(moved)
    items.set(date, rows)
  }
  const overdue = snapshot.overdue.filter(keep)
  const undatedTasks = snapshot.undatedTasks.filter(item => item.id !== entry.id)
  if (time.done === false && !time.expiresAt) {
    const today = snapshot.overdueSelection.today
    const midnight = parseDate(today).toDate(zone).getTime()
    if (!time.startDate && !time.startAt) {
      if (time.parentId) undatedTasks.push(time)
    }
    else if (time.startAt
      ? Date.parse(time.startAt) < midnight && Date.parse(time.endAt ?? time.startAt) <= midnight
      : (time.endDate ?? time.startDate!) < today) overdue.push(moved)
  }
  return { items, snapshot: { ...snapshot, overdue, undatedTasks } }
}
