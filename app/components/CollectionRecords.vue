<script setup lang="ts">
import type { TableColumn } from '@nuxt/ui'
import type { Command } from '#shared/commands'
import type { FieldValue } from '#shared/fields'
import { formatCell } from '#shared/format'
import type { Catalog, CollectionMeta, FieldMeta, QueryResult, RecordRow } from '#shared/model'
import type { Query, TableFilter } from '#shared/query'
import { selectRecordLabels, transferLabel } from '#shared/record-labels'
import { RequestError } from '~/composables/useNoteApi'
import { formatRecordReference } from '~/utils/recordLabels'
import { eventRecordPreview, hasRecordValue, mobilePreviewFields, mobileRecordPreview, previewFields, tablePreviewFields } from '~/utils/recordPreview'
import type { TableSource } from '~/utils/widget-render'

const props = defineProps<{
  collection: CollectionMeta
  catalog: Catalog
  fields: FieldMeta[]
  revision: number
  timeZone: string
  currency: string
  widgetSource?: TableSource
  addButton?: HTMLElement
  requestedRecordId?: string
}>()

const emit = defineEmits<{ changed: [], clearSource: [] }>()
const { vChatRow, vChatNumber, read } = useChatHighlights()
const api = useNoteApi()
const formId = useId()
const filterId = useId()
const filterOpen = ref(false)
const searchInput = useTemplateRef('searchInput')
const search = ref('')
const from = ref('')
const to = ref('')
const searchText = computed(() => search.value.trim())
const recordsRoot = useTemplateRef('recordsRoot')
const tableWidth = ref(Infinity)
const measureCell = shallowRef<(value: string) => number>()
const desktopQuery = import.meta.client ? window.matchMedia('(min-width: 768px)') : undefined
const desktop = ref(desktopQuery?.matches ?? false)
const pageSize = 30
const tableFieldLimit = 5
const rows = shallowRef<RecordRow[]>([])
const totals = shallowRef<QueryResult['totals']>()
const plannedIds = shallowRef(new Set<string>())
const hasLoaded = ref(false)
const hasMore = ref(false)
const loading = ref<'replace' | 'append'>()
const loadError = ref('')
const openError = ref('')
const storedFields = computed(() => props.fields.filter(field => !field.archived && !field.computed))
const visibleFields = computed(() => storedFields.value.filter(field => field.id !== props.collection.excludeFromTotalsFieldId))
const computedFields = computed(() => props.fields.filter(field => field.computed))
const linkedTitles = computed(() => {
  const allFields = new Map(props.catalog.fields.map(field => [field.id, field]))
  return new Map(props.catalog.collections.map(collection => [
    collection.id, collection.titleFieldId ? allFields.get(collection.titleFieldId) : undefined,
  ]))
})
const usefulFields = computed(() => previewFields(visibleFields.value, rows.value, props.collection.titleFieldId))
const event = computed(() => props.collection.event)
const eventDateFieldId = computed(() => event.value?.dateFieldId)
const defaultDateFieldId = computed(() => {
  if (eventDateFieldId.value) return eventDateFieldId.value
  const dates = storedFields.value.filter(isDateField)
  return dates.length === 1 ? dates[0]!.id : undefined
})
const tableFilter = computed<TableFilter | undefined>(() => {
  const text = searchText.value
  const dates = eventDateFieldId.value
    ? { ...(from.value && { from: from.value }), ...(to.value && { to: to.value }) }
    : {}
  if (text || dates.from || dates.to) return { ...(text && { text }), ...dates }
  return undefined
})
const filterActive = computed(() => !!tableFilter.value)
const filterError = computed(() => {
  const { from, to } = tableFilter.value ?? {}
  if ([from, to].some(date => date && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date.startsWith('0000-')))) {
    return 'Введите дату с годом от 1 до 9999.'
  }
  if (from && to && from > to) return 'Конец периода раньше начала.'
  return ''
})
const recordForms = new Intl.PluralRules('ru-RU')
const totalLabel = computed(() => {
  const count = totals.value?.count ?? 0
  const form = recordForms.select(count)
  return `${formatCell(count, { type: 'integer' })} ${form === 'one' ? 'запись' : form === 'few' ? 'записи' : 'записей'}`
})
const totalSums = computed(() => {
  const names = new Map(props.fields.map(field => [field.id, field.name]))
  return (totals.value?.sums ?? []).map(({ amount, fieldId, currency, unit }) => ({
    key: JSON.stringify([fieldId, currency, unit]),
    name: names.get(fieldId),
    value: currency ? formatCell({ amount, currency }, { type: 'money' }) : formatCell(amount, { type: 'decimal', unit }),
  }))
})
const directions = computed(() => new Map(rows.value.flatMap((row) => {
  const direction = transferLabel(row, event.value?.transfer)
  return direction ? [[row.id, direction] as const] : []
})))
const visibleTableFields = computed(() => tablePreviewFields(usefulFields.value,
  tableFieldLimit - computedFields.value.length, { ...event.value, dateFieldId: defaultDateFieldId.value }, directions.value.size > 0))
