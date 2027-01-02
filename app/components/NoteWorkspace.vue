<script setup lang="ts">
import { today } from '@internationalized/date'
import type { ChatItem, ChatTarget, ChatTransition } from '#shared/chat'
import type { GoalView } from '#shared/goals'
import { helpPath, type HelpPageAddress } from '#shared/help'
import type { DataChange, DataTarget } from '#shared/live'
import type { Session } from '#shared/model'
import type { UpcomingItem } from '#shared/upcoming'
import type { WidgetSource, WidgetView } from '#shared/widgets'
import type { ChatView } from '~/composables/useChatAreas'
import type { EntryDraft } from '~/composables/useEntryDrafts'
import type { MemoryPage } from '~/composables/usePlannerPages'
import { overviewTab } from '~/composables/useWorkspaceSection'
import { tableSource } from '~/utils/widget-render'

const props = defineProps<{ session: Session }>()
const chat = useTemplateRef('chat')
const workspace = useTemplateRef('workspace')
const pageContent = useTemplateRef('pageContent')
const sidebar = useTemplateRef('sidebar')
const panelButton = useTemplateRef('panelButton')
const chatButton = useTemplateRef('chatButton')
const search = useTemplateRef('search')
const searchOpen = computed(() => search.value?.opened)
const sectionView = useTemplateRef('sectionView')
const journalOpen = ref(false)
const journalRevision = ref(0)
const journalOpener = shallowRef<HTMLElement>()
const sectionCreateOpener = shallowRef<HTMLElement>()
const selectedGoal = shallowRef<{ goal: GoalView, opener: HTMLElement }>()
const sectionControls = useTemplateRef('sectionControls')
const boardPage = useTemplateRef('boardPage')
const notesPane = useTemplateRef('notesPane')
const entryEditor = useTemplateRef('entryEditor')
const notesRevision = ref(0)
const goalRevision = ref(0)
const entryUpdates = shallowRef<DataChange[]>([])
const noteDrafts = useNoteDrafts()
const entryDrafts = useEntryDrafts()
const panel = useWorkspacePanel(entryDrafts)
const { layout, tree, boards, groupNames } = panel
const plannerTab = ref('calendar')
const plannerDay = ref(today(props.session.timeZone).toString())
const historyOpen = ref(false)
const historyOpener = shallowRef<HTMLElement>()
const tabId = ref(overviewTab)
const pages = usePlannerPages(tabId, plannerTab, plannerDay)
const { sectionId, help, memory, entry: plannerPage, overlay, users, agents: agentsOpen } = pages
const mobileSidebar = useTemplateRef('mobileSidebar')
const searchPanel = computed(() => overlay.value === 'sidebar' ? mobileSidebar.value?.$el : undefined)
const active = useWorkspaceSection(sectionId, tabId)
const {
  catalog, isHome, isPlanner, isNotebook, isBoards, sections, section, collection, overviewEditing,
  selectTab, configureOverview, widgetSource, requestedRecordId,
} = active
const boardWorkspace = useBoardWorkspace(pages, active, panel)
const { board, cardId, visible: boardVisible, failed: boardFailed } = boardWorkspace
const { account, accountLoading, accountError, quotaWarning, chatBlocked, updateAccount, refreshAccount } =
  useWorkspaceAccount(toRef(props, 'session'))
const { wide, reducedMotion, size, keyboardOpen } = useWorkspaceViewport(pages)
const profileOpen = computed(() => memory.value?.view === 'profile')
const usersOpen = computed(() => users.value && props.session.account.admin)
const accountPageOpen = computed(() => usersOpen.value || agentsOpen.value)
const plannerRevision = ref(0)
const taskDrafts = computed(() => entryDrafts.drafts.value.filter(d => d.area === 'planner' && !d.expiresAt))
const transitionName = ref<string>()
const sectionName = computed(() => section.value?.name ?? transitionName.value)
const example = computed(() => isHome.value ? undefined : isPlanner.value ? 'Добавь дело на завтра'
  : isNotebook.value ? 'Запиши заметку «Идеи»' : isBoards.value ? undefined : 'Добавь запись за сегодня')
const hasPanel = computed(() => wide.value && !layout.hidden)
const tableScreen = computed(() => !isHome.value && !isPlanner.value && !isNotebook.value && !isBoards.value)
const selectingRecords = computed((): boolean => !help.value && !memory.value && !!sectionView.value?.records?.selecting)
const notesPage = computed(() => isNotebook.value && !help.value && !memory.value && !plannerPage.value)
const versions = computed(() => plannerPage.value?.versions)
const chatGroup = computed(() => memory.value ? 'other' : isNotebook.value ? 'notes'
  : isBoards.value ? 'boards' : tableScreen.value ? 'tables' : 'other')
