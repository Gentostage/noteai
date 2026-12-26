import type { NoteItem } from '#shared/notes'
import { RequestError } from './useNoteApi'

export type NoteFields = Pick<NoteItem, 'title' | 'text' | 'enabled'>
type NoteChange = NoteFields & ({ sectionId: string | null } | { id: string, expectedVersion: number })
type Pending = { clientId: string, note: NoteChange }
export type NoteWrite = { id: string, version: number, groupId: string }

type SavedDraft = {
  key: string
  id?: string
  sectionId: string | null
  version?: number
  editId: string
  values: NoteFields
  base: NoteFields
  pending?: Pending
  groupId?: string
  conflict?: { remote: NoteItem | null }
}
export type NoteDraft = SavedDraft & { busy: boolean, error: string, localError: boolean }
const storagePrefix = 'noteai:note-draft:'
const empty: NoteFields = { title: '', text: '', enabled: false }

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
  const entries = reactive(new Map<string, NoteDraft>())
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  const online = ref(true)
  const revision = ref(0)

  function register(saved: SavedDraft) {
    const draft: NoteDraft = reactive({ ...saved, busy: false, error: '', localError: false })
    entries.set(draft.key, draft)
    return draft
  }

  function begin(sectionId: string | null, note?: NoteItem) {
    const values = fields(note ?? empty)
    return register({
      key: newUuid(), editId: newUuid(), sectionId, id: note?.id, version: note?.version,
      base: { ...values }, values,
    })
  }

  function persist(draft: NoteDraft) {
    const key = storagePrefix + draft.key
    const dirty = noteDirty(draft)
    if (dirty) entries.set(draft.key, draft)
    else entries.delete(draft.key)
    try {
      if (dirty) {
        const { busy: _busy, error: _error, localError: _local, ...saved } = draft
        localStorage.setItem(key, JSON.stringify(saved))
      }
      else localStorage.removeItem(key)
      draft.localError = false
    }
    catch { draft.localError = true }
  }

  function cancelTimer(draft: NoteDraft) {
    clearTimeout(timers.get(draft.key))
    timers.delete(draft.key)
  }

  function schedule(draft: NoteDraft) {
    cancelTimer(draft)
    if (!online.value || draft.conflict || !noteDirty(draft)) return
    timers.set(draft.key, setTimeout(() => { void flush(draft) }, 450))
  }

  function update(draft: NoteDraft, patch: Partial<NoteFields>) {
    Object.assign(draft.values, patch)
    draft.error = ''
    persist(draft)
    schedule(draft)
  }

  async function get(id: string) {
    try { return await api<NoteItem>('/notes?' + new URLSearchParams({ id })) }
    catch (error) {
      if (error instanceof RequestError && error.status === 404) return null
      throw error
    }
  }

  function adopt(draft: NoteDraft, note: NoteItem) {
    draft.id = note.id
    draft.version = note.version
    draft.editId = newUuid()
    draft.base = fields(note)
    draft.values = fields(note)
    draft.pending = undefined
    draft.conflict = undefined
    draft.groupId = undefined
    draft.error = ''
    persist(draft)
  }

  async function refresh(draft: NoteDraft) {
    if (!draft.id || draft.busy || draft.pending) return
    const version = draft.version
    const remote = await get(draft.id)
    if (draft.busy || draft.pending || version !== draft.version || (remote && remote.version <= version!)) return
    if (!remote || noteDirty(draft)) {
      draft.conflict = { remote }
      persist(draft)
    }
    else adopt(draft, remote)
  }

  async function flush(draft: NoteDraft) {
    cancelTimer(draft)
    if (draft.busy || draft.conflict || !online.value || !noteDirty(draft)) return
    if (!draft.pending) {
      if (noteValidation(draft.values)) return
      const values = fields(draft.values)
      const target = draft.id && draft.version !== undefined ? { id: draft.id, expectedVersion: draft.version } : { sectionId: draft.sectionId }
      draft.pending = { clientId: newUuid(), note: { ...values, ...target } }
      persist(draft)
    }
    draft.busy = true
    const pending = draft.pending
    try {
      const saved = await api<NoteWrite>('/notes', { method: 'POST', body: { ...pending, editId: draft.editId } })
      draft.id = saved.id
      draft.version = saved.version
      draft.groupId = saved.groupId
      draft.base = fields(pending.note)
      draft.pending = undefined
      draft.error = ''
      revision.value++
    }
    catch (error) {
      draft.error = error instanceof RequestError && error.status < 500 ? error.message : 'Не удалось сохранить. Черновик остался на этом устройстве.'
      if (error instanceof RequestError && [400, 404, 409].includes(error.status)) {
        draft.pending = undefined
        if (draft.id && error.status !== 400) {
          try {
            const remote = await get(draft.id)
            if (!remote || remote.version !== draft.version) {
              draft.conflict = { remote }
              draft.error = ''
            }
          }
          catch { draft.pending = pending }
        }
      }
    }
    finally {
      draft.busy = false
      persist(draft)
      if (!draft.error) schedule(draft)
    }
  }

  async function resolve(draft: NoteDraft, keepLocal: boolean) {
    if (!draft.conflict || draft.busy || !draft.id) return
    draft.busy = true
    const local = { ...draft.values }
    try {
      const remote = await get(draft.id)
      const shown = draft.conflict.remote
      if (shown?.version !== remote?.version) {
        draft.conflict = { remote }
        persist(draft)
        return
      }
      if (remote) adopt(draft, remote)
      else {
        draft.id = undefined
        draft.version = undefined
        draft.editId = newUuid()
        draft.base = fields(empty)
        draft.values = fields(empty)
        draft.pending = undefined
        draft.conflict = undefined
        draft.groupId = undefined
        draft.error = ''
      }
      if (keepLocal) draft.values = local
      persist(draft)
    }
    catch { draft.error = 'Не удалось загрузить текущую версию.' }
    finally { draft.busy = false }
    if (keepLocal) void flush(draft)
  }

  function release(draft: NoteDraft) {
    if (noteDirty(draft) || draft.busy) void flush(draft)
    else entries.delete(draft.key)
  }

  function discard(draft: NoteDraft) {
    cancelTimer(draft)
    // Уже начатое обновление по SSE не должно вернуть удалённую запись в виде черновика.
    draft.version = undefined
    draft.id = undefined
    draft.values = fields(empty)
    draft.base = fields(empty)
    draft.pending = undefined
    draft.conflict = undefined
    persist(draft)
    entries.delete(draft.key)
  }

  const drafts = computed(() => Array.from(entries.values()).filter(noteDirty))
  function reconnect() {
    online.value = true
    for (const draft of drafts.value) void flush(draft)
  }
  function disconnect() { online.value = false }
  onMounted(() => {
    try {
      for (let index = 0; index < localStorage.length; index++) {
        const key = localStorage.key(index)
        if (!key?.startsWith(storagePrefix)) continue
        let saved: SavedDraft | undefined
        try { saved = JSON.parse(localStorage.getItem(key)!) as SavedDraft }
        catch { continue }
        if (saved?.key && saved.editId && saved.values && saved.base && key === storagePrefix + saved.key) register(saved)
      }
    }
    catch { /* Хранилище браузера может быть недоступно. */ }
    online.value = navigator.onLine
    window.addEventListener('online', reconnect)
    window.addEventListener('offline', disconnect)
  })
  onBeforeUnmount(() => {
    window.removeEventListener('online', reconnect)
    window.removeEventListener('offline', disconnect)
    for (const timer of timers.values()) clearTimeout(timer)
  })

  return { drafts, online, revision, begin, update, get, refresh, flush, resolve, release, discard, adopt }
}
