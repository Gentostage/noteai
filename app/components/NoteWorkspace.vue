<script setup lang="ts">
import { today } from '@internationalized/date'
import type { AccountInfo } from '#shared/accounts'
import type { ChatItem, ChatTransition } from '#shared/chat'
import type { GoalView } from '#shared/goals'
import type { HomePage as HomeSnapshot } from '#shared/home'
import type { RestoreResult } from '#shared/restore'
import type { DataChange, DataTarget } from '#shared/live'
import type { Catalog, Session } from '#shared/model'
import { calculationFields } from '#shared/record-labels'
import type { UpcomingItem } from '#shared/upcoming'
import type { Overview, WidgetCommand, WidgetSource, WidgetView } from '#shared/widgets'
import type { ChatView } from '~/composables/useNoteChat'
import type { EntryArea } from '#shared/planner'
import type { EntryDraft } from '~/composables/useEntryDrafts'
import type { EntryTarget, MemoryPage } from '~/composables/usePlannerPages'
import { tableSource, type TableSource } from '~/utils/widget-render'

const props = defineProps<{ session: Session }>()
const storage = useAccountStorage()
const api = useNoteApi()
const toast = useToast()
const account = shallowRef<AccountInfo>()
const accountLoading = ref(false)
const accountError = ref('')
const quotaWarning = computed(() => accountQuotaWarning(account.value))
const chatBlocked = computed(() => {
  const info = account.value
  if (info?.key === 'none') return 'Добавьте ключ модели в профиле, чтобы писать в чат.'
  if (info?.quotaMb && info.usedBytes >= (info.quotaMb + 50) * 1024 * 1024) return 'Освободите место, чтобы писать в чат.'
  return ''
})
let accountRevision = 0

function updateAccount(info: AccountInfo) {
  accountRevision++
  account.value = info
  accountError.value = ''
  if (info.timeZone !== props.session.timeZone) window.location.reload()
}

async function refreshAccount() {
  if (accountLoading.value) return
  const revision = accountRevision
  accountLoading.value = true
  try {
    const info = await api<AccountInfo>('/account')
    if (revision === accountRevision) updateAccount(info)
  }
  catch (error) {
    if (revision === accountRevision) accountError.value = error instanceof RequestError ? error.message : 'Не удалось загрузить аккаунт.'
  }
  finally { accountLoading.value = false }
}
const chat = useTemplateRef('chat')
const workspace = useTemplateRef('workspace')
const pageContent = useTemplateRef('pageContent')
const sidebar = useTemplateRef('sidebar')
const panelButton = useTemplateRef('panelButton')
const chatButton = useTemplateRef('chatButton')
const searchOpen = ref(false)
const records = useTemplateRef('records')
const addRecordButton = useTemplateRef('addRecordButton')
const sectionBody = useTemplateRef('sectionBody')
const sectionTabs = useTemplateRef('sectionTabs')
const journalOpen = ref(false)
const journalRevision = ref(0)
const journalOpener = shallowRef<HTMLElement>()
const selectedGoal = shallowRef<{ goal: GoalView, opener: HTMLElement }>()
const sectionControls = useTemplateRef('sectionControls')
const notesPane = useTemplateRef('notesPane')
const notesRevision = ref(0)
const goalRevision = ref(0)
const entryUpdates = shallowRef<DataChange[]>([])
const noteDrafts = useNoteDrafts()
const entryDrafts = useEntryDrafts()
const panel = useWorkspacePanel(entryDrafts)
const { layout, tree, groupNames } = panel
const quickTarget = useAccountState<string | undefined>('open-quick-note')
const plannerTab = ref('calendar')
const plannerDay = ref(today(props.session.timeZone).toString())
const historyOpen = ref(false)
const historyOpener = shallowRef<HTMLElement>()
const catalog = shallowRef<Catalog>()
const home = shallowRef<HomeSnapshot>()
const overviewCache = shallowRef(new Map<string, Overview>())
const overviewError = ref(false)
const overviewEditing = ref(false)
const revision = ref(0)
const failure = ref(false)
const overviewTab = 'overview'
const tabId = ref(overviewTab)
const pages = usePlannerPages(tabId, plannerTab, plannerDay)
const { sectionId, memory, entry: plannerPage, overlay, users } = pages
const isHome = computed(() => sectionId.value === null)
const isPlanner = computed(() => !!catalog.value?.planner && sectionId.value === catalog.value.planner.id)
const isNotebook = computed(() => !!catalog.value?.notes && sectionId.value === catalog.value.notes.id)
const profileOpen = computed(() => memory.value?.view === 'profile')
const usersOpen = computed(() => users.value && props.session.account.admin)
const plannerRevision = ref(0)
const taskDrafts = computed(() => entryDrafts.drafts.value.filter(d => d.area === 'planner' && !d.expiresAt))
const transitionName = ref<string>()
const widgetSource = shallowRef<TableSource>()
const requestedRecordId = ref<string>()
const sections = computed(() => {
  const model = catalog.value
  if (!model) return []
  return [...(model.planner ? [model.planner] : []), ...(model.notes ? [model.notes] : []), ...model.sections]
})
const section = computed(() => sections.value.find(s => s.id === sectionId.value))
const sectionName = computed(() => section.value?.name ?? transitionName.value)
const example = computed(() => isHome.value ? undefined : isPlanner.value ? 'Добавь дело на завтра'
  : isNotebook.value ? 'Запиши заметку «Идеи»' : 'Добавь запись за сегодня')
