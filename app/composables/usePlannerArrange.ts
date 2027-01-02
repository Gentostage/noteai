import type { InjectionKey, Ref } from 'vue'
import { entryTitle, type EntryExtension, type EntryPeriod, type EntryPreview } from '#shared/planner'
import { calendarPeriod, calendarTime } from '~/utils/plannerCalendar'
import { plannerDestinationAt, plannerDropPeriod, plannerGrabAt } from '~/utils/plannerDrop'
import { useArrangeGesture, type ArrangeGestureAction, type ArrangePoint } from './useArrangeGesture'

export type PlannerDrop = { entry: EntryPreview, period: EntryPeriod }
export const plannerSlotPreview: InjectionKey<Readonly<Ref<EntryPeriod | undefined>>> = Symbol('plannerSlotPreview')

type ArrangeOptions = {
  entry: (id: string) => EntryPreview | undefined
  timeZone: () => string
  locked: () => boolean
  changed: () => void
  saved: (move: PlannerDrop) => void
}

const plannerScroll = '[data-testid="planner"]'
const hoursScroll = '[data-planner-scroll]'
const controlSelector = 'a, button, input, select, textarea, label, [role="button"], [role="checkbox"], [contenteditable="true"]'

function overlay(attribute: string, style: Partial<CSSStyleDeclaration>) {
  const node = document.createElement('div')
  node.setAttribute(attribute, '')
  node.setAttribute('aria-hidden', 'true')
  Object.assign(node.style, { position: 'fixed', pointerEvents: 'none' }, style)
  document.body.append(node)
  return node
}

function positionPreview(node: HTMLElement, point: ArrangePoint, slot?: HTMLElement) {
  const width = node.offsetWidth
  const limit = window.innerWidth - width - 4
  let x = Math.max(4, Math.min(point.x + 12, limit))
  // Подпись шире колонки может полностью закрыть границу нового интервала.
  const column = slot?.getBoundingClientRect()
  if (column && column.width < width) {
    if (column.right + 8 <= limit) x = column.right + 8
    else if (column.left >= width + 12) x = column.left - width - 8
  }
  const y = Math.max(4, Math.min(point.y + 12, window.innerHeight - node.offsetHeight - 4))
  node.style.transform = `translate(${x}px, ${y}px)`
}

function positionHighlight(highlight: HTMLElement, target: HTMLElement) {
  const bounds = target.getBoundingClientRect()
  const windowBounds = (target.closest(`${hoursScroll}, [data-planner-header]`) ?? target.closest(plannerScroll))?.getBoundingClientRect()
  const left = Math.max(bounds.left, windowBounds?.left ?? 0)
  const top = Math.max(bounds.top, windowBounds?.top ?? 0)
  const right = Math.min(bounds.right, windowBounds?.right ?? window.innerWidth)
  const bottom = Math.min(bounds.bottom, windowBounds?.bottom ?? window.innerHeight)
  Object.assign(highlight.style, {
    transform: `translate(${left}px, ${top}px)`,
    width: `${Math.max(0, right - left)}px`,
    height: `${Math.max(0, bottom - top)}px`,
  })
}

