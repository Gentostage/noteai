<script setup lang="ts">
import type { BoardSummary } from '#shared/boards'
import type { SectionMeta } from '#shared/model'
import { entryTitle, type NotebookTree } from '#shared/planner'
import type { EntryDraft } from '~/composables/useEntryDrafts'
import { useSidebarEditing, type BoardTarget, type MenuTarget, type SectionTarget } from '~/composables/useSidebarEditing'
import { useSidebarTree, type SidebarEntry, type SidebarGroup } from '~/composables/useSidebarTree'
import type { useWorkspacePanel } from '~/composables/useWorkspacePanel'

const props = defineProps<{
  sections: SectionMeta[]
  schemaVersion?: number
  planner?: SectionMeta
  notes?: SectionMeta
  boards: BoardSummary[]
  activeBoardId?: string
  selected: string | null
  notesPage: boolean
  entryId?: string
  profile: boolean
  help: boolean
  tree: NotebookTree['items']
  drafts: EntryDraft[]
  groupNames: Record<SidebarGroup, string>
  saveGroup: (key: SidebarGroup, name: string) => Promise<void>
  beforeChange: ReturnType<typeof useWorkspacePanel>['beforeChange']
}>()
const emit = defineEmits<{
  hide: []
  search: [opener: HTMLElement]
  select: [id: string | null]
  profile: []
  help: []
  createSection: [opener: HTMLElement]
  openNote: [id: string]
  openBoard: [id: string]
  openDraft: [draft: EntryDraft]
  memory: [sectionId: string]
  configure: [sectionId: string]
  entriesChanged: []
  sectionsChanged: []
  boardsChanged: []
  deleted: [id: string]
  boardDeleted: [id: string]
}>()

type PageTarget = SectionTarget | BoardTarget

const groupKeys: SidebarGroup[] = ['tables', 'boards', 'notes']
const sidebar = useTemplateRef<HTMLElement>('sidebar')
const scroll = useTemplateRef('scroll')
const id = useId()
const actions = useTemplateRef('actions')
const tree = useSidebarTree(() => props.tree, (): SidebarEntry | undefined => editing.temporaryEntry.value)
const sidebarFocus = useSidebarFocus(sidebar, props, tree)
const editing = useSidebarEditing(props, tree, sidebarFocus, emit)
const drag = useSidebarDrag(tree, editing)
const { groups } = tree
const { focusCurrent, rowButton, rovingId } = sidebarFocus
const { edit, editId, name, busy, visibleSections, visibleBoards, toggleGroup, startCreate, startCreateBoard, saveName, cancelName, targetId, targetTitle } = editing
const { dropTarget, dragOver, dragLeave, dropEntry } = drag
const menuTarget = computed(() => actions.value?.menuTarget)
const pages = computed<{ tables: SectionTarget[], boards: BoardTarget[] }>(() => ({
  tables: visibleSections.value.map(section => ({ type: 'section', section: { ...section }, schemaVersion: props.schemaVersion })),
  boards: visibleBoards.value.map(board => ({ type: 'board', board })),
}))

function followSelection(scrollToEntry = true) {
  if (props.activeBoardId) {
    groups.boards = true
    const boardId = props.activeBoardId
    if (scrollToEntry) void nextTick(() => rowButton(boardId)?.scrollIntoView({ block: 'nearest' }))
  }
  else if (props.entryId) {
    const entry = tree.byId.value.get(props.entryId)
    if (!entry) return
    tree.expandTo(entry.parentId)
    rovingId.value = entry.id
    if (scrollToEntry) void nextTick(() => rowButton(entry.id)?.scrollIntoView({ block: 'nearest' }))
  }
  else if (props.sections.some(section => section.id === props.selected)) {
    groups.tables = true
  }
}

onMounted(() => followSelection())
watch([() => props.entryId, () => props.selected, () => props.activeBoardId], () => followSelection())
watch(() => props.boards.some(board => board.id === props.activeBoardId), (visible) => {
  if (visible) followSelection()
})
watch(() => props.entryId ? tree.byId.value.get(props.entryId)?.parentId : undefined, (parent, previous) => {
  if (parent !== undefined && parent !== previous) followSelection(previous === undefined)
})

watch(() => props.tree, () => {
  const top = scroll.value?.scrollTop
  if (top !== undefined) void nextTick(() => {
    if (scroll.value) scroll.value.scrollTop = top
  })
  editing.followTreeChange()
})

function newNote(parentId: string | null = null) {
  startCreate(false, parentId)
}
defineExpose({ focusCurrent, newNote })

