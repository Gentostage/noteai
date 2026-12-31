import type { Ref } from 'vue'
import { widgetBlocks, widgetLimits, widgetSizes, type WidgetSize, type WidgetView } from '#shared/widgets'
import type { ManualWidgetCommand } from '~/utils/widget-render'

const cardSelector = '[data-widget-id][data-widget-size]'
const resizeSelector = '[data-testid="widget-resize"]'
const controls = 'button, a[href], input, select, textarea, label, summary, [contenteditable], [tabindex]:not([tabindex="-1"]), [role="button"], [role="link"]'
const noArrange = '[data-widget-no-arrange], li, table, [role="listitem"], [role="row"], [data-testid="widget-menu"]'
const desktopSpans = { small: 2, medium: 3, wide: 4, full: 6 }
const narrowSizes = ['small', 'full'] as const

export type WidgetPlacement = { widget: WidgetView, size: WidgetSize }

type Point = { x: number, y: number }
type Gesture = {
  id: number
  input: 'pointer' | 'touch'
  startedWithScroll: boolean
  phase: 'hold' | 'ready' | 'move' | 'resize'
  grid: HTMLElement
  card: HTMLElement
  placement: WidgetPlacement
  index: number
  origin: Point
  point: Point
  listeners: AbortController
  reducedMotion: boolean
  timer?: ReturnType<typeof setTimeout>
  resize?: (delta: number) => WidgetSize
  floating?: { node: HTMLElement, offset: Point }
  scroll?: Element | null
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

function pointAt(event: { clientX: number, clientY: number }): Point {
  return { x: event.clientX, y: event.clientY }
}

function touchesCard(point: Point, bounds: NonNullable<Gesture['over']>) {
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

function makePreview(card: HTMLElement, bounds: DOMRect, reducedMotion: boolean) {
  const copy = card.cloneNode(true) as HTMLElement
  for (const element of [copy, ...copy.querySelectorAll('[id], [data-testid], [data-widget-id]')]) {
    if (element.matches(`[data-testid="widget-menu"], ${resizeSelector}`) && element instanceof HTMLElement) {
      element.style.visibility = 'hidden'
    }
    element.removeAttribute('id')
    element.removeAttribute('data-testid')
    element.removeAttribute('data-widget-id')
  }
  const canvases = copy.querySelectorAll('canvas')
  card.querySelectorAll('canvas').forEach((canvas, index) => {
    if (canvas.width && canvas.height) canvases[index]?.getContext('2d')?.drawImage(canvas, 0, 0)
  })
  copy.inert = true
  copy.setAttribute('aria-hidden', 'true')
  copy.classList.add('widget-drag-preview')
  Object.assign(copy.style, {
    position: 'fixed', inset: '0 auto auto 0', pointerEvents: 'none', margin: '0',
    boxSizing: 'border-box', width: `${bounds.width}px`, height: `${bounds.height}px`,
    transform: `translate(${bounds.x}px, ${bounds.y}px)`,
    zIndex: '45', boxShadow: '0 12px 30px rgb(0 0 0 / 25%)',
    scale: reducedMotion ? 'none' : '1.03',
  })
  document.body.append(copy)
  return copy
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
  let gesture: Gesture | undefined
  let saving = false
  let suppressClick = false
  let frame = 0

  function stopAnimations() {
    for (const animation of animations.values()) animation.cancel()
    animations.clear()
  }

  function showLayout(current: Gesture, next: WidgetPlacement[]) {
    const positions = current.reducedMotion ? undefined
      : new Map(cards(current.grid).map(card => [card, card.getBoundingClientRect()]))
    preview.value = next
    if (!positions) return
    void nextTick(() => {
      if (gesture !== current) return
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

  function moveCard(current: Gesture) {
    const bounds = current.grid.getBoundingClientRect()
    const point = {
      x: current.point.x - bounds.left - current.grid.clientLeft,
      y: current.point.y - bounds.top - current.grid.clientTop,
    }
    // После перестановки под неподвижной рукой может оказаться следующий сосед.
    if (current.over && touchesCard(point, current.over)) return
    current.over = undefined
    const target = cards(current.grid).find(card => card !== current.card && touchesCard(point, cardBounds(card)))
    if (!target) {
      // На пути к чужому разделу можно пересечь соседа. Не сохраняем этот промежуточный перенос.
      if (items.value[current.index] === current.placement) return
      const section = document.elementFromPoint(current.point.x, current.point.y)?.closest('[data-testid="home-section"]')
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

  function scrollFrame() {
    frame = 0
    const current = gesture
    if (current?.phase !== 'move') return
    if (!current.grid.getClientRects().length) {
      cancel()
      return
    }
    const { scroll, point } = current
    if (!scroll) return
    const bounds = scroll.getBoundingClientRect()
    const root = scroll === document.scrollingElement
    const top = root ? 0 : Math.max(0, bounds.top)
    const bottom = root ? window.innerHeight : Math.min(window.innerHeight, bounds.bottom)
    const edge = Math.min(56, (bottom - top) / 2)
    if (edge <= 0 || point.x < Math.max(0, bounds.left) || point.x > Math.min(window.innerWidth, bounds.right)) return
    const delta = point.y < top + edge ? -Math.min(1, (top + edge - point.y) / edge)
      : point.y > bottom - edge ? Math.min(1, (point.y - bottom + edge) / edge) : 0
    const before = scroll.scrollTop
    scroll.scrollTop += Math.round(delta * 16)
    if (scroll.scrollTop === before) return
    moveCard(current)
    frame = requestAnimationFrame(scrollFrame)
  }

  function follow(current: Gesture) {
    const { point, floating } = current
    if (!floating) return
    floating.node.style.transform = `translate(${point.x - floating.offset.x}px, ${point.y - floating.offset.y}px)`
    moveCard(current)
    if (!frame) frame = requestAnimationFrame(scrollFrame)
  }

  function lift(current: Gesture) {
    const bounds = current.card.getBoundingClientRect()
    current.phase = 'move'
    suppressClick = true
    draggingId.value = current.placement.widget.id
    current.floating = {
      node: makePreview(current.card, bounds, current.reducedMotion),
      offset: { x: current.origin.x - bounds.left, y: current.origin.y - bounds.top },
    }
    if (current.input === 'pointer') capture(current)
  }

  function capture(current: Gesture) {
    // Окно уже слушает жест. Захват нужен, когда указатель выходит за окно.
    try { current.grid.setPointerCapture(current.id) }
    catch { /* У синтетического PointerEvent может не быть активного указателя. */ }
  }

  function advance(current: Gesture, point: Point) {
    if (current.point.x === point.x && current.point.y === point.y) return
    current.point = point
    const distance = Math.hypot(point.x - current.origin.x, point.y - current.origin.y)
    if (current.phase === 'hold') {
      if (distance >= 8) cancel()
      return
    }
    if (current.phase === 'ready') {
      if (distance < 6) return
      lift(current)
    }
    if (current.phase === 'move') {
      // Само удержание возле края не должно прокручивать обзор и переставлять карточки.
      if (current.scroll === undefined) {
        if (distance < 6) return
        current.scroll = scrollContainer(current.grid)
      }
      follow(current)
      return
    }
    const size = current.resize?.(point.x - current.origin.x)
    if (!size || size === items.value[current.index]?.size) return
    const next = [...items.value]
    next[current.index] = { ...current.placement, size }
    showLayout(current, next)
  }

  function finish(current: Gesture, commit = false) {
    const next = items.value
    gesture = undefined
    clearTimeout(current.timer)
    current.listeners.abort()
    if (current.input === 'pointer' && current.grid.hasPointerCapture(current.id)) current.grid.releasePointerCapture(current.id)
    cancelAnimationFrame(frame)
    frame = 0
    current.floating?.node.remove()
    stopAnimations()
    draggingId.value = undefined
    sizingId.value = undefined
    const target = commandTarget(current.placement.widget)
    if (commit && current.phase === 'move') {
      const index = next.indexOf(current.placement)
      if (index >= 0 && index !== current.index) {
        void submit({ ...target, op: 'move', beforeId: next[index + 1]?.widget.id ?? null })
        return
      }
    }
    if (commit && current.phase === 'resize') {
      const size = next[current.index]?.size
      if (size && size !== current.placement.size) {
        void submit({ ...target, op: 'resize', size })
        return
      }
    }
    preview.value = undefined
  }

  function cancel() {
    if (gesture) finish(gesture)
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

  function onEscape(event: KeyboardEvent) {
    if (event.key !== 'Escape') return
    event.preventDefault()
    event.stopPropagation()
    cancel()
  }

  function start(target: EventTarget | null, point: Point, id: number, input: Gesture['input']) {
    const node = grid.value
    if (gesture || saving || pending.value || !node || !(target instanceof Element)) return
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
    const current: Gesture = {
      id, input, startedWithScroll: hold, phase: resize ? 'resize' : hold ? 'hold' : 'ready', grid: node, card, placement, index, resize,
      origin: point, point, listeners: new AbortController(),
      reducedMotion: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    }
    if (resize) {
      sizingId.value = placement.widget.id
      suppressClick = true
    }
    preview.value = snapshot
    gesture = current
    const options = { signal: current.listeners.signal }
    window.addEventListener('keydown', onEscape, { ...options, capture: true })
    window.addEventListener('blur', cancel, options)
    if (input === 'pointer') {
      window.addEventListener('pointermove', onPointerChange, options)
      window.addEventListener('pointerup', onPointerChange, options)
      window.addEventListener('pointercancel', onPointerChange, options)
      node.addEventListener('lostpointercapture', onPointerChange, options)
      if (resize) capture(current)
    }
    if (hold) {
      current.timer = setTimeout(() => {
        if (gesture !== current) return
        if (!current.grid.getClientRects().length) {
          cancel()
          return
        }
        startEditing()
        lift(current)
      }, 450)
    }
  }

  function onPointerDown(event: PointerEvent) {
    if (!event.isPrimary || event.button !== 0 || gesture) return
    suppressClick = false
    if (event.pointerType !== 'touch') start(event.target, pointAt(event), event.pointerId, 'pointer')
  }

  function onPointerChange(event: PointerEvent) {
    const current = gesture
    if (!current || event.pointerId !== current.id) return
    if (event.type === 'lostpointercapture' && event.target !== current.grid) return
    if (event.type === 'pointerup') {
      advance(current, pointAt(event))
      finish(current, true)
    }
    else if (event.type === 'pointermove' && (event.buttons & 1)) advance(current, pointAt(event))
    else cancel()
  }

  function onTouchStart(event: TouchEvent) {
    if (event.touches.length !== 1) {
      if (gesture?.input === 'touch') cancel()
      return
    }
    if (gesture) return
    suppressClick = false
    const touch = event.changedTouches[0]
    if (touch) start(event.target, pointAt(touch), touch.identifier, 'touch')
  }

  function onTouchChange(event: TouchEvent) {
    const current = gesture
    if (current?.input !== 'touch') return
    const touch = Array.from(event.changedTouches).find(touch => touch.identifier === current.id)
    if (!touch) return
    const moving = event.type === 'touchmove'
    if (event.type === 'touchcancel' || (moving && current.startedWithScroll && !event.cancelable)) {
      cancel()
      return
    }
    // touch-action проверяется в начале касания. После удержания прокрутку
    // останавливаем в touchmove даже у жеста, начатого до режима настройки.
    if (moving) {
      if (current.phase !== 'hold' && event.cancelable) event.preventDefault()
      advance(current, pointAt(touch))
    }
    else {
      if (current.phase !== 'hold') advance(current, pointAt(touch))
      if (suppressClick && event.cancelable) event.preventDefault()
      finish(current, true)
    }
  }

  function filterClick(event: MouseEvent) {
    if (!suppressClick || !event.detail) return
    suppressClick = false
    event.preventDefault()
    event.stopPropagation()
  }

  function filterContextMenu(event: MouseEvent) {
    if (gesture?.input === 'touch' || (suppressClick && event instanceof PointerEvent && event.pointerType === 'touch')) {
      event.preventDefault()
    }
  }

  function onResizeKeydown(event: KeyboardEvent) {
    if ((event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') || !(event.target instanceof Element)) return
    const node = grid.value
    const card = event.target.closest(resizeSelector)?.closest<HTMLElement>(cardSelector)
    if (!node || card?.parentElement !== node) return
    event.preventDefault()
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || gesture || pending.value || saving) return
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

  watch(grid, (node, _, onCleanup) => {
    if (!node) return
    const listeners = new AbortController()
    const options = { signal: listeners.signal }
    node.addEventListener('pointerdown', onPointerDown, options)
    node.addEventListener('touchstart', onTouchStart, { ...options, passive: true })
    node.addEventListener('touchmove', onTouchChange, { ...options, passive: false })
    node.addEventListener('touchend', onTouchChange, { ...options, passive: false })
    node.addEventListener('touchcancel', onTouchChange, options)
    node.addEventListener('click', filterClick, { ...options, capture: true })
    node.addEventListener('contextmenu', filterContextMenu, options)
    node.addEventListener('dragstart', event => { if (gesture) event.preventDefault() }, options)
    onCleanup(() => {
      listeners.abort()
      cancel()
    })
  }, { flush: 'post', immediate: true })
  watch(editing, (active) => { if (!active) cancel() })
  watch(pending, (busy) => { if (busy) cancel() })

  return { items, draggingId, sizingId, onResizeKeydown, cancel }
}
