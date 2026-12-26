<script setup lang="ts">
import type { TableColumn } from '@nuxt/ui'
import type { Command } from '#shared/commands'
import type { FieldValue } from '#shared/fields'
import { formatCell } from '#shared/format'
import type { Catalog, CollectionMeta, FieldMeta, QueryResult, RecordRow } from '#shared/model'
import { hiddenPreviewFields, selectRecordLabels, transferLabel } from '#shared/record-labels'
import type { WidgetSource } from '#shared/widgets'
import { RequestError } from '~/composables/useNoteApi'
import { formatRecordReference } from '~/utils/recordLabels'
import { eventRecordPreview, hasRecordValue, mobilePreviewFields, mobileRecordPreview, previewFields, tablePreviewFields } from '~/utils/recordPreview'

const props = defineProps<{
  collection: CollectionMeta
  catalog: Catalog
  revision: number
  timeZone: string
  currency: string
  widgetSource?: { title: string, query: WidgetSource }
  addButton?: HTMLElement
  requestedRecordId?: string
}>()

const emit = defineEmits<{ changed: [], clearSource: [], requestedClosed: [] }>()
const api = useNoteApi()
const formId = useId()
const desktopQuery = import.meta.client ? window.matchMedia('(min-width: 768px)') : undefined
const desktop = ref(desktopQuery?.matches ?? false)
const pageSize = 30
const tableFieldLimit = 5
const rows = shallowRef<RecordRow[]>([])
const plannedIds = shallowRef(new Set<string>())
const hasLoaded = ref(false)
const hasMore = ref(false)
const loading = ref<'replace' | 'append'>()
const loadError = ref('')
const openError = ref('')
const fields = computed(() => props.catalog.fields.filter(field => field.collectionId === props.collection.id))
const selection = computed(() => fields.value.map(field => ({ key: field.id, field: { fieldId: field.id } })))
const storedFields = computed(() => fields.value.filter(field => !field.computed))
const hiddenFields = computed(() => hiddenPreviewFields(props.catalog))
const visibleFields = computed(() => storedFields.value.filter(field => !hiddenFields.value.has(field.id)))
const computedFields = computed(() => fields.value.filter(field => field.computed && !hiddenFields.value.has(field.id)))
const linkedTitles = computed(() => {
  const allFields = new Map(props.catalog.fields.map(field => [field.id, field]))
  return new Map(props.catalog.collections.map(collection => [
    collection.id, collection.titleFieldId ? allFields.get(collection.titleFieldId) : undefined,
  ]))
})
const usefulFields = computed(() => previewFields(visibleFields.value, rows.value, props.collection.titleFieldId))
const event = computed(() => props.collection.event)
const eventDateFieldId = computed(() => event.value?.dateFieldId)
const directions = computed(() => new Map(rows.value.flatMap((row) => {
  const direction = transferLabel(row, event.value?.transfer)
  return direction ? [[row.id, direction] as const] : []
})))
const visibleTableFields = computed(() => tablePreviewFields(usefulFields.value,
  tableFieldLimit - computedFields.value.length, event.value, directions.value.size > 0))
