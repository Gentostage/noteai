<script setup lang="ts">
import type { DropdownMenuItem } from '@nuxt/ui'
import { formatCell, formatDecimal } from '#shared/format'
import type { Catalog } from '#shared/model'
import { widgetPalette } from '#shared/widget-palette'
import { singleNumberCell, widgetSizes } from '#shared/widgets'
import type { WidgetSize, WidgetSource, WidgetView } from '#shared/widgets'
import type { ManualWidgetCommand } from '~/utils/widget-render'
import { primaryWidgetSlot } from '~/utils/widget-render'

const props = defineProps<{
  widget: WidgetView
  catalog: Catalog
  timeZone: string
  hasPrevious: boolean
  hasNext: boolean
  pending: boolean
  editing: boolean
  readOnly?: boolean
}>()
const emit = defineEmits<{
  open: [source: WidgetSource]
  openCalculation: [opener: HTMLElement]
  resize: [size: WidgetSize]
  move: [direction: -1 | 1]
  change: [command: ManualWidgetCommand]
}>()
const blocks = useTemplateRef('blocks')
const menuOpen = ref(false)
const historyDescriptionId = useId()
let press: { id: number, x: number, y: number, timeout: ReturnType<typeof setTimeout> } | undefined
let suppressClick = false
const colorMode = useColorMode()
const isChart = computed(() => props.widget.root.kind === 'chart')
const singleNumber = computed(() => singleNumberCell(props.widget))
const history = computed(() => {
  const samples = props.widget.sparkline
  if (!singleNumber.value || !samples || samples.length < 3) return
  const points = samples.flatMap(({ date, value }) => {
    const time = Date.parse(date)
    const decimal = /^(-?\d+)(?:\.(\d+))?$/.exec(value)
    return decimal && Number.isFinite(time)
      ? [{ date, value, time, whole: decimal[1]!, fraction: decimal[2] ?? '' }]
      : []
  }).sort((a, b) => a.time - b.time)
  const start = points[0]?.time ?? 0
  const duration = (points.at(-1)?.time ?? 0) - start
  if (points.length !== samples.length || duration <= 0) return

  // Сначала вычитаем минимум точно, иначе близкие большие числа могут дать плоскую линию.
  const scale = Math.max(...points.map(({ fraction }) => fraction.length))
  const values = points.map(({ whole, fraction }) => BigInt(whole + fraction.padEnd(scale, '0')))
  let minimum = values[0]!
  let maximum = minimum
  for (const value of values) {
    if (value < minimum) minimum = value
    if (value > maximum) maximum = value
  }
  const range = maximum - minimum
  if (!range) return

  const coordinates = points.map(({ time }, index) => {
    const x = (time - start) / duration * 280
    const y = 44 - Number((values[index]! - minimum) * 3600n / range) / 100
    return `${x.toFixed(2)} ${y.toFixed(2)}`
  })
  const description = points.map(({ date, value }) => {
    const label = formatCell(date, { type: 'date' }, props.timeZone)
    return `${label} — ${formatDecimal(value)}`
  }).join('. ')
  return { path: `M${coordinates.join('L')}`, description }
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
const sizes: Record<WidgetSize, string> = { small: 'Малый', medium: 'Средний', wide: 'Широкий', full: 'На всю ширину' }
const menuItems = computed<DropdownMenuItem[][]>(() => {
  const { widget, pending } = props
  const base = { widgetId: widget.id, sectionId: widget.sectionId, expectedVersion: widget.version }
  const toggleLabel = blocks.value?.chartToggleLabel
  return [
    ...(toggleLabel ? [[{ label: toggleLabel, onSelect: () => blocks.value?.toggleChart() }]] : []),
    [
      {
        label: widget.pinned ? 'Открепить с Главной' : 'Закрепить на Главной',
        icon: widget.pinned ? 'i-lucide-pin-off' : 'i-lucide-pin',
        disabled: pending,
        onSelect: () => emit('change', { ...base, op: 'pin', pinned: !widget.pinned }),
      },
      {
        label: 'Размер', icon: 'i-lucide-maximize-2', disabled: pending,
        children: widgetSizes.map(size => ({
          label: sizes[size],
          icon: size === widget.style.size ? 'i-lucide-check' : undefined,
          onSelect: () => { if (size !== widget.style.size) emit('resize', size) },
        })),
      },
      {
        label: 'Переместить раньше', icon: 'i-lucide-arrow-up',
        disabled: pending || !props.hasPrevious, onSelect: () => emit('move', -1),
      },
      {
        label: 'Переместить позже', icon: 'i-lucide-arrow-down',
        disabled: pending || !props.hasNext, onSelect: () => emit('move', 1),
      },
    ],
    [{
      label: 'Убрать виджет', icon: 'i-lucide-trash-2', color: 'error', disabled: pending,
      onSelect: () => emit('change', { ...base, op: 'remove' }),
    }],
  ]
})

function openSource(event: MouseEvent) {
  if (hasCalculation.value && event.currentTarget instanceof HTMLElement) emit('openCalculation', event.currentTarget)
  else if (source.value && canOpen.value) emit('open', source.value)
}

function cancelPress() {
  if (!press) return
  clearTimeout(press.timeout)
  press = undefined
}

function openPressMenu() {
  cancelPress()
  suppressClick = true
  menuOpen.value = true
}

function startPress(event: PointerEvent) {
  if (props.readOnly) return
  cancelPress()
  if (!event.isPrimary) return
  suppressClick = false
  if (event.pointerType !== 'touch' || event.button !== 0 || menuOpen.value || !(event.target instanceof Element)
    || event.target.closest('[data-testid="widget-menu"]')) return
  press = {
    id: event.pointerId, x: event.clientX, y: event.clientY,
    timeout: setTimeout(openPressMenu, 500),
  }
}

function movePress(event: PointerEvent) {
  if (press?.id === event.pointerId && Math.hypot(event.clientX - press.x, event.clientY - press.y) >= 8) cancelPress()
}

function endPress(event: PointerEvent) {
  if (press?.id === event.pointerId) cancelPress()
}

function filterClick(event: MouseEvent) {
  if (!suppressClick || !event.detail) return
  suppressClick = false
  event.preventDefault()
  event.stopPropagation()
}

function filterContextMenu(event: MouseEvent) {
  if (!press && !suppressClick && !(event instanceof PointerEvent && event.pointerType === 'touch')) return
  event.preventDefault()
  if (press) openPressMenu()
}

onBeforeUnmount(cancelPress)
</script>

<template>
  <article
    data-testid="widget" :data-widget-id="widget.id" :data-widget-size="widget.style.size"
    :aria-label="widget.title"
    :data-background="widget.style.background" :data-pattern="widget.style.pattern" :data-editing="editing || undefined"
    :style="cssColors" class="widget-card relative isolate min-w-0 overflow-hidden rounded-[16px]"
    :class="{ 'widget-single-number': singleNumber, 'widget-with-history': history }"
    @pointerdown="startPress" @pointermove="movePress" @pointerup="endPress" @pointercancel="endPress"
    @lostpointercapture="endPress" @click.capture="filterClick" @contextmenu="filterContextMenu"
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
        <path :d="`${history.path}V52H0Z`" fill="currentColor" opacity=".18" />
        <path :d="history.path" fill="none" stroke="currentColor" stroke-width="2" vector-effect="non-scaling-stroke" />
      </svg>
      <div class="widget-content pointer-events-none relative flex min-w-0 flex-1 flex-col gap-2 p-4" :class="{ 'pt-10': !readOnly && !startsWithTitle }">
        <h3 v-if="isChart" class="min-w-0 text-base font-medium wrap-anywhere" :class="{ 'pe-8': !readOnly }">{{ widget.title }}</h3>
        <WidgetBlocks ref="blocks" :block="widget.root" :widget="widget" :catalog="catalog" :time-zone="timeZone" :accent="accent" />
      </div>
      <UDropdownMenu v-if="!readOnly" v-model:open="menuOpen" :items="menuItems" :content="{ align: 'end', sideOffset: 4 }">
        <UButton
          type="button" color="neutral" variant="ghost" icon="i-lucide-ellipsis"
          class="widget-menu absolute end-0.5 top-0.5 z-10 size-11 shrink-0 justify-center p-0"
          data-testid="widget-menu" :aria-label="isChart ? 'Меню графика' : 'Меню виджета'"
        />
      </UDropdownMenu>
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
.widget-card[data-background="surface"] {
  box-shadow: inset 0 0 0 1px var(--ui-border);
}
.widget-card:not([data-background="surface"], .widget-single-number) .widget-content { min-block-size: 154px; }
.widget-card:not([data-background="surface"]) .widget-content > :deep([data-widget-block="group"]) { flex: 1; }
.widget-single-number { align-self: start; }
.widget-single-number .widget-content { min-block-size: 82px; padding-block-end: 14px; }
.widget-single-number .widget-content:not(.pt-10) { padding-block-start: 14px; }
.widget-single-number .widget-content > :deep([data-layout="stack"][data-align="between"][data-gap="md"]) {
  justify-content: flex-start;
  gap: 4px;
}
.widget-single-number :deep([data-widget-block="title"]) { color: var(--widget-muted); font-size: 13px; font-weight: 400; }
.widget-with-history .widget-content { min-block-size: 124px; padding-block-end: 48px; }
.widget-history {
  position: absolute;
  inset: auto 0 0;
  width: 100%;
  height: 52px;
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
.widget-card:has(.widget-menu) .widget-content :deep([data-widget-block="title"]:first-child) { padding-inline-end: 2rem; }
.widget-content :deep(.widget-muted) { color: var(--widget-muted); }
.widget-content :deep(.widget-accent) { color: var(--widget-accent); }
.widget-cover, .widget-menu { color: var(--widget-text); background: transparent; }
.widget-cover:focus-visible, .widget-menu:focus-visible { outline: 2px solid var(--widget-accent); outline-offset: -2px; }
.widget-menu {
  opacity: 0;
  pointer-events: none;
  touch-action: none;
  cursor: grab;
}
.widget-card[data-editing] .widget-menu,
.widget-card:has(.widget-cover:focus-visible) .widget-menu,
.widget-menu:focus-visible,
.widget-menu[aria-expanded="true"] {
  opacity: 1;
  pointer-events: inherit;
}
@media (hover: hover) and (pointer: fine) {
  .widget-card:hover .widget-menu, .widget-card:focus-within .widget-menu { opacity: 1; pointer-events: inherit; }
  .widget-cover:hover { box-shadow: inset 0 0 0 1px var(--widget-accent); }
}
.widget-menu:hover {
  background: color-mix(in srgb, var(--widget-text) 9%, transparent);
}
.widget-menu:active { cursor: grabbing; }
</style>
