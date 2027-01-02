import type { Catalog } from '#shared/model'
import { calculationFields } from '#shared/record-labels'
import { canCompareNumber, widgetMethods, type ConfigureWidget, type WidgetNumber, type WidgetView } from '#shared/widgets'
import type { ManualWidgetCommand, WidgetSelection } from '~/utils/widget-render'
import { RequestError } from './useNoteApi'

export function useWidgetSettings(props: {
  selection: WidgetSelection
  items: WidgetView[]
  catalog: Catalog
  save: (command: ManualWidgetCommand, clientId: string) => Promise<void>
}) {
  const api = useNoteApi()
  const original = shallowRef(props.selection.widget)
  const title = ref(original.value.title)
  const background = ref(original.value.style.background)
  const number = ref(original.value.settings?.number && { ...original.value.settings.number })
  const preview = shallowRef(original.value)
  // Без явного выбора вид зависит и от данных, и от фона в новом ответе просмотра.
  const selectedView = ref<WidgetNumber['view']>()
  const currentView = computed(() => selectedView.value ?? preview.value.settings?.number?.view)
  function selectView(view: WidgetNumber['view']) {
    if (currentView.value !== view) selectedView.value = view
  }
  const loading = ref(false)
  const saving = ref(false)
  const error = ref('')
  const previewError = ref('')
  const revision = ref(0)
  const conflict = 'Карточку уже изменили. Откройте её заново.'
  const retry = shallowRef<{ action: ManualWidgetCommand, clientId: string }>()
  const menuRetry = computed(() => retry.value?.action.op !== 'configure' ? retry.value?.action : undefined)

  const target = computed(() => ({
    widgetId: original.value.id, sectionId: original.value.sectionId, expectedVersion: original.value.version,
  }))
  const fields = computed(() => {
    const n = number.value
    if (!n) return []
    const hidden = calculationFields(props.catalog)
    return props.catalog.fields.filter(field => field.collectionId === n.collectionId
      && (!hidden.has(field.id) || field.id === original.value.settings?.number?.fieldId)).flatMap(field => {
      const methods = widgetMethods(field, n.dated, n.dayMethod)
      return methods.length ? [{ id: field.id, name: field.name, methods }] : []
    })
  })
  const methods = computed(() => fields.value.find(f => f.id === number.value?.fieldId)?.methods ?? [])
  function selectField(fieldId: string) {
    const n = number.value!
    n.fieldId = fieldId || null
    if (!fieldId) n.method = 'count'
    else if (!methods.value.includes(n.method)) n.method = methods.value[0]!
  }

  const command = computed<ConfigureWidget | undefined>(() => {
    const saved = original.value
    const changes: Partial<ConfigureWidget> = {}
    if (title.value.trim() !== saved.title) changes.title = title.value.trim()
    if (background.value !== saved.style.background) changes.background = background.value
    const n = number.value
    const before = saved.settings?.number
    if (n && before) {
      if (n.fieldId !== before.fieldId) changes.fieldId = n.fieldId
      if (n.method !== before.method) changes.method = n.method
      if (n.period !== before.period && n.period !== 'custom') changes.period = n.period
      const compare = canCompareNumber(n) && n.comparison
      if (compare !== before.comparison) changes.comparison = compare
      const changedHistory = changes.background || changes.period || changes.method || 'fieldId' in changes || 'comparison' in changes
      if (selectedView.value && (selectedView.value !== before.view || changedHistory)) {
        changes.view = selectedView.value
      }
    }
    if (Object.keys(changes).length) return { op: 'configure', ...target.value, ...changes }
  })

  const current = computed(() => props.items.find(w => w.id === original.value.id))
  const previewPaused = ref(false)
  const canPreview = computed(() => !previewPaused.value && current.value?.version === original.value.version)
  watch(current, (latest) => {
    if (saving.value) return
    if (!latest || command.value || retry.value) {
      if (latest?.version !== original.value.version && !retry.value) error.value = conflict
      else revision.value++
      return
    }
    original.value = latest
    selectedView.value = undefined
    title.value = latest.title
    background.value = latest.style.background
    number.value = latest.settings?.number && { ...latest.settings.number }
    preview.value = latest
  })

  watch([command, revision, canPreview], ([request], _, cleanup) => {
    loading.value = false
    if (!canPreview.value) return
    previewError.value = ''
    if (!request || !title.value.trim()) {
      preview.value = original.value
      return
    }
    loading.value = true
    const controller = new AbortController()
    const { signal } = controller
    const timer = setTimeout(async () => {
      try {
        const card = await api<WidgetView>('/widgets/preview', { method: 'POST', body: request, signal })
        if (signal.aborted) return
        preview.value = card
        previewError.value = Object.values(card.errors)[0] ?? ''
      }
      catch (e) {
        if (!signal.aborted) previewError.value = e instanceof RequestError && e.code === 'CONFLICT'
          ? conflict : 'Не удалось обновить просмотр.'
      }
      finally { if (!signal.aborted) loading.value = false }
    }, 140)
    cleanup(() => {
      clearTimeout(timer)
      controller.abort()
    })
  })

  async function submit(action: ManualWidgetCommand | undefined) {
    if (saving.value) return false
    if (!action) return true
    // Окно остаётся смонтированным до конца анимации. После успешной записи
    // запрос просмотра с исходной версией уже не должен возобновляться.
    previewPaused.value = true
    saving.value = true
    error.value = ''
    const clientId = retry.value && JSON.stringify(retry.value.action) === JSON.stringify(action)
      ? retry.value.clientId : newClientId()
    try {
      await props.save(action, clientId)
      return true
    }
    catch (e) {
      // После потери ответа перечитанный порядок уже может содержать наш перенос.
      // Его beforeId и clientId при повторе должны остаться прежними.
      retry.value = e instanceof RequestError && e.status < 500 && e.code ? undefined : { action, clientId }
      previewPaused.value = e instanceof RequestError && e.code === 'CONFLICT'
      if (retry.value && current.value && current.value.version !== original.value.version) preview.value = current.value
      error.value = e instanceof RequestError && e.code === 'CONFLICT' ? conflict
        : e instanceof RequestError ? e.message : 'Не удалось сохранить. Проверьте подключение.'
      return false
    }
    finally { saving.value = false }
  }

  return {
    original, target, title, background, number, fields, methods, selectField,
    command, currentView, selectView, menuRetry, preview, loading, saving, error, previewError, submit, refresh: () => { revision.value++ },
  }
}
