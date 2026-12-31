import { RequestError } from './useNoteApi'

type DocumentVersion = { id: string, version: number }

type SavedDocumentDraft<Fields, Item, Pending> = {
  key: string
  id?: string
  version?: number
  editId: string
  values: Fields
  base: Fields
  pending?: Pending
  groupId?: string
  conflict?: { remote: Item | null }
}

export type DocumentDraft<Fields, Item, Pending, Context> =
  SavedDocumentDraft<Fields, Item, Pending> & Context & { busy: boolean, error: string, localError: boolean }

type DraftOptions<Fields, Item, Pending, Context> = {
  storagePrefix: string
  empty: Fields
  fields: (value: Fields | Item) => Fields
  context: (item: Item) => Context
  dirty: (draft: DocumentDraft<Fields, Item, Pending, Context>) => boolean
  validate: (values: Fields, context: Context) => string
  canRebase?: (draft: DocumentDraft<Fields, Item, Pending, Context>, remote: Item) => boolean
  read: (id: string) => Promise<Item>
  prepare: (draft: DocumentDraft<Fields, Item, Pending, Context>) => Pending
  write: (pending: Pending, editId: string) => Promise<DocumentVersion & { groupId: string }>
  writtenFields: (pending: Pending) => Fields
}

export function useDocumentDrafts<Fields extends object, Item extends DocumentVersion, Pending extends object, Context extends object>(
  options: DraftOptions<Fields, Item, Pending, Context>,
) {
  type SavedDraft = SavedDocumentDraft<Fields, Item, Pending> & Context
  type Draft = DocumentDraft<Fields, Item, Pending, Context>

  const entries = shallowReactive(new Map<string, Draft>())
  const generation = useSession().value!.generation
  const storage = useAccountStorage()
  const storagePrefix = storage.key(options.storagePrefix)
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  const online = ref(true)
  const revision = ref(0)

  function register(saved: SavedDraft) {
    const draft: Draft = shallowReactive({ ...saved, busy: false, error: '', localError: false })
    entries.set(draft.key, draft)
    return draft
  }

  function begin(context: Context, item?: Item, initial?: Partial<Fields>) {
    const base = options.fields(item ?? options.empty)
    const draft = register({
      ...context, key: newUuid(), editId: newUuid(), id: item?.id, version: item?.version,
      base, values: { ...base, ...initial },
    })
    if (initial) {
      persist(draft)
      schedule(draft)
    }
    return draft
  }

  function persist(draft: Draft) {
    const key = storagePrefix + draft.key
    const dirty = options.dirty(draft)
    if (dirty) entries.set(draft.key, draft)
    else entries.delete(draft.key)
    try {
      if (dirty) {
        const { busy: _busy, error: _error, localError: _local, ...saved } = draft
        localStorage.setItem(key, JSON.stringify({ ...saved, generation }))
      }
      else localStorage.removeItem(key)
      draft.localError = false
    }
    catch { draft.localError = true }
  }

  function cancelTimer(draft: Draft) {
    clearTimeout(timers.get(draft.key))
    timers.delete(draft.key)
  }

  function schedule(draft: Draft) {
    cancelTimer(draft)
    if (!online.value || draft.conflict || !options.dirty(draft)) return
    timers.set(draft.key, setTimeout(() => { void flush(draft) }, 450))
  }

  function update(draft: Draft, patch: Partial<Fields>) {
    draft.values = { ...draft.values, ...patch }
    draft.error = ''
    persist(draft)
    schedule(draft)
  }

  async function get(id: string) {
    try { return await options.read(id) }
    catch (error) {
      if (error instanceof RequestError && error.status === 404) return null
      throw error
    }
  }

  function reset(draft: Draft, item?: Item) {
    cancelTimer(draft)
    if (item) Object.assign(draft, options.context(item))
    draft.id = item?.id
    draft.version = item?.version
    draft.editId = newUuid()
    draft.base = options.fields(item ?? options.empty)
    draft.values = { ...draft.base }
    draft.pending = undefined
    draft.conflict = undefined
    draft.groupId = undefined
    draft.error = ''
  }

  function adopt(draft: Draft, item: Item) {
    reset(draft, item)
    persist(draft)
  }

  function changedWhileEditing(draft: Draft, remote: Item | null) {
    if (remote && !draft.conflict && options.canRebase?.(draft, remote)) {
      Object.assign(draft, options.context(remote))
      draft.version = remote.version
      draft.editId = newUuid()
      draft.groupId = undefined
      draft.error = ''
      schedule(draft)
    }
    else draft.conflict = { remote }
    persist(draft)
  }

  function reconcile(draft: Draft, remote: Item | null) {
    if (draft.busy || draft.pending || draft.version === undefined || (remote && remote.version < draft.version)) return
    if (remote?.version === draft.version) {
      Object.assign(draft, options.context(remote))
      return
    }
    if (!remote || options.dirty(draft)) changedWhileEditing(draft, remote)
    else adopt(draft, remote)
  }

  async function refresh(draft: Draft) {
    if (!draft.id || draft.version === undefined || draft.busy || draft.pending) return
    const { version, editId } = draft
    const remote = await get(draft.id)
    if (editId === draft.editId && version === draft.version) reconcile(draft, remote)
  }

  async function flush(draft: Draft, prepared?: Pending) {
    cancelTimer(draft)
    if (draft.busy || draft.conflict || (!online.value && !prepared) || !options.dirty(draft)) return
    if (!draft.pending) {
      if (options.validate(draft.values, draft)) return
      draft.pending = prepared ?? options.prepare(draft)
      persist(draft)
    }
    // После подтверждения сохраняем полную команду и при обрыве связи до отправки.
    if (!online.value) return
    draft.busy = true
    const { pending, editId } = draft
    try {
      const saved = await options.write(pending, editId)
      if (draft.editId !== editId) return
      draft.id = saved.id
      draft.version = saved.version
      draft.groupId = saved.groupId
      draft.base = options.writtenFields(pending)
      draft.pending = undefined
      draft.error = ''
      revision.value++
    }
    catch (error) {
      if (draft.editId !== editId) return
      draft.error = error instanceof RequestError && error.status < 500 ? error.message : 'Не удалось сохранить. Черновик остался на этом устройстве.'
      if (error instanceof RequestError && [400, 404, 409].includes(error.status)) {
        draft.pending = undefined
        if (draft.id && error.status !== 400) {
          try {
            const remote = await get(draft.id)
            if (draft.editId !== editId) return
            if (!remote || remote.version !== draft.version) {
              draft.error = ''
              changedWhileEditing(draft, remote)
            }
          }
          catch { if (draft.editId === editId) draft.pending = pending }
        }
      }
      if (error instanceof RequestError) return error
    }
    finally {
      draft.busy = false
      persist(draft)
      if (!draft.error) schedule(draft)
    }
  }

  async function resolve(draft: Draft, keepLocal: boolean) {
    if (!draft.conflict || draft.busy || !draft.id) return
    draft.busy = true
    const { editId } = draft
    try {
      const remote = await get(draft.id)
      if (draft.editId !== editId || !draft.conflict) return
      if (draft.conflict.remote?.version !== remote?.version) {
        draft.conflict = { remote }
        persist(draft)
        return
      }
      const local = draft.values
      reset(draft, remote ?? undefined)
      if (keepLocal) draft.values = local
      persist(draft)
    }
    catch { draft.error = 'Не удалось загрузить текущую версию.' }
    finally { draft.busy = false }
    if (keepLocal) void flush(draft)
  }

  function release(draft: Draft) {
    if (options.dirty(draft) || draft.busy) void flush(draft)
    else entries.delete(draft.key)
  }

  function discard(draft: Draft) {
    // Смена editId не даёт ответу уже начатого обновления вернуть удалённый черновик.
    reset(draft)
    persist(draft)
  }

  const drafts = computed(() => Array.from(entries.values()).filter(options.dirty))
  function reconnect() {
    online.value = true
    for (const draft of drafts.value) void flush(draft)
  }
  function disconnect() { online.value = false }

  onMounted(() => {
    try {
      const keys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index))
      for (const key of keys) {
        const legacy = storage.legacy && key?.startsWith(options.storagePrefix)
        if (!key || (!key.startsWith(storagePrefix) && !legacy)) continue
        let saved: (SavedDraft & { generation?: string }) | undefined
        const raw = localStorage.getItem(key)
        try { saved = JSON.parse(raw!) as SavedDraft }
        catch { continue }
        if ((saved?.generation ?? 'initial') !== generation) continue
        if (!saved?.key || !saved.editId || !saved.values || !saved.base) continue
        if (legacy && key === options.storagePrefix + saved.key) {
          if (!localStorage.getItem(storagePrefix + saved.key)) {
            register(saved)
            localStorage.setItem(storagePrefix + saved.key, raw!)
          }
          localStorage.removeItem(key)
        }
        else if (key === storagePrefix + saved.key) register(saved)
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

  return { drafts, online, revision, begin, update, get, refresh, reconcile, flush, resolve, release, discard, adopt }
}