const chatOpen = computed(() => !accountPageOpen.value && (wide.value ? layout.chats[chatGroup.value] : overlay.value === 'chat'))
const chatIcon = computed(() => !!help.value || !!memory.value || (isNotebook.value && !!plannerPage.value))
const chatLeaving = ref(false)
watch(chatOpen, (open) => {
  chatLeaving.value = !open && !wide.value && !accountPageOpen.value && !reducedMotion.matches
}, { flush: 'sync' })
watch([wide, accountPageOpen], ([isWide, showingAccountPage]) => {
  if (isWide || showingAccountPage) chatLeaving.value = false
})
const pageKey = computed(() => {
  if (help.value) return helpPath(help.value)
  if (usersOpen.value) return 'users'
  if (agentsOpen.value) return 'agents'
  if (memory.value) return `memory:${sectionId.value}:${memory.value.view}:${memory.value.entry?.key ?? ''}`
  if (plannerPage.value) return `entry:${plannerPage.value.key}${versions.value ? ':versions:' + versions.value : ''}`
  if (isHome.value) return 'home'
  if (isPlanner.value) return `planner:${plannerTab.value}`
  if (isNotebook.value) return 'notes'
  if (isBoards.value) return `board:${boardWorkspace.id.value}`
  return `section:${sectionId.value}:${tabId.value}`
})
watch(pageKey, (_key, _previous, onCleanup) => {
  if (reducedMotion.matches) return
  const animation = pageContent.value?.animate(
    [{ opacity: 0, transform: 'translateY(8px)' }, { opacity: 1, transform: 'none' }],
    { duration: 200, easing: 'ease-out' },
  )
  if (animation) {
    const stop = () => { if (reducedMotion.matches) animation.cancel() }
    reducedMotion.addEventListener('change', stop)
    onCleanup(() => {
      animation.cancel()
      reducedMotion.removeEventListener('change', stop)
    })
  }
}, { flush: 'post' })
const sidebarProps = computed(() => ({
  sections: catalog.value?.sections ?? [], schemaVersion: catalog.value?.schemaVersion,
  planner: catalog.value?.planner, notes: catalog.value?.notes,
  notesPage: notesPage.value, boards: boards.value, activeBoardId: boardWorkspace.id.value,
  selected: sectionId.value, entryId: isNotebook.value ? plannerPage.value?.target.id : undefined,
  profile: profileOpen.value || accountPageOpen.value, help: !!help.value, tree: tree.value, drafts: panel.drafts.value,
  groupNames: groupNames.value, saveGroup: panel.saveGroup, beforeChange: panel.beforeChange,
}))

function togglePanel() {
  if (!wide.value) {
    if (overlay.value === 'sidebar') pages.back()
    else pages.showOverlay('sidebar')
    return
  }
  layout.hidden = !layout.hidden
  void nextTick(() => {
    if (layout.hidden) panelButton.value?.$el.focus()
    else sidebar.value?.focusCurrent()
  })
}

function openMemory(view: MemoryPage['view'], id = sectionId.value) {
  pages.go({ sectionId: view === 'profile' ? null : id, memory: { view } })
  if (view === 'profile') {
    void refreshAccount()
    void reminders.settings.refresh()
  }
  void nextTick(() => notesPane.value?.focusHeading())
}

function openUsers() {
  if (props.session.account.admin) pages.go({ sectionId: null, users: true })
}

function openAgents() {
  pages.go({ sectionId: null, agents: true })
}

function noteOpened(entry: NonNullable<MemoryPage['entry']>) {
  if (memory.value) pages.go({ sectionId: sectionId.value, memory: { ...memory.value, entry } }, !!memory.value.entry)
}

function focusMenu() {
  if (boardVisible.value) boardPage.value?.focusMenu()
  else if (sectionControls.value) sectionControls.value.focusMenu()
  else if (hasPanel.value) sidebar.value?.focusCurrent()
  else panelButton.value?.$el.focus({ preventScroll: true })
}

watch(memory, (next, previous) => {
  if (previous && !next && !plannerPage.value && !accountPageOpen.value) void nextTick(focusMenu)
})
watch(accountPageOpen, (next, previous) => {
  if (previous && !next && profileOpen.value) void nextTick(() => notesPane.value?.focusHeading())
})
watch(overlay, (next, previous) => {
  search.value?.close()
  if (next) return
  void nextTick(() => {
    if (previous === 'sidebar') panelButton.value?.$el.focus({ preventScroll: true })
    if (previous === 'archive') focusMenu()
    if (previous === 'chat') focusChatTrigger()
  })
})

function openSearch(opener?: HTMLElement) {
  search.value?.show(opener)
}

function openHelp(page: HelpPageAddress, replace?: boolean) {
  pages.go({ sectionId: sectionId.value, help: page }, replace)
}

function shortcut(event: KeyboardEvent) {
  if (event.defaultPrevented || event.isComposing || searchOpen.value) return
  if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && isNotebook.value
    && !versions.value && !overlay.value && !document.querySelector('[role="dialog"], [role="menu"]')) {
    if ((event.code === 'KeyF' || event.key.toLowerCase() === 'f') && entryEditor.value?.find()) {
      event.preventDefault()
      return
    }
    if (wide.value && (event.code === 'KeyE' || event.key.toLowerCase() === 'e')
      && !event.repeat && event.keyCode !== 229 && !document.querySelector('[role="listbox"][aria-expanded="true"]')) {
      const field = document.activeElement
      if (field?.matches('input, textarea, [contenteditable="true"]') && !field.closest('[data-entry-scroll]')) return
      if (entryEditor.value?.toggleNoteMode()) event.preventDefault()
      return
    }
  }
  if (event.key === 'Escape' && overlay.value === 'chat' && !document.querySelector('[role="dialog"]')) {
    pages.back()
    return
  }
  if ((event.ctrlKey || event.metaKey) && event.code === 'KeyK'
    && (overlay.value === 'sidebar' || !document.querySelector('[role="dialog"]:not([data-state="closed"])'))) {
    event.preventDefault()
    openSearch()
  }
}
let initialLoad: ReturnType<typeof setTimeout> | undefined
onMounted(() => {
  window.addEventListener('keydown', shortcut)
  // Сначала подписываемся, затем читаем снимок, чтобы не потерять правку на старте.
  // Если прокси блокирует SSE, сам экран всё равно доступен.
  initialLoad = setTimeout(() => {
    if (!catalog.value && document.visibilityState === 'visible') {
      void refresh()
      void panel.loadTree()
      void panel.loadBoards()
      void panel.loadGroups()
    }
  }, 800)
})
onBeforeUnmount(() => {
  clearTimeout(initialLoad)
  window.removeEventListener('keydown', shortcut)
})

