import { formatCell } from '#shared/format'
import type { Catalog, FieldMeta, QueryResult } from '#shared/model'
import { calculationFields } from '#shared/record-labels'
import { hasRecordValue } from '~/utils/recordPreview'

type ChoiceSource = { collectionId: string, title?: FieldMeta, detail?: FieldMeta, configuredTitle?: FieldMeta }
export type RecordChoice = { value: string, label: string, description?: string }

export function recordChoiceSource(catalog: Catalog, collectionId: string | null) {
  const target = catalog.collections.find(collection => collection.id === collectionId && !collection.archived)
  if (!target) return
  const hidden = calculationFields(catalog)
  const fields = catalog.fields.filter(field => field.collectionId === target.id && !field.archived && !field.computed && !hidden.has(field.id))
  const configuredTitle = fields.find(field => field.id === target.titleFieldId)
  const title = configuredTitle ?? fields.find(field => field.type === 'text' || field.type === 'date' || field.type === 'datetime') ?? fields[0]
  return { collectionId: target.id, title, detail: fields.find(field => field.id !== title?.id), configuredTitle }
}

export function recordChoiceSelect({ title, detail }: ChoiceSource) {
  return [
    ...(title ? [{ key: 'title', field: { fieldId: title.id } }] : []),
    ...(detail ? [{ key: 'detail', field: { fieldId: detail.id } }] : []),
  ]
}

export function recordChoiceResults({ rows }: QueryResult, { title, detail }: ChoiceSource, timeZone: string): RecordChoice[] {
  return rows.flatMap((row) => {
    if (typeof row.id !== 'string') return []
    const label = title && hasRecordValue(row.title) ? formatCell(row.title, title, timeZone) : undefined
    const description = detail && hasRecordValue(row.detail) ? formatCell(row.detail, detail, timeZone) : undefined
    return [{ value: row.id, label: label ?? description ?? 'Без названия', description: label ? description : undefined }]
  })
}

export function useRecordChoices(props: { field: FieldMeta, catalog: Catalog, timeZone: string }, active: () => boolean) {
  const api = useNoteApi()
  const pageSize = 25
  const source = computed(() => recordChoiceSource(props.catalog, props.field.targetCollectionId))
  const remoteSearch = computed(() => source.value?.title?.type === 'text')
  const search = ref('')
  const loading = ref(false)
  const failed = ref(false)
  const hasMore = ref(false)
  const results = shallowRef<RecordChoice[]>([])
  let request: AbortController | undefined
  let offset = 0

  async function load(append = false) {
    const target = source.value
    if (!active() || !target) return
    request?.abort()
    const controller = new AbortController()
    request = controller
    failed.value = false
    loading.value = true
    if (!append) {
      offset = 0
      results.value = []
      hasMore.value = false
    }
    const { title } = target
    const term = remoteSearch.value ? search.value.trim() : ''
    try {
      const result = await api<QueryResult>('/query', {
        method: 'POST', signal: controller.signal,
        body: {
          collectionId: target.collectionId,
          select: recordChoiceSelect(target),
          filters: title && term ? [{ field: { fieldId: title.id }, op: 'contains', value: term }] : [],
          limit: pageSize + 1, offset,
        },
      })
      if (controller.signal.aborted) return
      const rows = result.rows.slice(0, pageSize)
      offset += rows.length
      hasMore.value = result.rows.length > pageSize
      const existing = new Set(results.value.map(option => option.value))
      const page = recordChoiceResults({ ...result, rows }, target, props.timeZone)
      results.value = [...results.value, ...page.filter(option => !existing.has(option.value))]
    }
    catch {
      if (!controller.signal.aborted) failed.value = true
    }
    finally {
      if (!controller.signal.aborted) loading.value = false
    }
  }

  watch([active, source, () => remoteSearch.value ? search.value : ''], ([isActive, target, term], prior, onCleanup) => {
    request?.abort()
    loading.value = Boolean(isActive && target)
    if (!isActive || !target) return
    failed.value = false
    results.value = []
    hasMore.value = false
    const timer = setTimeout(() => void load(), prior?.[0] && term ? 220 : 0)
    onCleanup(() => clearTimeout(timer))
  }, { immediate: true })
  onScopeDispose(() => request?.abort())

  return { source, search, loading, failed, hasMore, results, remoteSearch, load }
}
