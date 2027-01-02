import { watch, type Ref } from 'vue'

export type ArrangePoint = { x: number, y: number }
export type ArrangeScroll = { element: Element, axis: 'x' | 'y', edge: number, speed: number }

type FloatingPreview = {
  className: string
  attributes?: string[]
  hide?: string
  scale?: string
  rotate?: string
}

export type ArrangeGestureAction = {
  source: HTMLElement
  activation: 'hold' | 'move' | 'immediate'
  floating?: FloatingPreview
  lift?: () => void
  move: (point: ArrangePoint, delta: ArrangePoint) => void
  scroll?: (point: ArrangePoint) => readonly ArrangeScroll[]
  finish: (commit: boolean, point: ArrangePoint) => void
}

type Gesture = {
  id: number
  input: 'pointer' | 'touch'
  node: HTMLElement
  action: ArrangeGestureAction
  origin: ArrangePoint
  point: ArrangePoint
  listeners: AbortController
  lifted: boolean
  moving: boolean
  timer?: ReturnType<typeof setTimeout>
  floating?: { node: HTMLElement, offset: ArrangePoint }
}

const holdDelay = 450
const scrollThreshold = 8
const moveThreshold = 6

function pointAt(event: { clientX: number, clientY: number }): ArrangePoint {
  return { x: event.clientX, y: event.clientY }
}

function makePreview(source: HTMLElement, bounds: DOMRect, options: FloatingPreview) {
  const copy = source.cloneNode(true) as HTMLElement
  const attributes = ['id', 'data-testid', ...(options.attributes ?? [])]
  const selected = attributes.map(attribute => `[${attribute}]`).join(', ')
  for (const element of [copy, ...copy.querySelectorAll(selected)]) {
    if (options.hide && element instanceof HTMLElement && element.matches(options.hide)) {
      element.style.visibility = 'hidden'
    }
    for (const attribute of attributes) element.removeAttribute(attribute)
  }
  const canvases = copy.querySelectorAll('canvas')
  source.querySelectorAll('canvas').forEach((canvas, index) => {
    if (canvas.width && canvas.height) canvases[index]?.getContext('2d')?.drawImage(canvas, 0, 0)
  })
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  copy.inert = true
  copy.setAttribute('aria-hidden', 'true')
  copy.classList.add(options.className)
  Object.assign(copy.style, {
    position: 'fixed', inset: '0 auto auto 0', pointerEvents: 'none', margin: '0',
    boxSizing: 'border-box', width: `${bounds.width}px`, height: `${bounds.height}px`,
    transform: `translate(${bounds.x}px, ${bounds.y}px)`,
    zIndex: '45', boxShadow: '0 12px 30px rgb(0 0 0 / 25%)',
    scale: reducedMotion ? 'none' : options.scale ?? 'none',
    rotate: reducedMotion ? 'none' : options.rotate ?? 'none',
  })
  document.body.append(copy)
  return copy
}

function scrollNearEdge({ element, axis, edge: maximumEdge, speed }: ArrangeScroll, point: ArrangePoint) {
  const bounds = element.getBoundingClientRect()
  const root = element === document.scrollingElement
  const horizontal = axis === 'x'
  const start = root ? 0 : Math.max(0, horizontal ? bounds.left : bounds.top)
  const viewportEnd = horizontal ? window.innerWidth : window.innerHeight
  const end = root ? viewportEnd : Math.min(viewportEnd, horizontal ? bounds.right : bounds.bottom)
  const crossStart = Math.max(0, horizontal ? bounds.top : bounds.left)
  const crossEnd = horizontal ? Math.min(window.innerHeight, bounds.bottom) : Math.min(window.innerWidth, bounds.right)
  const cross = horizontal ? point.y : point.x
  const edge = Math.min(maximumEdge, (end - start) / 2)
  if (edge <= 0 || cross < crossStart || cross > crossEnd) return false
  const position = horizontal ? point.x : point.y
  const delta = position < start + edge ? -Math.min(1, (start + edge - position) / edge)
    : position > end - edge ? Math.min(1, (position - end + edge) / edge) : 0
  if (!delta) return false
  const property = horizontal ? 'scrollLeft' : 'scrollTop'
  const before = element[property]
  element[property] += Math.round(delta * speed)
  return element[property] !== before
}

