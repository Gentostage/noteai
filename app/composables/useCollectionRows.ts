import type { FileInfo } from '#shared/files'
import type { Catalog, CollectionMeta, FieldMeta, QueryResult, RecordRow, TableGroup } from '#shared/model'
import type { Query, TableCondition, TableFilter } from '#shared/query'
import { conditionField } from '~/utils/tableFilters'
import { isDateField } from '~/utils/collectionColumns'
import { formatRecordReference } from '~/utils/recordLabels'
import { recordPartTables } from '~/utils/recordParts'
import type { TableSource } from '~/utils/widget-render'

type Sort = Query['orderBy'][number]

const pageSize = 30

export function recordErrorText(error: unknown) {
  return error instanceof Error ? error.message : 'Не удалось обработать запрос.'
}

function isRecord(row: QueryResult['rows'][number]): row is RecordRow {
  return typeof row.id === 'string' && typeof row.version === 'number'
}

export function useCollectionRows(props: {
  collection: CollectionMeta
  catalog: Catalog
  fields: FieldMeta[]
  revision: number
  timeZone: string
  widgetSource?: TableSource
}) {
  const { read } = useChatHighlights()
  const api = useNoteApi()
  const search = ref('')
  const conditions = shallowRef<TableCondition[]>([])
  const groupBy = ref<string>()
  const collapsed = shallowRef<string[]>([])
  const visibleCollapsed = shallowRef(new Set<string>())
  const groups = shallowRef<TableGroup[]>([])
  const editing = ref(false)
  const searchText = computed(() => search.value.trim())
  const rows = shallowRef<RecordRow[]>([])
  const files = shallowRef(new Map<string, FileInfo[]>())
  const totals = shallowRef<QueryResult['totals']>()
  const plannedIds = shallowRef(new Set<string>())
  const hasLoaded = ref(false)
  const hasMore = ref(false)
  const loading = ref<'replace' | 'append'>()
  const loadError = ref('')
  const storedFields = computed(() => props.fields.filter(field => !field.archived && !field.computed))
  const partFields = computed(() => recordPartTables(props.catalog, props.collection.id).map(({ link, name, group }) => {
    const titleId = props.catalog.collections.find(item => item.id === group?.targetCollectionId)?.titleFieldId
    const title = props.catalog.fields.find(field => field.id === titleId)
    return { ...link, name, type: 'text' as const, title }
  }))
  const eventDateFieldId = computed(() => props.collection.event?.dateFieldId)
  const defaultDateFieldId = computed(() => {
    if (eventDateFieldId.value) return eventDateFieldId.value
    const dates = storedFields.value.filter(isDateField)
    return dates.length === 1 ? dates[0]!.id : undefined
  })
  const tableFilter = computed<TableFilter | undefined>(() => {
    const text = searchText.value
    const metric = props.widgetSource?.tableFilter?.metric
    if (!text && !conditions.value.length && !groupBy.value && !metric) return
    return {
      ...(text && { text }),
      ...(conditions.value.length && { conditions: conditions.value }),
      ...(groupBy.value && { groupBy: groupBy.value }),
      ...(collapsed.value.length && { collapsed: collapsed.value }),
      ...(metric && { metric }),
    }
  })
  const filterActive = computed(() => !!tableFilter.value)
  const filterError = computed(() => {
    if (conditions.value.some(({ field }) => !conditionField(field, props.collection.id, props.catalog))
      || (groupBy.value && !storedFields.value.some(field => field.id === groupBy.value))) {
      return 'Столбец отбора или группы недоступен. Сбросьте отбор или верните столбец из архива.'
    }
    return ''
  })
  const chosenOrder = shallowRef<Sort[]>([])
  const sort = computed<Sort>(() => chosenOrder.value[0] ?? { key: defaultDateFieldId.value ?? 'createdAt', direction: 'desc' })
  const rowOrder = computed<Sort[]>(() => {
    if (chosenOrder.value.length > 1) return chosenOrder.value
    const first = sort.value
    const field = storedFields.value.find(field => field.id === first.key)
    return field && isDateField(field) ? [first, { key: 'createdAt', direction: 'desc' }] : [first]
  })
  // С возвратом столбца открытая таблица ещё содержит строки без его значений.
  // Их нельзя передавать форме или редактору ячейки вместе с новой схемой.
  const fieldIds = computed(() => props.fields.map(field => field.id).join(','))
  const selection = computed(() => {
    const fields = props.fields.map(field => ({ key: field.id, field: { fieldId: field.id } }))
    const extra = props.widgetSource?.extraSelect?.filter(item => rowOrder.value.some(order => order.key === item.key))
    return extra?.length ? [...fields, ...extra] : fields
  })

  let rowRequest: AbortController | undefined
  let filterTimer: ReturnType<typeof setTimeout> | undefined
  let nextOffset = 0
  let refreshAt = Infinity
  const scheduleRows = useTimeBoundary(refresh, 'sse')
  let pending: 'refresh' | 'first-page' | undefined

  // Версия и место редактируемой строки остаются прежними до выхода из ячейки.
  function beginEdit() {
    editing.value = true
    if (loading.value || filterTimer) pending = 'refresh'
    rowRequest?.abort()
    loading.value = undefined
    clearTimeout(filterTimer)
    filterTimer = undefined
  }

  function resetPage() {
    rowRequest?.abort()
    clearTimeout(filterTimer)
    filterTimer = undefined
    rows.value = []
    files.value = new Map()
    groups.value = []
    totals.value = undefined
    plannedIds.value = new Set()
    nextOffset = 0
    hasMore.value = false
    hasLoaded.value = false
    loading.value = undefined
    loadError.value = ''
    refreshAt = Infinity
    scheduleRows()
  }

  async function endEdit() {
    editing.value = false
    const mode = pending
    pending = undefined
    if (mode === 'first-page') resetPage()
    if (mode) await loadRows(mode)
  }

  async function loadRows(mode: 'refresh' | 'append' | 'first-page' = 'refresh') {
    if (editing.value) {
      if (mode === 'first-page' || !pending) pending = mode === 'first-page' ? mode : 'refresh'
      return
    }
    const append = mode === 'append'
    if (filterError.value || (append && loading.value)) return
    clearTimeout(filterTimer)
    filterTimer = undefined
    rowRequest?.abort()
    const controller = new AbortController()
    rowRequest = controller
    loading.value = append ? 'append' : 'replace'
    loadError.value = ''
    const offset = append ? nextOffset : 0
    const wanted = mode === 'refresh' ? Math.max(pageSize, nextOffset) : pageSize
    const orderBy = rowOrder.value
    const select = selection.value
    const collectionId = props.collection.id
    const source = props.widgetSource?.query
    const filter = tableFilter.value
    const parts = partFields.value
    const track = read?.()
    try {
      const fetched: RecordRow[] = []
      const fetchedPlans = new Set<string>()
      const fetchedFiles = new Map(append ? files.value : [])
      let fetchedTotals: QueryResult['totals']
      let fetchedGroups: QueryResult['groups']
      let deadline = append ? refreshAt : Infinity
      while (fetched.length <= wanted) {
        const limit = Math.min(1000, wanted + 1 - fetched.length)
        const response = await api<QueryResult>('/query', {
          method: 'POST', signal: controller.signal,
          body: {
            ...source, ...(filter && { tableFilter: filter }), ...(parts.length && { includeParts: true }),
            collectionId, select, orderBy, offset: offset + fetched.length, limit, includeFiles: true,
          },
        })
        if (controller.signal.aborted) return
        if (!response.rows.every(isRecord)) throw new Error('Не удалось прочитать записи.')
        if (response.parts?.length) {
          const byId = new Map(response.rows.map(row => [row.id, row]))
          for (const { recordId, fieldId, value } of response.parts) {
            const row = byId.get(recordId)
            if (!row) continue
            const title = parts.find(field => field.id === fieldId)?.title
            row[fieldId] = Array.isArray(value)
              ? value.map(label => label === 'Без группы' ? label : formatRecordReference({ label }, title, props.timeZone)).join(', ')
              : String(value)
          }
        }
        for (const row of response.rows) {
          const attached = response.files?.[row.id]
          if (attached) fetchedFiles.set(row.id, attached)
          else fetchedFiles.delete(row.id)
        }
        fetched.push(...response.rows)
        fetchedTotals = response.totals
        fetchedGroups = response.groups
        for (const id of response.plannedIds ?? []) fetchedPlans.add(id)
        deadline = Math.min(deadline, timeBoundary(response))
        if (response.rows.length < limit) break
      }
      const page = fetched.slice(0, wanted)
      if (track) {
        page.forEach(track)
        track(fetchedTotals)
        fetchedGroups?.forEach(track)
      }
      const existing = append ? rows.value : []
      const visiblePlans = new Set(append ? plannedIds.value : [])
      for (const row of page) {
        if (fetchedPlans.has(row.id)) visiblePlans.add(row.id)
        else visiblePlans.delete(row.id)
      }
      rows.value = [...new Map([...existing, ...page].map(row => [row.id, row])).values()]
      groups.value = fetchedGroups ?? []
      visibleCollapsed.value = new Set(filter?.collapsed)
      totals.value = fetchedTotals
      plannedIds.value = visiblePlans
      files.value = fetchedFiles
      nextOffset = offset + page.length
      hasMore.value = fetched.length > wanted
      hasLoaded.value = true
      refreshAt = deadline
      scheduleRows(refreshAt)
    }
    catch (error) {
      if (!controller.signal.aborted) loadError.value = recordErrorText(error)
    }
    finally {
      if (!controller.signal.aborted) loading.value = undefined
    }
  }

  function refresh() {
    if (filterTimer === undefined) void loadRows()
  }

  function toggleGroup(key: string) {
    collapsed.value = collapsed.value.includes(key)
      ? collapsed.value.filter(value => value !== key)
      : [...collapsed.value, key]
  }

  function sortAvailable({ key }: Sort) {
    if (key === 'createdAt' || key === 'updatedAt') return true
    const linked = props.widgetSource?.extraSelect?.find(item => item.key === key)?.field
    if (linked) return storedFields.value.some(f => f.id === linked.via) && props.catalog.fields.some(f => f.id === linked.fieldId && !f.archived)
    return storedFields.value.some(field => field.id === key)
  }

  function changeSort(key: string, direction: Sort['direction']) {
    if (key === sort.value.key && direction === sort.value.direction) return
    const order = { key, direction }
    if (!sortAvailable(order)) return
    chosenOrder.value = [order]
    void loadRows('first-page')
  }

  async function loadRecord(id: string, signal: AbortSignal) {
    const result = await api<QueryResult>('/query', {
      method: 'POST', signal,
      body: { collectionId: props.collection.id, recordIds: [id], select: selection.value, limit: 1, includeFiles: true },
    })
    if (signal.aborted) return
    const record = result.rows.find(row => row.id === id)
    if (!record || !isRecord(record)) throw new Error('Запись удалена или недоступна.')
    const attached = new Map(files.value)
    if (result.files?.[id]) attached.set(id, result.files[id])
    else attached.delete(id)
    files.value = attached
    return record
  }

  // Выбранные записи могут остаться за границей страницы или в свёрнутой группе.
  // Сверяем их с тем же отбором, но без сворачивания, одним запросом.
  async function matchingIds(ids: string[], signal: AbortSignal) {
    const source = props.widgetSource?.query
    const allowed = source?.recordIds && new Set(source.recordIds)
    const recordIds = allowed ? ids.filter(id => allowed.has(id)) : ids
    if (!recordIds.length) return new Set<string>()
    const filter = tableFilter.value
    const result = await api<QueryResult>('/query', {
      method: 'POST', signal,
      body: {
        ...source, collectionId: props.collection.id, recordIds, limit: 1000,
        tableFilter: filter && { ...filter, groupBy: undefined, collapsed: undefined },
      },
    })
    return new Set(result.rows.filter(isRecord).map(row => row.id))
  }

  onScopeDispose(() => {
    clearTimeout(filterTimer)
    rowRequest?.abort()
  })

  watch(eventDateFieldId, () => { chosenOrder.value = [] }, { flush: 'sync' })
  watch([() => props.collection.id, () => props.widgetSource], ([id, source], [priorId]) => {
    chosenOrder.value = source?.orderBy ?? []
    if (id !== priorId || source) {
      search.value = ''
      conditions.value = source?.tableFilter?.conditions ?? []
      groupBy.value = undefined
    }
  }, { immediate: true, flush: 'sync' })
  watch(groupBy, () => { collapsed.value = [] }, { flush: 'sync' })

  watch([
    () => props.collection.id, () => props.widgetSource, searchText, conditions, groupBy, filterError,
    collapsed, fieldIds, () => props.revision, () => props.catalog.schemaVersion, () => props.timeZone, eventDateFieldId,
  ], ([id, source, text, filters, group, error, hidden, ids], [oldId, oldSource, oldText, oldFilters, oldGroup, oldError, oldHidden, oldIds]) => {
    if (!chosenOrder.value.every(sortAvailable)) chosenOrder.value = []
    const replace = id !== oldId || ids !== oldIds || source !== oldSource || filters !== oldFilters || group !== oldGroup || error !== oldError
    if (!replace && text === oldText) {
      if (hidden !== oldHidden) void loadRows('first-page')
      else refresh()
      return
    }
    if (editing.value && id === oldId) {
      pending = 'first-page'
      return
    }
    resetPage()
    if (filterError.value) return
    if (replace || !text) void loadRows('first-page')
    else filterTimer = setTimeout(() => { void loadRows('first-page') }, 250)
  }, { immediate: true })

  return {
    rows, files, matchingIds, totals, plannedIds, hasLoaded, hasMore, loading, loadError, loadRows, loadRecord, refresh,
    search, conditions, groupBy, groups, visibleCollapsed, toggleGroup, beginEdit, endEdit, filterActive, filterError, storedFields, partFields, eventDateFieldId, defaultDateFieldId, sort, changeSort,
  }
}
