<script setup lang="ts">
import { today } from '@internationalized/date'
import type { ChatItem, ChatTransition } from '#shared/chat'
import type { GoalView } from '#shared/goals'
import type { HomePage as HomeSnapshot } from '#shared/home'
import type { DataChange, DataTarget } from '#shared/live'
import type { Catalog, Session } from '#shared/model'
import { calculationFields } from '#shared/record-labels'
import type { UpcomingItem } from '#shared/upcoming'
import type { Overview, WidgetCommand, WidgetSource, WidgetView } from '#shared/widgets'
import type { ChatView } from '~/composables/useNoteChat'
import type { EntryTarget } from '~/composables/usePlannerPages'

const props = defineProps<{ session: Session }>()
const api = useNoteApi()
const chat = useTemplateRef('chat')
const mobileTabs = useTemplateRef('mobileTabs')
const records = useTemplateRef('records')
const addRecordButton = useTemplateRef('addRecordButton')
const sectionBody = useTemplateRef('sectionBody')
const sectionTabs = useTemplateRef('sectionTabs')
const chatOpen = ref(false)
const journalOpen = ref(false)
const journalRevision = ref(0)
const journalOpener = shallowRef<HTMLElement>()
const selectedGoal = shallowRef<{ goal: GoalView, opener: HTMLElement }>()
const mobileControls = useTemplateRef('mobileControls')
const sectionControls = useTemplateRef('sectionControls')
const profileButton = useTemplateRef('profileButton')
const notesPane = useTemplateRef('notesPane')
const notesRevision = ref(0)
const goalRevision = ref(0)
const entryUpdates = shallowRef<DataChange[]>([])
const noteDrafts = useNoteDrafts()
const entryDrafts = useEntryDrafts()
const plannerPane = useTemplateRef('plannerPane')
const notebookPane = useTemplateRef('notebookPane')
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
const sectionId = ref<string | null>(null)
const isHome = computed(() => sectionId.value === null)
const isPlanner = computed(() => !!catalog.value?.planner && sectionId.value === catalog.value.planner.id)
const isNotebook = computed(() => !!catalog.value?.notes && sectionId.value === catalog.value.notes.id)
const compactChat = computed(() => isHome.value || isPlanner.value || isNotebook.value)
function focusMenu() {
  if (plannerPane.value && wide.value) plannerPane.value.focusMenu()
  else if (notebookPane.value && wide.value) notebookPane.value.focusMenu()
  else (sectionControls.value ?? mobileControls.value)?.focusMenu()
}
const pages = usePlannerPages(sectionId, focusMenu)
const plannerPage = pages.page
const navigationId = computed(() => {
  const target = plannerPage.value?.target?.area
  return target ? catalog.value?.[target]?.id : sectionId.value
})
const plannerRevision = ref(0)
const activeDrafts = computed(() => entryDrafts.drafts.value.filter(d => (d.area === 'notes') === isNotebook.value))
const transitionName = ref<string>()
const overviewTab = 'overview'
const tabId = ref(overviewTab)
const widgetSource = shallowRef<{ title: string, query: WidgetSource }>()
const requestedRecordId = ref<string>()
const sections = computed(() => {
  const model = catalog.value
  if (!model) return []
  return [...(model.planner ? [model.planner] : []), ...(model.notes ? [model.notes] : []), ...model.sections]
})
const navigation = computed(() => sections.value.map(item => ({
  ...item, name: !item.builtin && [catalog.value?.planner, catalog.value?.notes].some(
    builtin => builtin?.name.toLocaleLowerCase() === item.name.toLocaleLowerCase())
    ? item.name + ' · раздел' : item.name,
})))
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

const desktop = window.matchMedia('(min-width: 1024px)')
const homeDesktop = window.matchMedia('(min-width: 760px)')
const sectionWide = ref(desktop.matches)
const homeWide = ref(homeDesktop.matches)
type MemoryPage = {
  area: string | null
  view: 'section' | 'profile'
  entry?: { key: string, id?: string }
  chat?: boolean
  depth: number
}
const memory = shallowRef<MemoryPage>()
const profileOpen = computed(() => memory.value?.view === 'profile')
const showMobileNav = computed(() => profileOpen.value || (!plannerPage.value && (!compactChat.value || !chatOpen.value)))
const wide = computed(() => compactChat.value || profileOpen.value ? homeWide.value : sectionWide.value)
const viewport = window.visualViewport
const size = ref<{ height: string, top: string }>()
const collapsed = computed(() => (compactChat.value || !wide.value) && !chatOpen.value)
const homeChatHistoryKey = 'noteaiHomeChat'
const memoryHistoryKey = 'noteaiMemory'
let closingHomeHistory = false

