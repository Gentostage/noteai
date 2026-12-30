<script setup lang="ts">
import type { SectionMeta } from '#shared/model'
import { entryTitle, type NotebookTree } from '#shared/planner'
import type { EntryDraft } from '~/composables/useEntryDrafts'
import { useSidebarEditing, type MenuTarget, type SectionTarget } from '~/composables/useSidebarEditing'
import { useSidebarTree, type SidebarEntry, type SidebarGroup } from '~/composables/useSidebarTree'
import type { useWorkspacePanel } from '~/composables/useWorkspacePanel'

const props = defineProps<{
  sections: SectionMeta[]
  schemaVersion?: number
  planner?: SectionMeta
  notes?: SectionMeta
  selected: string | null
  notesPage: boolean
  entryId?: string
  profile: boolean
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
  createSection: []
  openNote: [id: string]
  openDraft: [draft: EntryDraft]
  memory: [sectionId: string]
  configure: [sectionId: string]
  entriesChanged: []
  sectionsChanged: []
  deleted: [id: string]
}>()

const groupKeys: SidebarGroup[] = ['tables', 'notes']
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
const { editId, name, busy, visibleSections, toggleGroup, startCreate, saveName, cancelName } = editing
const { dropTarget, dragOver, dragLeave, dropEntry } = drag
const menuTarget = computed(() => actions.value?.menuTarget)
const drafts = computed(() => props.drafts.filter(draft => draft.area === 'notes'))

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
  editing.followTreeChange()
})

function newNote(parentId: string | null = null) {
  startCreate(false, parentId)
}
defineExpose({ focusCurrent, newNote })

function showMenu(event: MouseEvent | KeyboardEvent, target: MenuTarget) {
  actions.value?.showMenu(event, target)
}

function sectionTarget(section: SectionMeta): SectionTarget {
  return { type: 'section', section: { ...section }, schemaVersion: props.schemaVersion }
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
                @click="emit('select', section.id)" @keydown="showMenu($event, sectionTarget(section))"
              >
                <span class="sidebar-name-text" :title="section.name">{{ section.name }}</span>
              </button>
              <button
                type="button" class="sidebar-menu-button" :aria-label="'Меню раздела ' + section.name" aria-haspopup="menu" title="Меню"
                :aria-expanded="menuTarget?.type === 'section' && menuTarget.section.id === section.id"
                @click="showMenu($event, sectionTarget(section))"
              ><UIcon name="i-lucide-ellipsis" aria-hidden="true" /></button>
            </template>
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

    <SidebarActions
      ref="actions" :tree="tree" :editing="editing" :sidebar-focus="sidebarFocus"
      :notes-id="notes?.id" :selected="selected" :before-change="beforeChange" :id-prefix="id"
      @memory="emit('memory', $event)" @configure="emit('configure', $event)"
      @select="emit('select', $event)" @deleted="emit('deleted', $event)"
    />
  </nav>
</template>

<style scoped src="./sidebar-rows.css"></style>
