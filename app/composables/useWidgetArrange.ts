import type { Ref } from 'vue'
import { widgetBlocks, widgetLimits, widgetSizes, type WidgetSize, type WidgetView } from '#shared/widgets'
import type { ManualWidgetCommand } from '~/utils/widget-render'
import { useArrangeGesture, type ArrangeGestureAction, type ArrangePoint } from './useArrangeGesture'

const cardSelector = '[data-widget-id][data-widget-size]'
const resizeSelector = '[data-testid="widget-resize"]'
const controls = 'button, a[href], input, select, textarea, label, summary, [contenteditable], [tabindex]:not([tabindex="-1"]), [role="button"], [role="link"]'
const noArrange = '[data-widget-no-arrange], li, table, [role="listitem"], [role="row"], [data-testid="widget-menu"]'
const desktopSpans = { small: 2, medium: 3, wide: 4, full: 6 }
const narrowSizes = ['small', 'full'] as const

export type WidgetPlacement = { widget: WidgetView, size: WidgetSize }

type WidgetGesture = {
  grid: HTMLElement
  card: HTMLElement
  placement: WidgetPlacement
  index: number
  reducedMotion: boolean
  over?: { left: number, right: number, top: number, bottom: number }
}

export function widgetResizeSizes(widget: WidgetView, narrow: boolean): WidgetSize[] {
  const count = widgetBlocks(widget.root).length
  return (narrow ? narrowSizes : widgetSizes).filter(size => count <= widgetLimits[size])
}

function isNarrow(grid: HTMLElement) {
  return grid.getBoundingClientRect().width < 600
}

function displayedSize(size: WidgetSize, grid: HTMLElement, card: HTMLElement) {
  if (!isNarrow(grid)) return size
  // В узкой области прежняя сетка Главной иногда уже показывает две карточки в ряд.
  return card.offsetWidth < grid.clientWidth ? 'small' : 'full'
}

function resizeBy(grid: HTMLElement, card: HTMLElement, placement: WidgetPlacement) {
  const narrow = isNarrow(grid)
  const displayed = displayedSize(placement.size, grid, card)
  const sizes = widgetResizeSizes(placement.widget, narrow)
  if (sizes.every(size => size === displayed)) return
  const span = (size: WidgetSize) => narrow ? (size === 'small' ? 1 : 2) : desktopSpans[size]
  const gap = Number.parseFloat(getComputedStyle(grid).columnGap) || 0
  const step = (grid.getBoundingClientRect().width + gap) / (narrow ? 2 : 6)
  return (delta: number) => {
    const goal = span(displayed) + delta / step
    // Автоматическая ширина Главной может быть меньше разрешённой для явного выбора.
    const nearest = sizes.reduce((best, size) => Math.abs(span(size) - goal) < Math.abs(span(best) - goal) ? size : best, displayed)
    return nearest === displayed ? placement.size : nearest
  }
}

function touchesCard(point: ArrangePoint, bounds: NonNullable<WidgetGesture['over']>) {
  return point.x >= bounds.left && point.x < bounds.right && point.y >= bounds.top && point.y < bounds.bottom
}

function cardBounds(card: HTMLElement) {
  const { offsetLeft: left, offsetTop: top } = card
  return { left, top, right: left + card.offsetWidth, bottom: top + card.offsetHeight }
}

function cards(grid: HTMLElement) {
  return Array.from(grid.children).filter((node): node is HTMLElement =>
    node instanceof HTMLElement && node.matches(cardSelector))
}

function scrollContainer(grid: HTMLElement) {
  for (let node = grid.parentElement; node; node = node.parentElement) {
    if (/^(auto|scroll)$/.test(getComputedStyle(node).overflowY)) return node
  }
  return document.scrollingElement
}

