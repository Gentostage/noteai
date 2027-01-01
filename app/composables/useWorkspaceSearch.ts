import type { SearchGroup, SearchInput, SearchPage, SearchResult } from '#shared/search'

type RequestGroup = SearchGroup | 'all'

function append<T>(before: SearchPage<T> | undefined, next: SearchPage<T> | undefined) {
  if (!next || !before) return next ?? before
  return { items: [...before.items, ...next.items], more: next.more }
}

export function useWorkspaceSearch(query: ComputedRef<string>) {
  const api = useNoteApi()
  const results = shallowRef<SearchResult>({})
  const pending = reactive(new Set<RequestGroup>())
  const errors = reactive(new Set<RequestGroup>())
  const loading = computed(() => pending.size > 0)
  const failed = computed(() => errors.values().next().value)
  const noteLimit = ref(4)
  let request: AbortController | undefined

  async function load(group: RequestGroup = 'all') {
    const signal = request?.signal
    if (!signal || signal.aborted || pending.has(group)) return
    pending.add(group)
    errors.delete(group)
    try {
      const offset = group === 'all' ? 0 : results.value[group]?.items.length ?? 0
      const body: SearchInput = {
        query: query.value, group: group === 'all' ? undefined : group, offset,
        limit: group === 'notes' ? Math.min(100, noteLimit.value - offset) : 4,
      }
      const page = await api<SearchResult>('/search', { method: 'POST', body, signal })
      if (signal.aborted) return
      const previous = results.value
      results.value = {
        notes: append(previous.notes, page.notes),
        planner: append(previous.planner, page.planner),
        cards: append(previous.cards, page.cards),
        records: append(previous.records, page.records),
        help: append(previous.help, page.help),
      }
    }
    catch {
      if (!signal.aborted) errors.add(group)
      return
    }
    finally {
      if (!signal.aborted) pending.delete(group)
    }
    // Пока шёл запрос, человек мог раскрыть несколько страниц локальных заголовков.
    const notes = results.value.notes
    if ((group === 'all' || group === 'notes') && notes?.more && notes.items.length < noteLimit.value) void load('notes')
  }

  watch(query, (value, _, onCleanup) => {
    results.value = {}
    pending.clear()
    errors.clear()
    noteLimit.value = 4
    if (!value) return
    request = new AbortController()
    const timer = setTimeout(() => { void load() }, 180)
    onCleanup(() => {
      clearTimeout(timer)
      request?.abort()
    })
  }, { flush: 'sync' })

  return { results, loading, failed, noteLimit, load }
}