export function useArrangeGesture(
  root: Readonly<Ref<HTMLElement | null>>,
  prepare: (target: EventTarget | null, input: Gesture['input'], point: ArrangePoint) => ArrangeGestureAction | undefined,
) {
  let gesture: Gesture | undefined
  let suppressClick = false
  let frame = 0

  function finish(current: Gesture, commit = false) {
    if (gesture !== current) return
    gesture = undefined
    clearTimeout(current.timer)
    current.listeners.abort()
    if (current.input === 'pointer' && current.node.hasPointerCapture(current.id)) current.node.releasePointerCapture(current.id)
    cancelAnimationFrame(frame)
    frame = 0
    current.floating?.node.remove()
    current.action.finish(commit && current.lifted, current.point)
  }

  function cancel() {
    if (gesture) finish(gesture)
  }

  function scrollFrame() {
    frame = 0
    const current = gesture
    if (!current?.action.scroll) return
    if (!current.node.getClientRects().length) {
      cancel()
      return
    }
    let scrolled = false
    for (const target of current.action.scroll(current.point)) {
      if (scrollNearEdge(target, current.point)) scrolled = true
    }
    if (!scrolled) return
    move(current)
    frame = requestAnimationFrame(scrollFrame)
  }

  function move(current: Gesture) {
    const { point, floating, origin } = current
    if (floating) {
      floating.node.style.transform = `translate(${point.x - floating.offset.x}px, ${point.y - floating.offset.y}px)`
    }
    current.action.move(point, { x: point.x - origin.x, y: point.y - origin.y })
  }

  function lift(current: Gesture) {
    if (gesture !== current) return
    const { action, origin } = current
    if (!current.node.getClientRects().length || !action.source.getClientRects().length) {
      cancel()
      return
    }
    current.lifted = true
    suppressClick = true
    if (action.floating) {
      const bounds = action.source.getBoundingClientRect()
      current.floating = {
        node: makePreview(action.source, bounds, action.floating),
        offset: { x: origin.x - bounds.left, y: origin.y - bounds.top },
      }
    }
    action.lift?.()
    if (current.input === 'pointer') {
      // Слушатели окна уже работают. Захват сохраняет жест за пределами окна.
      try { current.node.setPointerCapture(current.id) }
      catch { /* У синтетического PointerEvent может не быть активного указателя. */ }
    }
  }

  function advance(current: Gesture, point: ArrangePoint) {
    if (current.point.x === point.x && current.point.y === point.y) return
    current.point = point
    const distance = Math.hypot(point.x - current.origin.x, point.y - current.origin.y)
    if (!current.lifted && current.action.activation === 'hold') {
      if (distance >= scrollThreshold) cancel()
      return
    }
    // Удержание возле края не запускает прокрутку, пока палец не сдвинется.
    if (!current.moving && current.action.activation !== 'immediate' && distance < moveThreshold) return
    if (!current.lifted) lift(current)
    if (gesture !== current) return
    current.moving = true
    move(current)
    if (current.action.scroll && !frame) frame = requestAnimationFrame(scrollFrame)
  }

  function onEscape(event: KeyboardEvent) {
    if (event.key !== 'Escape') return
    event.preventDefault()
    event.stopPropagation()
    cancel()
  }

  function onPointerChange(event: PointerEvent) {
    const current = gesture
    if (current?.input !== 'pointer' || event.pointerId !== current.id) return
    if (event.type === 'lostpointercapture' && event.target !== current.node) return
    if (event.type === 'pointerup') {
      advance(current, pointAt(event))
      finish(current, true)
    }
    else if (event.type === 'pointermove' && (event.buttons & 1)) advance(current, pointAt(event))
    else cancel()
  }

  function start(node: HTMLElement, target: EventTarget | null, point: ArrangePoint, id: number, input: Gesture['input']) {
    const action = prepare(target, input, point)
    if (!action) return
    const current: Gesture = {
      id, input, node, action, origin: point, point,
      listeners: new AbortController(), lifted: false, moving: false,
    }
    gesture = current
    const options = { signal: current.listeners.signal }
    window.addEventListener('keydown', onEscape, { ...options, capture: true })
    window.addEventListener('blur', cancel, options)
    if (input === 'pointer') {
      window.addEventListener('pointermove', onPointerChange, options)
      window.addEventListener('pointerup', onPointerChange, options)
      window.addEventListener('pointercancel', onPointerChange, options)
      node.addEventListener('lostpointercapture', onPointerChange, options)
    }
    if (action.activation === 'hold') current.timer = setTimeout(() => lift(current), holdDelay)
    else if (action.activation === 'immediate') lift(current)
  }

  function onPointerDown(event: PointerEvent) {
    if (!event.isPrimary || event.button !== 0 || gesture) return
    suppressClick = false
    const node = root.value
    if (node && event.pointerType !== 'touch') start(node, event.target, pointAt(event), event.pointerId, 'pointer')
  }

  function onTouchStart(event: TouchEvent) {
    if (event.touches.length !== 1) {
      if (gesture?.input === 'touch') cancel()
      return
    }
    if (gesture) return
    suppressClick = false
    const node = root.value
    const touch = event.changedTouches[0]
    if (node && touch) start(node, event.target, pointAt(touch), touch.identifier, 'touch')
  }

  function onTouchChange(event: TouchEvent) {
    const current = gesture
    if (current?.input !== 'touch') return
    const touch = Array.from(event.changedTouches).find(touch => touch.identifier === current.id)
    if (!touch) return
    const moving = event.type === 'touchmove'
    const hold = current.action.activation === 'hold'
    if (event.type === 'touchcancel' || (moving && hold && !event.cancelable)) {
      cancel()
      return
    }
    // После удержания прокрутку останавливаем в touchmove: touch-action уже
    // определён в начале касания и не меняется задним числом.
    if (moving) {
      if ((!hold || current.lifted) && event.cancelable) event.preventDefault()
      advance(current, pointAt(touch))
    }
    else {
      if (!hold || current.lifted) advance(current, pointAt(touch))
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

  watch(root, (node, _, onCleanup) => {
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

  return { active: () => !!gesture, cancel }
}
