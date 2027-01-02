<script setup lang="ts">
import { tableDesktopMedia } from '~/utils/collectionColumns'
import { formattedTotals, recordCount } from '~/utils/tableTotals'
import type { Catalog, CollectionMeta, FieldMeta, RecordRow } from '#shared/model'
import type { TableSource } from '~/utils/widget-render'
import CollectionRecordDialog, { type RecordDialogState } from './CollectionRecordDialog.vue'
import CollectionRecordList from './CollectionRecordList.vue'
import { recordErrorText, useCollectionRows } from '~/composables/useCollectionRows'

const props = defineProps<{
  collection: CollectionMeta
  catalog: Catalog
  fields: FieldMeta[]
  revision: number
  refreshCatalog: () => Promise<void>
  timeZone: string
  currency: string
  widgetSource?: TableSource
  addButton?: HTMLElement
  requestedRecordId?: string
}>()

const emit = defineEmits<{ changed: [], clearSource: [], recordClosed: [] }>()
const { vChatNumber } = useChatHighlights()
const recordDialog = useTemplateRef('recordDialog')
const list = useTemplateRef('list')
const filterId = useId()
const filterOpen = ref(false)
const filters = useTemplateRef('filters')
const invalid = ref(false)
const recordsRoot = useTemplateRef('recordsRoot')
const tableWidth = ref(Infinity)
const measureCell = shallowRef<(value: string) => number>()
const desktopQuery = import.meta.client ? window.matchMedia(tableDesktopMedia) : undefined
const desktop = ref(desktopQuery?.matches ?? false)
const tableLayout = computed(() => desktop.value ? { width: tableWidth.value - 36, measure: measureCell.value } : undefined)
const dialog = shallowRef<RecordDialogState>()
const openError = ref('')
let openRequest: AbortController | undefined
let tableObserver: ResizeObserver | undefined
let filterOpener: HTMLElement | undefined
let disposed = false

watch(() => props.collection.id, () => {
  filterOpen.value = false
  filterOpener = undefined
}, { flush: 'sync' })
const page = useCollectionRows(props)
const {
  rows, totals, hasLoaded, hasMore, loading, loadError, loadRows, loadRecord, refresh,
  search, conditions, groupBy, groups, filterActive, filterError, storedFields, partFields, sort, changeSort,
} = page
const preview = useRecordPreview(props, page, tableLayout)
const { recordTitle } = preview
const save = useTablePlan(props.refreshCatalog)
const selection = useRecordSelection(props, page, finishEdit)
const { selecting, selected, toggle: selectRecords } = selection
const allFields = computed(() => [...props.fields, ...partFields.value])
const columns = useTableColumns(props, allFields, preview.automatic, save)
const formatTotals = computed(() => formattedTotals(props.catalog.fields, props.widgetSource?.tableFilter?.metric))
const totalSums = computed(() => formatTotals.value(totals.value))

watch(() => props.widgetSource, (source) => {
  if (source) filters.value?.clearSavedSource()
})

function changeGroup(id?: string) { groupBy.value = id }

function openColumns(anchor?: HTMLElement) { columns.open(undefined, anchor) }

function clearSource() {
  if (props.widgetSource) emit('clearSource')
}

const emptyExample = computed(() => {
  const name = props.collection.name
  const text = storedFields.value.find(field => field.type === 'text')
  if (text) return `«Добавь запись „Первая запись“ в „${name}“»`
  if (storedFields.value.some(field => field.type === 'date')) return `«Добавь запись в „${name}“ с сегодняшней датой»`
  return `«Добавь запись в „${name}“»`
})

function finishEdit() { return list.value?.finishEdit() ?? true }

async function openAdd(event: Event) {
  if (await finishEdit()) openDialog(event)
}

function closeFilter() {
  filterOpen.value = false
  filterOpener?.focus()
}

function toggleFilter(event: Event) {
  if (filterOpen.value) return closeFilter()
  filterOpen.value = true
  if (event.currentTarget instanceof HTMLElement) filterOpener = event.currentTarget
  filters.value?.focusSearch()
}

defineExpose({ finishEdit, selecting, selectRecords, groupBy, changeGroup, openColumns, sort, changeSort, openAdd, filterId, filterOpen, filterActive, toggleFilter })

function dialogState(opener: HTMLElement | null, row?: RecordRow): RecordDialogState {
  return {
    row, files: row && page.files.value.get(row.id), catalog: props.catalog, collectionId: props.collection.id,
    fields: columns.ordered.value.filter(field => field.collectionId === props.collection.id && !field.computed),
    calculations: columns.ordered.value.filter(field => field.computed),
    title: row ? recordTitle(row) : 'Запись', opener,
  }
}

function copyRecord(row: RecordRow) {
  const opener = recordsRoot.value?.querySelector<HTMLElement>(`[data-record-id="${row.id}"] [data-testid="record-actions"], [data-testid="record"][data-record-id="${row.id}"]`)
  selection.clear()
  dialog.value = { ...dialogState(opener ?? null), copy: row, title: 'Копия записи' }
}