const tableFields = computed(() => {
  const fields = [...visibleTableFields.value, ...computedFields.value]
  const date = eventDateFieldId.value ?? fields.find(isDateField)?.id
  const value = event.value?.valueFieldId ?? fields.find(isNumericField)?.id
  const preferred = new Set([date, value, event.value?.labelFieldId, event.value?.transfer?.fromFieldId])
  const first = visibleTableFields.value[0]
  const widths = new Map(fields.map(field => [field.id, minimumColumnWidth(field, field === first)]))
  const capacity = tableWidth.value
  const chosen = new Set<string>()
  // Если все вводимые поля скрыты, в первом столбце остаётся кнопка «Запись».
  let used = visibleTableFields.value.some(field => widths.get(field.id)! <= capacity) ? 0 : 88
  const priority = (field: FieldMeta) => field === first ? 3 : field.id === date || field.id === value ? 2 : preferred.has(field.id) ? 1 : 0
  for (const field of [...fields].sort((a, b) => priority(b) - priority(a))) {
    const width = widths.get(field.id)!
    if (used + width > capacity) continue
    chosen.add(field.id)
    used += width
  }
  return fields.filter(field => chosen.has(field.id))
})
const cards = computed(() => {
  const mobileFields = mobilePreviewFields(usefulFields.value, rows.value)
  const labelById = event.value ? selectRecordLabels(rows.value, mobileFields, props.collection.titleFieldId, event.value.labelFieldId) : undefined
  return rows.value.map((row) => {
    const text = directions.value.get(row.id) ?? labelById?.get(row.id)?.text
    const { title, facts } = event.value ? eventRecordPreview(row, mobileFields, event.value, !!text)
      : mobileRecordPreview(row, mobileFields, props.collection.titleFieldId)
    const formattedFacts = facts.map(field => ({
      id: field.id, value: display(row, field), type: field.type, planned: isPlannedDate(row, field.id),
    }))
    const wideNumber = !event.value ? formattedFacts.find(fact =>
      (fact.type === 'money' || fact.type === 'decimal' || fact.type === 'integer') && fact.value.length >= 20)
      : undefined
    return {
      row,
      title: text ?? (title ? display(row, title) : 'Запись'),
      titlePlanned: title && isPlannedDate(row, title.id),
      number: wideNumber?.value,
      facts: formattedFacts.filter(fact => fact !== wideNumber),
      computedFacts: computedFields.value.map(field => ({
        id: field.id, name: field.name, value: display(row, field), type: field.type,
      })),
    }
  })
})
type Sort = Query['orderBy'][number]
const chosenOrder = shallowRef<Sort[]>([])
const sort = computed<Sort>(() => chosenOrder.value[0] ?? { key: defaultDateFieldId.value ?? 'createdAt', direction: 'desc' })
const rowOrder = computed<Sort[]>(() => {
  if (chosenOrder.value.length > 1) return chosenOrder.value
  const first = sort.value
  const field = storedFields.value.find(field => field.id === first.key)
  return field && isDateField(field) ? [first, { key: 'createdAt', direction: 'desc' }] : [first]
})
const selection = computed(() => {
  const fields = props.fields.map(field => ({ key: field.id, field: { fieldId: field.id } }))
  const extra = props.widgetSource?.extraSelect?.filter(item => rowOrder.value.some(order => order.key === item.key))
  return extra?.length ? [...fields, ...extra] : fields
})
const tableSorting = computed(() => [{ id: sort.value.key, desc: sort.value.direction === 'desc' }])
const columns = computed<TableColumn<RecordRow>[]>(() => [
  ...(tableFields.value.some(field => !field.computed) ? [] : [{ id: 'record', header: 'Запись' }]),
  ...tableFields.value.map(field => ({
    id: field.id,
    header: field.name,
    enableSorting: !field.computed,
    accessorFn: (row: RecordRow) => row[field.id],
    meta: { class: { td: isNumericField(field) ? 'max-w-none text-end tabular-nums' : isDateField(field) ? 'max-w-none' : undefined } },
  })),
])
const emptyExample = computed(() => {
  const name = props.collection.name
  const text = storedFields.value.find(field => field.type === 'text')
  if (text) return `«Добавь запись „Первая запись“ в „${name}“»`
  if (storedFields.value.some(field => field.type === 'date')) return `«Добавь запись в „${name}“ с сегодняшней датой»`
  return `«Добавь запись в „${name}“»`
})

