<script setup lang="ts">
import { formatCell, formatDecimal } from '#shared/format'
import type { Catalog } from '#shared/model'
import { widgetPalette } from '#shared/widget-palette'
import { singleNumberCell } from '#shared/widgets'
import type { WidgetSize, WidgetSource, WidgetView } from '#shared/widgets'
import type { WidgetSelection } from '~/utils/widget-render'
import { primaryWidgetSlot } from '~/utils/widget-render'

const props = defineProps<{
  widget: WidgetView
  catalog: Catalog
  timeZone: string
  pending?: boolean
  editing?: boolean
  sizing?: boolean
  readOnly?: boolean
  home?: boolean
  size?: WidgetSize
}>()
const emit = defineEmits<{
  open: [source: WidgetSource]
  openCalculation: [opener: HTMLElement]
  settings: [selection: WidgetSelection]
}>()
const blocks = useTemplateRef('blocks')
const historyDescriptionId = useId()
const colorMode = useColorMode()
const isChart = computed(() => props.widget.root.kind === 'chart')
const number = computed(() => props.widget.settings?.number)
const singleNumber = computed(() => !!number.value || !!singleNumberCell(props.widget))
const bars = computed(() => number.value?.view === 'bar')
const history = computed(() => {
  const samples = props.widget.sparkline
  if (!singleNumber.value || !samples?.length) return
  const points = samples.flatMap(({ date, value }) => {
    const time = Date.parse(date)
    const decimal = /^(-?\d+)(?:\.(\d+))?$/.exec(value)
    return decimal && Number.isFinite(time)
      ? [{ date, value, time, whole: decimal[1]!, fraction: decimal[2] ?? '' }]
      : []
  }).sort((a, b) => a.time - b.time)
  const start = points[0]?.time ?? 0
  const duration = (points.at(-1)?.time ?? 0) - start
  if (points.length !== samples.length) return

  // Сначала вычитаем минимум точно, иначе близкие большие числа могут дать плоскую линию.
  const scale = Math.max(...points.map(({ fraction }) => fraction.length))
  const values = points.map(({ whole, fraction }) => BigInt(whole + fraction.padEnd(scale, '0')))
  let minimum = values[0]!
  let maximum = minimum
  for (const value of values) {
    if (value < minimum) minimum = value
    if (value > maximum) maximum = value
  }
  if (bars.value) {
    if (minimum > 0n) minimum = 0n
    if (maximum < 0n) maximum = 0n
  }
  const range = maximum - minimum
  const y = (value: bigint) => range ? 44 - Number((value - minimum) * 3600n / range) / 100 : 26
  const coordinates = points.map(({ time }, index) => {
    const x = duration ? (time - start) / duration * 280 : 140
    return `${x.toFixed(2)} ${y(values[index]!)}`
  })
  const width = 280 / points.length
  const baseline = y(0n)
  const columns = bars.value ? values.map((value, i) => ({
    x: (i + 0.06) * width, y: Math.min(baseline, y(value)), width: width * 0.88, height: Math.max(1, Math.abs(baseline - y(value))),
  })) : undefined
  const description = points.map(({ date, value }) => {
    const label = formatCell(date, { type: 'date' }, props.timeZone)
    return `${label} — ${formatDecimal(value)}`
  }).join('. ')
  return { path: `M${coordinates.join('L')}`, columns, description }
})
const colors = computed(() => widgetPalette[colorMode.value === 'dark' ? 'dark' : 'light'][props.widget.style.background])
const accent = computed(() => colors.value.accents[props.widget.style.accent])
const cssColors = computed(() => ({
  '--widget-from': colors.value.from,
  '--widget-to': colors.value.to,
  '--widget-pattern': colors.value.pattern,
  '--widget-text': colors.value.text,
  '--widget-muted': colors.value.muted,
  '--widget-accent': accent.value,
}))
const source = computed(() => {
  const slot = primaryWidgetSlot(props.widget)
  return slot ? props.widget.sources[slot] : undefined
})
const hasCalculation = computed(() => !!Object.keys(props.widget.calculations ?? {}).length)
const canOpen = computed(() => hasCalculation.value
  || props.catalog.collections.some(collection => collection.id === source.value?.collectionId))
