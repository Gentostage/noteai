<script setup lang="ts">
import { DropdownMenuContent, DropdownMenuItem, DropdownMenuPortal, DropdownMenuRoot, DropdownMenuTrigger } from 'reka-ui'
import type { Command } from '#shared/commands'
import type { SectionMeta } from '#shared/model'
import { entryTitle, type NotebookTree } from '#shared/planner'
import type { EntryDraft } from '~/composables/useEntryDrafts'
import { RequestError } from '~/composables/useNoteApi'
import { useSidebarTree, type SidebarEntry, type SidebarGroup, type SidebarTreeRow } from '~/composables/useSidebarTree'

const props = defineProps<{
  sections: SectionMeta[]
  schemaVersion?: number
  planner?: SectionMeta
  notes?: SectionMeta
  selected: string | null
  entryId?: string
  profile: boolean
  tree: NotebookTree['items']
  drafts: EntryDraft[]
  groupNames: Record<SidebarGroup, string>
  saveGroup: (key: SidebarGroup, name: string) => Promise<void>
  beforeChange: (id: string) => Promise<boolean>
}>()
const emit = defineEmits<{
  hide: []
  search: []
  select: [id: string | null]
  profile: []
  createSection: []
  openNote: [id: string]
  openDraft: [draft: EntryDraft]
  memory: [sectionId: string]
  configure: [sectionId: string]
  entriesChanged: []
  sectionsChanged: []
  deleted: [id: string]
}>()

type GroupTarget = { type: 'group', key: SidebarGroup }
type SectionTarget = { type: 'section', section: SectionMeta, schemaVersion?: number }
type EntryTarget = { type: 'entry', entry: SidebarEntry }
type CreateTarget = { type: 'create', entry: SidebarEntry }
type MenuTarget = EntryTarget | SectionTarget | GroupTarget
type EditTarget = MenuTarget | CreateTarget
type Confirmation = EntryTarget | SectionTarget
type Action = 'rename' | 'archive' | 'delete' | 'move' | 'new-note' | 'new-folder' | 'memory' | 'configure'
type MenuItem = { action: Action, label: string, disabled?: boolean, danger?: boolean }

const groupKeys: SidebarGroup[] = ['tables', 'notes']
const newEntryKey = 'new-entry'
const sidebar = useTemplateRef('sidebar')
const scroll = useTemplateRef('scroll')
const id = useId()
const api = useNoteApi()
const toast = useToast()
const entryAction = useEntryAction(() => emit('entriesChanged'))
const edit = shallowRef<EditTarget>()
const name = ref('')
const busy = ref(false)
const tree = useSidebarTree(() => props.tree, () => {
  const target = edit.value
  return target?.type === 'entry' || target?.type === 'create' ? target.entry : undefined
})
const { groups, rows, expanded } = tree
const drafts = computed(() => props.drafts.filter(draft => draft.area === 'notes'))
const visibleSections = computed(() => {
  const target = edit.value
  if (target?.type === 'section' && !props.sections.some(section => section.id === target.section.id)) {
    return [...props.sections, target.section]
  }
  return props.sections
})
const rovingId = ref<string>()
const menu = shallowRef<{ target: MenuTarget, style: Record<string, string> }>()
const confirmation = shallowRef<Confirmation>()
const moving = shallowRef<EntryTarget>()
const destinationQuery = ref('')
const destinationIndex = ref(0)
const dragging = shallowRef<{ entry: SidebarEntry, height: number }>()
const dropTarget = ref<string | null>()
let menuOpener: HTMLElement | undefined
let dialogOpener: HTMLElement | undefined
let editOpener: HTMLElement | undefined
let editOriginal = ''
let pendingFolderFocus: { id: string, parentId: string | null } | undefined
let sectionRetry: { key: string, clientId: string } | undefined
let typeahead = ''
let lastCharacterAt = 0

const editId = computed(() => edit.value && targetId(edit.value))
const startingTitle = computed(() => {
  const target = edit.value
  return target?.type === 'create' ? (target.entry.folder ? 'Новая папка' : 'Новая заметка') : undefined
})
const selectableRows = computed(() => rows.value.filter(({ entry }) => entry.id !== editId.value))
const treeActive = computed(() => {
  const visible = selectableRows.value
  return visible.find(({ entry }) => entry.id === rovingId.value)?.entry.id
    ?? visible.find(({ entry }) => entry.id === props.entryId)?.entry.id
    ?? visible[0]?.entry.id
})