const reminders = useReminders(props.session.timeZone, (id) => {
  if (!catalog.value?.planner) return false
  if (plannerPage.value?.target.id !== id) openEntry({ id, area: 'planner' }, sectionName.value ?? 'Главная')
  else if (overlay.value) pages.back()
  return plannerPage.value?.target.id === id
}, () => {
  entryUpdates.value = []
  plannerChanged()
}, () => !!catalog.value?.planner)

const chatHighlights = provideChatHighlights(
  () => pageKey.value === 'planner:calendar' ? `${pageKey.value}:${plannerDay.value}` : pageKey.value,
  () => wide.value || (!chatOpen.value && !chatLeaving.value && overlay.value !== 'sidebar'),
)
const data = useWorkspaceData(pages, active, chatHighlights, () => openArea(null))
const { home, overview, overviewError, revision, refresh, refreshOverview, invalidateOverview } = data
const calculationId = computed(() => overlay.value?.startsWith('widget:') ? overlay.value.slice('widget:'.length) : undefined)
const calculation = shallowRef<WidgetView>()
let calculationOpener: HTMLElement | undefined
let calculationDestination: Parameters<typeof showSource> | undefined
let closingCalculation = false
watchEffect(() => {
  const id = calculationId.value
  if (!id) return
  const items = isHome.value ? home.value?.sections.flatMap(section => section.items) : overview.value?.items
  const widget = items?.find(item => item.id === id)
  if (widget?.calculations && Object.keys(widget.calculations).length) calculation.value = widget
  else if (calculation.value?.id === id) requestCalculationClose()
})
const chatStore = useNoteChat((changes) => {
  clearTimeout(initialLoad)
  if (journalOpen.value) journalRevision.value++
  // При переподключении набора изменений нет. Перечитываем текущее представление.
  const affects = (target: DataTarget, id?: string | null) => !changes || changes.some(change =>
    change.targets.includes(target) && (id === undefined || !change.sectionIds || change.sectionIds.includes(id)))
  if (affects('planner') || affects('reminders')) reminders.refresh()
  if (memory.value && affects('memory', profileOpen.value ? null : sectionId.value)) notesRevision.value++
  const entries = changes?.filter(change => change.targets.some(target =>
    target === 'planner' || target === 'notes' || target === 'boards'))
  if (!entries || entries.length) {
    entryUpdates.value = entries ?? []
    if ((!isBoards.value && affects(isNotebook.value ? 'notes' : 'planner'))
      || (isPlanner.value && plannerTab.value === 'calendar' && affects('boards'))) plannerRevision.value++
    if (isBoards.value) void boardWorkspace.load()
  }
  if (affects('notes')) void panel.loadTree()
  if (affects('boards')) void panel.loadBoards()
  if (affects('sidebar')) void panel.loadGroups()
  const structure = affects('catalog')
  const rows = affects('records')
  if (selectedGoal.value && (structure || rows || affects('goals', selectedGoal.value.goal.sectionId))) goalRevision.value++
  if (structure) return void refresh()
  if (isHome.value) {
    if (rows || affects('planner') || affects('widgets') || affects('goals')) invalidateOverview()
  }
  else if (tableScreen.value) {
    if (rows) revision.value++
    if (rows || affects('widgets', sectionId.value) || affects('goals', sectionId.value)) invalidateOverview()
  }
}, () => {
  void refreshAccount()
  if (profileOpen.value) void reminders.settings.refresh()
}, chatHighlights.changed, (target) => {
  const field = document.activeElement
  if (!chatOpen.value || searchOpen.value || versions.value || entryEditor.value?.editing || notesPane.value?.editing
    || document.querySelector('[role="dialog"], [role="menu"]')
    || (field?.matches('input, textarea, [contenteditable="true"]') && !field.closest('.chat-pane'))) return
  openChatTarget(target)
})
const area = computed(() => chatStore.areaFor(sectionId.value))
chatStore.keepHelpChat(() => !!help.value, area.value)
const draft = computed({
  get: () => (area.value.selected ?? area.value).draft,
  set: (value: string) => chatStore.editDraft(area.value.selected ?? area.value, value),
})
watch(area, chatStore.activate, { immediate: true, flush: 'sync' })
// Если за время ответа человек ушёл и вернулся, старый запрос уже не должен его переносить.
watch([pageKey, cardId, plannerDay, chatOpen, overlay, () => area.value.selected, searchOpen, historyOpen, journalOpen],
  chatStore.cancelOpening, { flush: 'sync' })
const { connected } = chatStore

