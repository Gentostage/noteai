import { fromDate } from '@internationalized/date'
import type { EntryPeriod } from '../../shared/planner'
import { missingPlannerTime, movePeriod, outsidePlannerCalendar, plannerInstantString, type MoveTarget } from '../../shared/planner-move'
import type { ArrangePoint } from '../composables/useArrangeGesture'

const minute = 60_000
const step = 15 * minute
const destinationSelector = '[data-planner-slot], [data-planner-drop]'
type DropTarget = Extract<MoveTarget, { kind: 'date' | 'allDay' | 'undated' }> | { kind: 'slot', at: number }

export function plannerDestinationAt(root: HTMLElement, point: ArrangePoint) {
  for (const element of document.elementsFromPoint(point.x, point.y)) {
    const node = element.closest<HTMLElement>(destinationSelector)
    if (!node || !root.contains(node)) continue
    const { plannerDrop, day, plannerSlot, minutes } = node.dataset
    if (plannerDrop === 'undated') return { node, target: { kind: 'undated' } as const }
    if ((plannerDrop === 'date' || plannerDrop === 'allDay') && day) {
      return { node, target: { kind: plannerDrop, date: day } as const }
    }
    if (plannerSlot && minutes) {
      const start = Date.parse(plannerSlot)
      const duration = Number(minutes) * minute
      const bounds = node.getBoundingClientRect()
      if (Number.isFinite(start) && duration > 0 && bounds.height > 0) {
        const fraction = Math.max(0, Math.min(1, (point.y - bounds.top) / bounds.height))
        return { node, target: { kind: 'slot', at: start + fraction * duration } as const }
      }
    }
  }
}

export function plannerGrabAt(root: HTMLElement, source: HTMLElement, point: ArrangePoint) {
  const { plannerVisibleStart, plannerVisibleMinutes } = source.dataset
  if (!plannerVisibleStart || !plannerVisibleMinutes) return
  const start = Date.parse(plannerVisibleStart)
  const duration = Number(plannerVisibleMinutes) * minute
  if (!duration) return start
  const target = plannerDestinationAt(root, point)?.target
  if (target?.kind === 'slot') return Math.max(start, Math.min(start + duration, target.at))
  // Блок может перекрывать пустое место в сетке при переводе часов.
  const bounds = source.getBoundingClientRect()
  const fraction = bounds.height > 0 ? Math.max(0, Math.min(1, (point.y - bounds.top) / bounds.height)) : 0
  return start + fraction * duration
}

function quarterHour(at: number, timeZone: string) {
  const offset = fromDate(new Date(at), timeZone).offset
  const rounded = Math.round((at + offset) / step) * step - offset
  const iso = plannerInstantString(rounded)
  if (!iso) throw new Error(outsidePlannerCalendar)
  if ((rounded + fromDate(new Date(rounded), timeZone).offset) % step !== 0) throw new Error(missingPlannerTime)
  return iso
}

function sameInstant(first: string | null, second: string | null) {
  return first === second || (!!first && !!second && Date.parse(first) === Date.parse(second))
}

export function plannerDropPeriod(
  before: EntryPeriod, target: DropTarget, timeZone: string, resize: boolean, grabAt?: number,
) {
  let destination: MoveTarget
  if (target.kind === 'slot') {
    const boundary = resize ? before.endAt : before.startAt
    let at = target.at
    if (grabAt !== undefined && boundary) {
      const previous = Date.parse(boundary)
      at -= grabAt - previous
      if (Math.abs(at - previous) < 1) return
    }
    const rounded = quarterHour(at, timeZone)
    destination = resize ? { kind: 'resize', endAt: rounded } : { kind: 'time', startAt: rounded }
  }
  else {
    if (resize) return
    destination = target
  }
  const period = movePeriod(before, destination, timeZone)
  if (period.startDate !== before.startDate || period.endDate !== before.endDate
    || !sameInstant(period.startAt, before.startAt) || !sameInstant(period.endAt, before.endAt)) return period
}
