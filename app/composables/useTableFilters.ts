import type { Catalog, CollectionMeta, FieldMeta, QueryResult } from '#shared/model'
import type { TableCondition } from '#shared/query'
import { conditionField, conditionValues } from '~/utils/tableFilters'
import { recordChoiceResults, recordChoiceSelect, recordChoiceSource } from './useRecordChoices'

export function useTableFilterLabels(props: { catalog: Catalog, collection: CollectionMeta, timeZone: string, revision?: number }, conditions: () => readonly TableCondition[]) {
  const api = useNoteApi()
  const labels = shallowRef(new Map<string, ReadonlyMap<string, string>>())
  const requests = computed(() => {
    const ids = new Map<string, Set<string>>()
    for (const condition of conditions()) {
      const field = conditionField(condition.field, props.collection.id, props.catalog)?.field
      if (field?.type !== 'link' || !field.targetCollectionId) continue
      const values = ids.get(field.targetCollectionId) ?? new Set<string>()
      for (const value of conditionValues(condition)) if (value) values.add(value)
      if (values.size) ids.set(field.targetCollectionId, values)
    }
    return JSON.stringify([...ids].sort(([a], [b]) => a.localeCompare(b)).map(([id, values]) => [id, [...values].sort()]))
  })
  const revision = () => [props.collection.id, props.catalog.schemaVersion, props.revision, props.timeZone].join('/')
  const loading = ref(false)

  function remember(field: FieldMeta, id: string, label: string) {
    const target = field.targetCollectionId
    if (!target) return
    const values = new Map(labels.value.get(target))
    values.set(id, label)
    labels.value = new Map(labels.value).set(target, values)
  }

  watch([requests, revision], async ([key, version], past, onCleanup) => {
    if (past?.[1] !== version) labels.value = new Map()
    const targets = JSON.parse(key) as [string, string[]][]
    const controller = new AbortController()
    onCleanup(() => controller.abort())
    loading.value = targets.length > 0
    const todo = targets.flatMap(([target, ids]) => {
      const source = recordChoiceSource(props.catalog, target)
      if (!source) return []
      const cached = labels.value.get(target)
      const missing = ids.filter(id => !cached?.has(id))
      const pages: { source: typeof source, recordIds: string[] }[] = []
      for (let offset = 0; offset < missing.length; offset += 1000) pages.push({ source, recordIds: missing.slice(offset, offset + 1000) })
      return pages
    })
    await Promise.all(todo.map(async ({ source, recordIds }) => {
      try {
        const result = await api<QueryResult>('/query', {
          method: 'POST', signal: controller.signal,
          body: { collectionId: source.collectionId, recordIds, select: recordChoiceSelect(source), limit: recordIds.length },
        })
        if (controller.signal.aborted) return
        const values = new Map(labels.value.get(source.collectionId))
        for (const { value, label } of recordChoiceResults(result, source, props.timeZone)) {
          if (!values.has(value)) values.set(value, label)
        }
        labels.value = new Map(labels.value).set(source.collectionId, values)
      }
      catch {
        // Подпись недоступна, условие по ID остаётся действующим.
      }
    }))
    if (!controller.signal.aborted) loading.value = false
  }, { immediate: true })

  return {
    forField: (field: FieldMeta) => labels.value.get(field.targetCollectionId ?? ''),
    loading,
    remember,
  }
}
