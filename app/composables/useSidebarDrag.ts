import type { useSidebarEditing } from './useSidebarEditing'
import type { SidebarEntry, useSidebarTree } from './useSidebarTree'

export function useSidebarDrag(tree: ReturnType<typeof useSidebarTree>, editing: ReturnType<typeof useSidebarEditing>) {
  const { busy, edit, moveEntry } = editing
  const dragging = shallowRef<{ entry: SidebarEntry, height: number }>()
  const dropTarget = ref<string | null>()

  function startDrag(event: DragEvent, entry: SidebarEntry) {
    if (edit.value || busy.value || !event.dataTransfer) {
      event.preventDefault()
      return
    }
    dragging.value = { entry, height: entry.folder ? tree.folderHeight(entry.id) : 0 }
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', '')
  }

  function endDrag() {
    dragging.value = undefined
    dropTarget.value = undefined
  }

  function canDrop(parentId: string | null) {
    const source = dragging.value
    return !!source && tree.canMove(source.entry, parentId, source.height)
  }

  function dragOver(event: DragEvent, parentId: string | null) {
    if (!canDrop(parentId)) {
      dropTarget.value = undefined
      return
    }
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
    dropTarget.value = parentId
  }

  function dragLeave(event: DragEvent) {
    const row = event.currentTarget
    if (row instanceof HTMLElement && event.relatedTarget instanceof Node && row.contains(event.relatedTarget)) return
    dropTarget.value = undefined
  }

  function dropEntry(event: DragEvent, parentId: string | null) {
    const source = dragging.value
    if (!source || !canDrop(parentId)) return
    event.preventDefault()
    endDrag()
    void moveEntry(source.entry, parentId, source.height)
  }

  return { dropTarget, startDrag, endDrag, dragOver, dragLeave, dropEntry }
}