const startsWithTitle = computed(() => {
  let block = props.widget.root
  while ('children' in block && block.children[0]) block = block.children[0]
  return block.kind === 'title' || isChart.value
})
function openSettings(event: MouseEvent) {
  if (props.pending || !(event.currentTarget instanceof HTMLElement)) return
  const label = blocks.value?.chartToggleLabel
  emit('settings', {
    widget: props.widget, opener: event.currentTarget,
    chart: label ? { label, toggle: () => blocks.value?.toggleChart() } : undefined,
  })
}

function openSource(event: MouseEvent) {
  if (hasCalculation.value && event.currentTarget instanceof HTMLElement) emit('openCalculation', event.currentTarget)
  else if (source.value && canOpen.value) emit('open', source.value)
}
function openRows(target: WidgetSource) {
  if (!props.pending && !props.editing) emit('open', target)
}
</script>

<template>
  <article
    data-testid="widget" :data-widget-id="widget.id" :data-widget-size="size ?? widget.style.size"
    :aria-label="widget.title"
    :data-background="widget.style.background" :data-pattern="widget.style.pattern" :data-editing="editing || undefined"
    :style="cssColors" class="widget-card relative isolate min-w-0 overflow-hidden rounded-[16px]"
    :class="{ 'widget-single-number': singleNumber, 'widget-with-history': history, 'widget-sizing': sizing, 'widget-arrange': !readOnly, 'widget-home': home }"
  >
    <div :data-testid="isChart ? 'chart' : undefined" class="relative flex h-full min-w-0 flex-col">
      <UButton
        v-if="canOpen" type="button" class="widget-cover absolute inset-0 size-full rounded-[16px]" color="neutral" variant="ghost"
        data-testid="widget-open" :aria-haspopup="hasCalculation ? 'dialog' : undefined"
        :aria-label="`${widget.title} · ${hasCalculation ? 'Открыть расчёт' : 'Открыть записи'}`" @click="openSource"
      />
      <svg
        v-if="history" class="widget-history" viewBox="0 0 280 52" preserveAspectRatio="none"
        role="img" aria-label="История показателя" :aria-describedby="historyDescriptionId"
      >
        <desc :id="historyDescriptionId">{{ history.description }}</desc>
        <template v-if="history.columns">
          <rect v-for="(bar, index) in history.columns" :key="index" v-bind="bar" rx="2" fill="currentColor" />
        </template>
        <circle v-else-if="widget.sparkline?.length === 1" cx="140" cy="26" r="3" fill="currentColor" />
        <path v-else :d="history.path" fill="none" stroke="currentColor" stroke-width="2" vector-effect="non-scaling-stroke" />
      </svg>
      <div
        class="widget-content pointer-events-none relative flex min-w-0 flex-1 flex-col gap-2 p-4"
        :class="{ 'pt-10': !readOnly && !home && !startsWithTitle, 'widget-no-title': home && !startsWithTitle }"
      >
        <h3 v-if="isChart" class="min-w-0 text-base font-medium wrap-anywhere">{{ widget.title }}</h3>
        <WidgetBlocks
          ref="blocks" :block="widget.root" :widget="widget" :catalog="catalog" :time-zone="timeZone" :accent="accent"
          :open-rows="readOnly || editing ? undefined : openRows"
        />
      </div>
      <template v-if="!readOnly">
        <UButton
          type="button" color="neutral" variant="ghost" icon="i-lucide-ellipsis" aria-haspopup="dialog"
          class="widget-control widget-menu absolute end-0.5 top-0.5 z-10 size-11 justify-center p-0"
          data-testid="widget-menu" :aria-label="isChart ? 'Меню графика' : 'Меню виджета'"
          :aria-disabled="pending" @click="openSettings"
        />
        <button
          type="button" aria-label="Изменить ширину карточки" aria-keyshortcuts="ArrowLeft ArrowRight"
          class="widget-control widget-resize absolute end-0 bottom-0 z-10 size-11 rounded-lg"
          data-testid="widget-resize" :aria-disabled="pending"
        >
          <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
            <path d="M4 16 16 4M10 16l6-6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
          </svg>
        </button>
      </template>
    </div>
  </article>
</template>