const tableFields = computed(() => [...visibleTableFields.value, ...computedFields.value])
const cards = computed(() => {
  const labelById = event.value ? selectRecordLabels(rows.value, visibleFields.value, props.collection.titleFieldId, event.value.labelFieldId) : undefined
  const mobileFields = mobilePreviewFields(usefulFields.value, rows.value)
  return rows.value.map((row) => {
    const text = directions.value.get(row.id) ?? labelById?.get(row.id)?.text
    const { title, facts } = event.value ? eventRecordPreview(row, usefulFields.value, event.value, !!text)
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
      computedFacts: computedFields.value.map(field => ({ id: field.id, name: field.name, value: display(row, field) })),
    }
  })
})
type Sort = { key: string, direction: 'asc' | 'desc' }
const initialSort: Sort = { key: 'createdAt', direction: 'desc' }
const sort = shallowRef<Sort>(initialSort)
const tableSorting = computed(() => [{ id: sort.value.key, desc: sort.value.direction === 'desc' }])
const columns = computed<TableColumn<RecordRow>[]>(() => [
  ...(visibleTableFields.value.length ? [] : [{ id: 'record', header: 'Запись' }]),
  ...tableFields.value.map(field => ({
    id: field.id,
    header: field.name,
    enableSorting: !field.computed,
    accessorFn: (row: RecordRow) => row[field.id],
    meta: field.computed ? { class: { td: 'text-end tabular-nums' } } : undefined,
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
let nextOffset = 0
let refreshAt = Infinity
const scheduleRows = useTimeBoundary(refresh)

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
  if (append && loading.value) return
  rowRequest?.abort()
  const controller = new AbortController()
  rowRequest = controller
  loading.value = append ? 'append' : 'replace'
  loadError.value = ''
  const offset = append ? nextOffset : 0
  const wanted = mode === 'refresh' ? Math.max(pageSize, nextOffset) : pageSize
  const select = selection.value
  const collectionId = props.collection.id
  const source = props.widgetSource?.query
  const orderBy = [sort.value]
  try {
    const fetched: RecordRow[] = []
    const fetchedPlans = new Set<string>()
    let deadline = append ? refreshAt : Infinity
    while (fetched.length <= wanted) {
      const limit = Math.min(1000, wanted + 1 - fetched.length)
      const response = await api<QueryResult>('/query', {
        method: 'POST', signal: controller.signal,
        body: {
          ...source, collectionId, select, orderBy, offset: offset + fetched.length, limit,
        },
      })
      if (controller.signal.aborted) return
      if (!response.rows.every(isRecord)) throw new Error('Не удалось прочитать записи.')
      fetched.push(...response.rows)
      for (const id of response.plannedIds ?? []) fetchedPlans.add(id)
      deadline = Math.min(deadline, timeBoundary(response))
      if (response.rows.length < limit) break
    }
    const page = fetched.slice(0, wanted)
    const existing = append ? rows.value : []
    const visiblePlans = new Set(append ? plannedIds.value : [])
    for (const row of page) {
      if (fetchedPlans.has(row.id)) visiblePlans.add(row.id)
      else visiblePlans.delete(row.id)
    }
    rows.value = [...new Map([...existing, ...page].map(row => [row.id, row])).values()]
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
  void loadRows()
}

function changeSort(key: string, direction: Sort['direction']) {
  if (key === sort.value.key && direction === sort.value.direction) return
  if (key !== 'createdAt' && !storedFields.value.some(field => field.id === key)) return
  sort.value = { key, direction }
  void loadRows('first-page')
}

function openAdd(event: Event) { openDialog(event) }

defineExpose({ changeSort, openAdd })

function toggleSort(key: string) {
  changeSort(key, sort.value.key === key && sort.value.direction === 'asc' ? 'desc' : 'asc')
}

type Dialog = { row?: RecordRow, catalog: Catalog, fields: FieldMeta[], collectionId: string, title: string }
const dialog = shallowRef<Dialog>()
const confirming = ref(false)
const submitting = ref(false)
const submitError = ref('')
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
    row, catalog: props.catalog, fields: storedFields.value, collectionId: props.collection.id,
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
    if (error instanceof RequestError && error.status === 409) {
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
onScopeDispose(() => {
  disposed = true
  desktopQuery?.removeEventListener('change', resize)
  rowRequest?.abort()
  openRequest?.abort()
})

watch([
  () => props.collection.id, () => props.widgetSource, () => props.revision, () => props.catalog.schemaVersion, () => props.timeZone,
], ([collectionId, source], [priorId, priorSource]) => {
  if (collectionId !== priorId) {
    rows.value = []
    plannedIds.value = new Set()
    nextOffset = 0
    hasMore.value = false
    hasLoaded.value = false
    sort.value = initialSort
    closeDialog()
  }
  else if (sort.value.key !== 'createdAt' && !storedFields.value.some(field => field.id === sort.value.key)) {
    sort.value = initialSort
  }
  if (collectionId !== priorId || source !== priorSource) {
    refreshAt = Infinity
    scheduleRows()
    void loadRows('first-page')
  }
  else refresh()
}, { immediate: true })

watch([() => props.requestedRecordId, () => props.collection.id], () => { void openRequestedRecord() }, { immediate: true })
watch(dialog, (current, previous) => {
  if (!current && previous?.row && previous.row.id === props.requestedRecordId) emit('requestedClosed')
})
</script>

<template>
  <section class="min-w-0 space-y-3" data-testid="records" aria-label="Записи">
    <div v-if="widgetSource" data-testid="widget-filters" class="flex min-w-0 flex-wrap items-center justify-between gap-x-3">
      <p class="min-w-0 text-sm wrap-anywhere text-muted">Фильтры виджета «{{ widgetSource.title }}»</p>
      <UButton
        label="Сбросить фильтры" icon="i-lucide-x" color="neutral" variant="ghost"
        @click="emit('clearSource')"
      />
    </div>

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

    <div v-if="!hasLoaded && !loadError" class="space-y-2" role="status" aria-label="Загрузка записей">
      <USkeleton class="h-12 w-full rounded-[14px]" />
      <USkeleton class="h-12 w-full rounded-[14px]" />
    </div>

    <p v-else-if="hasLoaded && !rows.length" class="py-4 text-sm text-muted">
      {{ widgetSource ? 'По фильтрам виджета записей нет.' : emptyExample }}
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
      :ui="{ th: 'px-1 py-1', td: 'max-w-72 px-3 py-1 text-default whitespace-normal wrap-anywhere' }"
      class="w-full min-w-0 max-w-full"
      @select="(event, row) => openDialog(event, row.original)"
    >
      <template v-for="field in tableFields" :key="field.id" #[`${field.id}-header`]>
        <span v-if="field.computed" class="flex min-h-11 items-center justify-end px-2 text-end font-semibold wrap-anywhere whitespace-normal">
          {{ field.name }}
        </span>
        <UButton
          v-else
          :label="field.name"
          :trailing-icon="sort.key === field.id ? sort.direction === 'asc' ? 'i-lucide-arrow-up' : 'i-lucide-arrow-down' : undefined"
          :aria-pressed="sort.key === field.id"
          color="neutral" variant="ghost" class="min-h-11 min-w-11 px-2 font-semibold whitespace-nowrap"
          :ui="{ trailingIcon: 'size-3.5 text-muted' }"
          @click="toggleSort(field.id)"
        />
      </template>
      <template v-for="(field, index) in tableFields" :key="field.id" #[`${field.id}-cell`]="{ row }">
        <UButton
          v-if="index === 0 && !field.computed"
          data-testid="record-actions"
          aria-label="Изменить запись"
          :aria-description="isPlannedDate(row.original, field.id) ? `${display(row.original, field)} · План` : undefined"
          tabindex="-1"
          color="neutral"
          variant="link"
          class="min-h-11 min-w-11 p-0 text-start text-default"
          @click="openDialog($event, row.original)"
        >
          {{ hasRecordValue(row.original[field.id]) ? displayTableCell(row.original, field) : '—' }}
          <PlannedMark v-if="isPlannedDate(row.original, field.id)" />
        </UButton>
        <template v-else>
          {{ field.computed || hasRecordValue(row.original[field.id]) ? displayTableCell(row.original, field) : '' }}
          <PlannedMark v-if="isPlannedDate(row.original, field.id)" class="ms-1" />
        </template>
      </template>
      <template #record-cell="{ row }">
        <UButton
          data-testid="record-actions" aria-label="Изменить запись" tabindex="-1"
          variant="link" color="neutral" class="min-h-11 min-w-11 p-0 text-default"
          @click="openDialog($event, row.original)"
        >Запись</UButton>
      </template>
    </UTable>

    <div v-else-if="rows.length" class="divide-y divide-default">
      <UButton
        v-for="{ row, title, titlePlanned, number, facts, computedFacts } in cards" :key="row.id"
        data-testid="record" aria-label="Изменить запись"
        :aria-description="[titlePlanned ? `${title} · План` : title, number, ...facts.map(fact => fact.planned ? `${fact.value} · План` : fact.value), ...computedFacts.map(fact => `${fact.name}: ${fact.value}`)].filter(Boolean).join(', ')"
        color="neutral" variant="ghost"
        class="flex min-h-11 w-full flex-col items-stretch justify-center gap-1 rounded-none px-2 py-2 text-start font-normal text-default whitespace-nowrap"
        @click="openDialog($event, row)"
      >
        <span v-if="event" class="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
          <span class="min-w-0 font-medium wrap-anywhere whitespace-normal">
            {{ title }}
            <PlannedMark v-if="titlePlanned" class="ms-1" />
          </span>
          <span v-if="facts.length" class="ms-auto flex min-w-0 flex-wrap items-baseline justify-end gap-x-3 gap-y-1 text-end text-muted tabular-nums">
            <FormattedValue v-for="fact in facts" :key="fact.id" :value="fact.value">
              <PlannedMark v-if="fact.planned" class="ms-1" />
            </FormattedValue>
          </span>
        </span>
        <span v-else class="flex min-w-0 items-center gap-3">
          <span class="flex min-w-0 flex-1 items-center gap-1 font-medium">
            <span class="truncate">{{ title }}</span>
            <PlannedMark v-if="titlePlanned" />
          </span>
          <span v-if="number" class="flex max-w-[80%] shrink-0 text-end tabular-nums">
            <FormattedValue :value="number" />
          </span>
          <span v-else-if="facts.length" class="flex max-w-[65%] shrink-0 items-center gap-3 text-end tabular-nums">
            <span v-for="fact in facts" :key="fact.id" class="flex min-w-0 items-center gap-1">
              <span class="truncate">{{ fact.value }}</span>
              <PlannedMark v-if="fact.planned" />
            </span>
          </span>
        </span>
        <span v-if="number && facts.length" class="flex flex-wrap justify-end gap-x-3 text-end text-muted">
          <span v-for="fact in facts" :key="fact.id" class="inline-flex min-w-0 items-center gap-1">
            <FormattedValue :value="fact.value" />
            <PlannedMark v-if="fact.planned" />
          </span>
        </span>
        <span v-if="computedFacts.length" class="grid grid-cols-[minmax(0,1fr)_minmax(0,1.8fr)] gap-x-3 gap-y-1 wrap-anywhere whitespace-normal">
          <template v-for="fact in computedFacts" :key="fact.id">
            <span class="text-muted">{{ fact.name }}</span>
            <FormattedValue :value="fact.value" class="text-end tabular-nums" />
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
          :form-id="formId" :catalog="dialog.catalog" :fields="dialog.fields" :row="dialog.row"
          :time-zone="timeZone" :currency="currency" :disabled="submitting"
          @submit="save"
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
