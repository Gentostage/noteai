import type { NotePreview } from '#shared/notes'
import { notePreviewText } from '~/utils/noteMarkdown'
import type { NoteDraft } from './useNoteDrafts'

const searchThreshold = 10

export function useMemoryList(
  props: { sectionId: string | null, revision: number, store: ReturnType<typeof useNoteDrafts> },
  draft: Readonly<Ref<NoteDraft | undefined>>,
) {
  const api = useNoteApi()
  const query = ref('')
  const items = shallowRef<NotePreview[]>([])
  const total = ref(0)
  const areaTotal = ref(0)
  const failed = ref(false)
  const loading = ref(false)
  let loadRequest: AbortController | undefined
  let searchTimer: ReturnType<typeof setTimeout> | undefined

  const rows = computed(() => {
    const local = props.store.drafts.value.filter(entry => entry.sectionId === props.sectionId)
    const merged = items.value.map((item) => {
      const pending = local.find(entry => entry.id === item.id)
      return { key: item.id, item, draft: pending }
    })
    const filter = query.value.trim().toLocaleLowerCase('ru')
    return [
      ...local.filter(entry => !items.value.some(item => item.id === entry.id))
        .filter(entry => !filter || (entry.values.title + '\n' + entry.values.text).toLocaleLowerCase('ru').includes(filter))
        .map(entry => ({ key: entry.id ?? entry.key, draft: entry, item: undefined })),
      ...merged,
    ].map((entry) => {
      const title = entry.draft?.values.title.trim() || entry.item?.title || 'Без названия'
      const preview = notePreviewText(entry.draft?.values.text.slice(0, 160) ?? entry.item?.preview ?? '', title)
      return { ...entry, title, preview, enabled: entry.draft?.values.enabled ?? entry.item?.enabled }
    })
  })

  async function load(more = false) {
    loadRequest?.abort()
    const request = new AbortController()
    loadRequest = request
    const search = query.value.trim()
    const params = new URLSearchParams()
    if (props.sectionId !== null) params.set('sectionId', props.sectionId)
    const areaParams = params.toString()
    if (search) params.set('q', search)
    if (more) params.set('offset', String(items.value.length))
    loading.value = true
    failed.value = false
    try {
      const read = (suffix: string) => api<{ items: NotePreview[], total: number }>('/notes?' + suffix, { signal: request.signal })
      const [result, unfiltered] = await Promise.all([
        read(params.toString()),
        search && !more ? read(areaParams) : undefined,
      ])
      if (request.signal.aborted) return
      items.value = more ? [...items.value, ...result.items] : result.items
      total.value = result.total
      if (!search) areaTotal.value = result.total
      else if (unfiltered) {
        areaTotal.value = unfiltered.total
        if (areaTotal.value <= searchThreshold) query.value = ''
      }
    }
    catch {
      if (!request.signal.aborted) failed.value = true
    }
    finally {
      if (loadRequest === request) {
        loadRequest = undefined
        loading.value = false
      }
    }
  }

  watch(query, () => {
    clearTimeout(searchTimer)
    loadRequest?.abort()
    searchTimer = setTimeout(() => { void load() }, 230)
  })
  watch([() => props.revision, () => props.store.revision.value], () => {
    clearTimeout(searchTimer)
    if (!draft.value) void load()
  })
  onMounted(() => { void load() })
  onBeforeUnmount(() => {
    loadRequest?.abort()
    clearTimeout(searchTimer)
  })

  return { rows, items, total, areaTotal, failed, loading, query, searchThreshold, load }
}
