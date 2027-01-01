<script setup lang="ts">
import { boardCardCount, type BoardSummary } from '#shared/boards'
import { DropdownMenuContent, DropdownMenuItem, DropdownMenuPortal, DropdownMenuRoot, DropdownMenuTrigger } from 'reka-ui'
import type { MenuTarget, useSidebarEditing } from '~/composables/useSidebarEditing'
import type { useSidebarFocus } from '~/composables/useSidebarFocus'
import type { useSidebarTree } from '~/composables/useSidebarTree'

const props = defineProps<{
  tree: ReturnType<typeof useSidebarTree>
  editing: ReturnType<typeof useSidebarEditing>
  sidebarFocus: ReturnType<typeof useSidebarFocus>
  notesId?: string
  boards: BoardSummary[]
  selected: string | null
  beforeChange: (id: string) => Promise<boolean>
  idPrefix: string
}>()
const emit = defineEmits<{
  memory: [sectionId: string]
  configure: [sectionId: string]
  select: [id: string | null]
  deleted: [id: string]
  boardDeleted: [id: string]
}>()
type Confirmation = Exclude<MenuTarget, { type: 'group' }>
type Action = 'rename' | 'archive' | 'delete' | 'move' | 'pin' | 'new-note' | 'new-folder' | 'memory' | 'configure'
type MenuItem = { action: Action, label: string, disabled?: boolean, danger?: boolean }

const { tree, editing, sidebarFocus } = props
const { busy, beginEdit, targetId, targetTitle, startCreate, changeSection, entryAction, boardAction, notifyError, pinEntry } = editing
const { rowButton, restoreFocus } = sidebarFocus
const picker = useTemplateRef('picker')
const menu = shallowRef<{ target: MenuTarget, dialog?: HTMLElement, style: Record<string, string> }>()
const confirmation = shallowRef<Confirmation>()
const menuTarget = computed(() => menu.value?.target)
let menuOpener: HTMLElement | undefined
let dialogOpener: HTMLElement | undefined
const dialogFallback = ref<string>()

