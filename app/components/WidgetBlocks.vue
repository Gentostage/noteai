<script setup lang="ts">
import { formatCell, formatDecimal } from '#shared/format'
import type { FieldType } from '#shared/fields'
import type { Catalog, CellValue, QueryResult } from '#shared/model'
import { widgetRows, type WidgetRows } from '~/utils/widget-rows'
import { hiddenPreviewFields } from '#shared/record-labels'
import { widgetCell, type WidgetBlock, type WidgetView } from '#shared/widgets'
import { widgetBlockText, widgetValueParts } from '~/utils/widget-render'

const props = defineProps<{
  block: WidgetBlock
  widget: WidgetView
  catalog: Catalog
  timeZone: string
  accent: string
  openRows?: (source: WidgetRows) => void
}>()
const { vChatRow, vChatNumber } = useChatHighlights()
const icons = {
  card: 'i-lucide-credit-card', wallet: 'i-lucide-wallet', activity: 'i-lucide-activity', dumbbell: 'i-lucide-dumbbell',
  book: 'i-lucide-book-open', car: 'i-lucide-car', heart: 'i-lucide-heart', moon: 'i-lucide-moon',
  star: 'i-lucide-star', calendar: 'i-lucide-calendar', clock: 'i-lucide-clock', target: 'i-lucide-target',
}
const chart = useTemplateRef('chart')
const childBlocks = ref<{ chartToggleLabel: string | undefined, toggleChart: () => void }[]>([])
const chartChild = computed(() => childBlocks.value.find(child => child.chartToggleLabel))
const chartToggleLabel = computed(() => props.block.kind === 'chart' ? chart.value?.toggleLabel : chartChild.value?.chartToggleLabel)
function toggleChart() {
  if (props.block.kind === 'chart') chart.value?.toggleTable()
  else chartChild.value?.toggleChart()
}
defineExpose({ chartToggleLabel, toggleChart })

const slotId = computed(() => 'slot' in props.block ? props.block.slot : undefined)
const cell = computed(() => slotId.value ? widgetCell(props.widget, slotId.value) : undefined)
const result = computed(() => slotId.value ? props.widget.data[slotId.value] : undefined)
function sourceFor(row: QueryResult['rows'][number], key?: string) {
  if (slotId.value && props.openRows) return widgetRows(props.widget, slotId.value, props.catalog, row, key)
}
const queryBinding = computed(() => {
  const binding = slotId.value ? props.widget.bindings[slotId.value] : undefined
  return binding?.kind === 'query' ? binding : undefined
})
const error = computed(() => (slotId.value ? props.widget.errors[slotId.value] : undefined)
  ?? ('limit' in props.block ? props.widget.errors[props.block.limit] : undefined))
