import type { EntryCommand, EntryPage, EntryPreview, EntryResult, NotebookCommand } from '#shared/planner'
import { nextQuickNoteChange } from '~/utils/quickNote'

// Подпись срока меняется в местный час создания или правки, в том числе у открытой вкладки.
export function useQuickNoteClock(expirations: () => (string | null)[], timeZone: string) {
  const now = shallowRef(new Date())
  const schedule = useTimeBoundary(refresh)
  function refresh() {
    const time = new Date()
    now.value = time
    const next = expirations().reduce((at, expiry) => Math.min(at, nextQuickNoteChange(expiry, timeZone, time)), Infinity)
    schedule(performance.now() + next - time.getTime())
  }
  watch(expirations, refresh, { immediate: true })
  return now
}

export function useEntryUndo(changed: () => void, label = 'Отменить') {
  const api = useNoteApi()
  const toast = useToast()
  return function offerUndo(groupId: string, title: string, after?: () => void) {
    const clientId = newClientId()
    async function undo() {
      try {
        await api('/undo', { method: 'POST', notifySelf: true, body: { groupId, clientId } })
        changed()
        after?.()
      }
      catch (error) {
        toast.add({
          color: 'error',
          title: error instanceof RequestError ? error.message : 'Не удалось отменить изменение.',
          actions: [{ label: 'Повторить', onClick: undo }],
        })
      }
    }
    toast.add({ title, duration: 8000, actions: [{ label, onClick: undo }] })
  }
}

export function useEntryAction(changed: () => void) {
  const api = useNoteApi()
  const toast = useToast()
  const pending = ref(false)
  let retry: { key: string, clientId: string } | undefined
  async function send(command: EntryCommand | NotebookCommand | EntryCommand[], onBounds?: (error: RequestError) => void, onNetwork?: () => void) {
    if (pending.value) return
    const commands = Array.isArray(command) ? command : [command]
    const key = JSON.stringify(commands)
    if (retry?.key !== key) retry = { key, clientId: newClientId() }
    pending.value = true
    try {
      const result = await api<EntryResult>('/planner/entries', {
        method: 'POST', body: { clientId: retry.clientId, commands },
      })
      retry = undefined
      changed()
      return result
    }
    catch (error) {
      if (!(error instanceof RequestError) && onNetwork) {
        onNetwork()
        return
      }
      if (error instanceof RequestError && onBounds) {
        const bounds = commands[0]?.op === 'batch' ? error.details?.blocked?.length : error.details?.extension
        if (bounds) {
          onBounds(error)
          return
        }
      }
      toast.add({ color: 'error', title: error instanceof RequestError ? error.message : 'Не удалось сохранить. Проверьте подключение.' })
      if (error instanceof RequestError && [404, 409].includes(error.status)) changed()
    }
    finally { pending.value = false }
  }
  function mark(entry: EntryPreview) {
    return send({ op: 'mark', id: entry.id, done: !entry.done, expectedVersion: entry.version })
  }
  return { send, mark, pending }
}

export function useEntryList(filter: () => Record<string, string> | undefined, revision?: () => number) {
  const api = useNoteApi()
  const items = shallowRef<EntryPreview[]>([])
  const more = ref(false)
  const failed = ref(false)
  const loading = ref(false)
  const params = computed(() => {
    const value = filter()
    if (value) return new URLSearchParams(value).toString()
  })
  let request: AbortController | undefined
  async function fetchPage(append = false) {
    request?.abort()
    if (params.value === undefined) return
    const controller = new AbortController()
    request = controller
    loading.value = true
    failed.value = false
    try {
      // При обновлении оставляем открытые страницы и развёрнутые ветки на месте.
      const offset = append ? items.value.length : 0
      const length = append ? 50 : Math.max(50, items.value.length)
      const rows = append ? [...items.value] : []
      let hasMore = true
      while (hasMore && rows.length < offset + length) {
        const query = new URLSearchParams(params.value)
        query.set('offset', String(rows.length))
        query.set('limit', String(Math.min(200, offset + length - rows.length)))
        const page = await api<EntryPage>('/planner/entries?' + query, { signal: controller.signal })
        if (controller.signal.aborted) return
        rows.push(...page.items)
        hasMore = page.more
      }
      items.value = rows
      more.value = hasMore
    }
    catch { if (!controller.signal.aborted) failed.value = true }
    finally { if (!controller.signal.aborted) loading.value = false }
  }

  watch(params, () => {
    items.value = []
    failed.value = more.value = loading.value = false
    void fetchPage()
  }, { immediate: true })
  if (revision) watch(revision, () => { void fetchPage() })
  onScopeDispose(() => request?.abort())
  return { items, more, loading, failed, fetchPage }
}

export function usePlannerSearch() {
  const text = ref('')
  const query = ref('')
  watch(text, (value, _, onCleanup) => {
    const timer = setTimeout(() => { query.value = value.trim() }, 180)
    onCleanup(() => clearTimeout(timer))
  })
  return { text, query }
}
