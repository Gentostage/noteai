import type { EntryArea, EntryDetail } from '#shared/planner'

export type EntryTarget = {
  area?: EntryArea, title?: string, path?: EntryDetail['path']
  id?: string, parentId?: string, day?: string, startAt?: string, endAt?: string, draftKey?: string, focusChildId?: string
}
type Page = {
  key: string
  area: string | null
  depth: number
  back: string
  target?: EntryTarget
}
const historyKey = 'noteaiPlanner'

export function usePlannerPages(area: Ref<string | null>, focusMenu: () => void) {
  const page = shallowRef<Page>()
  const openers = new Map<string, HTMLElement>()

  function show(back: string, target?: EntryTarget) {
    const key = newUuid()
    if (document.activeElement instanceof HTMLElement) openers.set(key, document.activeElement)
    page.value = { key, area: area.value, depth: (page.value?.depth ?? 0) + 1, back, target }
    window.history.pushState({ ...window.history.state, [historyKey]: page.value }, '')
  }

  function identify(id: string, draftKey: string) {
    if (!page.value?.target || window.history.state?.[historyKey]?.key !== page.value.key) return
    page.value = { ...page.value, target: { id, draftKey, area: page.value.target.area } }
    window.history.replaceState({ ...window.history.state, [historyKey]: page.value }, '')
  }

  function pop(state: Record<string, Page> | null) {
    const next = state?.[historyKey]
    const before = page.value
    if ((!next && !before) || (next && next.area !== area.value)) return false
    page.value = next?.target && before?.target?.id && next.depth < before.depth
      ? { ...next, target: { ...next.target, focusChildId: before.target.id } }
      : next
    if (before && !next) {
      void nextTick(() => {
        const node = openers.get(before.key)
        openers.delete(before.key)
        if (!before.target) return focusMenu()
        if (node?.isConnected && node !== document.body) node.focus({ preventScroll: true })
        else {
          const id = before.target.id
          const row = id && document.querySelector<HTMLElement>(`[data-open-entry="${CSS.escape(id)}"]`)
          if (row) row.focus({ preventScroll: true })
          else document.querySelector<HTMLElement>('[aria-current="page"]')?.focus({ preventScroll: true })
        }
      })
    }
    else if (before) openers.delete(before.key)
    return true
  }

  function reset() {
    const depth = page.value?.depth ?? 0
    openers.clear()
    page.value = undefined
    return depth
  }

  onMounted(() => {
    if (!window.history.state?.[historyKey]) return
    const { [historyKey]: _page, ...rest } = window.history.state
    window.history.replaceState(rest, '')
  })
  function root() {
    if (page.value) window.history.go(-page.value.depth)
  }
  return { page, show, identify, pop, reset, root, back: () => window.history.back() }
}