const parts = computed(() => widgetValueParts(cell.value, props.timeZone))
const detail = computed(() => error.value || parts.value.join(' · '))
function numericValue(value: CellValue | undefined, type: FieldType, text: string) {
  if (value == null || !['money', 'integer', 'decimal'].includes(type)) return
  if (typeof value !== 'object' || !('error' in value)) return text
}
const highlightedValue = computed(() => {
  const column = cell.value?.column
  if (!column || !result.value) return
  return {
    snapshot: props.widget,
    value: error.value ? undefined : numericValue(cell.value?.value, column.type, detail.value),
    target: 'widgets' as const,
  }
})
const comparison = computed(() => {
  const change = props.widget.comparison
  if (!change || props.block.kind !== 'value') return
  const difference = formatDecimal(change.difference)
  const sign = difference !== '0' && !difference.startsWith('−') ? '+' : ''
  return { difference: sign + difference, label: change.label }
})
const blockText = computed(() => widgetBlockText(props.block, props.widget, props.timeZone))
const listRows = computed(() => {
  const query = queryBinding.value?.query
  const event = props.catalog.collections.find(collection => collection.id === query?.collectionId)?.event
  const projections = new Map(query?.select.filter(({ field }) => !field.via).map(({ field, key }) => [key, field.fieldId]))
  const dateKey = query?.select.find(({ field }) => !field.via && field.fieldId === event?.dateFieldId)?.key
  const hidden = hiddenPreviewFields(props.catalog)
  const availableColumns = result.value?.columns.filter(column => !hidden.has(projections.get(column.key) ?? '')) ?? []
  if (!result.value?.columns.length) return []
  const dateColumn = availableColumns.find(column => column.key === dateKey)
  function visibleColumns(columns: typeof availableColumns) {
    const visible = columns.slice(0, 3)
    if (dateColumn && !visible.includes(dateColumn)) visible[2] = dateColumn
    return visible
  }
  const columns = visibleColumns(availableColumns)
  const rows = result.value?.rows.slice(0, 5) ?? []
  const metric = columns.length === 2 ? columns[1] : undefined
  const canCompare = queryBinding.value?.query.groupBy.length === 1 && metric
    && ['money', 'integer', 'decimal'].includes(metric.type)
  const values = canCompare ? rows.map(row => projectedNumber(row[metric.key])) : []
  const comparable = values.length && values.every(value => value && Number.isFinite(value.number)
    && value.currency === values[0]?.currency)
  const max = comparable ? Math.max(...values.map(value => Math.abs(value!.number))) : 0
  const plannedIds = new Set(result.value?.plannedIds)
  return rows.map((row, index) => {
    const record = typeof row.id === 'string' && typeof row.version === 'number' ? { id: row.id, version: row.version } : undefined
    const id = record?.id
    const direction = id ? props.widget.listDirections?.[id] : undefined
    const label = direction ?? (id ? props.widget.listLabels?.[id] : undefined)
    const planned = id !== undefined && plannedIds.has(id)
    const displayed = direction && event?.transfer ? visibleColumns(availableColumns.filter(column => {
      const fieldId = projections.get(column.key)
      return fieldId !== event.transfer!.fromFieldId && fieldId !== event.transfer!.toFieldId
    })) : columns
    const cells = displayed.map((column) => {
      const value = formatCell(row[column.key], column, props.timeZone)
      return { key: column.key, value, number: numericValue(row[column.key], column.type, value) }
    })
    if (label) {
      const duplicate = displayed.findIndex((column, i) => i > 0 && ['text', 'link', 'choice'].includes(column.type) && cells[i]?.value === label)
      if (duplicate > 0) cells.splice(duplicate, 1)
      if (displayed[0] && ['text', 'link', 'choice'].includes(displayed[0].type)) cells[0]!.value = label
      else cells.unshift({ key: '', value: label, number: undefined })
    }
    if (!cells.length) cells.push({ key: '', value: 'Запись', number: undefined })
    return {
      key: id ?? (query?.groupBy.length ? JSON.stringify(query.groupBy.map(({ key }) => row[key])) : index),
      source: sourceFor(row),
      record,
      cells,
      plannedKey: planned ? cells.find(cell => cell.key === dateKey)?.key ?? cells[0]?.key : undefined,
      ratio: max ? Math.abs(values[index]!.number) / max : undefined,
    }
  })
})

function projectedNumber(value: CellValue | undefined) {
  if (value && typeof value === 'object' && 'amount' in value) return { number: Number(value.amount), currency: value.currency }
  if (typeof value === 'number' || typeof value === 'string') return { number: Number(value), currency: undefined }
}

const progress = computed(() => {
  if (!('limit' in props.block) || error.value) return undefined
  const limit = widgetCell(props.widget, props.block.limit)
  const used = projectedNumber(cell.value?.value)
  const maximum = projectedNumber(limit?.value)
  if (!used || !maximum || used.currency !== maximum.currency
    || !Number.isFinite(used.number) || !Number.isFinite(maximum.number) || maximum.number <= 0) return undefined
  // Числа нужны только для длины полосы и заполнения точек. Подпись сохраняет исходную точность.
  const proportion = Math.min(1, Math.max(0, used.number / maximum.number))
  const dots = Number.isInteger(maximum.number) && maximum.number <= 32 ? maximum.number : 0
  return {
    used: used.number, dots, proportion,
    label: `${parts.value.join(' · ')} из ${widgetValueParts(limit, props.timeZone).join(' · ')}`,
  }
})
</script>

