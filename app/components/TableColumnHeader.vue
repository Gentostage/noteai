<script setup lang="ts">
import type { DropdownMenuItem } from '@nuxt/ui'
import type { FieldMeta } from '#shared/model'
import type { Query } from '#shared/query'
import { tableColumnMaxWidth, tableColumnMinWidth } from '#shared/table-columns'
import { useArrangeGesture } from '~/composables/useArrangeGesture'
import type { useTableColumns } from '~/composables/useTableColumns'
import { isDateField } from '~/utils/collectionColumns'
import { tableFilterField } from '~/utils/tableFilters'

type Sort = Query['orderBy'][number]
const props = defineProps<{
  field: FieldMeta
  columns: ReturnType<typeof useTableColumns>
  sort: Sort
  part?: boolean
  groupBy?: string
}>()
const emit = defineEmits<{
  sort: [key: string, direction: Sort['direction']]
  filter: [field: FieldMeta]
  group: [fieldId: string | undefined]
}>()
const root = useTemplateRef<HTMLElement>('root')
const trigger = useTemplateRef<HTMLButtonElement>('trigger')
const pinned = computed(() => props.field.id === props.columns.titleId.value)
const sortable = computed(() => !props.part && !props.field.computed)
const filterable = computed(() => !props.part && tableFilterField(props.field))
const groupable = computed(() => filterable.value && (
  ['choice', 'link', 'boolean'].includes(props.field.type) || isDateField(props.field)
))
const direction = computed(() => props.sort.key === props.field.id ? props.sort.direction : undefined)
const numeric = computed(() => ['integer', 'decimal', 'money'].includes(props.field.type))

function changeSort(direction: Sort['direction']) {
  emit('sort', props.field.id, direction)
}

async function hideColumn() {
  const header = root.value?.closest('th')
  const neighbor = header?.previousElementSibling ?? header?.nextElementSibling
  const saved = await props.columns.setHidden(props.field.id, true)
  await nextTick()
  const focus = saved ? neighbor?.querySelector('button') : trigger.value
  focus?.focus({ preventScroll: true })
}

const items = computed<DropdownMenuItem[][]>(() => [
  ...(sortable.value ? [[
    { label: 'По возрастанию', onSelect: () => changeSort('asc') },
    { label: 'По убыванию', onSelect: () => changeSort('desc') },
  ]] : []),
  ...(filterable.value ? [[
    { label: 'Отобрать', onSelect: () => emit('filter', props.field) },
    ...(groupable.value ? [{
      label: props.groupBy === props.field.id ? 'Убрать группы' : 'Сгруппировать',
      onSelect: () => emit('group', props.groupBy === props.field.id ? undefined : props.field.id),
    }] : []),
  ]] : []),
  [
    { label: 'Настроить', onSelect: () => props.columns.open(props.field, trigger.value ?? undefined) },
    ...(!pinned.value ? [{ label: 'Скрыть', onSelect: () => { void hideColumn() } }] : []),
  ],
])

function returnMenuFocus(event: Event) {
  if (props.columns.page.value) event.preventDefault()
}

function scrollContainer(table: HTMLElement) {
  for (let parent = table.parentElement; parent; parent = parent.parentElement) {
    if (parent.scrollWidth > parent.clientWidth && /auto|scroll/.test(getComputedStyle(parent).overflowX)) return parent
  }
}