function targetId(target: EditTarget) {
  if (target.type === 'group') return target.key
  if (target.type === 'section') return target.section.id
  return target.entry.id
}

function titleOf(entry: SidebarEntry) {
  return entryTitle({ title: entry.title, preview: '' })
}

function targetTitle(target: MenuTarget) {
  if (target.type === 'group') return props.groupNames[target.key]
  if (target.type === 'section') return target.section.name
  return titleOf(target.entry)
}

function focus(element?: HTMLElement | null, ensureVisible = false) {
  if (!element?.isConnected || !element.getClientRects().length) return false
  element.focus({ preventScroll: true })
  if (ensureVisible) element.scrollIntoView({ block: 'nearest' })
  return true
}

function rowButton(key: string) {
  return sidebar.value?.querySelector<HTMLElement>(`[data-sidebar-focus="${key}"]`)
}

function focusCurrent() {
  const input = sidebar.value?.querySelector<HTMLElement>('.sidebar-name')
  if (focus(input, true)) return
  const key = activeRow()
  if (focus(key && rowButton(key) || undefined, true)) return
  focus(rowButton(props.selected === props.notes?.id ? 'notes' : 'home'), true)
}

function activeRow() {
  if (props.profile) return 'profile'
  if (props.entryId && tree.byId.value.has(props.entryId)) return props.entryId
  return props.selected ?? 'home'
}

function restoreFocus(opener?: HTMLElement, fallback?: string) {
  void nextTick(() => {
    if (focus(opener) || (fallback && focus(rowButton(fallback), true))) return
    focusCurrent()
  })
}

function followSelection(scrollToNote = true) {
  if (props.entryId) {
    const entry = tree.byId.value.get(props.entryId)
    if (!entry) return
    tree.expandTo(entry.parentId)
    rovingId.value = entry.id
    if (scrollToNote) void nextTick(() => rowButton(entry.id)?.scrollIntoView({ block: 'nearest' }))
  }
  else if (props.sections.some(section => section.id === props.selected)) {
    groups.tables = true
  }
}

onMounted(() => followSelection())
watch([() => props.entryId, () => props.selected], () => followSelection())
watch(() => props.entryId ? tree.byId.value.get(props.entryId)?.parentId : undefined, (parent, previous) => {
  if (parent !== undefined && parent !== previous) followSelection(previous === undefined)
})

watch(() => props.tree, () => {
  const top = scroll.value?.scrollTop
  if (top !== undefined) void nextTick(() => {
    if (scroll.value) scroll.value.scrollTop = top
  })
  // При переносе из другой вкладки поле остаётся на той же строке с исходной версией.
  if (edit.value?.type === 'entry') {
    const entry = tree.byId.value.get(edit.value.entry.id) ?? edit.value.entry
    tree.expandTo(entry.parentId)
  }
  if (!pendingFolderFocus) return
  const { id, parentId } = pendingFolderFocus
  if (!tree.byId.value.has(id)) return
  pendingFolderFocus = undefined
  tree.expandTo(parentId)
  rovingId.value = id
  void nextTick(() => {
    if (document.activeElement === document.body || document.activeElement === rowButton(parentId ?? 'notes')) focus(rowButton(id), true)
  })
})

function stopEdit(fallback?: string, returnFocus = true) {
  const opener = editOpener
  edit.value = undefined
  editOpener = undefined
  if (returnFocus) restoreFocus(opener, fallback)
}

function beginEdit(target: EditTarget, opener?: HTMLElement) {
  if (busy.value) return
  pendingFolderFocus = undefined
  editOpener = opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : undefined)
  if (target.type === 'entry' || target.type === 'create') {
    tree.expandTo(target.entry.parentId)
    rovingId.value = target.entry.id
    name.value = target.entry.title
  }
  else {
    if (target.type === 'section') groups.tables = true
    name.value = targetTitle(target)
  }
  editOriginal = name.value
  edit.value = target
}

function startCreate(folder: boolean, parentId: string | null, opener?: HTMLElement) {
  if (parentId && !tree.byId.value.get(parentId)?.folder) return
  if (folder && tree.path(parentId).length >= 5) return
  beginEdit({
    type: 'create',
    entry: { id: newEntryKey, title: '', version: 0, parentId, folder },
  }, opener)
}