let rowRequest: AbortController | undefined
let openRequest: AbortController | undefined
let tableObserver: ResizeObserver | undefined
let filterTimer: ReturnType<typeof setTimeout> | undefined
let filterOpener: HTMLElement | undefined
let nextOffset = 0
let refreshAt = Infinity
const scheduleRows = useTimeBoundary(refresh, 'sse')

function isPlannedDate(row: RecordRow, fieldId: string) {
  return fieldId === eventDateFieldId.value && plannedIds.value.has(row.id)
}

function display(row: RecordRow, field: FieldMeta) {
  const value = row[field.id]
  if (field.type === 'link' && value && typeof value === 'object' && 'label' in value) {
    const title = field.targetCollectionId ? linkedTitles.value.get(field.targetCollectionId) : undefined
    return formatRecordReference(value, title, props.timeZone)
  }
  return formatCell(value, field, props.timeZone)
}

function displayTableCell(row: RecordRow, field: FieldMeta) {
  const direction = field.id === event.value?.transfer?.fromFieldId ? directions.value.get(row.id) : undefined
  return direction ?? display(row, field)
}

function isDateField(field: FieldMeta) {
  return field.type === 'date' || field.type === 'datetime'
}

function isNumericField(field: Pick<FieldMeta, 'type'>) {
  return field.type === 'money' || field.type === 'decimal' || field.type === 'integer'
}

function recordNumber(row: RecordRow, field: Pick<FieldMeta, 'id' | 'type'>, text: string) {
  if (!isNumericField(field)) return
  const value = row[field.id]
  return { snapshot: row, value: value == null || (typeof value === 'object' && 'error' in value) ? undefined : text }
}

function isSingleLineValue(row: RecordRow, field: FieldMeta) {
  const value = row[field.id]
  return (isDateField(field) || isNumericField(field)) && !(value && typeof value === 'object' && 'error' in value)
}

function minimumColumnWidth(field: FieldMeta, first: boolean) {
  if (!isDateField(field) && !isNumericField(field)) return first || field.type === 'boolean' ? 76 : 108
  let width = 84
  for (const row of rows.value) {
    if (!isSingleLineValue(row, field)) continue
    const text = displayTableCell(row, field)
    const textWidth = measureCell.value?.(text) ?? text.length * 8
    width = Math.max(width, textWidth + 26 + (isPlannedDate(row, field.id) ? 20 : 0))
  }
  return width
}

function recordTitle(row: RecordRow) {
  const title = usefulFields.value.find(field => hasRecordValue(row[field.id]))
  return directions.value.get(row.id) ?? (title ? display(row, title) : 'Запись')
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : 'Не удалось обработать запрос.'
}

function isRecord(row: QueryResult['rows'][number]): row is RecordRow {
  return typeof row.id === 'string' && typeof row.version === 'number'
}

async function loadRows(mode: 'refresh' | 'append' | 'first-page' = 'refresh') {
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
  const track = read?.()
  try {
    const fetched: RecordRow[] = []
    const fetchedPlans = new Set<string>()
    let fetchedTotals: QueryResult['totals']
    let deadline = append ? refreshAt : Infinity
    while (fetched.length <= wanted) {
      const limit = Math.min(1000, wanted + 1 - fetched.length)
      const response = await api<QueryResult>('/query', {
        method: 'POST', signal: controller.signal,
        body: {
          ...source, ...(filter && { tableFilter: filter }), collectionId, select, orderBy, offset: offset + fetched.length, limit,
        },
      })
      if (controller.signal.aborted) return
      if (!response.rows.every(isRecord)) throw new Error('Не удалось прочитать записи.')
      fetched.push(...response.rows)
      fetchedTotals = response.totals
      for (const id of response.plannedIds ?? []) fetchedPlans.add(id)
      deadline = Math.min(deadline, timeBoundary(response))
      if (response.rows.length < limit) break
    }
    const page = fetched.slice(0, wanted)
    if (track) {
      page.forEach(track)
      track(fetchedTotals)
    }
    const existing = append ? rows.value : []
    const visiblePlans = new Set(append ? plannedIds.value : [])
    for (const row of page) {
      if (fetchedPlans.has(row.id)) visiblePlans.add(row.id)
      else visiblePlans.delete(row.id)
    }
    rows.value = [...new Map([...existing, ...page].map(row => [row.id, row])).values()]
    totals.value = fetchedTotals
    plannedIds.value = visiblePlans
    nextOffset = offset + page.length
    hasMore.value = fetched.length > wanted
    hasLoaded.value = true
    refreshAt = deadline
    scheduleRows(refreshAt)
  }
  catch (error) {
    if (!controller.signal.aborted) loadError.value = errorText(error)
  }
  finally {
    if (!controller.signal.aborted) loading.value = undefined
  }
}