<template>
  <div
    v-if="block.kind === 'stack' || block.kind === 'row' || block.kind === 'columns'"
    data-widget-block="group" :data-layout="block.kind" :data-align="block.align ?? 'top'" :data-gap="block.gap ?? 'sm'"
    class="widget-group min-w-0"
  >
    <WidgetBlocks
      v-for="child in block.children" :key="child.id" ref="childBlocks"
      :block="child" :widget="widget" :catalog="catalog" :time-zone="timeZone" :accent="accent" :open-rows="openRows"
    />
  </div>
  <h3 v-else-if="block.kind === 'title'" data-widget-block="title" class="min-w-0 text-sm font-medium wrap-anywhere">
    {{ blockText }}
  </h3>
  <p v-else-if="block.kind === 'caption'" class="widget-muted min-w-0 text-[13px] wrap-anywhere">
    {{ blockText }}
  </p>
  <template v-else-if="block.kind === 'value'">
    <div
      v-chat-number="highlightedValue"
      :data-value-size="block.size ?? 'lg'" :title="detail"
      class="widget-value flex min-w-0 flex-wrap gap-x-3 gap-y-1 leading-tight font-semibold tracking-tight tabular-nums"
    >
      <FormattedValue v-for="text in (error ? [error] : parts)" :key="text" :value="text" fit />
    </div>
    <p v-if="comparison" data-testid="widget-comparison" class="widget-comparison widget-muted leading-4 wrap-anywhere tabular-nums">
      <span class="font-medium">{{ comparison.difference }}</span> {{ comparison.label }}
    </p>
  </template>
  <div v-else-if="block.kind === 'pair'" class="widget-pair flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-sm">
    <span class="widget-muted min-w-0 wrap-anywhere">{{ block.label }}</span>
    <FormattedValue v-chat-number="highlightedValue" :value="detail" class="text-end tabular-nums" />
  </div>
  <template v-else-if="block.kind === 'progress' || block.kind === 'dots'">
    <div
      v-if="progress && block.kind === 'dots' && progress.dots"
      role="img" :aria-label="progress.label" :title="progress.label" class="flex flex-wrap gap-1.5 py-0.5"
    >
      <span
        v-for="dot in progress.dots" :key="dot" aria-hidden="true"
        class="widget-dot size-4 rounded-full border" :class="{ 'widget-dot-filled': dot <= progress.used }"
      />
    </div>
    <div v-else-if="progress" role="img" :aria-label="progress.label" :title="progress.label" class="widget-progress h-2 overflow-hidden rounded-full">
      <span class="widget-progress-fill block h-full rounded-full" :style="{ inlineSize: `${progress.proportion * 100}%` }" />
    </div>
    <p v-else class="widget-muted min-w-0 text-[13px] wrap-anywhere">{{ error || 'Нет данных для прогресса' }}</p>
  </template>
  <template v-else-if="block.kind === 'list'">
    <ul v-if="listRows.length && !error" class="min-w-0 text-sm">
      <li
        v-for="{ key, record, cells, ratio, plannedKey, source } in listRows" :key="key"
        v-chat-row="record"
        class="widget-list-row min-w-0 items-baseline gap-x-3 gap-y-1 py-1.5"
        :class="[
          ratio === undefined ? 'flex flex-wrap' : 'grid grid-cols-[minmax(0,1fr)_minmax(2rem,1.25fr)_minmax(0,1fr)]',
          openRows && queryBinding?.query.groupBy.length && 'pointer-events-auto relative',
          source && 'pointer-coarse:py-3',
        ]"
      >
        <button
          v-if="source" type="button" class="absolute inset-0 min-h-0! rounded-md hover:bg-current/5 focus-visible:ring-2"
          :aria-label="`Открыть записи · ${cells.map(c => c.value).join(' · ')}`" @click="openRows?.(source)"
        />
        <span v-chat-number="{ snapshot: widget, value: cells[0]?.number, target: 'widgets' }" class="min-w-0 flex-1 wrap-anywhere">
          {{ cells[0]?.value }}
          <PlannedMark v-if="plannedKey === cells[0]?.key" class="ms-1" />
        </span>
        <span v-if="ratio !== undefined" aria-hidden="true" class="widget-progress-fill h-2 self-center rounded-e" :style="{ inlineSize: `${ratio * 100}%` }" />
        <FormattedValue
          v-for="item in cells.slice(1)" :key="item.key" v-chat-number="{ snapshot: widget, value: item.number, target: 'widgets' }"
          :value="item.value" class="text-end tabular-nums"
        >
          <PlannedMark v-if="plannedKey === item.key" class="ms-1" />
        </FormattedValue>
      </li>
    </ul>
    <p v-else class="widget-muted text-[13px] wrap-anywhere">{{ error || 'Нет записей' }}</p>
  </template>
  <template v-else-if="block.kind === 'chart' || (block.kind === 'sparkline' && !widget.settings?.number)">
    <LazyChartCard
      v-if="queryBinding" ref="chart" data-widget-no-arrange :type="block.kind === 'chart' ? block.chartType : 'line'" :title="widget.title"
      :query="queryBinding.query" :result="result" :error="error" :catalog="catalog" :time-zone="timeZone"
      :measure-key="block.kind === 'sparkline' || block.chartType === 'number' ? queryBinding.key : undefined"
      :spark-color="block.kind === 'sparkline' ? accent : undefined"
      :source-for="block.kind === 'chart' && openRows ? sourceFor : undefined" @open="source => openRows?.(source)"
    />
    <p v-else class="widget-muted text-[13px] wrap-anywhere">{{ error || 'Нет данных для графика' }}</p>
  </template>
  <UIcon v-else-if="block.kind === 'icon'" :name="icons[block.name]" aria-hidden="true" class="widget-accent size-5 shrink-0" />