function openDialog(event?: Event, row?: RecordRow) {
  openRequest?.abort()
  openError.value = ''
  dialog.value = dialogState(event?.currentTarget instanceof HTMLElement ? event.currentTarget : null, row)
}

watch([() => props.revision, () => props.catalog.schemaVersion], async (_, __, onCleanup) => {
  const opened = dialog.value
  if (!opened || opened.copy) return
  const controller = new AbortController()
  onCleanup(() => controller.abort())
  try {
    const row = opened.row && await loadRecord(opened.row.id, controller.signal)
    if (!controller.signal.aborted && dialog.value === opened) recordDialog.value?.refresh(dialogState(opened.opener, row))
  }
  catch (error) {
    if (!controller.signal.aborted && dialog.value === opened) recordDialog.value?.refreshError(recordErrorText(error))
  }
})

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
    const record = await loadRecord(id, controller.signal)
    if (record && !controller.signal.aborted) openDialog(undefined, record)
  }
  catch (error) {
    if (!controller.signal.aborted) openError.value = recordErrorText(error)
  }
}

function changed() {
  refresh()
  emit('changed')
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
  openRequest?.abort()
})

watch([() => props.requestedRecordId, () => props.collection.id], ([id], [previous]) => {
  if (!id && previous && dialog.value?.row?.id === previous) dialog.value = undefined
  void openRequestedRecord()
}, { immediate: true })
watch(dialog, (open) => {
  if (!open && props.requestedRecordId) emit('recordClosed')
})
</script>

<template>
  <section ref="recordsRoot" class="min-w-0 space-y-3 text-sm" data-testid="records" aria-label="Записи">
    <TableFilters
      :id="filterId" ref="filters" v-model:open="filterOpen" v-model:search="search"
      v-model:conditions="conditions" v-model:group-by="groupBy" :fields="storedFields" :collection="collection"
      :catalog="catalog" :currency="currency" :time-zone="timeZone" :source-title="widgetSource?.query ? widgetSource.title : undefined"
      :revision="revision" :save="save" @invalid-change="invalid = $event" @close="closeFilter" @clear-source="clearSource"
    />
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

    <p v-else-if="hasLoaded && !rows.length && !groups.length" class="py-4 text-sm text-muted">
      {{ filterActive ? 'По этому отбору записей нет.' : widgetSource?.query ? 'По фильтрам виджета записей нет.' : emptyExample }}
    </p>

    <CollectionRecordList
      v-else-if="rows.length || groups.length" ref="list"
      :collection="collection" :page="page" :preview="preview" :desktop="desktop" :columns="columns" :format-totals="formatTotals"
      :catalog="catalog" :currency="currency" :time-zone="timeZone" :refresh-catalog="refreshCatalog"
      :selecting="selecting" :selected="selected" @select="selectRecords"
      @open="openDialog" @changed="changed" @filter="filters?.openCondition($event)"
    />

    <div v-if="hasMore && rows.length" class="flex justify-center pt-1">
      <UButton
        label="Загрузить ещё" color="neutral" variant="ghost"
        :loading="loading === 'append'" :disabled="loading === 'replace' || !!loadError"
        class="min-h-11" @click="loadRows('append')"
      />
    </div>

    <div
      v-if="filterActive && totals && !invalid && !filterError" role="status" data-testid="table-filter-totals"
      class="flex min-w-0 items-baseline gap-3 border-t border-default pt-2 whitespace-nowrap"
    >
      <span v-chat-number="{ snapshot: totals, value: totals.count }" class="shrink-0 text-muted">{{ recordCount(totals.count) }}</span>
      <div
        v-if="totalSums.length" tabindex="0" role="group" aria-label="Суммы по полям"
        class="ms-auto flex min-w-0 gap-4 overflow-x-auto overscroll-x-contain tabular-nums"
      >
        <span v-for="sum in totalSums" :key="sum.key" class="shrink-0">
          <span v-if="sum.name" class="text-muted">{{ sum.name }}&nbsp;</span><span v-chat-number="{ snapshot: totals, value: sum.value }">{{ sum.value }}</span>
        </span>
      </div>
    </div>

    <Teleport v-if="selecting" to="#record-selection">
      <RecordBatchActions
        :selection="selection" :collection="collection" :catalog="catalog" :fields="columns.ordered.value"
        :title-id="columns.titleId.value" :time-zone="timeZone" :currency="currency" :load-record="loadRecord"
        :refresh-catalog="refreshCatalog" :blocked="!!loadError" @done="changed" @copy="copyRecord"
      />
    </Teleport>
    <TableColumns :columns="columns" :desktop="desktop" />
    <CollectionRecordDialog
      ref="recordDialog" v-model="dialog" :collection-id="collection.id" :add-button="addButton" :time-zone="timeZone" :currency="currency"
      :load-record="loadRecord" @changed="changed" @conflict="refresh"
    />
  </section>
</template>
