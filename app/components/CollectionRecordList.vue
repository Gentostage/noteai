<script setup lang="ts">
import type { Catalog, CollectionMeta, FieldMeta, RecordRow, TableGroup } from '#shared/model'
import { selectRecordLabels } from '#shared/record-labels'
import { isNumericField, isSingleLineValue } from '~/composables/useRecordPreview'
import { eventRecordPreview, hasRecordValue, mobilePreviewFields, mobileRecordPreview } from '~/utils/recordPreview'
import type { formattedTotals } from '~/utils/tableTotals'

const props = defineProps<{
  collection: CollectionMeta
  catalog: Catalog
  page: ReturnType<typeof useCollectionRows>
  preview: ReturnType<typeof useRecordPreview>
  columns: ReturnType<typeof useTableColumns>
  formatTotals: ReturnType<typeof formattedTotals>
  desktop: boolean
  selecting: boolean
  selected: ReadonlyMap<string, RecordRow>
  timeZone: string
  currency: string
  refreshCatalog: () => Promise<void>
}>()
const emit = defineEmits<{ select: [row: RecordRow], open: [event: Event, row: RecordRow], changed: [], filter: [field: FieldMeta] }>()
const { rows, files, sort, partFields, groups, groupBy, visibleCollapsed, changeSort, toggleGroup } = props.page
const { recordTitle, usefulFields, computedFields, directions, display, isPlannedDate, displayTableCell } = props.preview
const { vChatRow, vChatNumber } = useChatHighlights()
const { active, fields, title, editable, activate, finish, cancel } = useTableCell(props, () => emit('changed'))
const { configured } = props.columns
const event = computed(() => props.collection.event)
const colors = computed(() => new Map(props.catalog.options.map(option => [option.id, option.color])))
const groupField = computed(() => props.catalog.fields.find(field => field.id === groupBy.value))
const batches = computed(() => {
  if (!groups.value.length) return [{ group: undefined, records: rows.value }]
  return groups.value.map(group => ({
    group, records: visibleCollapsed.value.has(group.key) ? [] : rows.value.slice(group.offset, group.offset + group.count),
  }))
})

function groupHeader(group: TableGroup) {
  return {
    group, field: groupField.value, color: colors.value.get(group.key),
    collapsed: visibleCollapsed.value.has(group.key), formatTotals: props.formatTotals,
  }
}

function optionColor(row: RecordRow, field?: FieldMeta) {
  if (field?.type !== 'choice') return
  const value = row[field.id]
  if (value && typeof value === 'object' && 'id' in value) return colors.value.get(value.id)
}

function recordNumber(row: RecordRow, field: Pick<FieldMeta, 'id' | 'type'>, text: string) {
  if (!isNumericField(field)) return
  const value = row[field.id]
  return { snapshot: row, value: value == null || (typeof value === 'object' && 'error' in value) ? undefined : text }
}

// Фиксированная раскладка не даёт длинному значению или редактору
// раздвинуть столбец. Свободное место достаётся столбцам без заданной ширины.
const widths = computed(() => fields.value.map(field => props.columns.width(field.id)))
const tableStyle = computed(() => {
  if (!configured.value) return
  const automatic = widths.value.some(width => !width)
  const minimum = widths.value.reduce<number>((sum, width) => sum + (width ?? 144), 36)
  return { minWidth: minimum + 'px', width: automatic ? '100%' : minimum + 'px' }
})

function cellLabel(row: RecordRow, field: FieldMeta) {
  if (field === title.value) return 'Изменить запись'
  const value = hasRecordValue(row[field.id]) ? displayTableCell(row, field) : 'пусто'
  const label = `${field.name}: ${value}`
  return editable(row, field) ? label : `Открыть запись · ${label}`
}

async function select(event: Event, row: RecordRow, field?: FieldMeta) {
  if (!field || !editable(row, field)) {
    if (active.value && !await finish()) return
    const latest = rows.value.find(item => item.id === row.id)
    if (latest) emit('open', event, latest)
  }
  else await activate(row, field)
}

let hold: { timer: ReturnType<typeof setTimeout>, x: number, y: number } | undefined
let heldId: string | undefined
function release() {
  clearTimeout(hold?.timer)
  hold = undefined
}
function press(event: PointerEvent, row: RecordRow) {
  release()
  heldId = undefined
  if (props.selecting || !event.isPrimary || event.button !== 0 || event.pointerType === 'mouse') return
  const timer = setTimeout(() => {
    heldId = row.id
    emit('select', row)
    release()
  }, 450)
  hold = { timer, x: event.clientX, y: event.clientY }
}
function moved(event: PointerEvent) {
  if (hold && Math.hypot(event.clientX - hold.x, event.clientY - hold.y) > 8) release()
}
function tap(event: MouseEvent, row: RecordRow) {
  if (heldId === row.id && event.detail) {
    heldId = undefined
    return
  }
  if (props.selecting) emit('select', row)
  else emit('open', event, row)
}
onScopeDispose(release)

