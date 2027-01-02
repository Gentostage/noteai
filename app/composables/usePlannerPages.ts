import { helpAddress, helpPath, type HelpPageAddress } from '#shared/help'
import type { EntryArea, EntryDetail, NotebookTree } from '#shared/planner'

export type EntryTarget = {
  area?: EntryArea, heading?: string, title?: string, path?: EntryDetail['path']
  id?: string, parentId?: string, day?: string, startAt?: string, endAt?: string, draftKey?: string, focusChildId?: string
}
export type MemoryPage = {
  view: 'section' | 'profile'
  entry?: { key: string, id?: string }
}
type Page = {
  sectionId: string | null
  help?: HelpPageAddress
  board?: { id: string, cardId?: string }
  entry?: { key: string, back: string, target: EntryTarget, versions?: 'list' | number }
  memory?: MemoryPage
  users?: boolean
  agents?: boolean
}
type Overlay = 'sidebar' | 'chat' | 'archive' | `widget:${string}` | `record:${string}`
type Address = Page & { tab: string, plannerTab: string, day: string, overlay?: Overlay }
export const beforeLeavingEntry: InjectionKey<ShallowRef<(() => boolean) | undefined>> = Symbol('beforeLeavingEntry')
export const beforeLeavingRecord: InjectionKey<ShallowRef<(() => boolean) | undefined>> = Symbol('beforeLeavingRecord')

// Панель и полноэкранный чат занимают один шаг. Выбор в панели заменяет этот шаг,
// поэтому «Назад» ведёт на исходный экран. Тексты и черновики в history не попадают.
export function usePlannerPages(tab: Ref<string>, plannerTab: Ref<string>, day: Ref<string>) {
  const historyKey = useAccountStorage().key('page:' + useSession().value!.generation)
  const notebookAddress = () => new URLSearchParams(window.location.search).get('page') === 'notes'
  const saved: Address | undefined = window.history.state?.[historyKey]
  const publicPage = helpAddress(new URL(window.location.href))
  // При перезагрузке самой заметки восстанавливаем адрес записи. Режим выберет редактор.
  const savedNote = saved?.entry?.target.area === 'notes' && saved.entry.target.id && !saved.entry.versions && !saved.overlay
    ? saved.entry : undefined
  const page = shallowRef<Page>(publicPage ? {
    // У прямой ссылки нет области чата. При перезагрузке сохраняем выбор этой вкладки.
    sectionId: saved?.help ? saved.sectionId : null,
    help: publicPage,
  } : {
    sectionId: savedNote || saved?.board || notebookAddress() ? saved?.sectionId ?? null : null,
    board: saved?.board,
    entry: savedNote,
  })
  let notebookId: string | undefined
  const overlay = ref<Overlay | undefined>(publicPage && saved?.help && saved.overlay === 'chat' ? 'chat' : undefined)
  const sectionId = computed(() => page.value.sectionId)
  const help = computed(() => page.value.help)
  const board = computed(() => page.value.board)
  const memory = computed(() => page.value.memory)
  const entry = computed(() => page.value.entry)
  const users = computed(() => page.value.users === true)
  const agents = computed(() => page.value.agents === true)
  const leaveGuard = shallowRef<() => boolean>()
  provide(beforeLeavingEntry, leaveGuard)
  const recordGuard = shallowRef<() => boolean>()
  provide(beforeLeavingRecord, recordGuard)

  function canLeave(next: Page) {
    if (recordGuard.value && !recordGuard.value()) return false
    const sameEditor = next.entry?.key === entry.value?.key && next.board?.cardId === board.value?.cardId
    return sameEditor || !leaveGuard.value || leaveGuard.value()
  }

  function save(replace = true, current = page.value) {
    const address: Address = { ...current, tab: tab.value, plannerTab: plannerTab.value, day: day.value, overlay: overlay.value }
    if (address.entry?.target.heading) {
      const { target } = address.entry
      address.entry = { ...address.entry, target: { ...target, heading: undefined } }
    }
    const state = { ...window.history.state, [historyKey]: address }
    const url = new URL(current.help ? helpPath(current.help) : '/', window.location.origin)
    if (!current.help && window.location.pathname === '/') {
      url.search = window.location.search
      url.hash = window.location.hash
    }
    if (!current.help && notebookId && current.sectionId === notebookId && !current.memory && !current.entry) {
      url.searchParams.set('page', 'notes')
    }
    else if (notebookId) url.searchParams.delete('page')
    if (replace) window.history.replaceState(state, '', url)
    else window.history.pushState(state, '', url)
  }

  // В новой вкладке нет history.state. ID встроенного раздела берём из каталога
  // текущего аккаунта, в адрес попадает только название страницы.
  function registerNotebook(id: string) {
    notebookId = id
    if (notebookAddress() && sectionId.value !== id) go({ sectionId: id }, true)
  }

  function go(next: Page, replace = !!overlay.value) {
    if (!canLeave(next)) return
    if (next.sectionId !== sectionId.value) tab.value = 'overview'
    page.value = next
    overlay.value = undefined
    save(replace)
  }

  function moveCard(boardId: string, cardId: string) {
    if (!board.value?.cardId) return
    // При переносе из другого окна оставляем тот же редактор. Сначала «Назад»
    // закроет карточку на новой доске, ещё один шаг вернёт исходную.
    const moved = board.value.id !== boardId
    if (moved) save(true, { sectionId: sectionId.value, board: { id: boardId } })
    go({ sectionId: sectionId.value, board: { id: boardId, cardId } }, !moved)
  }

  function showOverlay(next: Overlay) {
    const replace = !!overlay.value
    overlay.value = next
    save(replace)
  }

  function showVersions(selected: 'list' | number = 'list') {
    if (!entry.value?.target.id || entry.value.target.area !== 'notes') return
    go({ sectionId: sectionId.value, entry: { ...entry.value, versions: selected } }, false)
  }

  function closeVersions() {
    // На телефоне выбор версии добавляет ещё один шаг после списка.
    if (entry.value?.versions) window.history.go(entry.value.versions === 'list' ? -1 : -2)
  }

  function identify(id: string, draftKey: string) {
    if (!entry.value) return
    // После первого сохранения сохраняем точку возврата в календарь или к родителю.
    const { area, startAt, parentId } = entry.value.target
    page.value = { ...page.value, entry: { ...entry.value, target: { id, draftKey, area, startAt, parentId } } }
    save()
  }

  function onPop(event: PopStateEvent) {
    const next: Address | undefined = event.state?.[historyKey]
    if (!next) return
    if (!canLeave(next)) {
      save(false)
      return
    }
    const child = entry.value?.target
    if (next.entry && child?.parentId && next.entry.target.id === child.parentId) {
      next.entry.target.focusChildId = child.id
    }
    page.value = { sectionId: next.sectionId, help: next.help, entry: next.entry, board: next.board, memory: next.memory, users: next.users, agents: next.agents }
    overlay.value = next.overlay
    tab.value = next.tab
    plannerTab.value = next.plannerTab
    day.value = next.day
  }

  onMounted(() => {
    save()
    window.addEventListener('popstate', onPop)
  })
  onBeforeUnmount(() => window.removeEventListener('popstate', onPop))
  watch([tab, plannerTab, day], () => save())
  return { sectionId, help, memory, entry, board, users, agents, overlay, go, moveCard, showOverlay, showVersions, closeVersions, identify, registerNotebook,
    back: () => window.history.back() }
}