<style scoped>
.widget-card {
  container-type: inline-size;
  background: linear-gradient(130deg in srgb, var(--widget-from), var(--widget-to));
  color: var(--widget-text);
  -webkit-touch-callout: none;
}
.widget-arrange {
  user-select: none;
  -webkit-user-select: none;
}
.widget-arrange[data-editing] {
  touch-action: none;
}
.widget-card[data-background="surface"] {
  box-shadow: inset 0 0 0 1px var(--ui-border);
}
.widget-card:not([data-background="surface"], .widget-single-number) .widget-content { min-block-size: 154px; }
.widget-card:not([data-background="surface"]) .widget-content > :deep([data-widget-block="group"]) { flex: 1; }
.widget-single-number .widget-content { min-block-size: 128px; padding-inline: 14px; padding-block-end: 14px; }
.widget-single-number .widget-content:not(.pt-10) { padding-block-start: 14px; }
.widget-single-number .widget-content > :deep([data-layout="stack"]) {
  justify-content: flex-start;
  gap: 4px;
}
.widget-single-number :deep([data-widget-block="title"]) { color: var(--widget-muted); font-size: 14px; }
.widget-single-number :deep(.widget-value) { font-size: clamp(1.25rem, 16cqi, 1.75rem); }
.widget-single-number :deep(.formatted-unit) { color: var(--widget-muted); font-size: 15px; font-weight: 400; letter-spacing: normal; }
.widget-single-number :deep(.widget-comparison) { font-size: clamp(0.75rem, 7cqi, 0.8125rem); }
.widget-with-history .widget-content { min-block-size: 140px; padding-block-end: 50px; }
/* На Главной сохраняем прежний вид до появления кнопок. */
.widget-home { --widget-handles: 0; }
.widget-arrange .widget-history { width: calc(100% - 28px - 15px * var(--widget-handles, 1)); }
.widget-history {
  position: absolute;
  inset: auto 14px 8px;
  width: calc(100% - 28px);
  height: 42px;
  color: var(--widget-accent);
  pointer-events: none;
}
.widget-card::before {
  position: absolute;
  inset: 0;
  mask-image: linear-gradient(90deg, rgb(0 0 0 / 15%), #000);
  pointer-events: none;
  content: '';
}
.widget-card[data-pattern="dots"]::before {
  background: radial-gradient(circle, var(--widget-pattern) 1.4px, transparent 1.7px) 0 0 / 13px 13px;
}
.widget-card[data-pattern="rings"]::before {
  background: repeating-radial-gradient(circle at 94% 80%, transparent 0 15px, var(--widget-pattern) 16px 17px, transparent 18px 26px);
}
.widget-card[data-pattern="waves"]::before {
  background: repeating-linear-gradient(145deg, transparent 0 13px, var(--widget-pattern) 14px 15px, transparent 16px 24px);
}
.widget-arrange .widget-content :deep([data-widget-block="title"]:first-child),
.widget-arrange .widget-content > h3,
.widget-no-title > :first-child { padding-inline-end: calc(2rem * var(--widget-handles, 1)); }
.widget-content :deep(.widget-muted) { color: var(--widget-muted); }
.widget-content :deep(.widget-accent) { color: var(--widget-accent); }
.widget-cover, .widget-control { color: var(--widget-text); background: transparent; }
.widget-cover:focus-visible, .widget-control:focus-visible { outline: 2px solid var(--widget-accent); outline-offset: -2px; }
.widget-control { opacity: 0; pointer-events: none; touch-action: none; }
.widget-resize { cursor: ew-resize; }
.widget-resize svg { position: absolute; inset: auto 7px 7px auto; }
.widget-card:is([data-editing], :has(:focus-visible), .widget-sizing) { --widget-handles: 1; }
.widget-card:is([data-editing], :has(:focus-visible), .widget-sizing) .widget-control { opacity: 1; pointer-events: auto; }
@media (hover: hover) and (pointer: fine) {
  .widget-arrange .widget-cover { cursor: grab; }
  .widget-card:hover { --widget-handles: 1; }
  .widget-card:hover .widget-control { opacity: 1; pointer-events: auto; }
  .widget-cover:hover { box-shadow: inset 0 0 0 1px var(--widget-accent); }
}
.widget-control:hover { background: color-mix(in srgb, var(--widget-text) 9%, transparent); }
</style>
