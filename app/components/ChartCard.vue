<script setup lang="ts">
import type { TableColumn } from '@nuxt/ui'
import { BarChart, LineChart } from 'echarts/charts'
import { GridComponent, LegendComponent, TooltipComponent } from 'echarts/components'
import { init, use } from 'echarts/core'
import { CanvasRenderer } from 'echarts/renderers'
import { formatCell } from '#shared/format'
import type { Catalog, ChartMeta, QueryResult } from '#shared/model'
import { chartColumns, chartNumber, chartOptions, chartRows } from '../utils/chart-render'
import type { WidgetRows } from '../utils/widget-rows'

const props = defineProps<{
  type: ChartMeta['type']
  title: string
  query: ChartMeta['query']
  result?: QueryResult
  error?: string
  catalog: Catalog
  timeZone: string
  sparkColor?: string
  measureKey?: string
  sourceFor?: (row: QueryResult['rows'][number], key?: string) => WidgetRows | undefined
}>()
const emit = defineEmits<{ open: [source: WidgetRows] }>()
const colorMode = useColorMode()
const { vChatNumber } = useChatHighlights()
use([BarChart, LineChart, GridComponent, LegendComponent, TooltipComponent, CanvasRenderer])

const tableOverride = ref<boolean>()
const plotElement = useTemplateRef<HTMLDivElement>('plot')
const mobileWidth = ref<number>()
const rows = computed(() => props.result?.rows ?? [])
const columns = computed(() => chartColumns(props.query, props.catalog, props.result?.columns ?? []))
const destinations = computed(() => rows.value.map(row => props.sourceFor?.(row)))
function selectRow(_: Event, row: { index: number }) {
  const source = destinations.value[row.index]
  if (source) emit('open', source)
}
const tableColumns = computed<TableColumn<QueryResult['rows'][number]>[]>(() => {
  const timeZone = props.timeZone
  return columns.value.map((column, index) => ({
    id: `column-${index}`,
    header: column.label,
    accessorFn: row => formatCell(row[column.key], column, timeZone),
  }))
})

const numberText = computed(() => props.type === 'number' && props.result
  ? chartNumber(props.query, props.result, props.timeZone, props.measureKey) : undefined)
const options = computed(() => {
  if (props.type === 'number') return undefined
  return chartOptions({
    type: props.type === 'table' ? 'bar' : props.type,
    query: props.query,
    rows: rows.value,
    columns: columns.value,
    timeZone: props.timeZone,
    dark: colorMode.value === 'dark',
    sparkColor: props.sparkColor, measureKey: props.measureKey,
    mobileWidth: props.sparkColor ? undefined : mobileWidth.value,
  })
})
const canShowGraph = computed(() => options.value !== undefined || numberText.value !== undefined)
const showTable = computed(() => !canShowGraph.value || (tableOverride.value ?? props.type === 'table'))
const toggleLabel = computed(() => canShowGraph.value ? (showTable.value ? 'Показать график' : 'Показать таблицу') : undefined)
function toggleTable() { tableOverride.value = !showTable.value }
defineExpose({ toggleLabel, toggleTable })

watch(plotElement, (element, _, onCleanup) => {
  if (!element) return
  const plot = init(element)
  plot.on('click', { seriesType: 'bar' }, (event) => {
    if (!props.sourceFor || !props.query.groupBy.length) return
    const { plotRows } = chartRows(props.query, rows.value, columns.value)
    const row = plotRows[event.dataIndex]
    const column = columns.value.find(item => item.label === event.seriesName)
    const source = row && column && props.sourceFor(row, column.key)
    if (!source) return
    // ECharts сообщает о нажатии уже на touchend. Следующий click попал бы в открывшуюся таблицу.
    const native = event.event?.event
    if (native?.type === 'touchend' && native.cancelable) native.preventDefault()
    emit('open', source)
  })
  const mobile = window.matchMedia('(max-width: 820px)')
  const updateWidth = () => { mobileWidth.value = mobile.matches ? element.clientWidth : undefined }
  updateWidth()
  mobile.addEventListener('change', updateWidth)
  const observer = new ResizeObserver(() => {
    updateWidth()
    plot.resize()
  })
  observer.observe(element)
  const stop = watch(options, (value) => {
    if (value) plot.setOption(value, { notMerge: true })
  }, { immediate: true, flush: 'post' })
  onCleanup(() => {
    stop()
    mobile.removeEventListener('change', updateWidth)
    observer.disconnect()
    plot.dispose()
  })
}, { flush: 'post' })
</script>

<template>
  <div class="min-w-0">
    <p v-if="error" class="widget-muted py-2 text-sm" role="status">{{ error }}</p>
    <p v-else-if="!rows.length || !columns.length" class="widget-muted py-2 text-sm">Нет данных для графика</p>
    <UTable
      v-else-if="showTable && !sparkColor"
      data-testid="chart-table"
      :data="rows"
      :columns="tableColumns"
      :on-select="destinations.some(Boolean) ? selectRow : undefined"
      :ui="{ td: 'text-default' }"
      class="pointer-events-auto max-h-80 w-full overflow-auto"
    />
    <div
      v-else-if="numberText !== undefined"
      v-chat-number="result && { snapshot: result, value: numberText, target: 'widgets' }"
      class="flex flex-wrap gap-x-3 gap-y-1 pt-2 pb-3 text-3xl font-medium tabular-nums"
    >
      <FormattedValue v-for="value in numberText.split(' · ')" :key="value" :value="value" fit />
    </div>
    <p v-else-if="showTable" class="widget-muted py-2 text-sm">Нет данных для графика</p>
    <div
      v-else ref="plot" role="img" :aria-label="title"
      class="pointer-events-auto w-full" :class="sparkColor ? 'h-16' : 'h-[205px] sm:h-[230px]'"
    />
  </div>
</template>
