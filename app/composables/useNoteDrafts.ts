import type { NoteItem } from '#shared/notes'
import { useDocumentDrafts, type DocumentDraft } from './useDocumentDrafts'

export type NoteFields = Pick<NoteItem, 'title' | 'text' | 'enabled'>
type NoteContext = { sectionId: string | null }
type NoteChange = NoteFields & (NoteContext | { id: string, expectedVersion: number })
type Pending = { clientId: string, note: NoteChange }
export type NoteWrite = { id: string, version: number, groupId: string }
export type NoteDraft = DocumentDraft<NoteFields, NoteItem, Pending, NoteContext>

const empty: NoteFields = { title: '', text: '', enabled: true }

function fields({ title, text, enabled }: NoteFields): NoteFields {
  return { title: title.trim(), text, enabled }
}

export function noteDirty({ values, base, pending, conflict }: NoteDraft) {
  return !!pending || !!conflict || values.title.trim() !== base.title || values.text !== base.text || values.enabled !== base.enabled
}

export function noteValidation({ title, text, enabled }: NoteFields) {
  if (!title.trim()) return 'Укажите название.'
  if (title.trim().length > 100) return 'Название должно содержать не более 100 знаков.'
  if (text.length > 100_000 && Array.from(text).length > 100_000) return 'Текст должен содержать не более 100 000 знаков.'
  if (enabled && !text.trim()) return 'Добавьте текст или выключите «Всегда учитывать».'
  if (enabled && text.length > 1_000 && Array.from(text).length > 1_000) return 'Сократите текст до 1 000 знаков или выключите «Всегда учитывать».'
  return ''
}

export function useNoteDrafts() {
  const api = useNoteApi()
  const store = useDocumentDrafts<NoteFields, NoteItem, Pending, NoteContext>({
    storagePrefix: 'noteai:note-draft:',
    empty,
    fields,
    context: note => ({ sectionId: note.sectionId }),
    dirty: noteDirty,
    validate: noteValidation,
    read: id => api<NoteItem>('/notes?' + new URLSearchParams({ id })),
    prepare(draft) {
      const target = draft.id && draft.version !== undefined
        ? { id: draft.id, expectedVersion: draft.version }
        : { sectionId: draft.sectionId }
      return { clientId: newUuid(), note: { ...fields(draft.values), ...target } }
    },
    write: (pending, editId) => api<NoteWrite>('/notes', { method: 'POST', body: { ...pending, editId } }),
    writtenFields: pending => fields(pending.note),
  })
  return { ...store, begin: (sectionId: string | null, note?: NoteItem) => store.begin({ sectionId }, note) }
}
