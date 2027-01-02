import type { Catalog } from '#shared/model'
import { calculationFields } from '#shared/record-labels'
import { canCompareNumber, widgetMethods, type ConfigureWidget, type WidgetCommand, type WidgetNumber, type WidgetView } from '#shared/widgets'
import type { ManualWidgetCommand, WidgetSelection } from '~/utils/widget-render'
import { RequestError } from './useNoteApi'
import { numberChanges, type WidgetNumberChanges } from './useWidgetFormula'

const conflict = 'Карточку уже изменили. Откройте её заново.'

export function useWidgetSave<Action extends WidgetCommand>(save: (command: Action, clientId: string) => Promise<void>) {
  const saving = ref(false)
  const paused = ref(false)
  const error = ref('')
  const retry = shallowRef<{ action: Action, clientId: string }>()
  async function submit(action?: Action) {
    if (saving.value) return false
    if (!action) return true
    // После успешного сохранения окно закрывается с анимацией.
    paused.value = true
    saving.value = true
    error.value = ''
    const clientId = retry.value && JSON.stringify(retry.value.action) === JSON.stringify(action)
      ? retry.value.clientId : newClientId()
    try {
      await save(action, clientId)
      return true
    }
    catch (e) {
      retry.value = e instanceof RequestError && e.status < 500 && e.code ? undefined : { action, clientId }
      paused.value = e instanceof RequestError && e.code === 'CONFLICT'
      error.value = paused.value ? conflict
        : e instanceof RequestError ? e.message : 'Не удалось сохранить. Проверьте подключение.'
      return false
    }
    finally { saving.value = false }
  }
  return { saving, paused, error, retry, submit }
}

export function useWidgetSettings(props: {
  selection: WidgetSelection
  items: WidgetView[]
  catalog: Catalog
  timeZone: string
  save: (command: ManualWidgetCommand, clientId: string) => Promise<void>
}) {
  const api = useNoteApi()
  const session = useSession()
  const original = shallowRef(props.selection.widget)
  const title = ref(original.value.title)
  const background = ref(original.value.style.background)
  const savedNumber = ref(original.value.settings?.number && { ...original.value.settings.number })
  const preview = shallowRef(original.value)
  const applied = shallowRef<ConfigureWidget>()
  const { saving, paused, error, retry, submit: save } = useWidgetSave(props.save)
  const loading = ref(false)
  const previewError = ref('')
  const revision = ref(0)
  const menuRetry = computed(() => {
    const action = retry.value?.action
    return action?.op !== 'configure' && action?.op !== 'edit' ? action : undefined
  })

  const current = computed(() => props.items.find(w => w.id === original.value.id))
  const stopped = computed(() => paused.value || current.value?.version !== original.value.version)
  // Без явного выбора вид зависит и от данных, и от фона в новом ответе просмотра.
  const selectedView = ref<WidgetNumber['view']>()

  const target = computed(() => ({
    widgetId: original.value.id, sectionId: original.value.sectionId, expectedVersion: original.value.version,
  }))

  const command = computed<ConfigureWidget | undefined>(() => {
    const saved = original.value
    const changes: Partial<ConfigureWidget> = {}
    if (title.value.trim() !== saved.title) changes.title = title.value.trim()
    if (background.value !== saved.style.background) changes.background = background.value
    const n = savedNumber.value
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

  const queryKey = (action?: ConfigureWidget) => JSON.stringify([action?.fieldId, action?.method, action?.period])
  const formula = useWidgetFormula({
    sectionId: () => target.value.sectionId, catalog: () => props.catalog,
    currency: () => session.value?.currency ?? '', timeZone: () => props.timeZone,
    original, legacyPreview: preview, legacyNumber: computed(() => numberChanges(command.value)),
    legacyReady: computed(() => queryKey(command.value) === queryKey(applied.value)),
    title, background, paused: stopped,
  })
  const display = computed(() => formula.card.value ?? preview.value)
  const number = computed(() => formula.active.value ? display.value.settings?.number : savedNumber.value)
  const currentView = computed(() => (formula.active.value ? undefined : selectedView.value) ?? display.value.settings?.number?.view)
  const fields = computed(() => {
    const n = number.value
    if (!n) return []
    const hidden = calculationFields(props.catalog)
    return props.catalog.fields.filter(field => field.collectionId === n.collectionId
      && (!hidden.has(field.id) || field.id === n.fieldId)).flatMap(field => {
      const methods = widgetMethods(field, n.dated, n.dayMethod)
      return methods.length ? [{ id: field.id, name: field.name, methods }] : []
    })
  })
  function updateNumber(changes: WidgetNumberChanges) {
    if (formula.active.value && number.value) {
      const current = number.value
      const next = { ...current, ...changes }
      formula.updateNumber({
        ...changes, ...(current.comparison && !canCompareNumber(next) ? { comparison: false } : {}),
      })
    }
    else if (savedNumber.value) {
      if (changes.view && changes.view !== currentView.value) selectedView.value = changes.view
      const { view: _view, ...data } = changes
      Object.assign(savedNumber.value, data)
    }
  }
  function restoreCustomPeriod() {
    if (!formula.active.value && savedNumber.value?.customPeriod) savedNumber.value.period = 'custom'
  }
  function selectField(value: string) {
    const methods = fields.value.find(field => field.id === value)?.methods ?? []
    const method = number.value!.method
    updateNumber({ fieldId: value || null, method: value ? (methods.includes(method) ? method : methods[0]!) : 'count' })
  }

  const canPreview = computed(() => !stopped.value && !formula.active.value)
  watch(current, (latest) => {
    if (saving.value) return
    if (!latest || command.value || formula.active.value || retry.value) {
      if (latest?.version !== original.value.version && !retry.value) error.value = conflict
      else if (formula.active.value) formula.refresh()
      else revision.value++
      return
    }
    original.value = latest
    selectedView.value = undefined
    title.value = latest.title
    background.value = latest.style.background
    savedNumber.value = latest.settings?.number && { ...latest.settings.number }
    preview.value = latest
    applied.value = undefined
  })

  watch([command, revision, canPreview], ([request], _, cleanup) => {
    loading.value = false
    if (!canPreview.value) return
    previewError.value = ''
    if (!request || !title.value.trim()) {
      preview.value = original.value
      applied.value = undefined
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
        applied.value = request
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

  async function submit(action?: ManualWidgetCommand) {
    const saved = await save(action)
    if (!saved && retry.value && current.value && current.value.version !== original.value.version) {
      preview.value = current.value
    }
    return saved
  }

  const dirty = computed(() => !!command.value || formula.active.value)
  const ready = computed(() => !formula.active.value || (!!formula.response.value && !formula.problem.value && !!formula.response.value.widget))
  const previewIssue = computed(() => formula.conflict.value ? conflict : formula.error.value || (!formula.active.value ? previewError.value : ''))

  return {
    original, target, title, background, number, fields, selectField, updateNumber, restoreCustomPeriod, formula,
    command: computed(() => {
      if (!formula.active.value) return command.value
      const edit = formula.command.value
      return edit?.op === 'edit' ? edit : undefined
    }),
    dirty, ready, currentView, menuRetry, preview: display, saving, error, submit,
    loading: computed(() => formula.active.value ? formula.loading.value : loading.value),
    previewError: previewIssue,
    refresh: () => { if (formula.error.value) formula.refresh(); else revision.value++ },
  }
}
