import { fromDate, parseDate, type CalendarDate } from '@internationalized/date'
import type { EntryPeriod } from '../../shared/planner'
import type { PlannerCalendarEntry } from '../../shared/planner-calendar'
import { calendarLocale, calendarTime } from './plannerCalendar'

const minute = 60_000
export const plannerHourHeight = 44
export const plannerLineHeight = 22
const lineMinutes = plannerLineHeight * 60 / plannerHourHeight

export type PlannerHour = { startAt: string, endAt: string }
type DayBounds = { start: number, end: number }
type DaySlot = PlannerHour & { label: string, offsetLabel?: string, start: number, duration: number }

export type PlannerDayEventLayout = {
  item: PlannerCalendarEntry
  start: number
  duration: number
  point: boolean
  column: number
  columns: number
  level: 1 | 2
  children: PlannerDayEventLayout[]
}

export function plannerDayBounds(day: CalendarDate, timeZone: string): DayBounds {
  return { start: day.toDate(timeZone).getTime(), end: day.add({ days: 1 }).toDate(timeZone).getTime() }
}

export function plannerMinutes(milliseconds: number) {
  return milliseconds / minute
}

export function plannerDaySlots({ start, end }: DayBounds, timeZone: string) {
  const clock = calendarTime(timeZone)
  const zone = new Intl.DateTimeFormat(calendarLocale, { timeZone, timeZoneName: 'shortOffset' })
  const slots: DaySlot[] = []
  const labelCounts = new Map<string, number>()
  for (let cursor = start; cursor < end;) {
    const instant = new Date(cursor)
    const local = fromDate(instant, timeZone)
    let next = Math.min(end, cursor + (60 - local.minute) * minute - local.second * 1000 - local.millisecond)
    if (fromDate(new Date(next), timeZone).offset !== local.offset) {
      // Начинаем отдельный слот на переходе, даже если стрелки перевели на часть часа.
      let lower = cursor
      while (next - lower > 1) {
        const mid = Math.floor((lower + next) / 2)
        if (fromDate(new Date(mid), timeZone).offset === local.offset) lower = mid
        else next = mid
      }
    }
    const label = clock.format(instant)
    labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1)
    slots.push({
      label, start: plannerMinutes(cursor - start), duration: plannerMinutes(next - cursor),
      startAt: instant.toISOString(), endAt: new Date(cursor + 60 * minute).toISOString(),
    })
    cursor = next
  }
  return slots.map(slot => (labelCounts.get(slot.label) ?? 0) > 1
    ? { ...slot, offsetLabel: zone.formatToParts(new Date(slot.startAt)).find(part => part.type === 'timeZoneName')?.value }
    : slot)
}

function timedPeriod(entry: EntryPeriod) {
  const at = entry.startAt ?? entry.endAt
  if (!at) return
  return { start: Date.parse(at), end: Date.parse(entry.endAt ?? at) }
}

export function plannerEntryInDay(entry: EntryPeriod, day: string, bounds: DayBounds) {
  const date = entry.startDate ?? entry.endDate
  if (date) return day >= date && day <= (entry.endDate ?? date)
  const period = timedPeriod(entry)
  if (!period) return false
  return period.start < bounds.end && (period.start === period.end ? period.start >= bounds.start : period.end > bounds.start)
}

function displayEnd(event: PlannerDayEventLayout) {
  return event.children.reduce((end, child) => Math.max(end, child.start + Math.max(child.duration, lineMinutes)),
    event.start + Math.max(event.duration, lineMinutes))
}

function placeColumns(events: PlannerDayEventLayout[]) {
  events.sort((a, b) => a.start - b.start || b.duration - a.duration || a.item.entry.id.localeCompare(b.item.entry.id))
  let columnEnds: number[] = []
  let groupStart = 0
  let groupEnd = -Infinity
  const finishGroup = (end: number) => {
    for (let index = groupStart; index < end; index++) events[index]!.columns = columnEnds.length
    columnEnds = []
    groupStart = end
  }
  for (const [index, event] of events.entries()) {
    if (event.start >= groupEnd) finishGroup(index)
    const freeColumn = columnEnds.findIndex(end => end <= event.start)
    event.column = freeColumn < 0 ? columnEnds.length : freeColumn
    const end = displayEnd(event)
    columnEnds[event.column] = end
    groupEnd = Math.max(groupEnd, end)
  }
  finishGroup(events.length)
  return events
}

export function layoutPlannerDay(items: PlannerCalendarEntry[], day: string, timeZone: string, bounds: DayBounds) {
  const visible = items.filter(({ entry }) => plannerEntryInDay(entry, day, bounds))
  const byId = new Map(visible.map(item => [item.entry.id, item]))
  const times = new Map(visible.map(({ entry }) => [entry.id, timedPeriod(entry)]))
  const parents = new Map<string, PlannerCalendarEntry>()
  const dateBounds = new Map<string, number>()
  const dateBoundary = (date: string, nextDay = false) => {
    const key = nextDay ? `${date}:end` : date
    let start = dateBounds.get(key)
    if (start === undefined) {
      start = parseDate(date).add({ days: Number(nextDay) }).toDate(timeZone).getTime()
      dateBounds.set(key, start)
    }
    return start
  }
  for (const { entry } of visible) {
    const parent = entry.parentId && byId.get(entry.parentId)
    if (!parent) continue
    const period = times.get(entry.id)
    const parentPeriod = times.get(parent.entry.id)
    const parentDate = parent.entry.startDate ?? parent.entry.endDate
    const date = entry.startDate ?? entry.endDate
    if (parentPeriod && period && period.start >= parentPeriod.start && period.end <= parentPeriod.end) {
      parents.set(entry.id, parent)
    }
    else if (parentDate) {
      const last = parent.entry.endDate ?? parentDate
      if (date && date >= parentDate && (entry.endDate ?? date) <= last) parents.set(entry.id, parent)
      else if (period) {
        const end = dateBoundary(last, true)
        if (period.start >= dateBoundary(parentDate) && period.start < end && period.end <= end) parents.set(entry.id, parent)
      }
    }
  }

  const allDay: PlannerCalendarEntry[] = []
  const allDayChildren = new Map<string, PlannerCalendarEntry[]>()
  const timed = new Map<string, PlannerDayEventLayout>()
  for (const item of visible) {
    const { entry } = item
    const parent = parents.get(entry.id)
    // У старых записей вне периода родителя связь остаётся в подписи, а запись занимает свой слот.
    if (parent && parents.has(parent.entry.id)) continue
    const period = times.get(entry.id)
    if (period) {
      timed.set(entry.id, {
        item, level: parent ? 2 : 1, children: [], point: period.start === period.end, column: 0, columns: 1,
        start: plannerMinutes(Math.max(period.start, bounds.start) - bounds.start),
        duration: plannerMinutes(Math.min(period.end, bounds.end) - Math.max(period.start, bounds.start)),
      })
    }
    else if (parent) {
      const children = allDayChildren.get(parent.entry.id) ?? []
      children.push(item)
      allDayChildren.set(parent.entry.id, children)
    }
    else allDay.push(item)
  }
  const roots: PlannerDayEventLayout[] = []
  for (const event of timed.values()) {
    const parentId = event.item.entry.parentId
    const parent = event.level === 2 && parentId ? timed.get(parentId) : undefined
    if (parent) parent.children.push(event)
    else roots.push(event)
  }
  for (const event of roots) placeColumns(event.children)
  return { allDay, allDayChildren, events: placeColumns(roots) }
}