function showMenu(event: MouseEvent | KeyboardEvent, target: MenuTarget) {
  actions.value?.showMenu(event, target)
}

const inSection = computed(() => !props.profile && !props.help)

function currentPage(page: PageTarget) {
  if (!inSection.value) return false
  if (page.type === 'board') return props.activeBoardId === page.board.id
  return !props.activeBoardId && !props.entryId && props.selected === page.section.id
}

function openPage(page: PageTarget) {
  if (page.type === 'board') emit('openBoard', page.board.id)
  else emit('select', page.section.id)
}
</script>

<template>
  <nav ref="sidebar" class="workspace-sidebar" aria-label="Разделы" data-testid="sidebar">
    <div class="sidebar-top">
      <b>NoteAI</b>
      <button type="button" class="sidebar-icon" aria-label="Найти, Ctrl+K" aria-keyshortcuts="Control+k Meta+k" title="Найти, Ctrl+K" @click="emit('search', $event.currentTarget as HTMLElement)">
        <UIcon name="i-lucide-search" aria-hidden="true" />
      </button>
      <button type="button" class="sidebar-icon" aria-label="Скрыть панель" title="Скрыть панель" @click="emit('hide')">
        <UIcon name="i-lucide-panel-left" aria-hidden="true" />
      </button>
    </div>

    <div ref="scroll" class="sidebar-scroll">
      <div class="sidebar-row" :class="{ 'is-current': inSection && selected === null && !entryId && !activeBoardId }">
        <button type="button" class="sidebar-link" data-sidebar-focus="home" :aria-current="inSection && selected === null && !entryId && !activeBoardId ? 'page' : undefined" @click="emit('select', null)">
          <span class="sidebar-name-text">Главная</span>
        </button>
      </div>
      <div v-if="planner" class="sidebar-row" :class="{ 'is-current': inSection && selected === planner.id }">
        <button type="button" class="sidebar-link" :data-sidebar-focus="planner.id" :aria-current="inSection && selected === planner.id ? 'page' : undefined" @click="emit('select', planner.id)">
          <span class="sidebar-name-text">{{ planner.name }}</span>
        </button>
      </div>

      <template v-for="group in groupKeys" :key="group">
        <div
          class="sidebar-group"
          :class="{
            'is-current': group === 'notes' && notesPage && !profile,
            'is-drop-target': group === 'notes' && dropTarget === null,
          }"
          @contextmenu="showMenu($event, { type: 'group', key: group })"
          @dragover="group === 'notes' && dragOver($event, null)"
          @dragleave="group === 'notes' && dragLeave($event)"
          @drop="group === 'notes' && dropEntry($event, null)"
        >
          <template v-if="editId === group">
            <span class="sidebar-indent" />
            <ShellSidebarName :key="group" v-model="name" :busy="busy" :limit="80" @save="saveName" @cancel="cancelName" />
          </template>
          <template v-else-if="group === 'notes'">
            <button
              type="button" class="sidebar-group-toggle" aria-label="Дерево заметок"
              :aria-expanded="groups.notes" :aria-controls="id + '-notes'"
              @click="toggleGroup('notes')" @keydown="showMenu($event, { type: 'group', key: 'notes' })"
            >
              <UIcon name="i-lucide-chevron-right" class="sidebar-chevron" :class="{ 'is-open': groups.notes }" aria-hidden="true" />
            </button>
            <button
              type="button" class="sidebar-group-link sidebar-notes-link" data-sidebar-focus="notes"
              :aria-current="notesPage && !profile ? 'page' : undefined" :disabled="!notes"
              @click="notes && emit('select', notes.id)" @keydown="showMenu($event, { type: 'group', key: 'notes' })"
            >
              <span class="sidebar-name-text" :title="groupNames.notes">{{ groupNames.notes }}</span>
            </button>
          </template>
          <button
            v-else type="button" class="sidebar-group-link" :data-sidebar-focus="group"
            :aria-expanded="groups[group]" :aria-controls="id + '-' + group"
            @click="toggleGroup(group)" @keydown="showMenu($event, { type: 'group', key: group })"
          >
            <UIcon name="i-lucide-chevron-right" class="sidebar-chevron" :class="{ 'is-open': groups[group] }" aria-hidden="true" />
            <span class="sidebar-name-text" :title="groupNames[group]">{{ groupNames[group] }}</span>
          </button>
          <button
            type="button" class="sidebar-menu-button"
            :aria-label="'Меню группы ' + groupNames[group]" aria-haspopup="menu"
            :aria-expanded="menuTarget?.type === 'group' && menuTarget.key === group" title="Меню"
            @click="showMenu($event, { type: 'group', key: group })"
          ><UIcon name="i-lucide-ellipsis" aria-hidden="true" /></button>
          <button
            v-if="group === 'tables'" type="button" class="sidebar-icon sidebar-group-action"
            aria-label="Создать раздел" title="Создать раздел" :disabled="schemaVersion === undefined"
            @click="emit('createSection', $event.currentTarget as HTMLElement)"
          ><UIcon name="i-lucide-plus" aria-hidden="true" /></button>
          <button
            v-else-if="group === 'boards'" type="button" class="sidebar-icon sidebar-group-action"
            aria-label="Новая доска" title="Новая доска" @click="startCreateBoard($event.currentTarget as HTMLElement)"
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

        <div v-if="group !== 'notes'" v-show="groups[group]" :id="id + '-' + group">
          <div
            v-for="page in pages[group]" :key="targetId(page)" class="sidebar-row"
            :class="{ 'is-current': currentPage(page) }" @contextmenu="showMenu($event, page)"
          >
            <template v-if="editId === targetId(page)">
              <span class="sidebar-indent" />
              <ShellSidebarName v-model="name" :busy="busy" :limit="page.type === 'board' ? 300 : 200" @save="saveName" @cancel="cancelName" />
            </template>
            <template v-else>
              <button
                type="button" class="sidebar-link" :data-sidebar-focus="targetId(page)"
                :aria-current="currentPage(page) ? 'page' : undefined" @click="openPage(page)" @keydown="showMenu($event, page)"
              >
                <span class="sidebar-name-text" :title="targetTitle(page)">{{ targetTitle(page) }}</span>
              </button>
              <button
                type="button" class="sidebar-menu-button" :aria-label="(page.type === 'board' ? 'Меню доски ' : 'Меню раздела ') + targetTitle(page)"
                aria-haspopup="menu" title="Меню" :aria-expanded="menuTarget?.type === page.type && targetId(menuTarget) === targetId(page)"
                @click="showMenu($event, page)"
              ><UIcon name="i-lucide-ellipsis" aria-hidden="true" /></button>
            </template>
          </div>
          <div v-if="group === 'boards' && edit?.type === 'createBoard'" class="sidebar-row">
            <span class="sidebar-indent" />
            <ShellSidebarName v-model="name" :busy="busy" :limit="300" placeholder="Новая доска" @save="saveName" @cancel="cancelName" />
          </div>
        </div>

        <div v-else v-show="groups.notes" :id="id + '-notes'">
          <SidebarNotesTree
            :tree="tree" :editing="editing" :drag="drag" :sidebar-focus="sidebarFocus"
            :label="groupNames.notes" :profile="profile" :entry-id="entryId"
            :menu-entry-id="menuTarget?.type === 'entry' ? menuTarget.entry.id : undefined"
            @menu="showMenu"
            @open-note="emit('openNote', $event)"
          />
        </div>
        <div v-if="group !== 'tables'" v-show="groups[group]">
          <div v-for="draft in drafts.filter(item => item.area === group)" :key="draft.key" class="sidebar-row">
            <button type="button" class="sidebar-link" @click="emit('openDraft', draft)">
              <span class="sidebar-name-text">{{ entryTitle({ title: draft.values.title.trim(), preview: draft.values.body }) }}</span>
              <span class="sidebar-draft">Черновик</span>
            </button>
          </div>
        </div>
      </template>
    </div>

    <div class="sidebar-footer">
      <div class="sidebar-row" :class="{ 'is-current': help }">
        <button type="button" class="sidebar-link" data-sidebar-focus="help" :aria-current="help ? 'page' : undefined" @click="emit('help')">
          <span class="sidebar-name-text">Справка</span>
        </button>
      </div>
      <div class="sidebar-row" :class="{ 'is-current': profile }">
        <button type="button" class="sidebar-link" data-sidebar-focus="profile" :aria-current="profile ? 'page' : undefined" @click="emit('profile')">
          <span class="sidebar-name-text">Профиль</span>
        </button>
      </div>
    </div>

    <SidebarActions
      ref="actions" :tree="tree" :editing="editing" :sidebar-focus="sidebarFocus"
      :notes-id="notes?.id" :selected="selected" :before-change="beforeChange" :id-prefix="id" :boards="boards"
      @memory="emit('memory', $event)" @configure="emit('configure', $event)"
      @select="emit('select', $event)" @deleted="emit('deleted', $event)" @board-deleted="emit('boardDeleted', $event)"
    />
  </nav>
</template>

<style scoped src="./sidebar-rows.css"></style>
