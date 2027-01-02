<script setup lang="ts">
import type { DropdownMenuItem } from '@nuxt/ui'
import type { TableAction } from '~/utils/editor-table-actions'

const props = defineProps<{
  desktop: boolean
  row: number
  col: number
  rows: number
  cols: number
  alignment: 'left' | 'right' | 'center' | null
  cell: HTMLTableCellElement
}>()
type Action = TableAction | 'next' | 'appendRow' | 'appendColumn'
type Menu = 'row' | 'column'
type MenuEntry = { kind: Menu, label: string, side: 'right' | 'bottom', items: DropdownMenuItem[][] }
const emit = defineEmits<{ action: [action: Action] }>()
const open = ref<Menu>()
const position = shallowRef<Record<string, string>>()
let returnFocus: Menu | undefined

function item(label: string, action: TableAction, disabled = false, color?: 'error'): DropdownMenuItem {
  return { label, disabled, color, onSelect: () => emit('action', action) }
}

const menus = computed<MenuEntry[]>(() => [
  { kind: 'row', label: 'Строка', side: 'right', items: [
    [item('Добавить выше', 'above', props.row === 0), item('Добавить ниже', 'below')],
    [item('Поднять', 'up', props.row < 2), item('Опустить', 'down', props.row === 0 || props.row === props.rows - 1)],
    [item('Удалить строку', 'deleteRow', props.row === 0, 'error')],
  ] },
  { kind: 'column', label: 'Столбец', side: 'bottom', items: [
    [item('Добавить слева', 'left'), item('Добавить справа', 'right')],
    [item('Сдвинуть влево', 'moveLeft', props.col === 0), item('Сдвинуть вправо', 'moveRight', props.col === props.cols - 1)],
    [item('Выровнять по левому краю', 'alignLeft', props.alignment === 'left'), item('Выровнять по правому краю', 'alignRight', props.alignment === 'right')],
    [item('Удалить столбец', 'deleteColumn', props.cols <= 1, 'error'), item('Удалить таблицу', 'deleteTable', false, 'error')],
  ] },
])

function setOpen(kind: Menu, value: boolean) {
  if (value) {
    open.value = kind
    returnFocus = kind
  }
  else if (open.value === kind) open.value = undefined
}

function dismissOutside(kind: Menu, event: Event) {
  if (returnFocus !== kind) return
  if (event.target instanceof Element && event.target.closest('.md-table-controls')) return
  returnFocus = undefined
}

function restoreCell(kind: Menu, event: Event) {
  event.preventDefault()
  if (returnFocus !== kind || open.value) return
  returnFocus = undefined
  const active = props.cell.ownerDocument.activeElement
  if (active?.matches('.md-table-input')) return
  props.cell.querySelector<HTMLTextAreaElement>('.md-table-input')?.focus({ preventScroll: true })
}

watch([() => props.cell, () => props.desktop], ([cell, desktop], _, cleanup) => {
  position.value = undefined
  if (!desktop) return
  const table = cell.closest('table')
  const grid = cell.closest('.md-table-grid')
  if (!table || !grid) return

  const place = () => {
    const frame = grid.getBoundingClientRect()
    const bounds = table.getBoundingClientRect()
    if (!bounds.width || !bounds.height) {
      position.value = undefined
      return
    }
    const current = cell.getBoundingClientRect()
    position.value = {
      '--md-table-left': `${bounds.left - frame.left}px`,
      '--md-table-top': `${bounds.top - frame.top}px`,
      '--md-table-width': `${bounds.width}px`,
      '--md-table-height': `${bounds.height}px`,
      '--md-table-row-y': `${current.top - frame.top + current.height / 2}px`,
      '--md-table-col-x': `${current.left - frame.left + current.width / 2}px`,
    }
  }

  place()
  const observer = new ResizeObserver(place)
  for (const element of [table, grid, cell]) observer.observe(element)
  cleanup(() => observer.disconnect())
}, { immediate: true, flush: 'post' })
</script>

<template>
  <Teleport defer to="#entry-toolbar" :disabled="desktop">
    <div
      class="md-table-controls" :class="desktop ? 'md-table-handles' : 'md-table-toolbar'"
      :style="desktop ? position : undefined" :data-positioned="!desktop || !!position"
      role="toolbar" aria-label="Действия с таблицей" contenteditable="false"
    >
      <UDropdownMenu
        v-for="menu in menus" :key="menu.kind" :open="open === menu.kind" :items="menu.items" :modal="false"
        :ui="{ content: 'md-table-menu', item: desktop ? 'min-h-9' : 'min-h-11' }"
        :content="{
          side: desktop ? menu.side : 'top', align: 'start', sideOffset: 4,
          onInteractOutside: event => dismissOutside(menu.kind, event),
          onCloseAutoFocus: event => restoreCell(menu.kind, event),
        }"
        @update:open="setOpen(menu.kind, $event)"
      >
        <button
          type="button" class="md-table-control" :class="'md-table-control-' + menu.kind"
          :aria-label="menu.label" :title="desktop ? menu.label : undefined" @pointerdown.prevent
        >
          <UIcon v-if="desktop" :name="menu.kind === 'row' ? 'i-lucide-ellipsis-vertical' : 'i-lucide-ellipsis'" aria-hidden="true" />
          <template v-else>{{ menu.label }}</template>
        </button>
      </UDropdownMenu>
      <template v-if="desktop">
        <button
          type="button" class="md-table-control md-table-control-append-column" aria-label="Добавить столбец" title="Добавить столбец"
          @pointerdown.prevent @click="emit('action', 'appendColumn')"
        >
          <UIcon name="i-lucide-plus" aria-hidden="true" />
        </button>
        <button
          type="button" class="md-table-control md-table-control-append-row" aria-label="Добавить строку" title="Добавить строку"
          @pointerdown.prevent @click="emit('action', 'appendRow')"
        >
          <UIcon name="i-lucide-plus" aria-hidden="true" />
        </button>
      </template>
      <button v-else type="button" class="md-table-control" @pointerdown.prevent @click="emit('action', 'next')">Дальше</button>
    </div>
  </Teleport>
</template>
