import type { DirectiveBinding, ObjectDirective } from 'vue'
import type { HomePage } from '#shared/home'
import type { DataChange, DataTarget } from '#shared/live'
import type { Overview } from '#shared/widgets'

type Row = { id: string, version: number }
type NumberValue = { value: string | number | undefined, snapshot: object, target?: DataTarget }
type NumberState = {
  current: NumberValue
  before?: { value: NumberValue['value'], revision: number }
  ready: boolean
}

const duration = 2500
const updatesTimeout = 30_000
const attribute = 'data-chat-highlight'
const highlightKey = Symbol('chatHighlights') as InjectionKey<ReturnType<typeof provideChatHighlights>>

export function provideChatHighlights(page: () => string, visible: () => boolean) {
  const rows = new Map<HTMLElement, { row: Row, target: HTMLElement }>()
  const numbers = new Map<HTMLElement, NumberState>()
  const versions = new Map<string, number>()
  const animations = new Map<HTMLElement, ReturnType<typeof setTimeout>>()
  const reads = new WeakMap<object, number>()
  let revision = 0
  let expires: ReturnType<typeof setTimeout> | undefined

  function stop(element: HTMLElement) {
    clearTimeout(animations.get(element))
    animations.delete(element)
    element.removeAttribute(attribute)
  }

  function play(element: HTMLElement, kind: 'row' | 'number') {
    if (!element.getClientRects().length) return false
    if (animations.has(element)) {
      stop(element)
      // Повторная правка этой же записи должна запустить новый показ.
      void element.offsetWidth
    }
    element.setAttribute(attribute, kind)
    animations.set(element, setTimeout(() => stop(element), duration))
    return true
  }

  function showRow(row: Row, target: HTMLElement) {
    const version = versions.get(row.id)
    if (version === undefined || row.version < version) return
    // Более свежая правка могла попасть в ответ на чтение первой.
    if (row.version > version || (visible() && play(target, 'row'))) versions.delete(row.id)
  }

  function forgetChanges() {
    versions.clear()
    for (const number of numbers.values()) {
      number.before = undefined
      number.ready = false
    }
    clearTimeout(expires)
  }

  function waitForRead() {
    clearTimeout(expires)
    if (visible()) expires = setTimeout(forgetChanges, updatesTimeout)
  }

  function showNumber(element: HTMLElement, number: NumberState) {
    if (number.ready && visible() && play(element, 'number')) number.ready = false
  }

  watch(page, () => {
    forgetChanges()
    for (const element of animations.keys()) stop(element)
  }, { flush: 'sync' })
  watch(visible, (shown) => {
    if (shown) {
      for (const { row, target } of rows.values()) showRow(row, target)
      for (const [element, number] of numbers) showNumber(element, number)
    }
    waitForRead()
  }, { flush: 'post' })
  onScopeDispose(() => {
    clearTimeout(expires)
    for (const element of animations.keys()) stop(element)
  })

  function changed(change: DataChange, local: boolean) {
    if (local) revision++
    // Числа могут зависеть от связей, формул и строк в другой таблице.
    for (const number of numbers.values()) {
      const target = number.current.target ?? 'records'
      const affected = change.targets.includes(target)
        || (target !== 'planner' && change.targets.some(area => area === 'records' || area === 'catalog'))
      if (affected) number.before = local ? { value: number.current.value, revision } : undefined
    }
    if (!local) return
    for (const { id, version } of change.highlights ?? []) versions.set(id, version)
    if (versions.size) {
      for (const { row, target } of rows.values()) showRow(row, target)
    }
    waitForRead()
  }

  function rowUpdated(element: HTMLElement, row: Row | undefined, selector?: string) {
    if (!row) return forgetRow(element)
    const target = selector ? element.closest<HTMLElement>(selector) : element
    if (!target) return
    const previous = rows.get(element)
    if (previous && (previous.row.id !== row.id || previous.row.version !== row.version)) stop(previous.target)
    rows.set(element, { row, target })
    showRow(row, target)
  }

  function forgetRow(element: HTMLElement) {
    const target = rows.get(element)?.target
    if (target) stop(target)
    rows.delete(element)
  }

  function numberUpdated(element: HTMLElement, current: NumberValue | undefined) {
    if (!current) {
      forgetNumber(element)
      return
    }
    const number = numbers.get(element)
    if (!number) {
      numbers.set(element, { current, ready: false })
      return
    }
    if (number.current.value !== current.value) {
      number.ready = false
      stop(element)
    }
    const readRevision = reads.get(toRaw(current.snapshot))
    if (number.before && number.current.snapshot !== current.snapshot
      && (current.target === 'planner' || (readRevision ?? -1) >= number.before.revision)) {
      if (current.value !== undefined && number.before.value !== current.value) number.ready = true
      number.before = undefined
    }
    number.current = current
    showNumber(element, number)
  }

  function forgetNumber(element: HTMLElement) {
    if (numbers.delete(element)) stop(element)
  }

  function read() {
    // Учитываем время начала, потому что старый ответ может прийти уже после SSE.
    const started = revision
    return (snapshot: object | undefined) => {
      if (snapshot) reads.set(toRaw(snapshot), started)
    }
  }

  function readOverview() {
    const track = read()
    return (snapshot: HomePage | Overview) => {
      const sections = 'sections' in snapshot ? snapshot.sections : [snapshot]
      for (const section of sections) {
        for (const widget of section.items) {
          track(widget)
          Object.values(widget.data).forEach(track)
        }
        section.goals?.forEach(track)
      }
      if ('upcoming' in snapshot) snapshot.upcoming.forEach(track)
    }
  }

  const highlights = { changed, read, readOverview, rowUpdated, forgetRow, numberUpdated, forgetNumber }
  provide(highlightKey, highlights)
  return highlights
}

export function useChatHighlights() {
  const manager = inject(highlightKey, undefined)
  function updateRow(element: HTMLElement, { value, arg }: DirectiveBinding<Row | undefined>) {
    manager?.rowUpdated(element, value, arg)
  }
  function updateNumber(element: HTMLElement, { value }: DirectiveBinding<NumberValue | undefined>) {
    manager?.numberUpdated(element, value)
  }
  const vChatRow: ObjectDirective<HTMLElement, Row | undefined> = {
    mounted: updateRow, updated: updateRow, unmounted: element => manager?.forgetRow(element),
  }
  const vChatNumber: ObjectDirective<HTMLElement, NumberValue | undefined> = {
    mounted: updateNumber, updated: updateNumber, unmounted: element => manager?.forgetNumber(element),
  }
  return { vChatRow, vChatNumber, read: manager?.read }
}