function showMenu(event: MouseEvent | KeyboardEvent, target: MenuTarget) {
  if (event.type === 'keydown') {
    const { key, shiftKey } = event as KeyboardEvent
    if (key !== 'ContextMenu' && !(shiftKey && key === 'F10')) return
  }
  if (busy.value) return
  const opener = event.currentTarget
  if (!(opener instanceof HTMLElement)) return
  event.preventDefault()
  event.stopPropagation()
  const point = event instanceof MouseEvent && event.type === 'contextmenu' && (event.clientX || event.clientY)
    ? new DOMRect(event.clientX, event.clientY) : undefined
  // Выдвижная панель удерживает фокус в диалоге. Из меню в body он тут же
  // вернулся бы в панель, а меню закрылось бы по interact-outside.
  const dialog = opener.closest<HTMLElement>('[role="dialog"]') ?? undefined
  const row = rowButton(targetId(target)) ?? undefined
  const anchor = opener.matches('button') ? opener : row
  menuOpener = dialog ? row ?? anchor : anchor
  // Меню одно на всё дерево, поэтому якорь ставим на место нажатия.
  const { left, top, width, height } = point ?? (anchor ?? opener).getBoundingClientRect()
  menu.value = { target, dialog, style: { left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` } }
}

function closeInDialog(event: KeyboardEvent) {
  if (!menu.value?.dialog) return
  // Escape закрывает только меню, оставляя выдвижную панель открытой.
  event.stopPropagation()
  event.preventDefault()
  menu.value = undefined
}

function closeMenuFocus(event: Event) {
  event.preventDefault()
  if (menuOpener) restoreFocus(menuOpener)
  menuOpener = undefined
}

const menuItems = computed<MenuItem[]>(() => {
  const target = menu.value?.target
  if (!target) return []
  const rename: MenuItem = { action: 'rename', label: 'Переименовать' }
  if (target.type === 'group') {
    return target.key === 'notes' && props.notesId ? [{ action: 'memory', label: 'Память' }, rename] : [rename]
  }
  if (target.type === 'section') return [
    { action: 'memory', label: 'Память' },
    { action: 'configure', label: 'Настроить обзор' },
    rename,
    { action: 'archive', label: 'Убрать', danger: true },
  ]
  const remove: MenuItem = { action: 'delete', label: 'Удалить', danger: true }
  if (target.type === 'board') return [rename, remove]
  const entryItems: MenuItem[] = target.entry.folder ? [
    { action: 'new-note', label: 'Новая заметка' },
    { action: 'new-folder', label: 'Новая папка', disabled: tree.path(target.entry.id).length >= 5 },
  ] : [{ action: 'pin', label: target.entry.pinned ? 'Открепить' : 'Закрепить' }]
  return [...entryItems, rename, { action: 'move', label: 'Переместить' }, remove]
})

function chooseAction(action: Action) {
  const target = menu.value?.target
  const opener = menuOpener
  if (action !== 'pin') menuOpener = undefined
  if (!target) return
  switch (action) {
    case 'rename': beginEdit(target, opener); break
    case 'pin':
      if (target.type === 'entry') void pinEntry(target.entry)
      break
    case 'archive':
    case 'delete':
      if (target.type !== 'group') {
        dialogOpener = opener
        confirmation.value = target.type === 'board'
          ? { ...target, board: props.boards.find(board => board.id === target.board.id) ?? target.board }
          : target
      }
      break
    case 'move':
      if (target.type === 'entry') {
        dialogOpener = opener
        picker.value?.open(target.entry)
      }
      break
    case 'new-note':
    case 'new-folder':
      if (target.type === 'entry') startCreate(action === 'new-folder', target.entry.id, opener)
      break
    case 'memory': {
      const sectionId = target.type === 'section' ? target.section.id : props.notesId
      if (sectionId) emit('memory', sectionId)
      break
    }
    case 'configure':
      if (target.type === 'section') emit('configure', target.section.id)
      break
  }
}

const confirmationText = computed(() => {
  const target = confirmation.value
  if (!target) return ''
  const title = targetTitle(target)
  if (target.type === 'section') return `Убрать раздел «${title}»?`
  if (target.type === 'board') return `Удалить доску «${title}»?`
  return `Удалить «${title}»${target.entry.folder ? ' вместе с содержимым' : ''}?`
})

function boardCount(current: BoardSummary) {
  return current.cardCount + current.shelvedCount
}

const confirmationDescription = computed(() => {
  const target = confirmation.value
  if (target?.type === 'section') return 'Вернуть его будет нельзя.'
  if (target?.type !== 'board') return
  const count = boardCount(target.board)
  return count ? `На доске ${boardCardCount(count)}.` : undefined
})

function closeDialogFocus(event: Event) {
  event.preventDefault()
  const opener = dialogOpener
  const fallback = dialogFallback.value
  dialogOpener = undefined
  dialogFallback.value = undefined
  restoreFocus(opener, fallback)
}

async function confirmAction() {
  const target = confirmation.value
  if (!target || busy.value) return
  busy.value = true
  try {
    if (target.type === 'section') {
      await changeSection(target)
      if (props.selected === target.section.id) emit('select', null)
      dialogFallback.value = 'tables'
    }
    else if (target.type === 'board') {
      const { id, version } = target.board
      const index = props.boards.findIndex(board => board.id === id)
      const next = index < 0 ? undefined : props.boards[index + 1] ?? props.boards[index - 1]
      if (!await boardAction.send({ op: 'delete', id, expectedVersion: version, expectedCardCount: boardCount(target.board) })) return
      dialogFallback.value = next?.id ?? 'boards'
      emit('boardDeleted', id)
    }
    else {
      const { id, version, parentId } = target.entry
      if (!await props.beforeChange(id)) return
      if (!await entryAction.send({ op: 'delete', id, expectedVersion: version })) return
      emit('deleted', id)
      dialogFallback.value = parentId ?? 'notes'
    }
    dialogOpener = undefined
    confirmation.value = undefined
  }
  catch (error) {
    notifyError(error)
  }
  finally { busy.value = false }
}

function afterMove(id: string) {
  dialogOpener = undefined
  dialogFallback.value = id
}

defineExpose({ showMenu, menuTarget })
</script>

<template>
  <DropdownMenuRoot :open="!!menu" :modal="false" @update:open="!$event && (menu = undefined)">
    <DropdownMenuTrigger as-child>
      <span class="pointer-events-none fixed" aria-hidden="true" :style="menu?.style" />
    </DropdownMenuTrigger>
    <DropdownMenuPortal :to="menu?.dialog">
      <DropdownMenuContent
        class="sidebar-popover" aria-label="Действия" align="start" :side-offset="4" :collision-padding="8"
        loop @keydown.esc="closeInDialog" @close-auto-focus="closeMenuFocus" @interact-outside="menuOpener = undefined"
      >
        <DropdownMenuItem
          v-for="item in menuItems" :key="item.action" class="sidebar-popover-item"
          :class="{ 'is-danger': item.danger }" :disabled="item.disabled" @select="chooseAction(item.action)"
        >{{ item.label }}</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenuPortal>
  </DropdownMenuRoot>

  <UModal
    :open="!!confirmation" :title="confirmationText" :close="false" :dismissible="!busy"
    :description="confirmationDescription"
    :content="{ onCloseAutoFocus: closeDialogFocus }"
    :ui="{ title: confirmation?.type !== 'entry' ? 'wrap-anywhere' : undefined, content: 'max-w-sm' }"
    @update:open="!$event && !busy && (confirmation = undefined)"
  >
    <template #body>
      <div class="flex justify-end gap-2">
        <UButton type="button" color="neutral" variant="ghost" autofocus :disabled="busy" @click="confirmation = undefined">Отмена</UButton>
        <UButton type="button" color="error" :loading="busy" @click="confirmAction">
          {{ confirmation?.type === 'section' ? 'Убрать' : 'Удалить' }}
        </UButton>
      </div>
    </template>
  </UModal>

  <SidebarFolderPicker
    ref="picker" :tree="tree" :editing="editing" :id-prefix="idPrefix"
    @moved="afterMove" @close-auto-focus="closeDialogFocus"
  />
</template>

<style scoped>
/* Содержимое портала не получает область стилей компонента. */
:global(.sidebar-popover) {
  z-index: 80;
  display: grid;
  min-width: 180px;
  max-height: var(--reka-popper-available-height);
  overflow: auto;
  padding: 6px;
  border: 1px solid var(--ui-border);
  border-radius: 12px;
  background: var(--ui-bg);
  box-shadow: 0 10px 30px rgb(23 29 43 / 14%);
}

.sidebar-popover-item {
  min-block-size: 0;
  padding: 7px 12px;
  border-radius: 8px;
  color: var(--ui-text-highlighted);
  font-size: 14px;
}

.sidebar-popover-item.is-danger {
  color: var(--ui-error);
}

.sidebar-popover-item[data-highlighted] {
  background: var(--ui-bg-elevated);
}

.sidebar-popover-item[data-disabled] {
  opacity: 0.5;
  cursor: default;
}

@media (max-width: 820px), (pointer: coarse) {
  .sidebar-popover-item {
    min-block-size: 44px;
    padding: 11px 14px;
  }
}
</style>