// В истории браузера только адрес экрана. Текст и несохранённые правки остаются в хранилище черновиков.
function showMemory(page: Omit<MemoryPage, 'depth' | 'area'>, replace = false) {
  const depth = (memory.value?.depth ?? 0) + (replace ? 0 : 1)
  memory.value = { ...page, area: sectionId.value, depth }
  const state = { ...window.history.state, [memoryHistoryKey]: memory.value }
  if (replace) window.history.replaceState(state, '')
  else window.history.pushState(state, '')
}

function openMemory(view: MemoryPage['view']) {
  if (memory.value?.view === view) return
  chatOpen.value = false
  showMemory({ view })
  void nextTick(() => notesPane.value?.focusHeading())
}

function noteOpened(entry: NonNullable<MemoryPage['entry']>) {
  if (!memory.value) return
  showMemory({ ...memory.value, entry }, !!memory.value.entry)
}

function backFromMemory() {
  if (memory.value) window.history.back()
}

function showHomeHistory() {
  if (!compactChat.value || memory.value || wide.value || window.history.state?.[homeChatHistoryKey] || closingHomeHistory) return
  window.history.pushState({ ...window.history.state, [homeChatHistoryKey]: true }, '')
}

function closeHomeHistory() {
  if (!window.history.state?.[homeChatHistoryKey] || closingHomeHistory) return
  closingHomeHistory = true
  window.history.back()
}

function onPopState(event: PopStateEvent) {
  closingHomeHistory = false
  const page: MemoryPage | undefined = event.state?.[memoryHistoryKey]
  if (page && page.area !== sectionId.value) return
  const previous = memory.value
  if (page || previous) {
    memory.value = page
    chatOpen.value = !!page?.chat
    void nextTick(() => {
      if (!page) {
        if (previous?.view === 'profile' && profileButton.value) profileButton.value.$el.focus({ preventScroll: true })
        else focusMenu()
      }
      else if (previous?.chat && !page.chat) chat.value?.focusOpen()
      else if (page.view !== previous?.view && !page.entry) notesPane.value?.focusHeading()
    })
    return
  }
  if (pages.pop(event.state)) return
  if (!compactChat.value || wide.value) return
  const before = chatOpen.value
  chatOpen.value = Boolean(event.state?.[homeChatHistoryKey])
  if (before && !chatOpen.value) void nextTick(() => chat.value?.focusOpen())
  else if (!before && chatOpen.value) void nextTick(() => chat.value?.focusHeading())
}

watch(wide, (value) => {
  if (!value && compactChat.value && chatOpen.value) showHomeHistory()
})

function resize() {
  sectionWide.value = desktop.matches
  homeWide.value = homeDesktop.matches
  // В iOS при открытии клавиатуры меняются высота и смещение видимой части страницы.
  size.value = viewport && !wide.value && viewport.scale === 1
    ? { height: viewport.height + 'px', top: viewport.offsetTop + 'px' }
    : undefined
}
function focusNotebookSearch(event: KeyboardEvent) {
  if (event.defaultPrevented || !isNotebook.value || plannerPage.value || chatOpen.value || memory.value
    || document.querySelector('[role="dialog"]')) return
  if ((event.ctrlKey || event.metaKey) && event.code === 'KeyK') {
    event.preventDefault()
    notebookPane.value?.focusSearch()
  }
}
let initialLoad: ReturnType<typeof setTimeout> | undefined
onMounted(() => {
  if (window.history.state?.[homeChatHistoryKey] || window.history.state?.[memoryHistoryKey]) {
    const { [homeChatHistoryKey]: _open, [memoryHistoryKey]: _memory, ...state } = window.history.state
    window.history.replaceState(state, '')
  }
  resize()
  desktop.addEventListener('change', resize)
  homeDesktop.addEventListener('change', resize)
  viewport?.addEventListener('resize', resize)
  viewport?.addEventListener('scroll', resize)
  window.addEventListener('popstate', onPopState)
  window.addEventListener('keydown', focusNotebookSearch)
  // Сначала подписываемся, затем читаем снимок, чтобы не потерять правку на старте.
  // Если прокси блокирует SSE, сам экран всё равно доступен.
  initialLoad = setTimeout(() => {
    if (!catalog.value && document.visibilityState === 'visible') void refresh()
  }, 800)
})
onBeforeUnmount(() => {
  clearTimeout(initialLoad)
  desktop.removeEventListener('change', resize)
  homeDesktop.removeEventListener('change', resize)
  viewport?.removeEventListener('resize', resize)
  viewport?.removeEventListener('scroll', resize)
  window.removeEventListener('popstate', onPopState)
  window.removeEventListener('keydown', focusNotebookSearch)
  overviewRequest?.abort()
})

