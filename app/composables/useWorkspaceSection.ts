import type { Catalog } from '#shared/model'
import { calculationFields } from '#shared/record-labels'
import type { TableSource } from '~/utils/widget-render'

export const overviewTab = 'overview'

export function useWorkspaceSection(sectionId: Readonly<Ref<string | null>>, tabId: Ref<string>) {
  const catalog = shallowRef<Catalog>()
  const overviewEditing = ref(false)
  const isHome = computed(() => sectionId.value === null)
  const isPlanner = computed(() => !!catalog.value?.planner && sectionId.value === catalog.value.planner.id)
  const isNotebook = computed(() => !!catalog.value?.notes && sectionId.value === catalog.value.notes.id)
  const isBoards = computed(() => !!catalog.value?.boards && sectionId.value === catalog.value.boards.id)
  const widgetSource = shallowRef<TableSource>()
  const requestedRecordId = ref<string>()
  const sections = computed(() => {
    const model = catalog.value
    if (!model) return []
    return [...(model.planner ? [model.planner] : []), ...(model.notes ? [model.notes] : []),
      ...(model.boards ? [model.boards] : []), ...model.sections]
  })
  const section = computed(() => sections.value.find(s => s.id === sectionId.value))
  const collections = computed(() => catalog.value?.collections.filter(c => c.sectionId === sectionId.value) ?? [])
  const collection = computed(() => collections.value.find(c => c.id === tabId.value))
  const fields = computed(() => {
    if (!catalog.value || !collection.value) return []
    const hidden = calculationFields(catalog.value)
    return catalog.value.fields.filter(field => field.collectionId === tabId.value && !hidden.has(field.id))
  })

  // Списки панели могут прийти раньше ID встроенных разделов. До каталога
  // запоминаем только последний выбор и только для исходного экрана.
  let openAfterCatalog: (() => void) | undefined
  function waitForCatalog(open: () => void) {
    if (catalog.value) return false
    const from = window.history.state
    openAfterCatalog = () => { if (window.history.state === from) open() }
    return true
  }
  watch(catalog, () => {
    openAfterCatalog?.()
    openAfterCatalog = undefined
  }, { once: true })

  function clearRecordTarget() {
    widgetSource.value = undefined
    requestedRecordId.value = undefined
  }

  // Вкладка меняется и через «Назад», минуя selectTab.
  watch(tabId, clearRecordTarget, { flush: 'sync' })

  function selectTab(value: string | number) {
    if (typeof value !== 'string' || value === tabId.value) return
    tabId.value = value
    if (value !== overviewTab) overviewEditing.value = false
  }

  function configureOverview(editing: boolean) {
    if (editing) selectTab(overviewTab)
    overviewEditing.value = editing
  }

  return {
    catalog, waitForCatalog, isHome, isPlanner, isNotebook, isBoards, sections, section, collections, collection, fields,
    tabId, selectTab, overviewEditing, configureOverview, widgetSource, requestedRecordId, clearRecordTarget,
  }
}