const cards = computed(() => {
  const ordinary = mobilePreviewFields(usefulFields.value, rows.value)
  const selected = fields.value.filter(field => field.collectionId === props.collection.id && !field.computed)
  const mobileFields = configured.value ? selected : ordinary
  const mainNumber = selected.find(field => field.id !== title.value?.id && isNumericField(field))
  const labelById = event.value && !configured.value
    ? selectRecordLabels(rows.value, mobileFields, props.collection.titleFieldId, event.value.labelFieldId) : undefined
  const parts = configured.value ? fields.value.filter(field => field.collectionId !== props.collection.id) : partFields.value
  const computed = configured.value ? fields.value.filter(field => field.computed) : computedFields.value
  return batches.value.map(({ group, records }) => ({
    group,
    items: records.map((row) => {
      const direction = configured.value ? undefined : directions.value.get(row.id)
      const label = direction ? undefined : labelById?.get(row.id)
      const text = direction ?? label?.text
      const { title: first, facts } = configured.value
        ? { title: title.value, facts: mobileFields.filter(field => field.id !== title.value?.id && hasRecordValue(row[field.id])) }
        : event.value ? eventRecordPreview(row, mobileFields, event.value, !!text)
          : mobileRecordPreview(row, mobileFields, props.collection.titleFieldId)
      const partText = parts.flatMap(field => row[field.id] ? [String(row[field.id])] : []).join(' · ')
      const formatted = facts.filter(field => configured.value || !partText || field.type !== 'text').map(field => ({
        id: field.id, type: field.type, planned: isPlannedDate(row, field.id), color: optionColor(row, field),
        value: configured.value && field.type === 'boolean' ? field.name + ': ' + display(row, field).toLowerCase() : display(row, field),
      }))
      const number = configured.value ? formatted.find(fact => fact.id === mainNumber?.id)
        : !event.value ? formatted.find(fact => isNumericField(fact) && fact.value.length >= 20) : undefined
      return {
        row, parts: partText, color: optionColor(row, label ? mobileFields.find(field => field.id === label.fieldId) : first),
        title: text ?? (first ? display(row, first) : 'Запись'),
        titlePlanned: first && isPlannedDate(row, first.id), number: number?.value,
        facts: formatted.filter(fact => fact !== number && !(configured.value && fact.type === 'boolean' && row[fact.id] === true)),
        description: formatted.map(fact => fact.planned ? `${fact.value} · План` : fact.value),
        computedFacts: computed.map(field => ({
          id: field.id, name: field.name, value: display(row, field), type: field.type,
        })),
      }
    }),
  }))
})

defineExpose({ finishEdit: () => finish() })
</script>