function plannerChanged() {
  reminders.refresh()
  plannerRevision.value++
  if (isHome.value) invalidateOverview()
}
function boardsChanged() {
  void panel.loadBoards()
  void boardWorkspace.load()
}
function treeChanged() {
  void panel.loadTree()
  entryUpdates.value = []
  plannerChanged()
}
watch(entryDrafts.revision, () => {
  if (isBoards.value) void boardWorkspace.load()
  plannerChanged()
  // Ответ на автосохранение может прийти уже после перехода в другой раздел.
  if (isNotebook.value || tree.value.some(item => item.id === entryDrafts.lastSavedId.value)) void panel.loadTree()
})

// Пока открыта запись, календарь и список за ней не перерисовываются.
const visibleListRevision = computed<number>(previous =>
  plannerPage.value || memory.value || help.value ? previous ?? 0 : plannerRevision.value)

const { openEntry, mergedNote, showEntryList, showQuick, noteTag, showNoteTag } = useEntryNavigation(pages, active, tree, plannerTab, treeChanged)

function openNote(id: string) {
  if (plannerPage.value?.target.id === id) {
    if (versions.value && !overlay.value) pages.closeVersions()
    else if (overlay.value) pages.back()
    return
  }
  openEntry({ id, area: 'notes' })
}

watch(plannerPage, (next, previous) => {
  if (!previous || next || memory.value || help.value || cardId.value || overlay.value === 'chat') return
  void nextTick(() => {
    if (document.activeElement?.closest('.workspace-sidebar')) return
    const { id, startAt } = previous.target
    const slot = startAt && document.querySelector<HTMLElement>(`.workspace-page [data-start-at="${CSS.escape(startAt)}"]`)
    const row = slot || (id && document.querySelector<HTMLElement>(`.workspace-page [data-open-entry="${CSS.escape(id)}"]`))
    if (row) row.focus({ preventScroll: true })
    else if (previous.target.area === 'notes' && hasPanel.value) sidebar.value?.focusCurrent()
    else focusMenu()
  })
})

function openArea(id: string | null, name?: string) {
  transitionName.value = name
  if (id === sectionId.value && !help.value && !memory.value && !plannerPage.value && !accountPageOpen.value) {
    if (overlay.value) pages.back()
    selectTab(overviewTab)
    return
  }
  pages.go({ sectionId: id })
}

watch(sectionId, data.changeSection, { flush: 'sync' })
watch([sectionId, tabId], () => sectionView.value?.scrollToTab(), { flush: 'post' })

function showSource(source: WidgetSource, widget: WidgetView, slot?: string, input?: string) {
  const target = catalog.value?.collections.find(collection => collection.id === source.collectionId)
  if (!target) return
  if (target.sectionId !== sectionId.value) openArea(target.sectionId)
  selectTab(source.collectionId)
  widgetSource.value = tableSource(widget, source, slot, input)
  void nextTick(() => sectionView.value?.focusTab())
}

function showCalculation(widget: WidgetView, opener: HTMLElement) {
  calculation.value = widget
  calculationOpener = opener
  pages.showOverlay(`widget:${widget.id}`)
}

function requestCalculationClose(destination?: Parameters<typeof showSource>) {
  if (!calculationId.value || closingCalculation) return
  closingCalculation = true
  calculationDestination = destination
  pages.back()
}

function showCalculationSource(source: WidgetSource, slot: string, input?: string) {
  if (calculation.value) requestCalculationClose([source, calculation.value, slot, input])
}

function afterCalculationClose() {
  const destination = calculationDestination
  const widgetId = calculation.value?.id
  calculation.value = undefined
  calculationDestination = undefined
  closingCalculation = false
  if (destination) showSource(...destination)
  else if (calculationOpener?.isConnected) calculationOpener.focus({ preventScroll: true })
  else {
    const widget = widgetId && workspace.value?.querySelector<HTMLElement>(
      `[data-widget-id="${CSS.escape(widgetId)}"] [data-testid="widget-open"]`,
    )
    if (widget) widget.focus({ preventScroll: true })
    else focusMenu()
  }
  calculationOpener = undefined
}

// В текущей таблице «Назад» закрывает только запись. В другой таблице
// переход вместе с окном занимает один шаг и возвращает на исходный экран.
const recordOverlay = computed(() => overlay.value?.startsWith('record:') ? overlay.value.slice(7) : undefined)
watch(recordOverlay, (id) => { requestedRecordId.value = id })
watch(requestedRecordId, (id) => {
  if (!id && recordOverlay.value) pages.back()
})

function openTable(id: string, table: string, record?: string) {
  if (id === sectionId.value && table === tabId.value && !help.value && !memory.value && !plannerPage.value) {
    if (record) pages.showOverlay(`record:${record}`)
    else if (overlay.value) pages.back()
    return
  }
  pages.go({ sectionId: id })
  if (sectionId.value !== id || help.value || memory.value || plannerPage.value) return
  selectTab(table)
  requestedRecordId.value = record
}

function openUpcoming(item: Pick<UpcomingItem, 'sectionId' | 'collectionId' | 'id'>) {
  openTable(item.sectionId, item.collectionId, item.id)
}

function showGoal(goal: GoalView, opener: HTMLElement) {
  selectedGoal.value = { goal, opener }
}

