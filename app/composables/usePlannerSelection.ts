import type { EntryPreview } from '#shared/planner'
import type { BlockedTask, EntryBatch, OverdueSelection } from '#shared/planner-tasks'

type SelectedEntries = NonNullable<EntryBatch['entries']>
type BatchDialog =
  | { kind: 'date' | 'delete', entries: SelectedEntries }
  | { kind: 'blocked', command: EntryBatch, items: BlockedTask[], canMoveOthers: boolean }
  | { kind: 'retry', command: EntryBatch }

export function usePlannerSelection() {
  const selected = reactive(new Map<string, Pick<EntryPreview, 'version' | 'done'>>())
  const entries = computed(() => Array.from(selected, ([id, { version }]) => ({ id, expectedVersion: version })))
  const hasEvents = computed(() => Array.from(selected.values()).some(entry => entry.done === null))

  function toggle(entry: EntryPreview) {
    if (!selected.delete(entry.id)) selected.set(entry.id, { version: entry.version, done: entry.done })
  }

  return { selected, entries, hasEvents, toggle, clear: () => selected.clear() }
}

export function usePlannerBatch(changed: () => void, completed?: () => void) {
  const dialog = shallowRef<BatchDialog>()
  const { send, pending } = useEntryAction(changed)
  const offerUndo = useEntryUndo(changed)

  async function submit(command: EntryBatch) {
    if (pending.value) return
    const result = await send(command, (error) => {
      const blocked = error.details?.blocked
      if (!blocked) return
      dialog.value = { kind: 'blocked', command, items: blocked, canMoveOthers: !!error.details?.canMoveOthers }
    }, () => {
      dialog.value = { kind: 'retry', command }
    })
    if (!result) return
    dialog.value = undefined
    if (command.entries) completed?.()
    const title = { move: 'Дела перенесены', complete: 'Дела выполнены', delete: 'Записи удалены' }[command.action]
    offerUndo(result.groupId, title)
  }

  function move(entries: SelectedEntries, date: string) {
    if (entries.length) return submit({ op: 'batch', action: 'move', entries, date })
  }

  function moveOverdue(overdue: OverdueSelection) {
    return submit({ op: 'batch', action: 'move', overdue })
  }

  function complete(entries: SelectedEntries) {
    if (entries.length) return submit({ op: 'batch', action: 'complete', entries })
  }

  function askDelete(entries: SelectedEntries) {
    if (entries.length && !pending.value) dialog.value = { kind: 'delete', entries }
  }

  function askDate(entries: SelectedEntries) {
    if (entries.length && !pending.value) dialog.value = { kind: 'date', entries }
  }

  function confirmDelete() {
    if (dialog.value?.kind === 'delete') return submit({ op: 'batch', action: 'delete', entries: dialog.value.entries })
  }

  function moveOthers() {
    const current = dialog.value
    if (current?.kind !== 'blocked' || !current.canMoveOthers) return
    const except = [...new Set([...(current.command.except ?? []), ...current.items.map(item => item.id)])]
    return submit({ ...current.command, except })
  }

  function retry() {
    if (dialog.value?.kind === 'retry') return submit(dialog.value.command)
  }

  function closeDialog() {
    if (!pending.value) dialog.value = undefined
  }

  return { dialog, pending, move, moveOverdue, complete, askDelete, askDate, confirmDelete, moveOthers, retry, closeDialog }
}
