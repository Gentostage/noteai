import { fromDate, parseDate } from '@internationalized/date'
import type { EntryPeriod } from '../../shared/planner'
import { calendarLocale } from './plannerCalendar'
import { plannerDayBounds, plannerDaySlots, plannerHourHeight, plannerLineHeight, plannerMinutes } from './plannerDay'

const dayMinutes = 24 * 60
const minute = 60_000
type Range = { from: number, to: number }
type Band = Range & { top: number, repeated: boolean }

function clockSlots(day: string, timeZone: string) {
  const bounds = plannerDayBounds(parseDate(day), timeZone)
  const repeats: Range[] = []
  let reached = 0
  let lastEnd = 0
  const slots = plannerDaySlots(bounds, timeZone).map((slot) => {
    const local = fromDate(new Date(slot.startAt), timeZone)
    const from = local.hour * 60 + local.minute + plannerMinutes(local.second * 1000 + local.millisecond)
    const to = from + slot.duration
    if (from < lastEnd) repeats.push({ from, to: reached })
    const repeatEnd = Math.max(from, reached)
    reached = Math.max(reached, to)
    lastEnd = to
    return { ...slot, from, to, repeatEnd }
  })
  return { day, bounds, slots, repeats }
}

function scaleBands(repeats: Range[]) {
  const byEnd = new Map<number, number>()
  for (const { from, to } of repeats) byEnd.set(to, Math.min(from, byEnd.get(to) ?? from))
  const bands: Band[] = []
  let elapsed = 0
  let cursor = 0
  function add(from: number, to: number, repeated: boolean) {
    if (from >= to) return
    bands.push({ from, to, top: elapsed, repeated })
    elapsed += to - from
  }
  for (const [to, from] of [...byEnd].sort(([a], [b]) => a - b)) {
    add(cursor, to, false)
    add(from, to, true)
    cursor = to
  }
  add(cursor, dayMinutes, false)
  return { bands, minutes: elapsed }
}

function clockLabel(at: number) {
  const whole = Math.floor(at)
  return [Math.floor(whole / 60), whole % 60].map(part => String(part).padStart(2, '0')).join(':')
}

function scaleLabels(bands: Band[]) {
  return bands.flatMap((band) => {
    const labels: { label: string, top: number }[] = []
    for (let at = band.from; at < band.to; at = Math.floor(at / 60) * 60 + 60) {
      labels.push({ label: clockLabel(at), top: band.top + at - band.from })
    }
    return labels
  })
}

function projectDay(day: ReturnType<typeof clockSlots>, bands: Band[], minutes: number, zone: Intl.DateTimeFormat) {
  const slots = day.slots.flatMap((slot) => {
    const hasRepeat = day.repeats.some(repeat => repeat.from < slot.to && repeat.to > slot.from)
    return bands.flatMap((band) => {
      const from = Math.max(band.from, band.repeated ? slot.from : slot.repeatEnd)
      const to = Math.min(band.to, band.repeated ? slot.repeatEnd : slot.to, slot.to)
      if (from >= to) return []
      const start = slot.start + (from - slot.from)
      const instant = new Date(Math.round(day.bounds.start + start * minute))
      return [{
        start,
        startAt: instant.toISOString(),
        endAt: new Date(instant.getTime() + 60 * minute).toISOString(),
        top: band.top + (from - band.from),
        duration: to - from,
        label: clockLabel(from),
        offsetLabel: hasRepeat ? zone.formatToParts(instant).find(part => part.type === 'timeZoneName')?.value : undefined,
      }]
    })
  }).sort((a, b) => a.top - b.top)

  const gaps: { top: number, duration: number }[] = []
  let cursor = 0
  for (const slot of slots) {
    if (slot.top > cursor) gaps.push({ top: cursor, duration: slot.top - cursor })
    cursor = slot.top + slot.duration
  }
  if (cursor < minutes) gaps.push({ top: cursor, duration: minutes - cursor })

  // На границе разрыва начало берёт следующий слот, конец остаётся в предыдущем.
  function topAt(elapsed: number, edge: 'start' | 'end' = 'start') {
    const slot = slots.findLast(slot => edge === 'start' ? slot.start <= elapsed : slot.start < elapsed) ?? slots[0]
    return slot ? slot.top + elapsed - slot.start : 0
  }
  return { bounds: day.bounds, slots, gaps, topAt }
}

export type PlannerDayScale = ReturnType<typeof projectDay>

export function plannerScale(days: string[], timeZone: string) {
  const source = days.map(day => clockSlots(day, timeZone))
  const { bands, minutes } = scaleBands(source.flatMap(day => day.repeats))
  const zone = new Intl.DateTimeFormat(calendarLocale, { timeZone, timeZoneName: 'shortOffset' })
  return {
    minutes,
    labels: scaleLabels(bands),
    days: new Map(source.map(day => [day.day, projectDay(day, bands, minutes, zone)])),
  }
}

export function plannerPixels(minutes: number) {
  return minutes * plannerHourHeight / 60
}

export function plannerPeriodRect(scale: PlannerDayScale, period: EntryPeriod) {
  if (!period.startAt) return
  const start = Date.parse(period.startAt)
  const end = period.endAt ? Date.parse(period.endAt) : start
  const { bounds, topAt } = scale
  const from = Math.max(start, bounds.start)
  const to = Math.min(end, bounds.end)
  const point = start === end
  if (point ? start < bounds.start || start >= bounds.end : from >= to) return

  const top = topAt(plannerMinutes(from - bounds.start))
  const bottom = topAt(plannerMinutes(to - bounds.start), 'end')
  return {
    top: plannerPixels(top),
    height: point ? plannerLineHeight : plannerPixels(bottom - top),
  }
}
