<script setup lang="ts">
import type { TableColumn } from '@nuxt/ui'
import type { CollectionMeta, FieldMeta, RecordRow } from '#shared/model'
import type { Query } from '#shared/query'
import { selectRecordLabels } from '#shared/record-labels'
import { fitCollectionColumns, isDateField } from '~/utils/collectionColumns'
import { eventRecordPreview, hasRecordValue, mobilePreviewFields, mobileRecordPreview, tablePreviewFields } from '~/utils/recordPreview'

type Sort = Query['orderBy'][number]
const props = defineProps<{
  collection: CollectionMeta
  page: Pick<ReturnType<typeof useCollectionRows>, 'rows' | 'plannedIds' | 'defaultDateFieldId' | 'sort' | 'partFields'>
  preview: ReturnType<typeof useRecordPreview>
  tableLayout?: { width: number, measure?: (value: string) => number }
}>()

const emit = defineEmits<{ open: [event: Event, row: RecordRow], sort: [key: string, direction: Sort['direction']] }>()
const { rows, plannedIds, defaultDateFieldId, sort, partFields } = props.page
const isPart = (field: FieldMeta) => partFields.value.some(part => part.id === field.id)
const { usefulFields, computedFields, directions, display } = props.preview
const { vChatRow, vChatNumber } = useChatHighlights()
const event = computed(() => props.collection.event)
const tableFieldLimit = 5
const visibleTableFields = computed(() => tablePreviewFields(usefulFields.value,
  tableFieldLimit - computedFields.value.length - partFields.value.length, { ...event.value, dateFieldId: defaultDateFieldId.value }, directions.value.size > 0))
const tableFields = computed(() => {
  const stored = visibleTableFields.value
  const fields = [...stored, ...computedFields.value]
  if (partFields.value.length) {
    const first = stored[0]
    const beforeText = !first || (first.type === 'text' && first.id !== props.collection.titleFieldId)
    fields.splice(beforeText ? 0 : 1, 0, ...partFields.value)
    fields.splice(tableFieldLimit)
  }
  const columns = fields.map(field => ({ field, width: minimumColumnWidth(field, field === stored[0]) }))
  return fitCollectionColumns(columns, props.tableLayout?.width ?? Infinity, event.value)
})
const cards = computed(() => {
  const mobileFields = mobilePreviewFields(usefulFields.value, rows.value)
  const labelById = event.value ? selectRecordLabels(rows.value, mobileFields, props.collection.titleFieldId, event.value.labelFieldId) : undefined
  return rows.value.map((row) => {
    const text = directions.value.get(row.id) ?? labelById?.get(row.id)?.text
    const { title, facts } = event.value ? eventRecordPreview(row, mobileFields, event.value, !!text)
      : mobileRecordPreview(row, mobileFields, props.collection.titleFieldId)
    const parts = partFields.value.flatMap(field => row[field.id] ? [String(row[field.id])] : []).join(' · ')
    const formattedFacts = facts.filter(field => !parts || field.type !== 'text').map(field => ({
      id: field.id, value: display(row, field), type: field.type, planned: isPlannedDate(row, field.id),
    }))
    const wideNumber = !event.value ? formattedFacts.find(fact =>
      (fact.type === 'money' || fact.type === 'decimal' || fact.type === 'integer') && fact.value.length >= 20)
      : undefined
    return {
      row, parts,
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
const openerField = computed(() => tableFields.value.find(field => !field.computed && !isPart(field)))
const tableSorting = computed(() => [{ id: sort.value.key, desc: sort.value.direction === 'desc' }])
const columns = computed<TableColumn<RecordRow>[]>(() => [
  ...(openerField.value ? [] : [{ id: 'record', header: 'Запись' }]),
  ...tableFields.value.map(field => ({
    id: field.id,
    header: field.name,
    enableSorting: !field.computed && !isPart(field),
    accessorFn: (row: RecordRow) => row[field.id],
    meta: { class: { td: isNumericField(field) ? 'max-w-none text-end tabular-nums' : isDateField(field) ? 'max-w-none' : undefined } },
  })),
])

function isPlannedDate(row: RecordRow, fieldId: string) {
  return fieldId === event.value?.dateFieldId && plannedIds.value.has(row.id)
}

function displayTableCell(row: RecordRow, field: FieldMeta) {
  const direction = field.id === event.value?.transfer?.fromFieldId ? directions.value.get(row.id) : undefined
  return direction ?? display(row, field)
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
    const textWidth = props.tableLayout?.measure?.(text) ?? text.length * 8
    width = Math.max(width, textWidth + 26 + (isPlannedDate(row, field.id) ? 20 : 0))
  }
  return width
}

function toggleSort(key: string) {
  emit('sort', key, sort.value.key === key && sort.value.direction === 'asc' ? 'desc' : 'asc')
}
</script>

<template>
  <UTable
    v-if="tableLayout"
    :data="rows"
    :columns="columns"
    :sorting="tableSorting"
    :sorting-options="{ manualSorting: true }"
    :get-row-id="row => row.id"
    :caption="`Записи: ${collection.name}`"
    :meta="{ class: { tr: 'cursor-pointer' } }"
    :ui="{ th: 'px-1 py-1 whitespace-normal', td: 'max-w-72 px-3 py-1 text-default whitespace-normal wrap-anywhere' }"
    class="w-full min-w-0 max-w-full"
    @select="(event, row) => emit('open', event, row.original)"
  >
    <template v-for="field in tableFields" :key="field.id" #[`${field.id}-header`]>
      <span
        v-if="field.computed || isPart(field)" class="flex min-h-11 items-center px-2 font-semibold wrap-anywhere whitespace-normal"
        :class="field.computed ? 'justify-end text-end' : 'text-start'"
      >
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
    <template v-for="field in tableFields" :key="field.id" #[`${field.id}-cell`]="{ row }">
      <UButton
        v-if="field === openerField"
        v-chat-row:tr="row.original"
        data-testid="record-actions"
        aria-label="Изменить запись"
        :aria-description="isPlannedDate(row.original, field.id) ? `${display(row.original, field)} · План` : undefined"
        tabindex="-1"
        color="neutral"
        variant="link"
        class="min-h-11 min-w-11 p-0 text-start text-default"
        :class="isSingleLineValue(row.original, field) ? 'whitespace-nowrap wrap-normal' : 'whitespace-normal wrap-anywhere'"
        @click="emit('open', $event, row.original)"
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
        @click="emit('open', $event, row.original)"
      >Запись</UButton>
    </template>
  </UTable>

  <div v-else class="divide-y divide-default">
    <UButton
      v-for="{ row, title, titlePlanned, number, facts, computedFacts, parts } in cards" :key="row.id"
      v-chat-row="row"
      data-testid="record" aria-label="Изменить запись"
      :aria-description="[titlePlanned ? `${title} · План` : title, parts, number, ...facts.map(fact => fact.planned ? `${fact.value} · План` : fact.value), ...computedFacts.map(fact => `${fact.name}: ${fact.value}`)].filter(Boolean).join(', ')"
      color="neutral" variant="ghost"
      class="flex min-h-11 w-full flex-col items-stretch justify-center gap-1 rounded-none px-2 py-2 text-start font-normal text-default whitespace-nowrap"
      @click="emit('open', $event, row)"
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
      <span v-if="parts" class="line-clamp-2 text-muted wrap-anywhere whitespace-normal">{{ parts }}</span>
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
</template>
