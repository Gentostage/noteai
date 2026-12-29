<script setup lang="ts">
import type { useSidebarDrag } from '~/composables/useSidebarDrag'
import type { MenuTarget, useSidebarEditing } from '~/composables/useSidebarEditing'
import type { useSidebarFocus } from '~/composables/useSidebarFocus'
import type { SidebarEntry, SidebarTreeRow, useSidebarTree } from '~/composables/useSidebarTree'

const props = defineProps<{
  tree: ReturnType<typeof useSidebarTree>
  editing: ReturnType<typeof useSidebarEditing>
  drag: ReturnType<typeof useSidebarDrag>
  sidebarFocus: ReturnType<typeof useSidebarFocus>
  label: string
  profile: boolean
  entryId?: string
  menuEntryId?: string
}>()
const emit = defineEmits<{
  menu: [event: MouseEvent | KeyboardEvent, target: MenuTarget]
  openNote: [id: string]
}>()
const { tree, editing, drag, sidebarFocus } = props
const { rows, expanded, titleOf } = tree
const { edit, name, busy, editId, startingTitle, saveName, cancelName } = editing
const { dropTarget, dragOver, dragLeave, dropEntry, startDrag, endDrag } = drag
const { rovingId, focus, rowButton } = sidebarFocus
let typeahead = ''
let lastCharacterAt = 0

const selectableRows = computed(() => rows.value.filter(({ entry }) => entry.id !== editId.value))
const treeActive = computed(() => {
  const visible = selectableRows.value
  return visible.find(({ entry }) => entry.id === rovingId.value)?.entry.id
    ?? visible.find(({ entry }) => entry.id === props.entryId)?.entry.id
    ?? visible[0]?.entry.id
})

function onTreeKey(event: KeyboardEvent, row: SidebarTreeRow) {
  const { entry } = row
  emit('menu', event, { type: 'entry', entry })
  if (event.defaultPrevented || event.isComposing) return
  const items = selectableRows.value
  const position = items.findIndex(item => item.entry.id === entry.id)
  let target: string | null | undefined
  switch (event.key) {
    case 'ArrowDown': target = items[position + 1]?.entry.id; break
    case 'ArrowUp': target = items[position - 1]?.entry.id; break
    case 'Home': target = items[0]?.entry.id; break
    case 'End': target = items.at(-1)?.entry.id; break
    case 'ArrowRight':
      if (entry.folder && !expanded.value.has(entry.id)) tree.toggleFolder(entry.id)
      else if (items[position + 1]?.entry.parentId === entry.id) target = items[position + 1]?.entry.id
      break
    case 'ArrowLeft':
      if (entry.folder && expanded.value.has(entry.id)) tree.toggleFolder(entry.id)
      else target = entry.parentId
      break
    default: {
      if (event.key.length !== 1 || event.key === ' ' || event.ctrlKey || event.altKey || event.metaKey) return
      const now = performance.now()
      const key = event.key.toLocaleLowerCase('ru')
      typeahead = now - lastCharacterAt < 500 && typeahead !== key ? typeahead + key : key
      lastCharacterAt = now
      const ordered = [...items.slice(position + 1), ...items.slice(0, position + 1)]
      target = ordered.find(row => titleOf(row.entry).toLocaleLowerCase('ru').startsWith(typeahead))?.entry.id
    }
  }
  event.preventDefault()
  event.stopPropagation()
  if (target) {
    rovingId.value = target
    focus(rowButton(target), true)
  }
}

function activateEntry(entry: SidebarEntry) {
  rovingId.value = entry.id
  if (entry.folder) tree.toggleFolder(entry.id)
  else emit('openNote', entry.id)
}

</script>

<template>
  <div role="tree" :aria-label="label" data-testid="notebook">
    <div v-for="row in rows" :key="row.entry.id" class="sidebar-tree-row" role="presentation">
      <span
        v-for="level in row.depth" :key="level" class="sidebar-branch-line"
        :style="{ insetInlineStart: ((level - 1) * 14 + 10) + 'px' }" aria-hidden="true"
      />
      <div
        class="sidebar-row" role="presentation" :style="{ marginInlineStart: (row.depth * 14) + 'px' }"
        :class="{ 'is-current': !profile && entryId === row.entry.id, 'is-drop-target': row.entry.folder && dropTarget === row.entry.id }"
        @contextmenu="editId !== row.entry.id && emit('menu', $event, { type: 'entry', entry: row.entry })"
        @dragover="dragOver($event, row.entry.folder ? row.entry.id : row.entry.parentId)"
        @dragleave="dragLeave"
        @drop="dropEntry($event, row.entry.folder ? row.entry.id : row.entry.parentId)"
      >
        <template v-if="editId === row.entry.id">
          <span class="sidebar-indent" />
          <ShellSidebarName
            v-model="name" :busy="busy" :limit="300" :placeholder="startingTitle"
            @save="saveName" @cancel="cancelName"
          />
        </template>
        <template v-else>
          <button
            type="button" role="treeitem" class="sidebar-link"
            :tabindex="treeActive === row.entry.id ? 0 : -1"
            :aria-level="row.depth + 1" :aria-posinset="row.position" :aria-setsize="row.size"
            :aria-expanded="row.entry.folder ? expanded.has(row.entry.id) : undefined"
            :aria-current="!profile && entryId === row.entry.id ? 'page' : undefined"
            :aria-selected="row.entry.folder ? undefined : !profile && entryId === row.entry.id"
            :data-sidebar-focus="row.entry.id" :data-folder-entry="row.entry.folder ? row.entry.id : undefined"
            :data-open-entry="row.entry.folder ? undefined : row.entry.id" :draggable="!edit && !busy"
            @focus="rovingId = row.entry.id" @click="activateEntry(row.entry)" @keydown="onTreeKey($event, row)"
            @dragstart="startDrag($event, row.entry)" @dragend="endDrag"
          >
            <UIcon
              v-if="row.entry.folder" name="i-lucide-chevron-right" class="sidebar-chevron"
              :class="{ 'is-open': expanded.has(row.entry.id) }" aria-hidden="true"
            />
            <span class="sidebar-name-text" :title="titleOf(row.entry)">{{ titleOf(row.entry) }}</span>
          </button>
          <button
            type="button" tabindex="-1" class="sidebar-menu-button"
            :aria-label="'Меню: ' + titleOf(row.entry)" aria-haspopup="menu" title="Меню"
            :aria-expanded="menuEntryId === row.entry.id"
            @click="emit('menu', $event, { type: 'entry', entry: row.entry })"
          ><UIcon name="i-lucide-ellipsis" aria-hidden="true" /></button>
        </template>
      </div>
      <div
        v-if="row.entry.folder && expanded.has(row.entry.id) && !tree.children.value.get(row.entry.id)?.length"
        class="sidebar-empty" :style="{ marginInlineStart: ((row.depth + 1) * 14 - 4) + 'px' }"
      >Пусто</div>
    </div>
  </div>
</template>

<style scoped>
.sidebar-tree-row {
  position: relative;
}

.sidebar-branch-line {
  position: absolute;
  inset-block: 0;
  width: 1px;
  background: var(--ui-border);
  pointer-events: none;
}

.sidebar-empty {
  border-inline-start: 1px solid var(--ui-border);
  padding: 5px 10px 5px 25px;
  color: var(--sidebar-muted);
  font-size: 13px;
}
</style>
