import type { EntryResult, NoteTemplates } from '#shared/planner'
import { entryDirty, type EntryDraft } from './useEntryDrafts'

type Write = (item: EntryDraft) => Promise<EntryResult | undefined>

export function useNoteOperations(
  draft: ShallowRef<EntryDraft | undefined>, prepare: (item: EntryDraft) => Promise<boolean>,
  { pending, send }: ReturnType<typeof useEntryAction>, reload: () => Promise<void>, changed: () => void,
) {
  const toast = useToast()
  const undo = useEntryUndo(changed)
  const writing = ref(false)
  let left = false
  onBeforeUnmount(() => { left = true })

  async function run(write: Write) {
    const item = draft.value
    if (left || writing.value || pending.value || !item || item.area !== 'notes' || item.conflict) return
    const text = item.values.body
    writing.value = true
    try {
      if ((item.id || item.busy || entryDirty(item)) && !await prepare(item)) {
        if (!left) toast.add({ color: 'error', title: 'Сначала сохраните правку заметки или разрешите конфликт.' })
        return
      }
      if (left || item !== draft.value) return
      if (item.values.body !== text) {
        toast.add({ title: 'Текст изменился. Выберите фрагмент заново.' })
        return
      }
      const result = await write(item)
      if (!result || left) return
      if (!item.id) item.id = result.refs.note
      if (result.refs.extracted) undo(result.groupId, 'Вынесено в новую заметку')
      await reload()
      return result
    }
    finally { writing.value = false }
  }

  function applyTemplate(template: NoteTemplates['items'][number], at?: number, to?: number) {
    return run(item => send({
      op: 'applyTemplate', id: template.id, expectedVersion: template.version, at, to,
      ...(item.id ? { noteId: item.id, noteVersion: item.version } : { parentId: item.parentId }),
    }))
  }

  function extract(from: number, to: number) {
    return run(item => send({ op: 'extractNote', id: item.id!, expectedVersion: item.version!, from, to }))
  }

  return { writing, applyTemplate, extract }
}