</template>

<style scoped>
.widget-group {
  --widget-gap: 0.5rem;
  display: flex;
  gap: var(--widget-gap);
}
.widget-group[data-gap="none"] { --widget-gap: 0; }
.widget-group[data-gap="xs"] { --widget-gap: 0.25rem; }
.widget-group[data-gap="md"] { --widget-gap: 0.75rem; }
.widget-group[data-gap="lg"] { --widget-gap: 1rem; }
.widget-group[data-layout="stack"] { flex-direction: column; }
.widget-group[data-layout="row"] { flex-wrap: wrap; }
.widget-group[data-layout="columns"] {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 7rem), 1fr));
}
.widget-group[data-layout="stack"][data-align="bottom"] { justify-content: flex-end; }
.widget-group[data-layout="stack"][data-align="between"] { justify-content: space-between; }
.widget-group:not([data-layout="stack"])[data-align="bottom"] { align-items: end; }
.widget-group:not([data-layout="stack"])[data-align="between"] { justify-content: space-between; }
.widget-group[data-align="top"] { align-items: start; }
.widget-group[data-layout="stack"] { align-items: stretch; }
.widget-group > * { min-inline-size: 0; max-inline-size: 100%; }
.widget-value { font-size: clamp(1.125rem, 11cqi, 1.5rem); }
.widget-value[data-value-size="md"] { font-size: 1.125rem; }
.widget-value[data-value-size="xl"] { font-size: clamp(1.35rem, 11cqi, 1.875rem); }
.widget-list-row + .widget-list-row { border-block-start: 1px solid color-mix(in srgb, currentColor 14%, transparent); }
.widget-progress { background: color-mix(in srgb, var(--widget-accent) 24%, transparent); }
.widget-progress-fill { background: var(--widget-accent); }
.widget-dot { border-color: var(--widget-accent); }
.widget-dot-filled { background: var(--widget-accent); }
</style>