export function useWidgetArrange(
  grid: Readonly<Ref<HTMLElement | null>>,
  layout: Readonly<Ref<WidgetPlacement[]>>,
  editing: Readonly<Ref<boolean>>,
  pending: Readonly<Ref<boolean>>,
  startEditing: () => void,
  change: (command: ManualWidgetCommand) => Promise<void>,
) {
  const preview = shallowRef<WidgetPlacement[]>()
  const items = computed(() => preview.value ?? layout.value)
  const draggingId = ref<string>()
  const sizingId = ref<string>()
  const animations = new Map<HTMLElement, Animation>()
  let saving = false
  const { active, cancel } = useArrangeGesture(grid, prepare)

  function stopAnimations() {
    for (const animation of animations.values()) animation.cancel()
    animations.clear()
  }

  function showLayout(current: WidgetGesture, next: WidgetPlacement[]) {
    const positions = current.reducedMotion ? undefined
      : new Map(cards(current.grid).map(card => [card, card.getBoundingClientRect()]))
    preview.value = next
    if (!positions) return
    void nextTick(() => {
      if (!active() || preview.value !== next) return
      stopAnimations()
      for (const [card, before] of positions) {
        if (card === current.card) continue
        const after = card.getBoundingClientRect()
        if (before.x === after.x && before.y === after.y) continue
        animations.set(card, card.animate([
          { transform: `translate(${before.x - after.x}px, ${before.y - after.y}px)` },
          { transform: 'none' },
        ], { duration: 180, easing: 'ease-out' }))
      }
    })
  }

  function moveCard(current: WidgetGesture, cursor: ArrangePoint) {
    const bounds = current.grid.getBoundingClientRect()
    const point = {
      x: cursor.x - bounds.left - current.grid.clientLeft,
      y: cursor.y - bounds.top - current.grid.clientTop,
    }
    // После перестановки под неподвижной рукой может оказаться следующий сосед.
    if (current.over && touchesCard(point, current.over)) return
    current.over = undefined
    const target = cards(current.grid).find(card => card !== current.card && touchesCard(point, cardBounds(card)))
    if (!target) {
      // На пути к чужому разделу можно пересечь соседа. Не сохраняем этот промежуточный перенос.
      if (items.value[current.index] === current.placement) return
      const section = document.elementFromPoint(cursor.x, cursor.y)?.closest('[data-testid="home-section"]')
      if (!section || section.contains(current.grid)) return
    }
    const next = [...items.value]
    const from = next.indexOf(current.placement)
    const to = target ? next.findIndex(({ widget }) => widget.id === target.dataset.widgetId) : current.index
    if (from < 0 || to < 0) return
    if (target) current.over = cardBounds(target)
    next.splice(from, 1)
    next.splice(to, 0, current.placement)
    showLayout(current, next)
  }

  function finish(current: WidgetGesture, commit: boolean, resizing: boolean) {
    const next = items.value
    stopAnimations()
    draggingId.value = undefined
    sizingId.value = undefined
    const target = commandTarget(current.placement.widget)
    if (commit && !resizing) {
      const index = next.indexOf(current.placement)
      if (index >= 0 && index !== current.index) {
        void submit({ ...target, op: 'move', beforeId: next[index + 1]?.widget.id ?? null })
        return
      }
    }
    if (commit && resizing) {
      const size = next[current.index]?.size
      if (size && size !== current.placement.size) {
        void submit({ ...target, op: 'resize', size })
        return
      }
    }
    preview.value = undefined
  }

  async function submit(command: ManualWidgetCommand) {
    saving = true
    try {
      await change(command)
    }
    catch {
      // Сообщение об ошибке выводит change в обзоре. Снимаем локальный снимок и при отказе.
    }
    finally {
      preview.value = undefined
      saving = false
    }
  }

  function commandTarget(widget: WidgetView) {
    return { widgetId: widget.id, sectionId: widget.sectionId, expectedVersion: widget.version }
  }

  function prepare(target: EventTarget | null, input: 'pointer' | 'touch'): ArrangeGestureAction | undefined {
    const node = grid.value
    if (saving || pending.value || !node || !(target instanceof Element)) return
    const card = target.closest<HTMLElement>(cardSelector)
    if (!card || card.parentElement !== node || target.closest(noArrange)) return
    const control = target.closest(controls)
    const handle = control?.matches(resizeSelector)
    if (control && !handle && !control.matches('[data-testid="widget-open"]')) return
    const snapshot = [...layout.value]
    const index = snapshot.findIndex(({ widget }) => widget.id === card.dataset.widgetId)
    const hold = input === 'touch' && !editing.value && !handle
    const placement = snapshot[index]
    if (!placement || (!handle && !hold && snapshot.length < 2)) return
    const resize = handle ? resizeBy(node, card, placement) : undefined
    if (handle && !resize) return
    const current: WidgetGesture = {
      grid: node, card, placement, index,
      reducedMotion: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    }
    preview.value = snapshot
    let scroller: Element | null | undefined
    return {
      source: card,
      activation: resize ? 'immediate' : hold ? 'hold' : 'move',
      floating: resize ? undefined : {
        className: 'widget-drag-preview', attributes: ['data-widget-id'],
        hide: `[data-testid="widget-menu"], ${resizeSelector}`, scale: '1.03',
      },
      lift() {
        if (resize) sizingId.value = placement.widget.id
        else {
          if (hold) startEditing()
          draggingId.value = placement.widget.id
        }
      },
      move(point: ArrangePoint, delta: ArrangePoint) {
        if (!resize) {
          moveCard(current, point)
          return
        }
        const size = resize(delta.x)
        if (size === items.value[index]?.size) return
        const next = [...items.value]
        next[index] = { ...placement, size }
        showLayout(current, next)
      },
      scroll: resize ? undefined : () => {
        if (scroller === undefined) scroller = scrollContainer(node)
        return scroller ? [{ element: scroller, axis: 'y', edge: 56, speed: 16 }] : []
      },
      finish: (commit: boolean) => finish(current, commit, !!resize),
    }
  }

  function onResizeKeydown(event: KeyboardEvent) {
    if ((event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') || !(event.target instanceof Element)) return
    const node = grid.value
    const card = event.target.closest(resizeSelector)?.closest<HTMLElement>(cardSelector)
    if (!node || card?.parentElement !== node) return
    event.preventDefault()
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || active() || pending.value || saving) return
    const placement = items.value.find(({ widget }) => widget.id === card.dataset.widgetId)
    if (!placement) return
    const narrow = isNarrow(node)
    const current = widgetSizes.indexOf(displayedSize(placement.size, node, card))
    const sizes = widgetResizeSizes(placement.widget, narrow)
    const size = event.key === 'ArrowRight'
      ? sizes.find(size => widgetSizes.indexOf(size) > current)
      : sizes.findLast(size => widgetSizes.indexOf(size) < current)
    if (size) void submit({ ...commandTarget(placement.widget), op: 'resize', size })
  }

  watch(editing, (enabled) => { if (!enabled) cancel() })
  watch(pending, (busy) => { if (busy) cancel() })

  return { items, draggingId, sizingId, onResizeKeydown, cancel }
}
