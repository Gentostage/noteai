import type { Ref } from 'vue'
import type { useSidebarTree } from './useSidebarTree'

type SidebarSelection = { profile: boolean, help: boolean, entryId?: string, activeBoardId?: string, selected: string | null, notes?: { id: string } }

export function useSidebarFocus(
  sidebar: Readonly<Ref<HTMLElement | null>>,
  selection: SidebarSelection,
  tree: ReturnType<typeof useSidebarTree>,
) {
  const rovingId = ref<string>()

  function focus(element?: HTMLElement | null, ensureVisible = false) {
    if (!element?.isConnected || !element.getClientRects().length) return false
    element.focus({ preventScroll: true })
    if (ensureVisible) element.scrollIntoView({ block: 'nearest' })
    return true
  }

  function rowButton(key: string) {
    return sidebar.value?.querySelector<HTMLElement>(`[data-sidebar-focus="${key}"]`)
  }

  function focusCurrent() {
    const input = sidebar.value?.querySelector<HTMLElement>('.sidebar-name')
    if (focus(input, true)) return
    const key = activeRow()
    if (focus(key && rowButton(key) || undefined, true)) return
    const group = selection.activeBoardId ? 'boards' : selection.selected === selection.notes?.id ? 'notes' : 'home'
    focus(rowButton(group), true)
  }

  function activeRow() {
    if (selection.help) return 'help'
    if (selection.profile) return 'profile'
    if (selection.activeBoardId) return selection.activeBoardId
    if (selection.entryId && tree.byId.value.has(selection.entryId)) return selection.entryId
    return selection.selected ?? 'home'
  }

  function restoreFocus(opener?: HTMLElement, fallback?: string) {
    void nextTick(() => {
      if (focus(opener) || (fallback && focus(rowButton(fallback), true))) return
      focusCurrent()
    })
  }

  return { rovingId, focus, rowButton, focusCurrent, restoreFocus }
}