useArrangeGesture(root, (target, input) => {
  const header = root.value?.closest<HTMLElement>('th[data-field-id]')
  const table = header?.closest('table')
  if (input === 'touch' || !header || !table || props.columns.busy.value || !(target instanceof Element)) return
  const fieldId = props.field.id
  const initial = props.columns.snapshot()
  if (target.closest('[data-column-resize]')) {
    const startWidth = header.getBoundingClientRect().width
    let width: number | undefined
    return {
      activation: 'move',
      source: header,
      move: (_, { x }) => {
        width = x ? Math.min(tableColumnMaxWidth, Math.max(tableColumnMinWidth, Math.round(startWidth + x))) : undefined
        props.columns.setPreviewWidth(width === undefined ? undefined : { fieldId, width })
      },
      finish: (commit) => {
        if (commit && width !== undefined && width !== Math.round(startWidth)) {
          void props.columns.resize(fieldId, width, initial).finally(() => props.columns.setPreviewWidth())
        }
        else props.columns.setPreviewWidth()
      },
    }
  }
  if (pinned.value || !target.closest('[data-column-name]')) return
  const scroller = scrollContainer(table)
  let destination: { id: string, after: boolean, node: HTMLElement } | undefined
  function clearMarker() {
    destination?.node.removeAttribute('data-column-drop')
    destination = undefined
  }
  return {
    activation: 'move',
    source: header,
    move: ({ x, y }) => {
      clearMarker()
      const node = document.elementsFromPoint(x, y)
        .map(element => element.closest<HTMLElement>('th[data-field-id]'))
        .find(node => node?.closest('table') === table)
      const id = node?.dataset.fieldId
      if (!id || id === fieldId || !node) return
      const bounds = node.getBoundingClientRect()
      const after = x >= bounds.left + bounds.width / 2
      if (id === initial.titleId && !after) return
      destination = { id, after, node }
      node.dataset.columnDrop = after ? 'after' : 'before'
    },
    scroll: scroller ? () => [{ element: scroller, axis: 'x', edge: 40, speed: 12 }] : undefined,
    finish: (commit) => {
      const end = destination
      clearMarker()
      if (commit && end) void props.columns.move(fieldId, end.id, end.after, initial)
    },
  }
})
</script>

<template>
  <div ref="root" class="column-heading relative flex min-w-0 items-center pe-2" :class="{ 'flex-row-reverse': numeric }">
    <button
      v-if="sortable" type="button" data-column-name
      class="flex min-h-11 min-w-0 flex-1 select-none items-center gap-1 rounded-md ps-2 text-start font-semibold outline-primary hover:text-primary"
      :class="{ 'justify-end': numeric }"
      :aria-pressed="!!direction" :title="field.name"
      @click="changeSort(direction === 'asc' ? 'desc' : 'asc')"
    >
      <InlineText :text="field.name" class="line-clamp-2 min-w-0 wrap-anywhere whitespace-normal" />
      <UIcon v-if="direction" :name="direction === 'asc' ? 'i-lucide-arrow-up' : 'i-lucide-arrow-down'" class="size-3.5 shrink-0" />
    </button>
    <span
      v-else data-column-name :title="field.name"
      class="flex min-h-11 min-w-0 flex-1 select-none items-center ps-2 font-semibold"
      :class="{ 'justify-end text-end': numeric }"
    >
      <InlineText :text="field.name" class="line-clamp-2 min-w-0 wrap-anywhere whitespace-normal" />
    </span>
    <UDropdownMenu
      :items="items" :modal="false" :content="{ align: 'end', onCloseAutoFocus: returnMenuFocus }"
      :ui="{ item: 'min-h-10' }"
    >
      <button
        ref="trigger" type="button" :aria-label="`Действия со столбцом «${field.name}»`" :disabled="columns.busy.value"
        class="column-actions grid h-11 w-6 min-w-0! shrink-0 place-items-center rounded text-muted outline-primary hover:text-default"
      >
        <UIcon name="i-lucide-chevron-down" class="size-3.5" />
      </button>
    </UDropdownMenu>
    <span
      v-if="!columns.busy.value" data-column-resize aria-hidden="true"
      class="absolute inset-y-0 end-0 w-2 cursor-col-resize hover:border-e-2 hover:border-primary"
    />
  </div>
</template>

<style scoped>
@media (hover: hover) {
  .column-actions:not([aria-expanded='true'], :focus-visible) {
    opacity: 0;
  }

  .column-heading:hover .column-actions {
    opacity: 1;
  }
}

:global(th[data-column-drop='before']) {
  box-shadow: inset 2px 0 var(--ui-primary);
}

:global(th[data-column-drop='after']) {
  box-shadow: inset -2px 0 var(--ui-primary);
}
</style>