function editGoal(goal: GoalView) {
  const text = `Измени число цели «${goal.name}» на `
  if (goal.sectionId !== sectionId.value) openArea(goal.sectionId)
  suggestOverview(text)
}

function suggestOverview(text: string) {
  chatStore.prefillDraft(area.value, text)
  focusExample()
}

async function reveal(focus = false) {
  if (accountPageOpen.value) return
  if (wide.value) layout.chats[chatGroup.value] = true
  else if (!chatOpen.value) pages.showOverlay('chat')
  if (focus) {
    await nextTick()
    chat.value?.focusHeading()
  }
}

function openChatFromIcon() {
  void reveal(wide.value)
  if (wide.value) return
  // iOS открывает клавиатуру, только если фокус поставить в обработчике нажатия.
  workspace.value?.classList.add('chat-open')
  if (!chat.value?.focusComposer()) void nextTick(() => chat.value?.focusHeading())
}

function tryExample(text: string) {
  const state = area.value.selected
  if (state) chatStore.editDraft(state, state.draft + (state.draft && !state.draft.endsWith('\n') ? '\n' : '') + text)
  else chatStore.prefillDraft(area.value, text)
  focusExample()
}

function focusExample() {
  if (!wide.value) openChatFromIcon()
  else {
    void reveal()
    void nextTick(() => chat.value?.focusComposer())
  }
}

function focusChatTrigger() {
  if (chatIcon.value) chatButton.value?.$el.focus({ preventScroll: true })
  else chat.value?.focusOpen()
}

function collapse() {
  if (!wide.value) return pages.back()
  layout.chats[chatGroup.value] = false
  void nextTick(focusChatTrigger)
}

function openChatTransition({ sectionId: id, name, draft: text, chatId }: ChatTransition & { name: string, chatId?: string }) {
  openArea(id, id === null ? undefined : name)
  if (id !== null && !section.value) void refresh()
  if (chatId) chatStore.openChat(area.value, chatId)
  else chatStore.prefillDraft(area.value, text)
  void reveal(true)
}

async function openChatTarget(target: ChatTarget) {
  if (target.unavailable) return
  // На телефоне полноэкранный чат остаётся отдельным шагом «Назад».
  if (target.kind === 'help') openHelp({ kind: 'help', slug: target.id }, false)
  else if (target.kind === 'roadmap') openHelp({ kind: 'roadmap' }, false)
  else if (target.kind === 'entry') {
    if (!target.area) return
    if (target.area === 'boards') {
      if (await boardWorkspace.fromChat(target.id) && wide.value) void reveal()
      return
    }
    if (plannerPage.value?.target.id !== target.id) openEntry({ id: target.id, area: target.area }, undefined, false)
    else if (!wide.value) pages.go({ sectionId: sectionId.value, entry: plannerPage.value }, false)
  }
  else {
    const id = target.kind === 'section' ? target.id : target.sectionId
    if (!id) return
    pages.go({ sectionId: id }, false)
    if (sectionId.value !== id || plannerPage.value) return
    selectTab(target.kind === 'collection' ? target.id : overviewTab)
    if (!section.value || (target.kind === 'collection' && !collection.value)) void refresh()
  }
  if (wide.value) void reveal()
}

async function createSection(opener: HTMLElement) {
  const records = sectionView.value?.records
  if (!catalog.value || (records && !await records.finishEdit())) return
  if (opener.isConnected) sectionCreateOpener.value = opener
}

function closeSectionCreate(id?: string) {
  const opener = sectionCreateOpener.value
  sectionCreateOpener.value = undefined
  if (id && catalog.value?.sections.some(section => section.id === id)) {
    openArea(id)
    if (sectionId.value === id) {
      void nextTick(() => sectionView.value?.focusTab())
      return
    }
  }
  opener?.focus({ preventScroll: true })
}

function openJournal(opener?: HTMLElement) {
  journalOpener.value = opener
  journalOpen.value = true
}

function openHistory(opener: HTMLElement) {
  historyOpener.value = opener
  historyOpen.value = true
  void chatStore.refreshArea(area.value)
}

function createChat() {
  chatStore.create(area.value)
  void reveal(true)
}

function selectChat(item: ChatItem) {
  chatStore.openChat(area.value, item.id, item)
  void reveal()
}

function selectDraft(state: ChatView) {
  chatStore.select(area.value, state)
  void reveal()
}

function reloadChats() { void chatStore.refreshArea(area.value) }

function searchJournal() {
  if (overlay.value === 'sidebar') pages.back()
  openJournal()
}

const sidebarEvents = {
  hide: togglePanel, search: openSearch, select: openArea, profile: () => openMemory('profile'),
  help: () => openHelp({ kind: 'help' }),
  createSection, openNote, openBoard: boardWorkspace.open,
  boardsChanged, boardDeleted: boardWorkspace.deleted,
  openDraft: (entry: EntryDraft) => {
    if (entry.board) boardWorkspace.open(entry.board.id, entry.id ?? entry.board.cardId)
    else openEntry({ area: 'notes', id: entry.id, draftKey: entry.key })
  },
  memory: (id: string) => openMemory('section', id),
  configure: (id: string) => { openArea(id); configureOverview(true) },
  entriesChanged: treeChanged, sectionsChanged: refresh,
  deleted: (id: string) => {
    if (panel.contains(id, plannerPage.value?.target.id)) pages.go({ sectionId: catalog.value?.notes?.id ?? null }, true)
  },
}
</script>