let request = 0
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
  try {
    if (id === null) {
      const snapshot = await api<HomeSnapshot>('/home', { signal: controller.signal })
      if (controller.signal.aborted || !isHome.value) return
      home.value = snapshot
      catalog.value = snapshot.catalog
      failure.value = false
      scheduleOverview(timeBoundary(snapshot))
    }
    else {
      const snapshot = await api<Overview>('/overview?' + new URLSearchParams({ sectionId: id }), { signal: controller.signal })
      if (controller.signal.aborted || sectionId.value !== id) return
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
  if (isHome.value) return refreshOverview()
  void refreshOverview()
  try {
    const model = await api<Catalog>('/catalog')
    if (request !== token) return
    catalog.value = model
    if (sectionId.value !== null && !section.value) openArea(null)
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

const chatStore = useNoteChat((changes) => {
  clearTimeout(initialLoad)
  if (journalOpen.value) journalRevision.value++
  // При переподключении набора изменений нет. Перечитываем текущее представление.
  const affects = (target: DataTarget, id?: string | null) => !changes || changes.some(change =>
    change.targets.includes(target) && (id === undefined || !change.sectionIds || change.sectionIds.includes(id)))
  if (memory.value && affects('memory', profileOpen.value ? null : sectionId.value)) notesRevision.value++
  const entries = changes?.filter(change => change.targets.includes('planner') || change.targets.includes('notes'))
  if (!entries || entries.length) {
    entryUpdates.value = entries ?? []
    if (affects(isNotebook.value ? 'notes' : 'planner')) plannerRevision.value++
  }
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
})
const area = computed(() => chatStore.areaFor(sectionId.value))
const draft = computed({
  get: () => area.value.selected?.draft ?? '',
  set: (value: string) => { if (area.value.selected) chatStore.editDraft(area.value.selected, value) },
})
watch(area, chatStore.activate, { immediate: true, flush: 'sync' })
const { connected } = chatStore

function plannerChanged() {
  plannerRevision.value++
  if (isHome.value) invalidateOverview()
}
watch(entryDrafts.revision, plannerChanged)

// Список остаётся смонтирован для сохранения прокрутки, но за редактором его не видно.
const visibleListRevision = computed<number>(previous =>
  plannerPage.value?.target || memory.value ? previous ?? 0 : plannerRevision.value)

function openEntry(target: EntryTarget) {
  const back = isHome.value ? 'Главная' : isNotebook.value ? 'Заметки' : plannerTab.value === 'calendar' ? 'Календарь' : 'Дела'
  pages.show(back, { area: isNotebook.value ? 'notes' : 'planner', ...target })
}

function showEntryList(area: 'planner' | 'notes') {
  if (area === 'planner') plannerTab.value = 'tasks'
  const id = catalog.value?.[area]?.id
  if (id === sectionId.value) pages.root()
  else if (id) openArea(id)
}

function openArchive() { pages.show('Ежедневник') }

watch([sectionId, () => section.value?.id, mobileTabs, showMobileNav, profileOpen], async () => {
  if (!showMobileNav.value || profileOpen.value) return
  // При переходе из чата v-show сначала должен вернуть вкладкам ширину.
  await nextTick()
  mobileTabs.value?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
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
  if (compactChat.value && chatOpen.value) closeHomeHistory()
  if (memory.value || plannerPage.value) {
    window.history.go(-((memory.value?.depth ?? 0) + pages.reset()))
    memory.value = undefined
    chatOpen.value = false
    if (id === sectionId.value) return
  }
  transitionName.value = name
  sectionId.value = id
  tabId.value = overviewTab
  overviewEditing.value = false
  widgetSource.value = undefined
  requestedRecordId.value = undefined
  chatOpen.value = false
}

watch(sectionId, () => {
  request++
  scheduleOverview()
  void refreshOverview()
})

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
  widgetSource.value = source.filters.length || source.sinceLast || source.recordIds || source.excludeMarked
    || source.excludeMarkers || source.timeline || source.movements !== undefined
    ? { title: widget.title, query: source }
    : undefined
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
  showHomeHistory()
  if (memory.value && !wide.value && !memory.value.chat) showMemory({ ...memory.value, chat: true })
  chatOpen.value = true
  if (focus) {
    await nextTick()
    chat.value?.focusHeading()
  }
}

async function collapse() {
  if (compactChat.value) closeHomeHistory()
  if (memory.value?.chat) return backFromMemory()
  chatOpen.value = false
  await nextTick()
  chat.value?.focusOpen()
}

function openChatTransition({ sectionId: id, name, draft: text, chatId }: ChatTransition & { name: string, chatId?: string }) {
  openArea(id, id === null ? undefined : name)
  if (id !== null && !section.value) void refresh()
  if (chatId) chatStore.openChat(area.value, chatId)
  else chatStore.prefillDraft(area.value, text)
  void reveal(true)
}

function startSection(text = 'Создай раздел ') {
  openArea(null)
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
</script>

<template>
  <div
    class="workspace fixed inset-x-0 top-0 grid h-dvh bg-muted"
    :class="{ 'workspace-main': compactChat || profileOpen, 'workspace-wide': wide, 'home-chat-open': compactChat && chatOpen && !profileOpen }" :style="size"
  >
    <template v-if="wide">
      <aside class="flex min-h-0 flex-col border-e border-default bg-default">
        <div class="flex h-[76px] shrink-0 items-center justify-between gap-1 px-4 xl:px-5">
          <UButton
            type="button" color="neutral" variant="ghost" class="-ms-2 min-h-11 px-2 text-base"
            @click="openArea(null)"
          >
            <NoteBrand />
          </UButton>
          <SessionControls @create="startSection()" @journal="openJournal" />
        </div>
        <nav aria-label="Разделы" class="min-h-0 flex-1 space-y-1 overflow-y-auto px-3 pb-3">
          <UButton
            type="button" :color="navigationId === null && !profileOpen ? 'primary' : 'neutral'" :variant="navigationId === null && !profileOpen ? 'soft' : 'ghost'"
            :aria-current="navigationId === null && !profileOpen ? 'page' : undefined"
            class="w-full justify-start rounded-lg px-3 py-2 text-start text-[15px] font-medium" @click="openArea(null)"
          >Главная</UButton>
          <UButton
            v-for="item in navigation" :key="item.id" :class="{ 'planner-link': item.builtin === 'notes' }"
            :color="!profileOpen && navigationId === item.id ? 'primary' : 'neutral'"
            :variant="!profileOpen && navigationId === item.id ? 'soft' : 'ghost'"
            :aria-current="!profileOpen && navigationId === item.id ? 'page' : undefined"
            class="w-full justify-start rounded-lg px-3 py-2 text-start text-[15px] font-medium"
            @click="openArea(item.id)"
          >
            <span class="min-w-0 wrap-anywhere">{{ item.name }}</span>
          </UButton>
          <UAlert
            v-if="failure" title="Не удалось загрузить разделы" color="error" variant="soft"
            :actions="[{ label: 'Повторить', onClick: refresh }]"
          />
        </nav>
        <div class="px-3 pb-3">
          <UButton
            ref="profileButton" type="button" :color="profileOpen ? 'primary' : 'neutral'" :variant="profileOpen ? 'soft' : 'ghost'"
            :aria-current="profileOpen ? 'page' : undefined"
            class="w-full justify-start rounded-lg px-3 text-start text-[15px] font-medium" @click="openMemory('profile')"
          >Профиль</UButton>
        </div>
      </aside>
    </template>
    <div v-else v-show="showMobileNav" class="mobile-navigation min-w-0 border-b border-default bg-default ps-3 pe-2">
      <div class="flex min-w-0 items-center">
        <nav ref="mobileTabs" aria-label="Разделы" class="flex min-w-0 flex-1 gap-1 overflow-x-auto overscroll-x-contain">
          <UButton
            type="button" color="neutral" variant="ghost" icon="i-lucide-house" aria-label="Главная" title="Главная"
            class="size-11 shrink-0 justify-center rounded-none" :class="isHome && !profileOpen ? 'text-highlighted' : 'text-muted'"
            :aria-current="isHome && !profileOpen ? 'page' : undefined" @click="openArea(null)"
          />
          <UButton
            v-for="item in navigation" :key="item.id" :aria-current="!profileOpen && sectionId === item.id ? 'page' : undefined"
            color="neutral" variant="ghost" class="min-h-11 min-w-11 max-w-52 shrink-0 rounded-none px-2 text-[15px]"
            :class="[!profileOpen && sectionId === item.id ? 'font-semibold text-highlighted' : 'font-normal text-muted', { 'planner-link': item.builtin === 'notes' }]"
            @click="openArea(item.id)"
          >
            <span class="truncate">{{ item.name }}</span>
          </UButton>
        </nav>
        <SessionControls
          ref="mobileControls" show-profile :section="memory ? undefined : section" :collection="memory ? undefined : collection"
          :schema-version="catalog?.schemaVersion"
          :sort-fields="fields" :overview-editing="overviewEditing"
          @sort="(key, direction) => records?.changeSort(key, direction)"
          @create="startSection()" @changed="refresh" @journal="openJournal" @profile="openMemory('profile')"
          @memory="openMemory('section')" @quick-archive="openArchive" @configure-overview="configureOverview"
        />
      </div>
      <UAlert
        v-if="failure && sectionId === null" title="Не удалось загрузить разделы" color="error" variant="soft"
        class="my-2" :actions="[{ label: 'Повторить', onClick: refresh }]"
      />
    </div>

    <main
      v-if="!compactChat" v-show="!memory" ref="sectionBody"
      class="section-data min-h-0 min-w-0 overflow-y-auto overscroll-contain px-4 scroll-pt-16 lg:px-6 lg:scroll-pt-[76px] xl:px-8"
      data-testid="section-data" :inert="!wide && chatOpen"
    >
      <div data-testid="section-content" class="mx-auto max-w-[1360px] pb-8">
        <header
          v-if="section" data-testid="section-header"
          class="sticky top-0 z-10 flex h-16 items-center gap-2 bg-muted lg:h-[76px]"
        >
          <h1 class="min-w-0 flex-1 truncate text-xl font-semibold tracking-tight text-highlighted lg:text-2xl">
            {{ section.name }}
          </h1>
          <SessionControls
            v-if="wide" ref="sectionControls" section-only :section="section" :collection="collection"
            :schema-version="catalog?.schemaVersion" :overview-editing="overviewEditing"
            @changed="refresh" @memory="openMemory('section')" @configure-overview="configureOverview"
          />
        </header>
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
      v-if="isPlanner && catalog?.planner" v-show="!memory && !plannerPage" ref="plannerPane"
      v-model:tab="plannerTab" v-model:day="plannerDay" class="home-data" :inert="!wide && chatOpen"
      :planner="catalog.planner" :sections="catalog.sections" :desktop="wide" :time-zone="session.timeZone"
      :drafts="activeDrafts" :revision="visibleListRevision" @changed="plannerChanged" @open="openEntry"
      @memory="openMemory('section')" @archive="openArchive"
    />
    <NotebookPane
      v-if="isNotebook && catalog?.notes" v-show="!memory && !plannerPage" ref="notebookPane"
      class="home-data" :inert="!wide && chatOpen" :section="catalog.notes" :sections="catalog.sections"
      :desktop="wide" :time-zone="session.timeZone" :drafts="activeDrafts" :revision="visibleListRevision"
      @open="openEntry" @changed="plannerChanged" @memory="openMemory('section')"
    />
    <main
      v-if="memory" class="min-h-0 min-w-0" :class="profileOpen ? 'home-data' : 'section-data'"
      :aria-label="profileOpen ? 'Профиль' : 'Память'" :inert="!wide && chatOpen"
    >
      <NotesPane
        :key="memory.view" ref="notesPane" :profile="profileOpen" :entry="memory.entry"
        :section-id="profileOpen ? null : sectionId" :section-name="sectionName"
        :revision="notesRevision" :store="noteDrafts"
        @opened="noteOpened" @back="backFromMemory"
      />
    </main>
    <HomePage
      v-else-if="isHome" v-show="!plannerPage" class="home-data" :inert="!wide && chatOpen"
      :snapshot="home" :time-zone="session.timeZone" :desktop="wide" :error="overviewError"
      @open-entry="openEntry({ id: $event })" @changed="plannerChanged" @open-goal="showGoal"
      @retry="refreshOverview" @open-section="openArea" @open-record="openUpcoming" @open-source="showSource" @suggest="suggestOverview"
    />
    <template v-if="plannerPage && !memory && catalog">
      <PlannerEditor
        v-if="plannerPage.target" :key="plannerPage.key" class="home-data" :target="plannerPage.target" :back="plannerPage.back"
        :sections="catalog.sections" :store="entryDrafts" :updates="entryUpdates" :time-zone="session.timeZone"
        @identify="pages.identify" @back="pages.back" @changed="plannerChanged" @list="showEntryList"
        @open="(target, name) => pages.show(name, target)"
      />
      <PlannerArchive
        v-else class="home-data" :revision="plannerRevision" @back="pages.back" @changed="plannerChanged"
        @open="pages.show('Архив', { id: $event })"
      />
    </template>
    <ChatPane
      v-show="!profileOpen && (!plannerPage || chatOpen)" ref="chat" v-model:draft="draft" class="chat-workspace z-10 flex" :class="{ 'chat-collapsed': collapsed }"
      :state="area.selected" :connected="connected" :collapsed="collapsed" :can-collapse="!wide && !compactChat" :home="compactChat" :planner="isPlanner" :notebook="isNotebook"
      :section-name="sectionName" :sections="sections" :example="example"
      :area-error="area.error" :refresh-area="reloadChats"
      :refresh="chatStore.refresh" :load-more="chatStore.loadMore" :send="chatStore.send"
      :confirm-proposal="chatStore.confirmProposal" :acknowledge="chatStore.acknowledge"
      :decide-rule="chatStore.decideRule" :rule-decisions="chatStore.ruleDecisions"
      @reveal="reveal" @collapse="collapse" @history="openHistory" @create="createChat" @open-transition="openChatTransition"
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
  grid-template-rows: auto minmax(0, 1fr) auto;
  grid-template-columns: minmax(0, 1fr);
  padding: env(safe-area-inset-top) env(safe-area-inset-right) 0 env(safe-area-inset-left);
}
.mobile-navigation {
  grid-area: 1 / 1;
}
.planner-link:not(:last-of-type) { position: relative; }
aside .planner-link:not(:last-of-type) { margin-bottom: 1rem; }
.planner-link:not(:last-of-type)::after {
  content: '';
  position: absolute;
  inset: auto .75rem -.5rem;
  height: 1px;
  background: var(--ui-border);
}
.mobile-navigation .planner-link:not(:last-of-type)::after {
  inset: .875rem -.125rem .875rem auto;
  height: auto;
  width: 1px;
}
.section-data, .home-data {
  grid-area: 2 / 1;
}
.chat-workspace {
  grid-area: 2 / 1 / span 2;
}
.chat-collapsed {
  grid-row: 3;
  border-top: 1px solid var(--ui-border);
}
.workspace-main:not(.workspace-wide) .chat-workspace:not(.chat-collapsed) {
  grid-area: 1 / 1 / -1 / -1;
}
.workspace-wide:not(.workspace-main) {
  grid-template-columns: clamp(172px, 15vw, 232px) minmax(0, 1fr) clamp(340px, 30vw, 465px);
  grid-template-rows: minmax(0, 1fr);
}
.workspace-wide .section-data {
  grid-area: 1 / 2;
}
.workspace-wide .chat-workspace {
  grid-area: 1 / 3;
  border-inline-start: 1px solid var(--ui-border);
}
.workspace-main.workspace-wide {
  grid-template-columns: clamp(132px, 15vw, 232px) minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr) auto;
}
.workspace-main.workspace-wide > aside {
  grid-area: 1 / 1 / -1 / 2;
}
.workspace-main.workspace-wide .home-data {
  grid-area: 1 / 2;
}
.workspace-main.workspace-wide .chat-collapsed {
  grid-area: 2 / 2;
  border: none;
  background: transparent;
}
.workspace-main.workspace-wide.home-chat-open {
  grid-template-columns: clamp(132px, 15vw, 232px) minmax(0, 1fr) clamp(280px, 30vw, 465px);
  grid-template-rows: minmax(0, 1fr);
}
</style>