function refresh() {
  if (filterTimer === undefined) void loadRows()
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

function openAdd(event: Event) { openDialog(event) }

function closeFilter() {
  filterOpen.value = false
  filterOpener?.focus()
}

function toggleFilter(event: Event) {
  if (filterOpen.value) return closeFilter()
  filterOpen.value = true
  if (event.currentTarget instanceof HTMLElement) filterOpener = event.currentTarget
  void nextTick(() => searchInput.value?.inputRef?.focus())
}

function clearFilter() {
  search.value = ''
  from.value = ''
  to.value = ''
  searchInput.value?.inputRef?.focus()
}

defineExpose({ sort, changeSort, openAdd, filterId, filterOpen, filterActive, toggleFilter })

function toggleSort(key: string) {
  changeSort(key, sort.value.key === key && sort.value.direction === 'asc' ? 'desc' : 'asc')
}

type Dialog = { row?: RecordRow, catalog: Catalog, fields: FieldMeta[], calculations: FieldMeta[], collectionId: string, title: string }
const dialog = shallowRef<Dialog>()
const confirming = ref(false)
const submitting = ref(false)
const submitError = ref('')
const recordForm = useTemplateRef('recordForm')
const deleteTrigger = useTemplateRef('deleteTrigger')
const cancelDelete = useTemplateRef('cancelDelete')
let retry: { fingerprint: string, clientId: string } | undefined
let disposed = false
let opener: HTMLElement | null = null

function openDialog(event?: Event, row?: RecordRow) {
  openRequest?.abort()
  openError.value = ''
  opener = event?.currentTarget instanceof HTMLElement ? event.currentTarget : null
  retry = undefined
  confirming.value = false
  submitError.value = ''
  dialog.value = {
    row, catalog: props.catalog, fields: storedFields.value, calculations: computedFields.value, collectionId: props.collection.id,
    title: row ? recordTitle(row) : 'Запись',
  }
}

async function openRequestedRecord() {
  openRequest?.abort()
  openError.value = ''
  const id = props.requestedRecordId
  if (!id) return
  const row = rows.value.find(row => row.id === id)
  if (row) return openDialog(undefined, row)
  const controller = new AbortController()
  openRequest = controller
  try {
    const result = await api<QueryResult>('/query', {
      method: 'POST', signal: controller.signal,
      body: { collectionId: props.collection.id, recordIds: [id], select: selection.value, limit: 1 },
    })
    if (controller.signal.aborted) return
    const record = result.rows.find(row => row.id === id)
    if (!record || !isRecord(record)) throw new Error('Запись удалена или недоступна.')
    openDialog(undefined, record)
  }
  catch (error) {
    if (!controller.signal.aborted) openError.value = errorText(error)
  }
}

function closeDialog(open = false) {
  if (!open && !submitting.value) dialog.value = undefined
}

function restoreFocus(event: Event) {
  if (disposed) return
  const target = opener?.isConnected ? opener : props.addButton
  if (!(target instanceof HTMLElement)) return
  event.preventDefault()
  target.focus()
}

async function confirmRemove() {
  confirming.value = true
  submitError.value = ''
  await nextTick()
  cancelDelete.value?.$el?.focus()
}

async function cancelRemove() {
  confirming.value = false
  submitError.value = ''
  await nextTick()
  deleteTrigger.value?.$el?.focus()
}

async function mutate(command: Command) {
  const opened = dialog.value
  if (!opened || submitting.value) return
  submitting.value = true
  submitError.value = ''
  const fingerprint = JSON.stringify(command)
  if (retry?.fingerprint !== fingerprint) {
    retry = { fingerprint, clientId: newClientId() }
  }
  try {
    await api('/plan', {
      method: 'POST',
      body: { clientId: retry.clientId, commands: [command], expectedSchemaVersion: opened.catalog.schemaVersion },
    })
    if (disposed) return
    if (command.op === 'deleteRecord') opener = null
    dialog.value = undefined
    refresh()
    emit('changed')
  }
  catch (error) {
    if (disposed) return
    const fieldId = error instanceof RequestError && error.code === 'VALIDATION' && error.details?.fieldId
    if (fieldId && command.op !== 'deleteRecord' && recordForm.value && opened.fields.some(field => field.id === fieldId)) {
      recordForm.value.showFieldError(fieldId, errorText(error))
    }
    else if (error instanceof RequestError && error.status === 409) {
      submitError.value = 'Данные изменились. Откройте запись снова.'
      refresh()
    }
    else submitError.value = errorText(error)
  }
  finally {
    submitting.value = false
  }
}

function save(values: Record<string, FieldValue>) {
  const editing = dialog.value
  if (!editing) return
  const { row, collectionId } = editing
  if (row && !Object.keys(values).length) return closeDialog()
  void mutate(row
    ? { op: 'updateRecord', collectionId, recordId: row.id, values, expectedVersion: row.version }
    : { op: 'createRecord', collectionId, values })
}

function remove() {
  const deleting = dialog.value
  if (!deleting?.row) return
  const { row, collectionId } = deleting
  void mutate({ op: 'deleteRecord', collectionId, recordId: row.id, expectedVersion: row.version })
}

function resize(event: MediaQueryListEvent) {
  desktop.value = event.matches
}

desktopQuery?.addEventListener('change', resize)
onMounted(() => {
  const root = recordsRoot.value
  if (!root) return
  const sizeTable = () => { tableWidth.value = root.clientWidth }
  tableObserver = new ResizeObserver(sizeTable)
  tableObserver.observe(root)
  sizeTable()
  const context = document.createElement('canvas').getContext('2d')
  if (!context) return
  void document.fonts.ready.then(() => {
    if (disposed) return
    const style = getComputedStyle(root)
    context.font = `${style.fontSize} ${style.fontFamily}`
    measureCell.value = value => Math.ceil(context.measureText(value.replace(/\d/g, '0')).width)
  })
})
onScopeDispose(() => {
  disposed = true
  desktopQuery?.removeEventListener('change', resize)
  tableObserver?.disconnect()
  clearTimeout(filterTimer)
  rowRequest?.abort()
  openRequest?.abort()
})

watch([() => props.collection.id, eventDateFieldId], ([collectionId], [priorId]) => {
  chosenOrder.value = []
  if (collectionId !== priorId) {
    search.value = ''
    filterOpen.value = false
    filterOpener = undefined
  }
  from.value = ''
  to.value = ''
}, { flush: 'sync' })

watch([
  () => props.collection.id, () => props.widgetSource, () => props.revision, () => props.catalog.schemaVersion, () => props.timeZone,
  searchText, from, to, eventDateFieldId,
], ([collectionId, source, , , , text, start, end], [priorId, priorSource, , , , priorText, priorStart, priorEnd]) => {
  if (collectionId !== priorId) closeDialog()
  const sourceChanged = collectionId !== priorId || source !== priorSource
  if (sourceChanged) chosenOrder.value = source?.orderBy ?? []
  if (!chosenOrder.value.every(sortAvailable)) chosenOrder.value = []
  const datesChanged = start !== priorStart || end !== priorEnd
  if (!sourceChanged && !datesChanged && text === priorText) return refresh()
  rowRequest?.abort()
  clearTimeout(filterTimer)
  filterTimer = undefined
  rows.value = []
  totals.value = undefined
  plannedIds.value = new Set()
  nextOffset = 0
  hasMore.value = false
  hasLoaded.value = false
  loading.value = undefined
  loadError.value = ''
  refreshAt = Infinity
  scheduleRows()
  if (filterError.value) return
  if (sourceChanged || datesChanged || !text) void loadRows('first-page')
  else filterTimer = setTimeout(() => { void loadRows('first-page') }, 250)
}, { immediate: true })

watch([() => props.requestedRecordId, () => props.collection.id], () => { void openRequestedRecord() }, { immediate: true })
</script>

<template>
  <section ref="recordsRoot" class="min-w-0 space-y-3 text-sm" data-testid="records" aria-label="Записи">
    <div v-if="widgetSource?.query" data-testid="widget-filters" class="flex min-w-0 flex-wrap items-center justify-between gap-x-3">
      <p class="min-w-0 text-sm wrap-anywhere text-muted">Фильтры виджета «{{ widgetSource.title }}»</p>
      <UButton
        label="Сбросить фильтры" icon="i-lucide-x" color="neutral" variant="ghost"
        @click="emit('clearSource')"
      />
    </div>

    <div v-if="filterOpen" :id="filterId" @keydown.esc.stop.prevent="closeFilter">
      <div class="flex flex-wrap gap-2">
        <UInput
          ref="searchInput" v-model="search" type="search" icon="i-lucide-search" placeholder="Поиск по тексту и связям"
          aria-label="Поиск по тексту и связям" class="min-w-0 grow basis-44"
          :ui="{ base: ['min-h-11 w-full [&::-webkit-search-cancel-button]:hidden', filterActive && 'pe-11'], trailing: 'end-0 pe-0' }"
        >
          <template v-if="filterActive" #trailing>
            <UButton
              type="button" icon="i-lucide-x" aria-label="Сбросить отбор" title="Сбросить отбор"
              color="neutral" variant="ghost" class="size-11 justify-center" @click="clearFilter"
            />
          </template>
        </UInput>
        <div
          v-if="eventDateFieldId" role="group" aria-label="Период"
          class="flex min-w-0 grow basis-80 gap-2"
        >
          <TableFilterDate
            v-model="from" label="Дата начала периода" prefix="С" :time-zone="timeZone"
            :aria-invalid="!!filterError" :aria-describedby="filterError ? `${filterId}-error` : undefined"
          />
          <TableFilterDate
            v-model="to" label="Дата конца периода" prefix="По" :time-zone="timeZone"
            :aria-invalid="!!filterError" :aria-describedby="filterError ? `${filterId}-error` : undefined"
          />
        </div>
      </div>
    </div>
    <p v-if="filterError" :id="`${filterId}-error`" class="text-sm text-error" role="alert">{{ filterError }}</p>

    <UAlert
      v-if="openError" title="Не удалось открыть запись" :description="openError" color="error" variant="soft"
      :actions="[{ label: 'Повторить', onClick: openRequestedRecord }]"
    />

    <UAlert
      v-if="loadError"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="Не удалось загрузить записи"
      :description="loadError"
      :actions="[{ label: 'Повторить', color: 'error', variant: 'ghost', class: 'min-h-11', onClick: refresh }]"
    />

    <div v-if="!hasLoaded && !loadError && !filterError" class="space-y-2" role="status" aria-label="Загрузка записей">
      <USkeleton class="h-12 w-full rounded-[14px]" />
      <USkeleton class="h-12 w-full rounded-[14px]" />
    </div>

    <p v-else-if="hasLoaded && !rows.length" class="py-4 text-sm text-muted">
      {{ filterActive ? 'По этому отбору записей нет.' : widgetSource?.query ? 'По фильтрам виджета записей нет.' : emptyExample }}
    </p>

    <UTable
      v-else-if="rows.length && desktop"
      :data="rows"
      :columns="columns"
      :sorting="tableSorting"
      :sorting-options="{ manualSorting: true }"
      :get-row-id="row => row.id"
      :caption="`Записи: ${collection.name}`"
      :meta="{ class: { tr: 'cursor-pointer' } }"
      :ui="{ th: 'px-1 py-1 whitespace-normal', td: 'max-w-72 px-3 py-1 text-default whitespace-normal wrap-anywhere' }"
      class="w-full min-w-0 max-w-full"
      @select="(event, row) => openDialog(event, row.original)"
    >
      <template v-for="field in tableFields" :key="field.id" #[`${field.id}-header`]>
        <span v-if="field.computed" class="flex min-h-11 items-center justify-end px-2 text-end font-semibold wrap-anywhere whitespace-normal">
          <InlineText :text="field.name" />
        </span>
        <UButton
          v-else
          :trailing-icon="sort.key === field.id ? sort.direction === 'asc' ? 'i-lucide-arrow-up' : 'i-lucide-arrow-down' : undefined"
          :aria-pressed="sort.key === field.id"
          :title="field.name"
          color="neutral" variant="ghost" class="min-h-11 min-w-11 px-2 text-start font-semibold whitespace-normal"
          :ui="{ trailingIcon: 'size-3.5 shrink-0 text-muted' }"
          @click="toggleSort(field.id)"
        >
          <InlineText :text="field.name" class="line-clamp-2 min-w-0 max-w-48 wrap-anywhere" />
        </UButton>
      </template>
      <template v-for="(field, index) in tableFields" :key="field.id" #[`${field.id}-cell`]="{ row }">
        <UButton
          v-if="index === 0 && !field.computed"
          v-chat-row:tr="row.original"
          data-testid="record-actions"
          aria-label="Изменить запись"
          :aria-description="isPlannedDate(row.original, field.id) ? `${display(row.original, field)} · План` : undefined"
          tabindex="-1"
          color="neutral"
          variant="link"
          class="min-h-11 min-w-11 p-0 text-start text-default"
          :class="isSingleLineValue(row.original, field) ? 'whitespace-nowrap wrap-normal' : 'whitespace-normal wrap-anywhere'"
          @click="openDialog($event, row.original)"
        >
          <span
            v-chat-number="recordNumber(row.original, field, displayTableCell(row.original, field))"
            :class="{ 'line-clamp-2': !isSingleLineValue(row.original, field) }"
          >
            <InlineText :text="hasRecordValue(row.original[field.id]) ? displayTableCell(row.original, field) : '—'" />
          </span>
          <PlannedMark v-if="isPlannedDate(row.original, field.id)" />
        </UButton>
        <span
          v-else v-chat-number="recordNumber(row.original, field, displayTableCell(row.original, field))"
          :class="isSingleLineValue(row.original, field) ? 'whitespace-nowrap wrap-normal' : 'line-clamp-2'"
        >
          <InlineText :text="field.computed || hasRecordValue(row.original[field.id]) ? displayTableCell(row.original, field) : ''" />
          <PlannedMark v-if="isPlannedDate(row.original, field.id)" class="ms-1" />
        </span>
      </template>
      <template #record-cell="{ row }">
        <UButton
          v-chat-row:tr="row.original"
          data-testid="record-actions" aria-label="Изменить запись" tabindex="-1"
          variant="link" color="neutral" class="min-h-11 min-w-11 p-0 text-default"
          @click="openDialog($event, row.original)"
        >Запись</UButton>
      </template>
    </UTable>

    <div v-else-if="rows.length" class="divide-y divide-default">
      <UButton
        v-for="{ row, title, titlePlanned, number, facts, computedFacts } in cards" :key="row.id"
        v-chat-row="row"
        data-testid="record" aria-label="Изменить запись"
        :aria-description="[titlePlanned ? `${title} · План` : title, number, ...facts.map(fact => fact.planned ? `${fact.value} · План` : fact.value), ...computedFacts.map(fact => `${fact.name}: ${fact.value}`)].filter(Boolean).join(', ')"
        color="neutral" variant="ghost"
        class="flex min-h-11 w-full flex-col items-stretch justify-center gap-1 rounded-none px-2 py-2 text-start font-normal text-default whitespace-nowrap"
        @click="openDialog($event, row)"
      >
        <span v-if="event" class="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
          <span class="min-w-0 font-medium wrap-anywhere whitespace-normal">
            <InlineText :text="title" />
            <PlannedMark v-if="titlePlanned" class="ms-1" />
          </span>
          <span v-if="facts.length" class="ms-auto flex min-w-0 flex-wrap items-baseline justify-end gap-x-3 gap-y-1 text-end text-muted tabular-nums">
            <FormattedValue v-for="fact in facts" :key="fact.id" v-chat-number="recordNumber(row, fact, fact.value)" :value="fact.value">
              <PlannedMark v-if="fact.planned" class="ms-1" />
            </FormattedValue>
          </span>
        </span>
        <span v-else class="flex min-w-0 items-center gap-3">
          <span class="flex min-w-0 flex-1 items-center gap-1 font-medium">
            <InlineText :text="title" class="truncate" />
            <PlannedMark v-if="titlePlanned" />
          </span>
          <span v-if="number" v-chat-number="{ snapshot: row, value: number }" class="flex max-w-[80%] shrink-0 text-end tabular-nums">
            <FormattedValue :value="number" />
          </span>
          <span v-else-if="facts.length" class="flex max-w-[65%] shrink-0 items-center gap-3 text-end tabular-nums">
            <span v-for="fact in facts" :key="fact.id" class="flex min-w-0 items-center gap-1">
              <span v-chat-number="recordNumber(row, fact, fact.value)" class="truncate">{{ fact.value }}</span>
              <PlannedMark v-if="fact.planned" />
            </span>
          </span>
        </span>
        <span v-if="number && facts.length" class="flex flex-wrap justify-end gap-x-3 text-end text-muted">
          <span v-for="fact in facts" :key="fact.id" class="inline-flex min-w-0 items-center gap-1">
            <FormattedValue v-chat-number="recordNumber(row, fact, fact.value)" :value="fact.value" />
            <PlannedMark v-if="fact.planned" />
          </span>
        </span>
        <span v-if="computedFacts.length" class="grid grid-cols-[minmax(0,1fr)_minmax(0,1.8fr)] gap-x-3 gap-y-1 wrap-anywhere whitespace-normal">
          <template v-for="fact in computedFacts" :key="fact.id">
            <InlineText :text="fact.name" class="text-muted" />
            <FormattedValue v-chat-number="recordNumber(row, fact, fact.value)" :value="fact.value" class="text-end tabular-nums" />
          </template>
        </span>
      </UButton>
    </div>

    <div v-if="hasMore && rows.length" class="flex justify-center pt-1">
      <UButton
        label="Загрузить ещё" color="neutral" variant="ghost"
        :loading="loading === 'append'" :disabled="loading === 'replace' || !!loadError"
        class="min-h-11" @click="loadRows('append')"
      />
    </div>

    <div
      v-if="filterActive && totals" role="status" data-testid="table-filter-totals"
      class="flex min-w-0 items-baseline gap-3 border-t border-default pt-2 whitespace-nowrap"
    >
      <span v-chat-number="{ snapshot: totals, value: totals.count }" class="shrink-0 text-muted">{{ totalLabel }}</span>
      <div
        v-if="totalSums.length" tabindex="0" role="group" aria-label="Суммы по полям"
        class="ms-auto flex min-w-0 gap-4 overflow-x-auto overscroll-x-contain tabular-nums"
      >
        <span v-for="sum in totalSums" :key="sum.key" class="shrink-0">
          <span v-if="sum.name" class="text-muted">{{ sum.name }}&nbsp;</span><span v-chat-number="{ snapshot: totals, value: sum.value }">{{ sum.value }}</span>
        </span>
      </div>
    </div>

    <UModal
      :open="dialog !== undefined"
      :title="confirming ? 'Удалить запись' : dialog?.row ? 'Изменить запись' : 'Добавить запись'"
      :description="confirming && dialog ? `Удалить «${dialog.title}»?` : undefined"
      :dismissible="!submitting"
      :close="!submitting"
      :content="{ onCloseAutoFocus: restoreFocus }"
      :ui="{ content: 'rounded-[14px] shadow-none ring-0 divide-none', header: 'min-h-14', footer: 'justify-end', close: 'size-11 justify-center' }"
      @update:open="closeDialog"
    >
      <template #body>
        <UAlert v-if="submitError" class="mb-4" color="error" variant="soft" :description="submitError" icon="i-lucide-circle-alert" />
        <RecordForm
          v-if="dialog"
          v-show="!confirming"
          ref="recordForm"
          :form-id="formId" :catalog="dialog.catalog" :fields="dialog.fields" :row="dialog.row"
          :time-zone="timeZone" :currency="currency" :disabled="submitting"
          @submit="save"
        />
        <RecordCalculations
          v-if="dialog?.row && dialog.calculations.length"
          v-show="!confirming"
          :key="dialog.row.id"
          :catalog="dialog.catalog" :fields="dialog.calculations" :row="dialog.row" :time-zone="timeZone"
        />
      </template>
      <template #footer>
        <template v-if="confirming">
          <UButton ref="cancelDelete" label="Отмена" variant="ghost" color="neutral" :disabled="submitting" class="min-h-11" @click="cancelRemove" />
          <UButton label="Удалить" color="error" :loading="submitting" class="min-h-11" @click="remove" />
        </template>
        <template v-else>
          <UButton
            v-if="dialog?.row"
            ref="deleteTrigger" label="Удалить запись" color="error" variant="ghost"
            :disabled="submitting" class="mr-auto min-h-11" @click="confirmRemove"
          />
          <UButton label="Сохранить" color="primary" type="submit" :form="formId" :loading="submitting" class="min-h-11" />
        </template>
      </template>
    </UModal>
  </section>
</template>