function newNote(parentId: string | null = null) {
  startCreate(false, parentId)
}
defineExpose({ focusCurrent, newNote })

function toggleGroup(group: SidebarGroup) {
  const target = edit.value
  if (target && groups[group] && (group === 'notes' ? target.type === 'entry' || target.type === 'create' : target.type === 'section')) {
    if (busy.value) return
    stopEdit(group, false)
  }
  groups[group] = !groups[group]
}

async function changeSection(target: SectionTarget, title?: string) {
  const sectionId = target.section.id
  const command: Command = title === undefined
    ? { op: 'archiveSection', sectionId } : { op: 'renameSection', sectionId, name: title }
  const key = JSON.stringify(command)
  if (sectionRetry?.key !== key) sectionRetry = { key, clientId: newClientId() }
  await api('/plan', {
    method: 'POST',
    body: { clientId: sectionRetry.clientId, commands: [command], expectedSchemaVersion: target.schemaVersion },
  })
  sectionRetry = undefined
  emit('sectionsChanged')
}

function notifyError(error: unknown) {
  toast.add({
    color: 'error',
    title: error instanceof RequestError ? error.message : 'Не удалось сохранить. Проверьте подключение.',
  })
  if (error instanceof RequestError && [404, 409].includes(error.status)) emit('sectionsChanged')
}

async function saveName() {
  const target = edit.value
  const title = name.value.trim()
  if (!target || !title || busy.value) return
  const key = targetId(target)
  if (target.type === 'group' && props.groupNames[target.key] !== editOriginal) {
    toast.add({ color: 'error', title: 'Название группы изменилось в другом окне. Отмените ввод и начните заново.' })
    return
  }
  if (title === editOriginal) return stopEdit(key)
  busy.value = true
  try {
    if (target.type === 'group') {
      await props.saveGroup(target.key, title)
    }
    else if (target.type === 'section') await changeSection(target, title)
    else if (target.type === 'entry') {
      const { id, version } = target.entry
      if (!await props.beforeChange(id)) return
      if (!await entryAction.send({ op: 'update', id, expectedVersion: version, title })) return
    }
    else {
      const { parentId, folder } = target.entry
      if (parentId && !await props.beforeChange(parentId)) return
      const result = await entryAction.send({ op: 'create', area: 'notes', parentId, folder, title })
      const id = result?.entries[0]?.id
      if (!id) return
      if (!folder) {
        stopEdit(parentId ?? 'notes', false)
        emit('openNote', id)
        return
      }
      pendingFolderFocus = { id, parentId }
      stopEdit(tree.byId.value.has(id) ? id : parentId ?? 'notes')
      return
    }
    stopEdit(key)
  }
  catch (error) {
    notifyError(error)
  }
  finally { busy.value = false }
}

function cancelName() {
  const target = edit.value
  if (!target || busy.value) return
  stopEdit(target.type === 'create' ? target.entry.parentId ?? 'notes' : targetId(target))
}

