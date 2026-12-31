<script setup lang="ts">
import { formatCell } from '#shared/format'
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
  timeZone: string
  currency: string
  widgetSource?: TableSource
  addButton?: HTMLElement
  requestedRecordId?: string
}>()

const emit = defineEmits<{ changed: [], clearSource: [], recordClosed: [] }>()
const { vChatNumber } = useChatHighlights()
const recordDialog = useTemplateRef('recordDialog')
const filterId = useId()
const filterOpen = ref(false)
const searchInput = useTemplateRef('searchInput')
const recordsRoot = useTemplateRef('recordsRoot')
const tableWidth = ref(Infinity)
const measureCell = shallowRef<(value: string) => number>()
const desktopQuery = import.meta.client ? window.matchMedia('(min-width: 768px)') : undefined
const desktop = ref(desktopQuery?.matches ?? false)
const tableLayout = computed(() => desktop.value ? { width: tableWidth.value, measure: measureCell.value } : undefined)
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
  search, from, to, filterActive, filterError, storedFields, eventDateFieldId, sort, changeSort,
} = page
const preview = useRecordPreview(props, page)
const { computedFields, recordTitle } = preview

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
const emptyExample = computed(() => {
  const name = props.collection.name
  const text = storedFields.value.find(field => field.type === 'text')
  if (text) return `«Добавь запись „Первая запись“ в „${name}“»`
  if (storedFields.value.some(field => field.type === 'date')) return `«Добавь запись в „${name}“ с сегодняшней датой»`
  return `«Добавь запись в „${name}“»`
})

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

function dialogState(opener: HTMLElement | null, row?: RecordRow): RecordDialogState {
  return {
    row, catalog: props.catalog, fields: storedFields.value, calculations: computedFields.value, collectionId: props.collection.id,
    title: row ? recordTitle(row) : 'Запись', opener,
  }
}

function openDialog(event?: Event, row?: RecordRow) {
  openRequest?.abort()
  openError.value = ''
  dialog.value = dialogState(event?.currentTarget instanceof HTMLElement ? event.currentTarget : null, row)
}

watch([() => props.revision, () => props.catalog.schemaVersion], async (_, __, onCleanup) => {
  const opened = dialog.value
  if (!opened) return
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

    <CollectionRecordList
      v-else-if="rows.length"
      :collection="collection" :page="page" :preview="preview" :table-layout="tableLayout"
      @open="openDialog" @sort="changeSort"
    />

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

    <CollectionRecordDialog
      ref="recordDialog" v-model="dialog" :collection-id="collection.id" :add-button="addButton" :time-zone="timeZone" :currency="currency"
      :load-record="loadRecord" @changed="changed" @conflict="refresh"
    />
  </section>
</template>
