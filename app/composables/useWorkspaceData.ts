import type { HomePage as HomeSnapshot } from '#shared/home'
import type { Catalog } from '#shared/model'
import type { Overview, WidgetCommand } from '#shared/widgets'
import { overviewTab } from './useWorkspaceSection'

export function useWorkspaceData(
  pages: ReturnType<typeof usePlannerPages>, active: ReturnType<typeof useWorkspaceSection>,
  chatHighlights: Pick<ReturnType<typeof provideChatHighlights>, 'readOverview'>, onSectionMissing: () => void,
) {
  const api = useNoteApi()
  const { sectionId, memory, entry: plannerPage } = pages
  const { catalog, isHome, isPlanner, isNotebook, isBoards, section, tabId, selectTab, collection } = active
  const home = shallowRef<HomeSnapshot>()
  const overviewCache = shallowRef(new Map<string, Overview>())
  const overviewError = ref(false)
  const revision = ref(0)
  const failure = ref(false)
  const overview = computed(() => sectionId.value === null ? undefined : overviewCache.value.get(sectionId.value))

  let request = 0
  // Переход прерывает загрузку структуры. Новый экран должен запросить её заново.
  let catalogStale = false
  let overviewRequest: AbortController | undefined
  const scheduleOverview = useTimeBoundary(() => { void refreshOverview() }, 'sse')
  let overviewStale = false
  const overviewVisible = computed(() => !pages.help.value && !plannerPage.value && !memory.value && (isHome.value || tabId.value === overviewTab))
  function invalidateOverview() {
    if (overviewVisible.value) void refreshOverview()
    else overviewStale = true
  }
  watch(overviewVisible, visible => { if (visible && overviewStale) void refreshOverview() })
  async function refreshOverview() {
    overviewStale = false
    const id = sectionId.value
    overviewRequest?.abort()
    if (isPlanner.value || isNotebook.value || isBoards.value) return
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
      if (sectionId.value !== null && !section.value) onSectionMissing()
      else void refreshOverview()
      if (tabId.value !== overviewTab && !collection.value) selectTab(overviewTab)
      failure.value = false
      revision.value++
    }
    catch {
      if (request === token) failure.value = true
    }
  }

  async function saveWidget(command: WidgetCommand, clientId = newClientId()) {
    try {
      await api('/widgets', { method: 'POST', body: { clientId, commands: [command] } })
    }
    finally {
      await refreshOverview()
    }
  }

  function changeSection() {
    request++
    active.overviewEditing.value = false
    active.clearRecordTarget()
    scheduleOverview()
    void (catalogStale ? refresh() : refreshOverview())
  }
  onBeforeUnmount(() => overviewRequest?.abort())

  return { home, overview, overviewError, revision, failure, refresh, refreshOverview, invalidateOverview, saveWidget, changeSection }
}