function showMenu(event: MouseEvent | KeyboardEvent, target: MenuTarget) {
  if (busy.value) return
  const opener = event.currentTarget
  if (!(opener instanceof HTMLElement)) return
  event.preventDefault()
  event.stopPropagation()
  const point = event instanceof MouseEvent && event.type === 'contextmenu' && (event.clientX || event.clientY)
    ? new DOMRect(event.clientX, event.clientY) : undefined
  menuOpener = opener.matches('button') ? opener : rowButton(targetId(target)) ?? undefined
  // Меню одно на всё дерево, поэтому якорь ставим на место нажатия.
  const { left, top, width, height } = point ?? (menuOpener ?? opener).getBoundingClientRect()
  menu.value = { target, style: { left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` } }
}

function menuKey(event: KeyboardEvent, target: MenuTarget) {
  if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) showMenu(event, target)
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
    return target.key === 'notes' && props.notes ? [{ action: 'memory', label: 'Память' }, rename] : [rename]
  }
  if (target.type === 'section') return [
    { action: 'memory', label: 'Память' },
    { action: 'configure', label: 'Настроить обзор' },
    rename,
    { action: 'archive', label: 'В архив', danger: true },
  ]
  const folderItems: MenuItem[] = target.entry.folder ? [
    { action: 'new-note', label: 'Новая заметка' },
    { action: 'new-folder', label: 'Новая папка', disabled: tree.path(target.entry.id).length >= 5 },
  ] : []
  return [...folderItems, rename, { action: 'move', label: 'Переместить' }, { action: 'delete', label: 'Удалить', danger: true }]
})

function chooseAction(action: Action) {
  const target = menu.value?.target
  const opener = menuOpener
  menuOpener = undefined
  if (!target) return
  switch (action) {
    case 'rename': beginEdit(target, opener); break
    case 'archive':
    case 'delete':
      if (target.type !== 'group') {
        dialogOpener = opener
        confirmation.value = target
      }
      break
    case 'move':
      if (target.type === 'entry') {
        dialogOpener = opener
        destinationQuery.value = ''
        destinationIndex.value = 0
        moving.value = target
      }
      break
    case 'new-note':
    case 'new-folder':
      if (target.type === 'entry') startCreate(action === 'new-folder', target.entry.id, opener)
      break
    case 'memory': {
      const sectionId = target.type === 'section' ? target.section.id : props.notes?.id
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
  if (target.type === 'section') return `Отправить «${title}» в архив?`
  return `Удалить «${title}»${target.entry.folder ? ' вместе с содержимым' : ''}?`
})

const dialogFallback = ref<string>()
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

const moveHeight = computed(() => {
  const entry = moving.value?.entry
  return entry?.folder ? tree.folderHeight(entry.id) : 0
})
const destinations = computed(() => {
  const entry = moving.value?.entry
  if (!entry) return []
  const folders = tree.folders.value.filter(folder => tree.canMove(entry, folder.id, moveHeight.value))
  const options = [
    ...(tree.canMove(entry, null, moveHeight.value) ? [{ id: null, title: 'Без папки', path: '' }] : []),
    ...folders.map(folder => ({ id: folder.id, title: titleOf(folder), path: tree.path(folder.parentId).map(titleOf).join(' / ') })),
  ]
  const term = destinationQuery.value.trim().toLocaleLowerCase('ru')
  return options.filter(option => `${option.title} ${option.path}`.toLocaleLowerCase('ru').includes(term))
})

async function moveEntry(entry: SidebarEntry, parentId: string | null, height: number) {
  if (busy.value || !tree.canMove(entry, parentId, height)) return false
  busy.value = true
  try {
    if (!await props.beforeChange(entry.id)) return false
    const saved = await entryAction.send({ op: 'move', id: entry.id, expectedVersion: entry.version, parentId })
    if (!saved) return false
    tree.expandTo(parentId)
    return true
  }
  catch (error) {
    notifyError(error)
    return false
  }
  finally { busy.value = false }
}

async function chooseDestination(parentId: string | null) {
  const entry = moving.value?.entry
  if (!entry || !await moveEntry(entry, parentId, moveHeight.value)) return
  dialogOpener = undefined
  dialogFallback.value = entry.id
  moving.value = undefined
}

function onDestinationKey(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return
  const options = destinations.value
  if (!options.length) return
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault()
    const offset = event.key === 'ArrowDown' ? 1 : -1
    destinationIndex.value = Math.max(0, Math.min(options.length - 1, destinationIndex.value + offset))
    void nextTick(() => document.getElementById(`${id}-destination-${destinationIndex.value}`)?.scrollIntoView({ block: 'nearest' }))
  }
  else if (event.key === 'Enter' && !event.repeat) {
    event.preventDefault()
    const option = options[destinationIndex.value]
    if (option) void chooseDestination(option.id)
  }
}

watch(destinations, () => { destinationIndex.value = 0 })

function onTreeKey(event: KeyboardEvent, row: SidebarTreeRow) {
  const { entry } = row
  menuKey(event, { type: 'entry', entry })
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

function startDrag(event: DragEvent, entry: SidebarEntry) {
  if (edit.value || busy.value || !event.dataTransfer) {
    event.preventDefault()
    return
  }
  dragging.value = { entry, height: entry.folder ? tree.folderHeight(entry.id) : 0 }
  event.dataTransfer.effectAllowed = 'move'
  event.dataTransfer.setData('text/plain', '')
}

function endDrag() {
  dragging.value = undefined
  dropTarget.value = undefined
}

function canDrop(parentId: string | null) {
  const source = dragging.value
  return !!source && tree.canMove(source.entry, parentId, source.height)
}

function dragOver(event: DragEvent, parentId: string | null) {
  if (!canDrop(parentId)) {
    dropTarget.value = undefined
    return
  }
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
  dropTarget.value = parentId
}

function dragLeave(event: DragEvent) {
  const row = event.currentTarget
  if (row instanceof HTMLElement && event.relatedTarget instanceof Node && row.contains(event.relatedTarget)) return
  dropTarget.value = undefined
}

function dropEntry(event: DragEvent, parentId: string | null) {
  const source = dragging.value
  if (!source || !canDrop(parentId)) return
  event.preventDefault()
  endDrag()
  void moveEntry(source.entry, parentId, source.height)
}

function sectionTarget(section: SectionMeta): SectionTarget {
  return { type: 'section', section: { ...section }, schemaVersion: props.schemaVersion }
}

</script>

<template>
  <nav ref="sidebar" class="workspace-sidebar" aria-label="Разделы" data-testid="sidebar">
    <div class="sidebar-top">
      <b>NoteAI</b>
      <button type="button" class="sidebar-icon" aria-label="Найти, Ctrl+K" aria-keyshortcuts="Control+k Meta+k" title="Найти, Ctrl+K" @click="emit('search')">
        <UIcon name="i-lucide-search" aria-hidden="true" />
      </button>
      <button type="button" class="sidebar-icon" aria-label="Скрыть панель" title="Скрыть панель" @click="emit('hide')">
        <UIcon name="i-lucide-panel-left" aria-hidden="true" />
      </button>
    </div>

    <div ref="scroll" class="sidebar-scroll">
      <div class="sidebar-row" :class="{ 'is-current': !profile && selected === null && !entryId }">
        <button type="button" class="sidebar-link" data-sidebar-focus="home" :aria-current="!profile && selected === null && !entryId ? 'page' : undefined" @click="emit('select', null)">
          <span class="sidebar-name-text">Главная</span>
        </button>
      </div>
      <div v-if="planner" class="sidebar-row" :class="{ 'is-current': !profile && selected === planner.id }">
        <button type="button" class="sidebar-link" :data-sidebar-focus="planner.id" :aria-current="!profile && selected === planner.id ? 'page' : undefined" @click="emit('select', planner.id)">
          <span class="sidebar-name-text">{{ planner.name }}</span>
        </button>
      </div>

      <template v-for="group in groupKeys" :key="group">
        <div
          class="sidebar-group" :class="{ 'is-drop-target': group === 'notes' && dropTarget === null }"
          @contextmenu="showMenu($event, { type: 'group', key: group })"
          @dragover="group === 'notes' && dragOver($event, null)"
          @dragleave="group === 'notes' && dragLeave($event)"
          @drop="group === 'notes' && dropEntry($event, null)"
        >
          <template v-if="editId === group">
            <span class="sidebar-indent" />
            <ShellSidebarName :key="group" v-model="name" :busy="busy" :limit="80" @save="saveName" @cancel="cancelName" />
          </template>
          <button
            v-else type="button" class="sidebar-group-link" :data-sidebar-focus="group"
            :aria-expanded="groups[group]" :aria-controls="id + '-' + group"
            @click="toggleGroup(group)" @keydown="menuKey($event, { type: 'group', key: group })"
          >
            <UIcon name="i-lucide-chevron-right" class="sidebar-chevron" :class="{ 'is-open': groups[group] }" aria-hidden="true" />
            <span class="sidebar-name-text" :title="groupNames[group]">{{ groupNames[group] }}</span>
          </button>
          <button
            type="button" class="sidebar-menu-button"
            :aria-label="'Меню группы ' + groupNames[group]" aria-haspopup="menu"
            :aria-expanded="menu?.target.type === 'group' && menu.target.key === group" title="Меню"
            @click="showMenu($event, { type: 'group', key: group })"
          ><UIcon name="i-lucide-ellipsis" aria-hidden="true" /></button>
          <button
            v-if="group === 'tables'" type="button" class="sidebar-icon sidebar-group-action"
            aria-label="Создать раздел" title="Создать раздел" @click="emit('createSection')"
          ><UIcon name="i-lucide-plus" aria-hidden="true" /></button>
          <template v-else>
            <button type="button" class="sidebar-icon sidebar-group-action" aria-label="Новая заметка" title="Новая заметка" @click="startCreate(false, null, $event.currentTarget as HTMLElement)">
              <UIcon name="i-lucide-square-pen" aria-hidden="true" />
            </button>
            <button type="button" class="sidebar-icon sidebar-group-action" aria-label="Новая папка" title="Новая папка" @click="startCreate(true, null, $event.currentTarget as HTMLElement)">
              <UIcon name="i-lucide-folder-plus" aria-hidden="true" />
            </button>
          </template>
        </div>

        <div v-if="group === 'tables'" v-show="groups.tables" :id="id + '-tables'">
          <div
            v-for="section in visibleSections" :key="section.id" class="sidebar-row"
            :class="{ 'is-current': !profile && !entryId && selected === section.id }"
            @contextmenu="showMenu($event, sectionTarget(section))"
          >
            <template v-if="editId === section.id">
              <span class="sidebar-indent" />
              <ShellSidebarName v-model="name" :busy="busy" :limit="200" @save="saveName" @cancel="cancelName" />
            </template>
            <template v-else>
              <button
                type="button" class="sidebar-link" :data-sidebar-focus="section.id"
                :aria-current="!profile && !entryId && selected === section.id ? 'page' : undefined"
                @click="emit('select', section.id)" @keydown="menuKey($event, sectionTarget(section))"
              >
                <span class="sidebar-name-text" :title="section.name">{{ section.name }}</span>
              </button>
              <button
                type="button" class="sidebar-menu-button" :aria-label="'Меню раздела ' + section.name" aria-haspopup="menu" title="Меню"
                :aria-expanded="menu?.target.type === 'section' && menu.target.section.id === section.id"
                @click="showMenu($event, sectionTarget(section))"
              ><UIcon name="i-lucide-ellipsis" aria-hidden="true" /></button>
            </template>
          </div>
        </div>

        <div v-else v-show="groups.notes" :id="id + '-notes'">
          <div role="tree" :aria-label="groupNames.notes" data-testid="notebook">
            <div v-for="row in rows" :key="row.entry.id" class="sidebar-tree-row" role="presentation">
              <span
                v-for="level in row.depth" :key="level" class="sidebar-branch-line"
                :style="{ insetInlineStart: ((level - 1) * 14 + 10) + 'px' }" aria-hidden="true"
              />
              <div
                class="sidebar-row" role="presentation" :style="{ marginInlineStart: (row.depth * 14) + 'px' }"
                :class="{ 'is-current': !profile && entryId === row.entry.id, 'is-drop-target': row.entry.folder && dropTarget === row.entry.id }"
                @contextmenu="editId !== row.entry.id && showMenu($event, { type: 'entry', entry: row.entry })"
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
                    :aria-expanded="menu?.target.type === 'entry' && menu.target.entry.id === row.entry.id"
                    @click="showMenu($event, { type: 'entry', entry: row.entry })"
                  ><UIcon name="i-lucide-ellipsis" aria-hidden="true" /></button>
                </template>
              </div>
              <div
                v-if="row.entry.folder && expanded.has(row.entry.id) && !tree.children.value.get(row.entry.id)?.length"
                class="sidebar-empty" :style="{ marginInlineStart: ((row.depth + 1) * 14 - 4) + 'px' }"
              >Пусто</div>
            </div>
          </div>

          <div v-for="draft in drafts" :key="draft.key" class="sidebar-row">
            <button type="button" class="sidebar-link" @click="emit('openDraft', draft)">
              <span class="sidebar-name-text">{{ entryTitle({ title: draft.values.title.trim(), preview: draft.values.body }) }}</span>
              <span class="sidebar-draft">Черновик</span>
            </button>
          </div>
        </div>
      </template>
    </div>

    <div class="sidebar-footer">
      <div class="sidebar-row" :class="{ 'is-current': profile }">
        <button type="button" class="sidebar-link" data-sidebar-focus="profile" :aria-current="profile ? 'page' : undefined" @click="emit('profile')">
          <span class="sidebar-name-text">Профиль</span>
        </button>
      </div>
    </div>

    <DropdownMenuRoot :open="!!menu" :modal="false" @update:open="!$event && (menu = undefined)">
      <DropdownMenuTrigger as-child>
        <span class="pointer-events-none fixed" aria-hidden="true" :style="menu?.style" />
      </DropdownMenuTrigger>
      <DropdownMenuPortal>
        <DropdownMenuContent
          class="sidebar-popover" aria-label="Действия" align="start" :side-offset="4" :collision-padding="8"
          loop @close-auto-focus="closeMenuFocus" @interact-outside="menuOpener = undefined"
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
      :content="{ onCloseAutoFocus: closeDialogFocus }" :ui="{ content: 'max-w-sm' }"
      @update:open="!$event && !busy && (confirmation = undefined)"
    >
      <template #body>
        <div class="flex justify-end gap-2">
          <UButton type="button" color="neutral" variant="ghost" autofocus :disabled="busy" @click="confirmation = undefined">Отмена</UButton>
          <UButton type="button" color="error" :loading="busy" @click="confirmAction">
            {{ confirmation?.type === 'section' ? 'В архив' : 'Удалить' }}
          </UButton>
        </div>
      </template>
    </UModal>

    <UModal
      :open="!!moving" title="Куда переместить" :close="false" :dismissible="!busy"
      :content="{ onCloseAutoFocus: closeDialogFocus }" :ui="{ content: 'max-w-lg', body: 'p-0 sm:p-0' }"
      @update:open="!$event && !busy && (moving = undefined)"
    >
      <template #body>
        <input
          v-model="destinationQuery" class="sidebar-picker-input" type="search" autofocus
          aria-label="Найти папку" placeholder="Найти папку" :disabled="busy" @keydown="onDestinationKey"
        >
        <div class="sidebar-picker-results">
          <button
            v-for="(option, index) in destinations" :id="id + '-destination-' + index" :key="option.id ?? 'root'"
            class="sidebar-destination" type="button" :class="{ 'is-highlighted': index === destinationIndex }"
            :disabled="busy" @click="chooseDestination(option.id)"
          >
            <span>{{ option.title }}</span>
            <small v-if="option.path">{{ option.path }}</small>
          </button>
          <p v-if="!destinations.length" class="px-3 py-2 text-sm text-muted">Подходящих папок нет</p>
        </div>
        <div class="flex justify-end px-3 pb-3">
          <UButton type="button" color="neutral" variant="ghost" :disabled="busy" @click="moving = undefined">Отмена</UButton>
        </div>
      </template>
    </UModal>
  </nav>
</template>

<style scoped>
.workspace-sidebar {
  --sidebar-accent: #1c55c4;
  --sidebar-background: var(--ui-bg-muted);
  --sidebar-hover: #ebeef3;
  --sidebar-selected: #e1e9f9;
  --sidebar-muted: #5e697d;
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  color: var(--ui-text);
  background: var(--sidebar-background);
}

:global(.dark .workspace-sidebar) {
  --sidebar-accent: #75aafa;
  --sidebar-background: #121315;
  --sidebar-hover: #242527;
  --sidebar-selected: #1f2c42;
  --sidebar-muted: var(--ui-text-muted);
}

.sidebar-top {
  display: flex;
  flex: 0 0 48px;
  align-items: center;
  gap: 2px;
  padding: 0 8px 0 30px;
}

.sidebar-top b {
  margin-inline-end: auto;
  color: var(--ui-text-highlighted);
  font-weight: 600;
}

.sidebar-scroll {
  flex: 1;
  min-height: 0;
  overflow: auto;
  overflow-anchor: none;
  overscroll-behavior: contain;
  padding: 0 8px 24px;
}

.sidebar-row,
.sidebar-group {
  display: flex;
  align-items: center;
  min-width: 0;
  border-radius: 7px;
}

.sidebar-row {
  min-height: 30px;
  padding-inline-end: 4px;
  font-size: 14px;
  line-height: 1.35;
  user-select: none;
}

.sidebar-row:hover,
.sidebar-row:has([aria-expanded='true'].sidebar-menu-button) {
  background: var(--sidebar-hover);
}

.sidebar-row.is-current,
.sidebar-group.is-drop-target,
.sidebar-row.is-drop-target {
  color: var(--sidebar-accent);
  background: var(--sidebar-selected);
}

.sidebar-row.is-current {
  font-weight: 500;
}

.sidebar-row.is-drop-target,
.sidebar-group.is-drop-target {
  box-shadow: inset 0 0 0 1.5px var(--sidebar-accent);
}

.sidebar-link,
.sidebar-group-link {
  display: flex;
  position: relative;
  flex: 1;
  align-items: center;
  min-inline-size: 0;
  min-block-size: 30px;
  border-radius: 7px;
  padding-inline-start: 22px;
  text-align: start;
}

.sidebar-link:focus-visible,
.sidebar-group-link:focus-visible,
.sidebar-icon:focus-visible,
.sidebar-menu-button:focus-visible {
  outline: 2px solid var(--sidebar-accent);
  outline-offset: -2px;
}

.sidebar-group {
  height: 28px;
  margin-block: 16px 2px;
  color: var(--sidebar-muted);
  font-size: 13px;
  font-weight: 500;
}

.sidebar-group-link {
  min-block-size: 0;
  height: 100%;
}

.sidebar-name-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sidebar-chevron {
  position: absolute;
  inset-inline-start: 4px;
  width: 14px;
  height: 14px;
  color: var(--sidebar-muted);
  transition: transform 120ms;
}

.sidebar-chevron.is-open {
  transform: rotate(90deg);
}

.sidebar-icon,
.sidebar-menu-button {
  display: grid;
  flex: none;
  place-items: center;
  min-block-size: 0;
  min-inline-size: 0;
  width: 32px;
  height: 32px;
  border-radius: 8px;
  color: var(--sidebar-muted);
}

.sidebar-icon:hover,
.sidebar-menu-button:hover {
  background: var(--sidebar-hover);
  color: var(--ui-text-highlighted);
}

.sidebar-icon > span {
  width: 17px;
  height: 17px;
}

.sidebar-group-action {
  width: 26px;
  height: 26px;
}

.sidebar-group-action > span,
.sidebar-menu-button > span {
  width: 16px;
  height: 16px;
}

.sidebar-menu-button {
  width: 24px;
  height: 24px;
  border-radius: 6px;
  opacity: 0;
}

.sidebar-menu-button:hover {
  background: var(--ui-border);
}

.sidebar-row:hover .sidebar-menu-button,
.sidebar-row:focus-within .sidebar-menu-button,
.sidebar-group:hover .sidebar-menu-button,
.sidebar-group:focus-within .sidebar-menu-button,
.sidebar-menu-button[aria-expanded='true'] {
  opacity: 1;
}

.sidebar-indent {
  flex: 0 0 22px;
}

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

.sidebar-draft {
  margin-inline-start: auto;
  padding-inline: 8px;
  color: var(--sidebar-muted);
  font-size: 12px;
}

.sidebar-footer {
  flex: none;
  border-top: 1px solid var(--ui-border);
  padding: 6px 8px max(6px, env(safe-area-inset-bottom));
}

/* Содержимое переносится в body и не получает область стилей компонента. */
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

.sidebar-picker-input {
  width: 100%;
  padding: 12px 16px;
  border-bottom: 1px solid var(--ui-border);
  font-size: 16px;
}

.sidebar-picker-results {
  max-height: 50dvh;
  overflow: auto;
  padding: 8px;
}

.sidebar-destination {
  display: flex;
  width: 100%;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  border-radius: 8px;
  padding: 8px 12px;
  text-align: start;
  overflow-wrap: anywhere;
}

.sidebar-destination:hover,
.sidebar-destination.is-highlighted {
  background: var(--ui-bg-elevated);
}

.sidebar-destination small {
  color: var(--ui-text-muted);
}

@media (max-width: 820px), (pointer: coarse) {
  .sidebar-row {
    min-height: 44px;
    font-size: 16px;
  }

  .sidebar-row:has(.sidebar-menu-button) {
    min-height: 46px;
  }

  .sidebar-link {
    min-block-size: 44px;
  }

  .sidebar-group {
    height: 40px;
  }

  .sidebar-icon,
  .sidebar-group-action {
    width: 44px;
    height: 44px;
  }

  .sidebar-menu-button {
    width: 44px;
    height: 44px;
    opacity: 1;
  }

  .sidebar-popover-item {
    min-block-size: 44px;
    padding: 11px 14px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .sidebar-chevron {
    transition: none;
  }
}
</style>