export function usePlannerArrange(root: Readonly<Ref<HTMLElement | null>>, options: ArrangeOptions) {
  const held = ref(false)
  const dragging = ref(false)
  const pending = shallowRef<PlannerDrop>()
  const slotPreview = shallowRef<EntryPeriod>()
  provide(plannerSlotPreview, slotPreview)
  const toast = useToast()
  let actionToast: string | number | undefined
  let leaving = false
  let refreshNeeded = false
  const { send } = useEntryAction(() => { refreshNeeded = true })
  const { cancel } = useArrangeGesture(root, prepare)

  function closeAction() {
    if (actionToast !== undefined) toast.remove(actionToast)
    actionToast = undefined
  }

  onBeforeUnmount(() => {
    leaving = true
    closeAction()
  })

  function offerAction(title: string, label: string, action: () => Promise<void>) {
    if (leaving) return
    const { id } = toast.add({
      color: 'error', title, duration: 10_000,
      actions: [{
        label, closeOnClick: false,
        onClick: () => {
          if (actionToast === id && !held.value && !pending.value && !options.locked()) return action()
        },
      }],
    })
    actionToast = id
  }

  async function save(move: PlannerDrop, accepted: EntryExtension['command'][] = []) {
    if (leaving || options.locked() || held.value || pending.value) return
    closeAction()
    pending.value = move
    refreshNeeded = false
    const { entry, period } = move
    try {
      const result = await send([{ op: 'update', id: entry.id, expectedVersion: entry.version, ...period }, ...accepted], (error) => {
        const extension = error.details?.extension
        if (extension) offerAction(error.message, extension.label, () => save(move, [...accepted, extension.command]))
      }, () => {
        offerAction('Не удалось сохранить. Проверьте подключение.', 'Повторить', () => save(move, accepted))
      })
      if (result) options.saved(move)
      if (refreshNeeded) options.changed()
    }
    finally { pending.value = undefined }
  }

  function prepare(target: EventTarget | null, input: 'pointer' | 'touch', origin: ArrangePoint): ArrangeGestureAction | undefined {
    const node = root.value
    if (!node || options.locked() || pending.value || !(target instanceof Element)) return
    const source = target.closest<HTMLElement>('[data-planner-entry]')
    const id = source?.dataset.plannerEntry
    if (!source || !id || !node.contains(source)) return
    const handle = target.closest('[data-resize]')
    const resize = !!handle && source.contains(handle)
    const control = target.closest(controlSelector)
    if (!resize && control && (control.matches(':disabled, [aria-disabled="true"]')
      || (control !== source && !control.hasAttribute('data-open-entry')))) return
    const entry = options.entry(id)
    if (!entry || entry.area !== 'planner' || entry.done || entry.expiresAt || (resize && !entry.endAt)) return

    const hours = node.querySelector(hoursScroll)
    let insideHours = !!hours?.contains(source)
    const grabAt = plannerGrabAt(node, source, origin)
    const timeZone = options.timeZone()
    const time = calendarTime(timeZone)
    const title = entryTitle(entry)
    const previousOpacity = source.style.opacity
    let preview: HTMLElement | undefined
    let caption: HTMLElement | undefined
    let highlight: HTMLElement | undefined
    let period: EntryPeriod | undefined
    let problem: string | undefined
    held.value = true

    function showPreview(point: ArrangePoint, period?: EntryPeriod, slot?: HTMLElement) {
      if (!preview || !caption) return
      const when = period && calendarPeriod(period, time)
      caption.textContent = !period ? '' : period.startDate ? `Весь день · ${when}` : when || 'Без даты'
      positionPreview(preview, point, slot)
    }

    return {
      source,
      activation: input === 'touch' ? 'hold' : 'move',
      lift() {
        dragging.value = true
        source.style.opacity = '0.35'
        preview = overlay('data-planner-drag-preview', {
          top: '0', left: '0', zIndex: '45', maxWidth: 'min(240px, calc(100vw - 24px))', padding: '6px 10px',
          borderRadius: '8px', border: '2px solid var(--ui-primary)', background: 'var(--ui-bg)', color: 'var(--ui-text-highlighted)',
          fontSize: '13px', fontVariantNumeric: 'tabular-nums', overflowWrap: 'anywhere',
          boxShadow: '0 8px 20px rgb(0 0 0 / 18%)',
        })
        const name = document.createElement('div')
        name.className = 'line-clamp-2'
        name.textContent = title
        caption = document.createElement('div')
        caption.style.color = 'var(--ui-text-muted)'
        preview.append(name, caption)
        showPreview(origin, entry)
      },
      move(point) {
        const destination = plannerDestinationAt(node, point)
        period = undefined
        problem = undefined
        if (destination) {
          try { period = plannerDropPeriod(entry, destination.target, timeZone, resize, grabAt) }
          catch (error) { problem = error instanceof Error ? error.message : 'Не удалось выбрать дату.' }
        }
        const slot = destination?.target.kind === 'slot' ? destination.node : undefined
        slotPreview.value = slot ? period : undefined
        if (period && destination && !slot) {
          highlight ??= overlay('data-planner-drop-preview', {
            top: '0', left: '0', zIndex: '44', borderRadius: '6px',
            boxShadow: 'inset 0 0 0 2px var(--ui-primary)',
          })
          positionHighlight(highlight, destination.node)
        }
        else if (highlight) {
          highlight.remove()
          highlight = undefined
        }
        showPreview(point, period ?? (destination && !problem && (!resize || slot) ? entry : undefined), slot)
      },
      scroll(point) {
        if (hours) {
          const { top, bottom } = hours.getBoundingClientRect()
          const edge = 32
          // При входе с полосы «Весь день» или «Без даты» проходим край, пока часы стоят.
          if (point.y < top || point.y > bottom) {
            insideHours = false
            return []
          }
          if (!insideHours && (point.y < top + edge || point.y > bottom - edge)) return []
          insideHours = true
          return [{ element: hours, axis: 'y', edge, speed: 10 }]
        }
        return [{ element: node.closest(plannerScroll) ?? node, axis: 'y', edge: 40, speed: 12 }]
      },
      finish(commit) {
        if (preview) source.style.opacity = previousOpacity
        preview?.remove()
        highlight?.remove()
        slotPreview.value = undefined
        dragging.value = false
        held.value = false
        if (!commit) return
        if (period) void save({ entry, period })
        else if (problem) toast.add({ color: 'error', title: problem })
      },
    }
  }

  return { held, dragging, pending, cancel }
}