<template>
  <div
    ref="workspace"
    class="workspace workspace-main fixed inset-x-0 top-0 grid h-dvh bg-default"
    :style="{ ...size, '--panel': hasPanel ? layout.width + 'px' : '0px' }"
    :class="{ 'chat-open': chatOpen, 'keyboard-open': keyboardOpen }"
  >
    <aside v-if="wide" v-show="hasPanel" class="relative col-start-1 row-start-1 row-end-3 min-h-0 min-w-0">
      <WorkspaceSidebar ref="sidebar" v-bind="sidebarProps" v-on="sidebarEvents" />
      <div
        role="separator" aria-label="Ширина панели" aria-orientation="vertical" aria-valuemin="200" aria-valuemax="480"
        :aria-valuenow="layout.width" tabindex="0" class="panel-grip"
        @pointerdown.prevent="panel.resize" @keydown.left.prevent="panel.adjustWidth(-10)" @keydown.right.prevent="panel.adjustWidth(10)"
      />
    </aside>
    <USlideover
      v-else side="left" :open="overlay === 'sidebar'" title="Разделы" :close="false"
      :ui="{ overlay: 'bg-black/35', content: 'w-[calc(100vw-52px)] max-w-[350px] bg-muted pt-[env(safe-area-inset-top)] ring-0', header: 'sr-only', body: 'p-0! min-h-0 flex-1' }"
      @update:open="!$event && overlay === 'sidebar' && pages.back()"
    >
      <template #body><WorkspaceSidebar ref="mobileSidebar" v-bind="sidebarProps" v-on="sidebarEvents" /></template>
    </USlideover>

    <div class="workspace-page" :data-testid="plannerPage ? 'planner-editor' : undefined" :inert="!wide && chatOpen">
      <header class="workspace-bar text-muted" :class="{ 'bar-aligned': hasPanel }">
        <UButton
          v-if="!hasPanel && !versions" ref="panelButton" variant="ghost" color="neutral" icon="i-lucide-panel-left"
          aria-label="Показать панель" title="Показать панель" @click="togglePanel"
        />
        <div id="page-actions" class="flex min-w-0 flex-1 items-center gap-1">
          <h1 v-if="section && !help && !memory && !plannerPage && !boardVisible" class="page-title">{{ section.name }}</h1>
        </div>
        <UButton
          v-if="!wide && isHome && !help && !memory && !accountPageOpen && !plannerPage" icon="i-lucide-search" variant="ghost" color="neutral"
          aria-label="Поиск" title="Поиск" @click="openSearch($event.currentTarget as HTMLElement)"
        />
        <UButton
          v-if="notesPage" icon="i-lucide-square-pen" variant="ghost" color="neutral" aria-label="Новая заметка"
          title="Новая заметка" @click="openEntry({ area: 'notes' })"
        />
        <SessionControls
          v-if="section && !help && !memory && !plannerPage && !boardVisible" ref="sectionControls"
          :section="section" :schema-version="catalog?.schemaVersion" :overview-editing="overviewEditing"
          @changed="refresh" @memory="openMemory('section')" @quick-archive="pages.showOverlay('archive')"
          @configure-overview="configureOverview"
        />
        <UButton
          v-if="!accountPageOpen && !chatOpen && chatIcon && !versions" ref="chatButton" icon="i-lucide-message-square" color="neutral" variant="ghost"
          title="Чат" aria-label="Чат" @click="openChatFromIcon"
        />
      </header>
      <div v-if="quotaWarning && !profileOpen && !accountPageOpen" class="flex shrink-0 flex-wrap items-center gap-x-3 bg-elevated px-[18px] py-1 text-sm lg:px-8" role="status">
        <p class="text-warning">{{ quotaWarning }}</p>
        <UButton variant="link" class="min-h-11 px-0" @click="openMemory('profile')">Открыть профиль</UButton>
      </div>
      <div ref="pageContent" class="flex min-h-0 min-w-0 flex-1 flex-col">
        <WorkspaceSection
          v-if="tableScreen" v-show="!help && !memory" ref="sectionView" :active="active" :data="data" :session="session"
          @open="showSource" @open-calculation="showCalculation" @open-goal="showGoal" @suggest="suggestOverview"
        />
        <BoardPage
          v-if="board && (boardVisible || plannerPage || memory || help)" ref="boardPage" :key="board.id" :board="board" :visible="boardVisible"
          :time-zone="session.timeZone" :save="boardWorkspace.save" @open="boardWorkspace.showCard"
          @copied="boardWorkspace.open" @undoable="boardWorkspace.undoable" @memory="openMemory('section')"
        />
        <UAlert
          v-if="isBoards && !help && boardFailed" color="error" variant="soft" title="Не удалось загрузить доску."
          :actions="[{ label: 'Повторить', onClick: boardWorkspace.load }]"
        />
        <PlannerPane
          v-if="isPlanner && catalog?.planner" v-show="!help && !memory && !plannerPage"
          v-model:tab="plannerTab" v-model:day="plannerDay" class="flex-1"
          :sections="catalog.sections" :desktop="wide" :time-zone="session.timeZone"
          :store="entryDrafts" :drafts="taskDrafts" :revision="visibleListRevision" @changed="treeChanged" @open="openEntry"
          @open-board-card="boardWorkspace.fromCalendar"
        />
        <NotebookPage
          v-if="isNotebook" v-show="notesPage" v-model:tag="noteTag" :visible="notesPage" :revision="visibleListRevision"
          :time-zone="session.timeZone" :desktop="wide" :before-change="panel.beforeChange"
          @open="openNote" @create="openEntry({ area: 'notes' })" @changed="treeChanged"
        />
        <LazyHelpPage v-if="help" :page="help" @navigate="openHelp" @try-example="tryExample" />
        <UsersPage v-else-if="usersOpen" @updated="refreshAccount" />
        <AgentsPage
          v-else-if="agentsOpen" :time-zone="session.timeZone" :fullscreen="!wide"
          @back="pages.back" @undone="journalRevision++"
        />
        <main
          v-else-if="memory" class="min-h-0 min-w-0 flex-1"
          :aria-label="profileOpen ? 'Профиль' : 'Память'"
        >
          <NotesPane
            :key="memory.view + sectionId" ref="notesPane" :profile="profileOpen" :entry="memory.entry"
            :section-id="profileOpen ? null : sectionId" :section-name="sectionName"
            :revision="notesRevision" :store="noteDrafts" :notifications="reminders.settings"
            :account="account" :account-error="accountError" :account-loading="accountLoading"
            @opened="noteOpened" @back="pages.back" @journal="openJournal"
            @agents="openAgents" @users="openUsers" @account-refresh="refreshAccount" @account-updated="updateAccount"
          />
        </main>
        <HomePage
          v-else-if="isHome" class="flex-1" :store="entryDrafts"
          :snapshot="home" :save="data.saveWidget" :time-zone="session.timeZone" :desktop="wide" :error="overviewError"
          @open-entry="openEntry({ id: $event })" @changed="treeChanged" @open-goal="showGoal"
          @retry="refreshOverview" @open-section="openArea" @open-record="openUpcoming" @open-source="showSource" @suggest="suggestOverview"
          @open-calculation="showCalculation"
        />
        <PlannerEditor
          v-else-if="plannerPage && catalog" v-show="!versions" ref="entryEditor" :key="plannerPage.key" class="flex-1"
          :target="plannerPage.target" :back="plannerPage.back" :desktop="wide" :versions="!!versions"
          :sections="catalog.sections" :store="entryDrafts" :updates="entryUpdates" :time-zone="session.timeZone"
          @identify="pages.identify" @back="pages.back" @changed="treeChanged" @list="showEntryList"
          @versions="pages.showVersions()" @close-versions="pages.closeVersions" @filter="showNoteTag" @merged="mergedNote"
          @open="openEntry" @board="boardWorkspace.open" @quick="showQuick" @memory="openMemory('section')" @archive="pages.showOverlay('archive')"
        />
        <LazyNotebookVersions
          v-if="versions && plannerPage?.target.id" :id="plannerPage.target.id" :key="'versions-' + plannerPage.key" class="flex-1"
          :title="entryEditor?.name ?? ''" :time-zone="session.timeZone" :desktop="wide"
          :selected="versions === 'list' ? undefined : versions" :revision="plannerRevision"
          @select="pages.showVersions" @back="pages.back" @restored="treeChanged(); pages.closeVersions()"
        />
      </div>
      <div v-show="selectingRecords" id="record-selection" class="shrink-0" />
    </div>

    <BoardCardDialog
      v-if="isBoards && pages.board.value && cardId" :key="cardId" :board-id="pages.board.value.id" :board="board" :card-id="cardId"
      :store="entryDrafts" :time-zone="session.timeZone" :reload-board="boardWorkspace.load" :boards="boards"
      @copied="boardWorkspace.copiedCard" @undoable="boardWorkspace.undoable" @restored="panel.loadBoards"
      @close="pages.back" @open="openEntry" @entries-changed="treeChanged" @deleted="boardsChanged" @moved="boardWorkspace.moved"
    />
    <ChatPane
      v-if="!accountPageOpen" v-show="chatOpen || (wide ? !chatIcon : !selectingRecords)" ref="chat" v-model:draft="draft" class="chat-workspace z-10 flex"
      :class="{ 'chat-icon': chatIcon, 'chat-leaving': chatLeaving }" :inert="!wide && chatIcon && !chatOpen"
      :mobile="!wide" :animate-slide="!wide && !reducedMotion.matches"
      :state="area.selected" :connected="connected" :collapsed="!chatOpen" :can-collapse="!wide && tableScreen && !memory && !help"
      :blocked-reason="chatBlocked"
      :memory="!!memory" :home="isHome" :planner="isPlanner" :notebook="isNotebook" :boards="isBoards" :notes-page="notesPage"
      :section-name="sectionName" :sections="sections" :example="memory ? undefined : example"
      :area-error="area.error" :refresh-area="reloadChats"
      :refresh="chatStore.refresh" :load-more="chatStore.loadMore" :send="chatStore.send"
      :confirm-proposal="chatStore.confirmProposal" :edit-draft="chatStore.editDraft" :edit-pending="chatStore.editPending"
      :decide-rule="chatStore.decideRule" :rule-decisions="chatStore.ruleDecisions"
      :decide-photo="chatStore.decidePhoto" :photo-decisions="chatStore.photoDecisions"
      @reveal="reveal" @collapse="collapse" @history="openHistory" @create="createChat" @open-transition="openChatTransition"
      @open-target="openChatTarget" @slide-finished="chatLeaving = false"
    />
    <ReminderCard v-if="catalog && reminders.card.items.length" :card="reminders.card" class="reminder" />
    <PlannerArchive v-if="overlay === 'archive'" :revision="plannerRevision" @back="pages.back" @changed="plannerChanged" />
    <!-- Панель ставит aria-hidden на соседей. Обёртка остаётся в каркасе,
         само окно переносим в область фокуса панели без этого атрибута. -->
    <div class="contents">
      <Teleport :to="searchPanel" :disabled="!searchPanel">
        <NotebookSearch
          ref="search" :catalog="catalog" :tree="tree" :tables-title="groupNames.tables"
          :boards="boards" :boards-title="groupNames.boards"
          :style="{ '--search-top': size?.top, '--search-height': size?.height }"
          @board="boardWorkspace.open" @open="openNote" @profile="openMemory('profile')" @journal="searchJournal" @help="openHelp"
          @select="openArea" @table="openTable" @task="id => openEntry({ id, area: 'planner' })" @changed="treeChanged"
        />
      </Teleport>
    </div>
    <LazySectionCreateDialog v-if="sectionCreateOpener && catalog" :catalog="catalog" :refresh="refresh" @closed="closeSectionCreate" />
    <ChatHistory
      v-model:open="historyOpen" :fullscreen="!wide" :time-zone="session.timeZone" :area="area"
      :opener="historyOpener" :reload="reloadChats" :save="chatStore.changeChat"
      @select="selectChat" @select-draft="selectDraft" @create="createChat"
    />
    <JournalScreen v-model:open="journalOpen" :revision="journalRevision" :fullscreen="!wide" :time-zone="session.timeZone" :opener="journalOpener" />
    <WidgetCalculationDialog
      v-if="calculation" :widget="calculation" :open="calculationId === calculation.id" :time-zone="session.timeZone"
      @close="requestCalculationClose()" @closed="afterCalculationClose" @source="showCalculationSource"
    />
    <LazyGoalDialog
      v-if="selectedGoal && catalog" :initial="selectedGoal.goal" :opener="selectedGoal.opener" :back="sectionName ?? 'Главная'"
      :revision="goalRevision" :time-zone="session.timeZone" :fullscreen="!wide"
      :catalog="catalog" :currency="session.currency" :refresh="refreshOverview" :reload="refresh"
      @edit="editGoal"
      @record="(goal, id) => openUpcoming({ sectionId: goal.sectionId, collectionId: goal.collectionId, id })"
      @removed="refreshOverview" @close="selectedGoal = undefined"
    />
  </div>
