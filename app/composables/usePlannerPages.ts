import type { EntryArea, EntryDetail, NotebookTree } from '#shared/planner'

export type EntryTarget = {
  area?: EntryArea, title?: string, path?: EntryDetail['path']
  id?: string, parentId?: string, day?: string, startAt?: string, endAt?: string, draftKey?: string, focusChildId?: string
}
export type MemoryPage = {
  view: 'section' | 'profile'
  entry?: { key: string, id?: string }
}
type Page = {
  sectionId: string | null
  entry?: { key: string, back: string, target: EntryTarget, versions?: 'list' | number }
  memory?: MemoryPage
  users?: boolean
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
  // При перезагрузке самой заметки восстанавливаем адрес записи. Режим выберет редактор.
  const savedNote = saved?.entry?.target.area === 'notes' && saved.entry.target.id && !saved.entry.versions && !saved.overlay
    ? saved.entry : undefined
  const page = shallowRef<Page>({
    sectionId: savedNote || notebookAddress() ? saved?.sectionId ?? null : null,
    entry: savedNote,
  })
  let notebookId: string | undefined
  const overlay = ref<Overlay>()
  const sectionId = computed(() => page.value.sectionId)
  const memory = computed(() => page.value.memory)
  const entry = computed(() => page.value.entry)
  const users = computed(() => page.value.users === true)
  const leaveGuard = shallowRef<() => boolean>()
  provide(beforeLeavingEntry, leaveGuard)
  const recordGuard = shallowRef<() => boolean>()
  provide(beforeLeavingRecord, recordGuard)

  function canLeave(next: Page) {
    if (recordGuard.value && !recordGuard.value()) return false
    return next.entry?.key === entry.value?.key || !leaveGuard.value || leaveGuard.value()
  }

  function save(replace = true) {
    const address: Address = { ...page.value, tab: tab.value, plannerTab: plannerTab.value, day: day.value, overlay: overlay.value }
    const state = { ...window.history.state, [historyKey]: address }
    const url = new URL(window.location.href)
    if (notebookId && sectionId.value === notebookId && !memory.value && !entry.value) url.searchParams.set('page', 'notes')
    else if (notebookId && notebookAddress()) url.searchParams.delete('page')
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
    page.value = { sectionId: next.sectionId, entry: next.entry, memory: next.memory, users: next.users }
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
  return { sectionId, memory, entry, users, overlay, go, showOverlay, showVersions, closeVersions, identify, registerNotebook,
    back: () => window.history.back() }
}

export function useEntryNavigation(
  pages: ReturnType<typeof usePlannerPages>, active: ReturnType<typeof useWorkspaceSection>,
  tree: Readonly<Ref<NotebookTree['items']>>, plannerTab: Ref<string>,
) {
  const { catalog, isHome, isNotebook, isPlanner } = active
  const { entry: plannerPage } = pages
  const quickTarget = useAccountState<string | undefined>('open-quick-note')

  // Дерево и Главная загружаются параллельно. Сохраняем последний выбор
  // до появления ID встроенного раздела, если человек ещё на той же странице.
  let openAfterCatalog: (() => void) | undefined
  watch(catalog, (model) => {
    if (model?.notes) pages.registerNotebook(model.notes.id)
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
    const back = origin || (isHome.value ? 'Главная' : isNotebook.value ? 'Заметки'
      : isPlanner.value ? plannerTab.value === 'calendar' ? 'Календарь' : 'Дела' : active.section.value?.name ?? 'Ежедневник')
    pages.go({ sectionId: id, entry: { key: newUuid(), back, target: { ...target, area } } }, replace)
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

  return { openEntry, showEntryList, showQuick }
}