const overview = computed(() => sectionId.value === null ? undefined : overviewCache.value.get(sectionId.value))
const collections = computed(() => catalog.value?.collections.filter(c => c.sectionId === sectionId.value) ?? [])
const tabs = computed(() => [
  { label: 'Обзор', value: overviewTab },
  ...collections.value.map(c => ({ label: c.name, value: c.id })),
])
const collection = computed(() => collections.value.find(c => c.id === tabId.value))
const fields = computed(() => {
  if (!catalog.value || !collection.value) return []
  const hidden = calculationFields(catalog.value)
  return catalog.value.fields.filter(field => field.collectionId === tabId.value && !hidden.has(field.id))
})

const desktop = window.matchMedia('(min-width: 821px)')
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
const wide = ref(desktop.matches)
const viewport = window.visualViewport
const size = ref<{ height: string, top: string }>()
const keyboardOpen = ref(false)
const hasPanel = computed(() => wide.value && !layout.hidden)
const tableScreen = computed(() => !isHome.value && !isPlanner.value && !isNotebook.value)
const chatGroup = computed(() => memory.value ? 'other' : isNotebook.value ? 'notes' : tableScreen.value ? 'tables' : 'other')
const chatOpen = computed(() => !usersOpen.value && (wide.value ? layout.chats[chatGroup.value] : overlay.value === 'chat'))
const chatIcon = computed(() => !!memory.value || isNotebook.value)
const chatLeaving = ref(false)
watch(chatOpen, (open) => {
  chatLeaving.value = !open && !wide.value && !usersOpen.value && !reducedMotion.matches
}, { flush: 'sync' })
watch([wide, usersOpen], ([isWide, showingUsers]) => {
  if (isWide || showingUsers) chatLeaving.value = false
})
const pageKey = computed(() => {
  if (usersOpen.value) return 'users'
  if (memory.value) return `memory:${sectionId.value}:${memory.value.view}:${memory.value.entry?.key ?? ''}`
  if (plannerPage.value) return `entry:${plannerPage.value.key}`
  if (isHome.value) return 'home'
  if (isPlanner.value) return `planner:${plannerTab.value}`
  if (isNotebook.value) return 'notes'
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
  selected: sectionId.value, entryId: isNotebook.value ? plannerPage.value?.target.id : undefined,
  profile: profileOpen.value || usersOpen.value, tree: tree.value, drafts: panel.drafts.value,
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
  searchOpen.value = false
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

function noteOpened(entry: NonNullable<MemoryPage['entry']>) {
  if (memory.value) pages.go({ sectionId: sectionId.value, memory: { ...memory.value, entry } }, !!memory.value.entry)
}

function focusMenu() {
  if (sectionControls.value) sectionControls.value.focusMenu()
  else if (hasPanel.value) sidebar.value?.focusCurrent()
  else panelButton.value?.$el.focus({ preventScroll: true })
}

watch(memory, (next, previous) => {
  if (previous && !next && !plannerPage.value && !usersOpen.value) void nextTick(focusMenu)
})
watch(usersOpen, (next, previous) => {
  if (previous && !next && profileOpen.value) void nextTick(() => notesPane.value?.focusHeading())
})
watch(overlay, (next, previous) => {
  if (next) return
  void nextTick(() => {
    if (previous === 'sidebar') panelButton.value?.$el.focus({ preventScroll: true })
    if (previous === 'archive') focusMenu()
    if (previous === 'chat') focusChatTrigger()
  })
})

function resize() {
  wide.value = desktop.matches
  if (wide.value && (overlay.value === 'sidebar' || overlay.value === 'chat')) pages.back()
  // Сдвиг нужен только над клавиатурой. На краю прокрутки iOS сообщает такой же offsetTop
  // и не всегда возвращает ноль, тогда экран остаётся смещённым.
  const typing = !!document.activeElement?.matches('input, textarea, [contenteditable="true"]')
  const mobileViewport = !wide.value && viewport?.scale === 1 ? viewport : undefined
  // На iOS клавиатура уменьшает видимую область, но нижний safe area может остаться прежним.
  keyboardOpen.value = !!(typing && mobileViewport && window.innerHeight - mobileViewport.height > 100)
  size.value = mobileViewport
    ? { height: mobileViewport.height + 'px', top: (typing ? mobileViewport.offsetTop : 0) + 'px' }
    : undefined
  if (size.value && !typing && window.scrollY) window.scrollTo(0, 0)
}

function openSearch() {
  searchOpen.value = true
}

function shortcut(event: KeyboardEvent) {
  if (event.defaultPrevented || event.isComposing || searchOpen.value) return
  if (event.key === 'Escape' && overlay.value === 'chat' && !document.querySelector('[role="dialog"]')) {
    pages.back()
    return
  }
  if ((event.ctrlKey || event.metaKey) && event.code === 'KeyK'
    && (overlay.value === 'sidebar' || !document.querySelector('[role="dialog"]'))) {
    event.preventDefault()
    openSearch()
  }
}
let initialLoad: ReturnType<typeof setTimeout> | undefined
onMounted(() => {
  void refreshAccount()
  if (takeRestoreNotice(props.session.generation, storage.key('restored'))) {
    toast.add({
      title: 'Данные восстановлены', duration: 10000,
      actions: [{ label: 'Отменить', closeOnClick: true, onClick: async () => {
        try {
          afterRestore(await api<RestoreResult>('/restore/undo', { method: 'POST', body: { id: props.session.generation } }), storage.key('restored'))
        }
        catch (error) {
          toast.add({ color: 'error', title: error instanceof Error ? error.message : 'Не удалось вернуть копию.' })
        }
      } }],
    })
  }
  resize()
  desktop.addEventListener('change', resize)
  viewport?.addEventListener('resize', resize)
  viewport?.addEventListener('scroll', resize)
  window.addEventListener('focusin', resize)
  window.addEventListener('focusout', resize)
  window.addEventListener('keydown', shortcut)
  // Сначала подписываемся, затем читаем снимок, чтобы не потерять правку на старте.
  // Если прокси блокирует SSE, сам экран всё равно доступен.
  initialLoad = setTimeout(() => {
    if (!catalog.value && document.visibilityState === 'visible') {
      void refresh()
      void panel.loadTree()
      void panel.loadGroups()
    }
  }, 800)
})
onBeforeUnmount(() => {
  clearTimeout(initialLoad)
  desktop.removeEventListener('change', resize)
  viewport?.removeEventListener('resize', resize)
  viewport?.removeEventListener('scroll', resize)
  window.removeEventListener('focusin', resize)
  window.removeEventListener('focusout', resize)
  window.removeEventListener('keydown', shortcut)
  overviewRequest?.abort()
})

let request = 0
// Переход прерывает загрузку структуры. Новый экран должен запросить её заново.
let catalogStale = false
let overviewRequest: AbortController | undefined
const scheduleOverview = useTimeBoundary(() => { void refreshOverview() }, 'sse')
let overviewStale = false
const overviewVisible = computed(() => !plannerPage.value && !memory.value && (isHome.value || tabId.value === overviewTab))
function invalidateOverview() {
  if (overviewVisible.value) void refreshOverview()
  else overviewStale = true
}
watch(overviewVisible, visible => { if (visible && overviewStale) void refreshOverview() })
async function refreshOverview() {
  overviewStale = false
  const id = sectionId.value
  overviewRequest?.abort()
  if (isPlanner.value || isNotebook.value) return
  const controller = new AbortController()
  overviewRequest = controller
  overviewError.value = false
  const track = chatHighlights.readOverview()
  try {
    if (id === null) {
      const snapshot = await api<HomeSnapshot>('/home', { signal: controller.signal })
      if (controller.signal.aborted || !isHome.value) return
      track(snapshot)
      home.value = snapshot
      catalog.value = snapshot.catalog
      catalogStale = false
      failure.value = false
      scheduleOverview(timeBoundary(snapshot))
    }
    else {
      const snapshot = await api<Overview>('/overview?' + new URLSearchParams({ sectionId: id }), { signal: controller.signal })
      if (controller.signal.aborted || sectionId.value !== id) return
      track(snapshot)
      overviewCache.value = new Map(overviewCache.value).set(id, snapshot)
      scheduleOverview(timeBoundary(snapshot))
    }
  }
  catch {
    if (!controller.signal.aborted && sectionId.value === id) overviewError.value = true
  }
}

async function refresh() {
  const token = ++request
  catalogStale = true
  if (isHome.value) return refreshOverview()
  try {
    const model = await api<Catalog>('/catalog')
    if (request !== token) return
    catalog.value = model
    catalogStale = false
    // Обновление каталога могло быть вызвано архивацией открытого раздела.
    if (sectionId.value !== null && !section.value) openArea(null)
    else void refreshOverview()
    if (tabId.value !== overviewTab && !collection.value) selectTab(overviewTab)
    failure.value = false
    revision.value++
  }
  catch {
    if (request === token) failure.value = true
  }
}

async function saveWidget(command: WidgetCommand) {
  try {
    await api('/widgets', { method: 'POST', body: { clientId: newClientId(), commands: [command] } })
  }
  finally {
    await refreshOverview()
  }
}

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
const chatStore = useNoteChat((changes) => {
  clearTimeout(initialLoad)
  if (journalOpen.value) journalRevision.value++
  // При переподключении набора изменений нет. Перечитываем текущее представление.
  const affects = (target: DataTarget, id?: string | null) => !changes || changes.some(change =>
    change.targets.includes(target) && (id === undefined || !change.sectionIds || change.sectionIds.includes(id)))
  if (affects('planner') || affects('reminders')) reminders.refresh()
  if (memory.value && affects('memory', profileOpen.value ? null : sectionId.value)) notesRevision.value++
  const entries = changes?.filter(change => change.targets.includes('planner') || change.targets.includes('notes'))
  if (!entries || entries.length) {
    entryUpdates.value = entries ?? []
    if (affects(isNotebook.value ? 'notes' : 'planner')) plannerRevision.value++
  }
  if (affects('notes')) void panel.loadTree()
  if (affects('sidebar')) void panel.loadGroups()
  const structure = affects('catalog')
  const rows = affects('records')
  if (selectedGoal.value && (structure || rows || affects('goals', selectedGoal.value.goal.sectionId))) goalRevision.value++
  if (structure) return void refresh()
  if (isHome.value) {
    if (rows || affects('planner') || affects('widgets') || affects('goals')) invalidateOverview()
  }
  else if (!isPlanner.value && !isNotebook.value) {
    if (rows) revision.value++
    if (rows || affects('widgets', sectionId.value) || affects('goals', sectionId.value)) invalidateOverview()
  }
}, () => {
  void refreshAccount()
  if (profileOpen.value) void reminders.settings.refresh()
}, chatHighlights.changed)
const area = computed(() => chatStore.areaFor(sectionId.value))
const draft = computed({
  get: () => area.value.selected?.draft ?? '',
  set: (value: string) => { if (area.value.selected) chatStore.editDraft(area.value.selected, value) },
})
watch(area, chatStore.activate, { immediate: true, flush: 'sync' })
const { connected } = chatStore

function plannerChanged() {
  reminders.refresh()
  plannerRevision.value++
  if (isHome.value) invalidateOverview()
}
function treeChanged() {
  void panel.loadTree()
  entryUpdates.value = []
  plannerChanged()
}
watch(entryDrafts.revision, () => {
  plannerChanged()
  // Ответ на автосохранение может прийти уже после перехода в другой раздел.
  if (isNotebook.value || tree.value.some(item => item.id === entryDrafts.lastSavedId.value)) void panel.loadTree()
})

// Пока открыта запись, календарь и список за ней не перерисовываются.
const visibleListRevision = computed<number>(previous =>
  plannerPage.value || memory.value ? previous ?? 0 : plannerRevision.value)

// Дерево и Главная загружаются параллельно. Сохраняем последний выбор
// до появления ID встроенного раздела, если человек ещё на той же странице.
let openAfterCatalog: (() => void) | undefined
watch(catalog, () => {
  openAfterCatalog?.()
  openAfterCatalog = undefined
}, { once: true })

function openEntry(target: EntryTarget, origin?: string, replace?: boolean) {
  if (!catalog.value) {
    const from = window.history.state
    openAfterCatalog = () => {
      if (window.history.state === from) openEntry(target, origin, replace)
    }
    return
  }
  const area = target.area ?? (isNotebook.value ? 'notes' : 'planner')
  const id = catalog.value[area]?.id
  if (!id) return
  const back = origin || (isHome.value ? 'Главная' : isPlanner.value ? plannerTab.value === 'calendar' ? 'Календарь' : 'Дела' : 'Ежедневник')
  pages.go({ sectionId: id, entry: { key: newUuid(), back, target: { ...target, area } } }, replace)
}

function openNote(id: string) {
  searchOpen.value = false
  if (plannerPage.value?.target.id === id) {
    if (overlay.value) pages.back()
    return
  }
  openEntry({ id, area: 'notes' })
}

function showEntryList(area: EntryArea) {
  const id = plannerPage.value?.target.id
  if (area === 'notes' && id && !tree.value.find(item => item.id === id)?.folder) {
    openEntry({ id, area }, undefined, true)
    return
  }
  plannerTab.value = 'tasks'
  pages.go({ sectionId: area === 'planner' ? catalog.value?.planner?.id ?? null : null }, true)
}

function showQuick(id: string) {
  quickTarget.value = id
  showEntryList('planner')
}

watch(plannerPage, (next, previous) => {
  if (!previous || next || memory.value) return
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

function selectTab(value: string | number) {
  if (typeof value !== 'string' || value === tabId.value) return
  tabId.value = value
  widgetSource.value = undefined
  requestedRecordId.value = undefined
  if (value !== overviewTab) overviewEditing.value = false
}

function configureOverview(editing: boolean) {
  if (editing) selectTab(overviewTab)
  overviewEditing.value = editing
}

function openArea(id: string | null, name?: string) {
  searchOpen.value = false
  transitionName.value = name
  if (id === sectionId.value && !memory.value && !plannerPage.value && !usersOpen.value) {
    if (overlay.value) pages.back()
    selectTab(overviewTab)
    return
  }
  pages.go({ sectionId: id })
}

watch(sectionId, () => {
  request++
  overviewEditing.value = false
  widgetSource.value = undefined
  requestedRecordId.value = undefined
  scheduleOverview()
  void (catalogStale ? refresh() : refreshOverview())
}, { flush: 'sync' })

function selectedTab() {
  return sectionTabs.value?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
}

watch([sectionId, tabId], () => {
  if (sectionBody.value) sectionBody.value.scrollTop = 0
  selectedTab()?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
}, { flush: 'post' })

function showSource(source: WidgetSource, widget: WidgetView) {
  const target = catalog.value?.collections.find(collection => collection.id === source.collectionId)
  if (!target) return
  if (target.sectionId !== sectionId.value) openArea(target.sectionId)
  selectTab(source.collectionId)
  widgetSource.value = tableSource(widget, source)
  void nextTick(() => selectedTab()?.focus({ preventScroll: true }))
}

function clearSource() {
  widgetSource.value = undefined
  void nextTick(() => selectedTab()?.focus({ preventScroll: true }))
}

function openUpcoming(item: Pick<UpcomingItem, 'sectionId' | 'collectionId' | 'id'>) {
  openArea(item.sectionId)
  selectTab(item.collectionId)
  requestedRecordId.value = item.id
}

function showGoal(goal: GoalView, opener: HTMLElement) {
  selectedGoal.value = { goal, opener }
}

function editGoal(goal: GoalView) {
  const text = `Измени число цели «${goal.name}» на `
  if (goal.sectionId !== sectionId.value) openArea(goal.sectionId)
  chatStore.prefillDraft(area.value, text)
  void suggestOverview(text)
}

async function suggestOverview(text: string) {
  await reveal()
  await chat.value?.suggest(text)
}

async function reveal(focus = false) {
  if (usersOpen.value) return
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

function startSection(text = 'Создай раздел ') {
  if (!isHome.value || memory.value || plannerPage.value || usersOpen.value) openArea(null)
  if (!area.value.selected) chatStore.create(area.value)
  void reveal()
  void nextTick(() => chat.value?.suggest(text))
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
  searchOpen.value = false
  if (overlay.value === 'sidebar') pages.back()
  openJournal()
}

const sidebarEvents = {
  hide: togglePanel, search: openSearch, select: openArea, profile: () => openMemory('profile'),
  createSection: () => startSection(), openNote,
  openDraft: (entry: EntryDraft) => openEntry({ area: 'notes', id: entry.id, draftKey: entry.key }),
  memory: (id: string) => openMemory('section', id),
  configure: (id: string) => { openArea(id); configureOverview(true) },
  entriesChanged: treeChanged, sectionsChanged: refresh,
  deleted: (id: string) => {
    if (panel.contains(id, plannerPage.value?.target.id)) pages.go({ sectionId: null }, true)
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
      <template #body><WorkspaceSidebar v-bind="sidebarProps" v-on="sidebarEvents" /></template>
    </USlideover>

    <div class="workspace-page" :data-testid="plannerPage ? 'planner-editor' : undefined" :inert="!wide && chatOpen">
      <header class="workspace-bar text-muted" :class="{ 'bar-aligned': hasPanel }">
        <UButton
          v-if="!hasPanel" ref="panelButton" variant="ghost" color="neutral" icon="i-lucide-panel-left"
          aria-label="Показать панель" title="Показать панель" @click="togglePanel"
        />
        <div id="page-actions" class="flex min-w-0 flex-1 items-center gap-1">
          <h1 v-if="section && !memory && !plannerPage" class="page-title">{{ section.name }}</h1>
        </div>
        <SessionControls
          v-if="section && !memory && !plannerPage" ref="sectionControls"
          :section="section" :collection="collection" :schema-version="catalog?.schemaVersion"
          :sort-fields="!wide ? fields : undefined" :sort="records?.sort" :overview-editing="overviewEditing"
          @sort="(key, direction) => records?.changeSort(key, direction)"
          @changed="refresh" @memory="openMemory('section')" @quick-archive="pages.showOverlay('archive')"
          @configure-overview="configureOverview"
        />
        <UButton
          v-if="!usersOpen && !chatOpen && chatIcon" ref="chatButton" icon="i-lucide-message-square" color="neutral" variant="ghost"
          title="Чат" aria-label="Чат" @click="openChatFromIcon"
        />
      </header>
      <div v-if="quotaWarning && !profileOpen && !usersOpen" class="flex shrink-0 flex-wrap items-center gap-x-3 bg-elevated px-[18px] py-1 text-sm lg:px-8" role="status">
        <p class="text-warning">{{ quotaWarning }}</p>
        <UButton variant="link" class="min-h-11 px-0" @click="openMemory('profile')">Открыть профиль</UButton>
      </div>
      <div ref="pageContent" class="flex min-h-0 min-w-0 flex-1 flex-col">
        <main
          v-if="tableScreen" v-show="!memory" ref="sectionBody"
          class="section-data min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain" data-testid="section-data"
        >
          <div data-testid="section-content" class="mx-auto max-w-[1060px] pb-8">
            <UAlert
              v-if="failure" title="Не удалось обновить раздел" color="error" variant="soft" class="mb-4"
              :actions="[{ label: 'Повторить', onClick: refresh }]"
            />
            <div v-if="catalog && section" :key="section.id" ref="sectionTabs" class="relative">
              <UTabs
                :model-value="tabId" :items="tabs" :unmount-on-hide="false" variant="link" size="lg"
                :ui="{
                  list: collection ? 'self-start max-w-[calc(100%_-_5.75rem)] overflow-x-auto gap-4 p-0 border-none'
                    : 'overflow-x-auto gap-4 p-0 border-none',
                  trigger: 'min-h-11 flex-none px-1 first-of-type:justify-start first-of-type:ps-0',
                  indicator: 'bottom-0 h-0.5', label: 'max-w-60 truncate',
                }"
                @update:model-value="selectTab"
              >
                <template #content="{ item }">
                  <SectionOverview
                    v-if="item.value === overviewTab"
                    :items="overview?.items" :goals="overview?.goals" :error="overviewError" :catalog="catalog!" :time-zone="session.timeZone"
                    :section-name="section!.name" :has-collections="collections.length > 0" :editing="overviewEditing" :save="saveWidget"
                    @retry="refreshOverview" @open="showSource" @open-goal="showGoal" @suggest="suggestOverview"
                  />
                  <LazyCollectionRecords
                    v-else-if="collection && collection.id === item.value" ref="records"
                    :collection="collection" :catalog="catalog!" :fields="fields" :revision="revision"
                    :currency="session.currency" :time-zone="session.timeZone" :widget-source="widgetSource"
                    :add-button="addRecordButton?.$el" :requested-record-id="requestedRecordId" @clear-source="clearSource" @changed="invalidateOverview"
                  />
                </template>
              </UTabs>
              <div v-if="collection" class="absolute end-0 top-0 flex">
                <UButton
                  type="button" aria-label="Поиск и период" title="Поиск и период" icon="i-lucide-search"
                  :aria-expanded="records?.filterOpen ?? false" :aria-controls="records?.filterOpen ? records.filterId : undefined"
                  color="neutral" :variant="records?.filterOpen || records?.filterActive ? 'soft' : 'ghost'"
                  class="size-11 justify-center" :disabled="!records" @click="records?.toggleFilter($event)"
                />
                <UButton
                  ref="addRecordButton" aria-label="Добавить запись" title="Добавить запись" icon="i-lucide-plus"
                  color="neutral" variant="ghost" class="size-11 justify-center" :disabled="!records" @click="records?.openAdd($event)"
                />
              </div>
            </div>
          </div>
        </main>
        <PlannerPane
          v-if="isPlanner && catalog?.planner" v-show="!memory && !plannerPage"
          v-model:tab="plannerTab" v-model:day="plannerDay" class="flex-1"
          :sections="catalog.sections" :desktop="wide" :time-zone="session.timeZone"
          :store="entryDrafts" :drafts="taskDrafts" :revision="visibleListRevision" @changed="treeChanged" @open="openEntry"
        />
        <UsersPage v-if="usersOpen" @updated="refreshAccount" />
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
            @users="openUsers" @account-refresh="refreshAccount" @account-updated="updateAccount"
          />
        </main>
        <HomePage
          v-else-if="isHome" class="flex-1" :store="entryDrafts"
          :snapshot="home" :time-zone="session.timeZone" :desktop="wide" :error="overviewError"
          @open-entry="openEntry({ id: $event })" @changed="treeChanged" @open-goal="showGoal"
          @retry="refreshOverview" @open-section="openArea" @open-record="openUpcoming" @open-source="showSource" @suggest="suggestOverview"
        />
        <PlannerEditor
          v-else-if="plannerPage && catalog" :key="plannerPage.key" class="flex-1" :target="plannerPage.target" :back="plannerPage.back"
          :sections="catalog.sections" :store="entryDrafts" :updates="entryUpdates" :time-zone="session.timeZone"
          @identify="pages.identify" @back="pages.back" @changed="treeChanged" @list="showEntryList"
          @open="openEntry" @quick="showQuick" @memory="openMemory('section')" @archive="pages.showOverlay('archive')"
        />
      </div>
    </div>

    <ChatPane
      v-if="!usersOpen" v-show="!wide || chatOpen || !chatIcon" ref="chat" v-model:draft="draft" class="chat-workspace z-10 flex"
      :class="{ 'chat-icon': chatIcon, 'chat-leaving': chatLeaving }" :inert="!wide && chatIcon && !chatOpen"
      :mobile="!wide" :animate-slide="!wide && !reducedMotion.matches"
      :state="area.selected" :connected="connected" :collapsed="!chatOpen" :can-collapse="!wide && tableScreen && !memory"
      :blocked-reason="chatBlocked"
      :memory="!!memory" :home="isHome" :planner="isPlanner" :notebook="isNotebook"
      :section-name="sectionName" :sections="sections" :example="memory ? undefined : example"
      :area-error="area.error" :refresh-area="reloadChats"
      :refresh="chatStore.refresh" :load-more="chatStore.loadMore" :send="chatStore.send"
      :confirm-proposal="chatStore.confirmProposal" :edit-draft="chatStore.editDraft" :edit-pending="chatStore.editPending"
      :decide-rule="chatStore.decideRule" :rule-decisions="chatStore.ruleDecisions"
      :decide-photo="chatStore.decidePhoto" :photo-decisions="chatStore.photoDecisions"
      @reveal="reveal" @collapse="collapse" @history="openHistory" @create="createChat" @open-transition="openChatTransition"
      @slide-finished="chatLeaving = false"
    />
    <ReminderCard v-if="catalog && reminders.card.items.length" :card="reminders.card" class="reminder" />
    <PlannerArchive v-if="overlay === 'archive'" :revision="plannerRevision" @back="pages.back" @changed="plannerChanged" />
    <NotebookSearch
      v-if="searchOpen" :planner="catalog?.planner" :sections="catalog?.sections ?? []" :tree="tree" :tables-title="groupNames.tables"
      @close="searchOpen = false" @open="openNote" @profile="openMemory('profile')" @journal="searchJournal"
      @select="openArea" @changed="treeChanged"
    />
    <ChatHistory
      v-model:open="historyOpen" :fullscreen="!wide" :time-zone="session.timeZone" :area="area"
      :opener="historyOpener" :reload="reloadChats" :save="chatStore.changeChat"
      @select="selectChat" @select-draft="selectDraft" @create="createChat"
    />
    <JournalScreen v-model:open="journalOpen" :revision="journalRevision" :fullscreen="!wide" :time-zone="session.timeZone" :opener="journalOpener" />
    <LazyGoalDialog
      v-if="selectedGoal" :initial="selectedGoal.goal" :opener="selectedGoal.opener" :back="sectionName ?? 'Главная'"
      :revision="goalRevision" :time-zone="session.timeZone" :fullscreen="!wide"
      @edit="editGoal(selectedGoal.goal)"
      @record="id => openUpcoming({ ...selectedGoal!.goal, id })"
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
.section-data { padding: 8px 18px max(16px, env(safe-area-inset-bottom)); }
.section-data :deep([role='tablist']) { border-bottom: 1px solid var(--ui-border); }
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
  .section-data { padding: 14px 32px 32px; }
  .bar-aligned { padding-inline-start: 28px; }
  .chat-open { --right: clamp(288px, 30vw, 350px); }
  .chat-open .chat-workspace { grid-area: 1 / 3 / -1; border-inline-start: 1px solid var(--ui-border); }
}
@media (min-width: 821px) and (pointer: fine) {
  .workspace-bar :deep(button[aria-label]) { width: 32px; height: 32px; min-width: 32px; min-height: 32px; }
}
</style>