<template>
  <div v-if="desktop || active" class="max-w-full overflow-x-auto overscroll-x-contain">
    <table class="records-table w-full text-start" :class="{ configured, selecting }" :style="tableStyle">
      <caption class="sr-only">Записи: {{ collection.name }}</caption>
      <thead>
        <tr>
          <th aria-hidden="true" class="check-column" />
          <th v-if="!title" scope="col" class="px-2">Запись</th>
          <th
            v-for="(field, index) in fields" :key="field.id" :data-field-id="field.id" scope="col" :aria-label="field.name"
            :style="{ width: widths[index] ? widths[index] + 'px' : undefined }" :class="{ pinned: field === title }"
            :aria-sort="sort.key === field.id ? sort.direction === 'asc' ? 'ascending' : 'descending' : undefined"
          >
            <TableColumnHeader
              :field="field" :columns="columns" :sort="sort" :part="field.collectionId !== collection.id" :group-by="groupBy"
              @sort="changeSort" @filter="emit('filter', $event)" @group="groupBy = $event"
            />
          </th>
        </tr>
      </thead>
      <tbody v-for="{ group, records } in batches" :key="group?.key ?? 'all'">
        <tr v-if="group">
          <th :colspan="fields.length + Number(!title) + 1" scope="rowgroup">
            <TableGroupHeader v-bind="groupHeader(group)" @toggle="toggleGroup(group.key)" />
          </th>
        </tr>
        <tr v-for="row in records" :key="row.id" v-chat-row="row" :data-record-id="row.id" :class="{ chosen: selected.has(row.id) }">
          <td class="check-column">
            <button
              type="button" role="checkbox" :aria-checked="selected.has(row.id)" :aria-label="`Выбрать «${recordTitle(row)}»`"
              class="grid min-h-11 w-full place-items-center outline-primary" @mousedown.prevent @click="emit('select', row)"
            >
              <span class="record-check" aria-hidden="true"><UIcon v-if="selected.has(row.id)" name="i-lucide-check" /></span>
            </button>
          </td>
          <td v-if="!title">
            <button type="button" class="min-h-11 px-2" data-testid="record-actions" aria-label="Изменить запись" @click="select($event, row)">
              Запись <UIcon v-if="files.has(row.id)" name="i-lucide-paperclip" class="size-3.5 text-muted" aria-label="Есть файлы" />
            </button>
          </td>
          <td v-for="field in fields" :key="field.id" :class="{ pinned: field === title, 'text-end tabular-nums': isNumericField(field) }">
            <TableCellEditor
              v-if="active && active.row.id === row.id && active.field.id === field.id"
              :cell="active" :catalog="catalog" :label="display(row, field)" @accept="finish" @cancel="cancel"
            />
            <button
              v-else type="button" :data-cell="field.id" :data-testid="field === title ? 'record-actions' : undefined"
              :aria-label="cellLabel(row, field)" :aria-haspopup="!editable(row, field) ? 'dialog' : undefined"
              :aria-description="isPlannedDate(row, field.id) ? display(row, field) + ' · План' : field === title ? displayTableCell(row, field) : undefined"
              class="flex min-h-11 w-full min-w-0 items-center gap-1.5 rounded-md px-2 py-1.5 text-start outline-primary hover:bg-elevated"
              :class="{ 'font-medium': field === title, 'justify-end text-end': isNumericField(field) }"
              @mousedown="active && $event.preventDefault()" @click="select($event, row, field)"
            >
              <OptionDot :color="optionColor(row, field)" />
              <UIcon v-if="field !== title && field.type === 'boolean' && row[field.id] === true" name="i-lucide-check" class="size-4 text-muted" />
              <span
                v-if="field === title || field.type !== 'boolean'"
                v-chat-number="recordNumber(row, field, displayTableCell(row, field))"
                :class="isSingleLineValue(row, field) ? (configured ? 'min-w-0 wrap-anywhere' : 'whitespace-nowrap') : 'line-clamp-2 min-w-0 wrap-anywhere'"
              >
                <InlineText :text="field.computed || hasRecordValue(row[field.id]) ? displayTableCell(row, field) : field === title ? '—' : ''" />
              </span>
              <UIcon v-if="field === title && files.has(row.id)" name="i-lucide-paperclip" class="size-3.5 shrink-0 text-muted" aria-label="Есть файлы" />
              <PlannedMark v-if="isPlannedDate(row, field.id)" />
            </button>
          </td>
        </tr>
      </tbody>
    </table>
  </div>

  <div v-else class="divide-y divide-default">
    <template v-for="{ group, items } in cards" :key="group?.key ?? 'all'">
      <TableGroupHeader v-if="group" v-bind="groupHeader(group)" @toggle="toggleGroup(group.key)" />
      <UButton
        v-for="{ row, title: heading, titlePlanned, number, facts, computedFacts, parts, color, description } in items" :key="row.id"
        v-chat-row="row"
        data-testid="record" :data-record-id="row.id" :role="selecting ? 'checkbox' : undefined"
        :aria-checked="selecting ? selected.has(row.id) : undefined" :aria-label="selecting ? `Выбрать «${heading}»` : 'Изменить запись'"
        :aria-description="[titlePlanned ? `${heading} · План` : heading, parts, ...description, ...computedFacts.map(fact => `${fact.name}: ${fact.value}`)].filter(Boolean).join(', ')"
        color="neutral" variant="ghost"
        class="flex min-h-11 w-full flex-col items-stretch justify-center gap-1 rounded-none px-2 py-2 text-start font-normal text-default whitespace-nowrap"
        :class="['record-card', { choosing: selecting, chosen: selected.has(row.id) }]"
        @pointerdown="press($event, row)" @pointermove="moved" @pointercancel="release" @pointerup="release" @pointerleave="release"
        @contextmenu.prevent @click="tap($event, row)"
      >
        <span v-if="selecting" class="record-check" aria-hidden="true"><UIcon v-if="selected.has(row.id)" name="i-lucide-check" /></span>
        <template v-if="configured">
          <span class="flex min-w-0 items-center gap-2 font-semibold whitespace-normal">
            <OptionDot :color="color" />
            <InlineText :text="heading" class="line-clamp-2 min-w-0 wrap-anywhere" />
            <UIcon v-if="files.has(row.id)" name="i-lucide-paperclip" class="size-3.5 shrink-0 text-muted" aria-label="Есть файлы" />
            <PlannedMark v-if="titlePlanned" />
            <FormattedValue v-if="number" v-chat-number="{ snapshot: row, value: number }" :value="number" class="ms-auto text-end tabular-nums" />
          </span>
          <span v-if="facts.length" class="flex min-w-0 flex-wrap gap-x-3 gap-y-1 text-xs text-muted">
            <span v-for="fact in facts" :key="fact.id" class="flex min-w-0 items-center gap-1">
              <OptionDot :color="fact.color" />
              <span v-chat-number="recordNumber(row, fact, fact.value)" class="truncate">{{ fact.value }}</span>
              <PlannedMark v-if="fact.planned" />
            </span>
          </span>
        </template>
        <span v-else-if="event" class="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
          <span class="min-w-0 font-medium wrap-anywhere whitespace-normal">
            <OptionDot :color="color" />
            <InlineText :text="heading" />
            <UIcon v-if="files.has(row.id)" name="i-lucide-paperclip" class="ms-1 size-3.5 align-middle text-muted" aria-label="Есть файлы" />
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
            <OptionDot :color="color" />
            <InlineText :text="heading" class="truncate" />
            <UIcon v-if="files.has(row.id)" name="i-lucide-paperclip" class="size-3.5 shrink-0 text-muted" aria-label="Есть файлы" />
            <PlannedMark v-if="titlePlanned" />
          </span>
          <span v-if="number" v-chat-number="{ snapshot: row, value: number }" class="flex max-w-[80%] shrink-0 text-end tabular-nums">
            <FormattedValue :value="number" />
          </span>
          <span v-else-if="facts.length" class="flex max-w-[65%] shrink-0 items-center gap-3 text-end tabular-nums">
            <span v-for="fact in facts" :key="fact.id" class="flex min-w-0 items-center gap-1">
              <OptionDot :color="fact.color" />
              <span v-chat-number="recordNumber(row, fact, fact.value)" class="truncate">{{ fact.value }}</span>
              <PlannedMark v-if="fact.planned" />
            </span>
          </span>
        </span>
        <span v-if="parts" class="line-clamp-2 text-muted wrap-anywhere whitespace-normal">{{ parts }}</span>
        <span v-if="!configured && number && facts.length" class="flex flex-wrap justify-end gap-x-3 text-end text-muted">
          <span v-for="fact in facts" :key="fact.id" class="inline-flex min-w-0 items-center gap-1">
            <OptionDot :color="fact.color" />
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
    </template>
  </div>
