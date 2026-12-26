<script setup lang="ts">
import type { DropdownMenuItem } from '@nuxt/ui'
import type { Catalog } from '#shared/model'
import { widgetPalette } from '#shared/widget-palette'
import { widgetSizes } from '#shared/widgets'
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
  resize: [size: WidgetSize]
  move: [direction: -1 | 1]
  change: [command: ManualWidgetCommand]
}>()
const blocks = useTemplateRef('blocks')
const menuOpen = ref(false)
let press: { id: number, x: number, y: number, timeout: ReturnType<typeof setTimeout> } | undefined
let suppressClick = false
const colorMode = useColorMode()
const isChart = computed(() => props.widget.root.kind === 'chart')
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
  const primary = slot ? props.widget.sources[slot] : undefined
  return primary ?? Object.values(props.widget.sources)[0]
})
const canOpen = computed(() => props.catalog.collections.some(collection => collection.id === source.value?.collectionId))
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

function openSource() {
  if (source.value && canOpen.value) emit('open', source.value)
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
    @pointerdown="startPress" @pointermove="movePress" @pointerup="endPress" @pointercancel="endPress"
    @lostpointercapture="endPress" @click.capture="filterClick" @contextmenu="filterContextMenu"
  >
    <div :data-testid="isChart ? 'chart' : undefined" class="relative flex h-full min-w-0 flex-col">
      <UButton
        v-if="canOpen" type="button" class="widget-cover absolute inset-0 size-full rounded-[16px]" color="neutral" variant="ghost"
        data-testid="widget-open" :aria-label="`${widget.title} · Открыть записи`" @click="openSource"
      />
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
.widget-card:not([data-background="surface"]) .widget-content { min-block-size: 154px; }
.widget-card:not([data-background="surface"]) .widget-content > :deep([data-widget-block="group"]) { flex: 1; }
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