export function useEntryNavigation(
  pages: ReturnType<typeof usePlannerPages>, active: ReturnType<typeof useWorkspaceSection>,
  tree: Readonly<Ref<NotebookTree['items']>>, plannerTab: Ref<string>, changed: () => void,
) {
  const { catalog, isHome, isNotebook, isPlanner } = active
  const { entry: plannerPage } = pages
  const quickTarget = useAccountState<string | undefined>('open-quick-note')

  watch(catalog, (model) => {
    if (model?.notes) pages.registerNotebook(model.notes.id)
  }, { once: true })

  function openEntry(target: EntryTarget, origin?: string, replace?: boolean) {
    if (active.waitForCatalog(() => openEntry(target, origin, replace))) return
    const area = target.area ?? (isNotebook.value ? 'notes' : 'planner')
    const id = catalog.value?.[area]?.id
    if (!id) return
    const back = origin || (isHome.value ? 'Главная' : isNotebook.value ? 'Заметки'
      : isPlanner.value ? plannerTab.value === 'calendar' ? 'Календарь' : 'Дела' : active.section.value?.name ?? 'Ежедневник')
    pages.go({ sectionId: id, entry: { key: newUuid(), back, target: { ...target, area } } }, replace)
  }

  const undo = useEntryUndo(changed)
  function mergedNote(id: string, groupId: string) {
    const source = plannerPage.value?.target.id
    const back = plannerPage.value?.back
    openEntry({ id, area: 'notes' }, back, true)
    const pageKey = plannerPage.value?.key
    undo(groupId, 'Заметки объединены', () => {
      if (source && plannerPage.value?.key === pageKey) openEntry({ id: source, area: 'notes' }, back, true)
    })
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

  const noteTag = ref<string>()
  watch(isNotebook, active => { if (!active) noteTag.value = undefined })
  function showNoteTag(id: string) {
    if (!catalog.value?.notes) return
    noteTag.value = id
    pages.go({ sectionId: catalog.value.notes.id })
  }

  function showQuick(id: string) {
    quickTarget.value = id
    showEntryList('planner')
  }

  return { openEntry, mergedNote, showEntryList, showQuick, noteTag, showNoteTag }
}