</template>

<style scoped>
.workspace {
  --right: 0px;
  grid-template-rows: minmax(0, 1fr) auto;
  grid-template-columns: min(var(--panel), max(200px, 100% - var(--right) - 380px)) minmax(0, 1fr) var(--right);
  padding: env(safe-area-inset-top) env(safe-area-inset-right) 0 env(safe-area-inset-left);
}
.workspace.keyboard-open { --workspace-bottom-inset: 0px; }
.workspace-page {
  display: flex;
  flex-direction: column;
  grid-area: 1 / 2;
  min-width: 0;
  min-height: 0;
}
.workspace-bar {
  display: flex;
  align-items: center;
  flex: none;
  gap: 4px;
  min-height: 48px;
  padding-inline: 10px;
}
.workspace-bar :deep(button[aria-label]) {
  justify-content: center;
  padding: 0;
  color: var(--ui-text-muted);
  flex-shrink: 0;
}
.workspace-bar :deep(button[aria-label] > span) { width: 17px; height: 17px; }
.panel-grip {
  position: absolute;
  inset: 0 -4px 0 auto;
  width: 8px;
  cursor: col-resize;
  z-index: 3;
  touch-action: none;
}
.panel-grip:is(:focus-visible, :hover, :active)::after {
  content: '';
  position: absolute;
  inset: 0 3px;
  background: var(--ui-primary);
}
.chat-workspace { grid-area: 2 / 2; }
.chat-open .chat-workspace { grid-area: 1 / 1 / -1 / -1; }
.reminder { position: absolute; grid-row: 1 / 2; right: 20px; bottom: 12px; z-index: 22; width: 340px; }
.chat-open .reminder { bottom: calc(76px + env(safe-area-inset-bottom)); }
@media (max-width: 820px) {
  .workspace { overflow: clip; }
  .workspace:not(.chat-open) .chat-icon:not(.chat-leaving) { display: none; }
  .chat-workspace.chat-leaving { grid-area: 1 / 1 / -1 / -1; pointer-events: none; }
  .reminder { inset-inline: 12px; bottom: max(12px, env(safe-area-inset-bottom)); width: auto; }
}
@media (min-width: 821px) {
  .bar-aligned { padding-inline-start: 28px; }
  .chat-open { --right: clamp(288px, 30vw, 350px); }
  .chat-open .chat-workspace { grid-area: 1 / 3 / -1; border-inline-start: 1px solid var(--ui-border); }
}
@media (min-width: 821px) and (pointer: fine) {
  .workspace-bar :deep(button[aria-label]) { width: 32px; height: 32px; min-width: 32px; min-height: 32px; }
}
</style>
