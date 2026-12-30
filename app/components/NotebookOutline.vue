<script setup lang="ts">
import { EditorView } from '@codemirror/view'
import { UPopover, USlideover } from '#components'
import type { NoteHeading } from '~/utils/editor-headings'

const props = defineProps<{ view: EditorView, items: NoteHeading[], desktop: boolean }>()
const open = ref(false)
const active = ref(0)
const indent = computed(() => props.items.reduce((level, item) => Math.min(level, item.level), 6))
const list = useTemplateRef('list')
const scroller = () => props.view.dom.closest<HTMLElement>('[data-entry-scroll]')!

function show(value: boolean) {
  open.value = value
  if (!value) return
  const { view, items } = props
  const y = scroller().getBoundingClientRect().top + 18 - view.documentTop
  active.value = Math.max(0, items.findLastIndex(item => view.lineBlockAt(item.from).top <= y))
}

function focusItem(pos: number) {
  const button = list.value?.children[pos] as HTMLElement | undefined
  button?.focus({ preventScroll: true })
  button?.scrollIntoView({ block: 'nearest' })
}

function focusCurrent(event: Event) {
  event.preventDefault()
  focusItem(active.value)
}

function navigate(event: KeyboardEvent) {
  const index = Array.prototype.indexOf.call(list.value?.children, event.target)
  const count = props.items.length
  if (event.key === 'ArrowDown') focusItem((index + 1) % count)
  else if (event.key === 'ArrowUp') focusItem((index + count - 1) % count)
  else if (event.key === 'Home') focusItem(0)
  else if (event.key === 'End') focusItem(count - 1)
  else return
  event.preventDefault()
}

function jump(from: number) {
  open.value = false
  const { view } = props
  const outer = scroller()
  // Для последнего короткого раздела оставляем место снизу только по запросу.
  const top = view.documentTop + view.lineBlockAt(from).top - outer.getBoundingClientRect().top
  const space = parseFloat(outer.style.getPropertyValue('--heading-space')) || 0
  const extra = Math.max(0, space + top + outer.scrollTop + outer.clientHeight - outer.scrollHeight - 8)
  outer.style.setProperty('--heading-space', extra + 'px')
  view.dispatch({ effects: EditorView.scrollIntoView(from, { y: 'start', yMargin: 12 }) })
}
</script>

<template>
  <component
    :is="desktop ? UPopover : USlideover" :open="open"
    v-bind="desktop ? {} : { side: 'bottom', title: 'Оглавление' }"
    :content="{ align: 'end', sideOffset: 4, onOpenAutoFocus: focusCurrent }"
    :ui="desktop
      ? { content: 'w-60 max-h-(--reka-popover-content-available-height) rounded-xl p-1.5 shadow-lg' }
      : { content: 'h-auto max-h-[76dvh] rounded-t-[18px] px-2.5 pt-3 pb-[max(16px,env(safe-area-inset-bottom))]', overlay: 'bg-black/15' }"
    @update:open="show"
  >
    <UButton
      icon="i-lucide-list" aria-label="Оглавление" title="Оглавление" variant="ghost"
      class="size-11 shrink-0 justify-center" :color="open ? 'primary' : 'neutral'"
    />
    <template #content>
      <h2 v-if="!desktop" class="w-full px-2.5 pb-2 text-start text-sm font-semibold text-highlighted">Оглавление</h2>
      <nav ref="list" aria-label="Заголовки заметки" class="min-h-0 overflow-y-auto overscroll-contain" @keydown="navigate">
        <button
          v-for="(item, index) in items" :key="item.from" type="button" class="heading"
          :class="{ 'text-muted': item.level > indent }" :style="{ paddingInlineStart: (10 + 15 * (item.level - indent)) + 'px' }"
          :aria-current="index === active ? 'location' : undefined" @click="jump(item.from)"
        >
          {{ item.label }}
        </button>
      </nav>
    </template>
  </component>
</template>

<style scoped>
nav { max-height: min(60dvh, var(--reka-popover-content-available-height, 70dvh) - 14px); }
.heading {
  display: block;
  width: 100%;
  min-block-size: 34px;
  padding: 6px 10px;
  text-align: start;
  font-size: 13.5px;
  overflow-wrap: anywhere;
  border-radius: 7px;
}
.heading:hover { background-color: var(--ui-bg-elevated); }
.heading[aria-current] {
  color: color-mix(in srgb, var(--ui-primary) 80%, var(--ui-text-highlighted));
  background-color: color-mix(in srgb, var(--ui-primary) 13%, var(--ui-bg));
}
@media (pointer: coarse), (width <= 820px) {
  .heading { min-block-size: 44px; font-size: 14px; }
}
</style>