</template>

<style scoped>
.records-table {
  border-collapse: separate;
  border-spacing: 0;
  color: var(--ui-text);
}
.records-table :is(th, td) {
  padding: 0;
  border-bottom: 1px solid var(--ui-border);
  text-align: start;
}
.records-table td {
  max-width: 18rem;
}
.records-table th {
  color: var(--ui-text-highlighted);
}
.records-table.configured {
  table-layout: fixed;
}
.records-table .check-column {
  width: 36px;
  min-width: 36px;
  max-width: 36px;
}
.records-table.configured :where(.check-column, .pinned) {
  position: sticky;
  inset-inline-start: 0;
  z-index: 1;
  background: var(--ui-bg);
}
.records-table.configured .pinned { inset-inline-start: 36px; }
.records-table [data-record-id]:hover td {
  background-color: var(--ui-bg-muted);
}
.records-table .chosen td, .records-table .chosen:hover td, .record-card.chosen {
  background: color-mix(in srgb, var(--ui-primary) 11%, var(--ui-bg));
}
.record-check {
  display: grid;
  place-items: center;
  width: 17px;
  height: 17px;
  border: 1px solid var(--ui-text-dimmed);
  border-radius: 4px;
  color: var(--ui-bg);
}
.chosen .record-check { background: var(--ui-primary); border-color: var(--ui-primary); }
.record-card {
  position: relative;
  user-select: none;
  -webkit-touch-callout: none;
}
.record-card.choosing { padding-inline-start: 40px; }
.record-card .record-check { position: absolute; inset-inline-start: 6px; width: 20px; height: 20px; }
@media (hover: hover) {
  .records-table:not(.selecting) tr:not(:hover, :focus-within) .record-check { opacity: 0; }
}
</style>
