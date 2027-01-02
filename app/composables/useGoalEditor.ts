import type { FormulaPreview, FormulaPreviewRequest } from '#shared/formula-preview'
import type { FormulaDocument, FormulaScope } from '#shared/formula-text/types'
import type { GoalDetail, GoalView } from '#shared/goals'
import type { Catalog } from '#shared/model'
import { RequestError } from '~/composables/useNoteApi'
import { sameFormulaRefs } from '~/utils/editor-formula-refs'
import { goalDateProblem, goalDraft, goalPreviewSettings, type GoalDraft } from '~/utils/goalDraft'

type Submission = {
  command: NonNullable<FormulaPreview['goalCommand']>
  schemaVersion: number
}
const emptyDocument: FormulaDocument = { text: '', refs: [] }

export function useGoalEditor(props: {
  initial?: GoalView
  sectionId: string
  catalog: Catalog
  currency: string
  revision: number
  refresh: () => Promise<void>
  reload: () => Promise<void>
}) {
  const api = useNoteApi()
  const save = useTablePlan(props.refresh)
  const original = shallowRef(props.initial)
  const baseline = shallowRef(goalDraft(original.value))
  const draft = reactive({ ...baseline.value })
  const initialDocument = shallowRef(emptyDocument)
  const formulaDocument = shallowRef(emptyDocument)
  const ready = ref(!original.value)
  const pending = shallowRef<Submission>()
  const saving = ref(false)
  const reloading = ref(false)
  const submitError = ref('')
  const stale = ref(false)
  const locked = computed(() => saving.value || !!pending.value || reloading.value)
  const dateProblem = computed(() => goalDateProblem(draft))
  const formulaChanged = computed(() => formulaDocument.value.text !== initialDocument.value.text
    || !sameFormulaRefs(formulaDocument.value.refs, initialDocument.value.refs))
  const dirty = computed(() => formulaChanged.value
    || (Object.keys(baseline.value) as (keyof GoalDraft)[]).some(key => draft[key] !== baseline.value[key]))
  const request = computed<FormulaPreviewRequest | undefined>(() => {
    const goal = original.value
    if (!goal && !formulaDocument.value.text.trim()) return
    const initializing = !ready.value
    return {
      sectionId: props.sectionId,
      document: initializing ? undefined : formulaDocument.value,
      goal: goalPreviewSettings(initializing ? goalDraft(goal) : draft, goal, initializing),
    }
  })
  const { response, loading, error: previewError, conflict: previewConflict, refresh: refreshPreview } = useFormulaPreview(request, locked)
  const { document, normalize } = useFormulaDisplay(formulaDocument, response)
  const records = shallowRef<FormulaScope['records']>([])
  const binding = shallowRef<FormulaScope['original']>()
  const scope = computed<FormulaScope>(() => ({
    catalog: props.catalog, sectionId: props.sectionId, currency: response.value?.currency ?? props.currency,
    records: records.value, original: binding.value,
  }))
  const money = shallowRef<{ kind: GoalDraft['kind'], currency?: string }>()
  const goalCurrency = computed(() => money.value?.kind === draft.kind ? money.value.currency : undefined)
  const conflict = computed(() => previewConflict.value || stale.value)
  const command = computed(() => dirty.value && ready.value && !dateProblem.value
    && !conflict.value && !response.value?.problem ? response.value?.goalCommand : undefined)
  let versionRequest: AbortController | undefined

  watch(response, (result) => {
    if (!result) return
    if (result.records.length || !result.problem) records.value = result.records
    if (result.binding) binding.value = result.binding
    if (!result.problem || result.goalCurrency) money.value = { kind: draft.kind, currency: result.goalCurrency }
    if (ready.value || !result.document) return
    // При перечитывании подставляем новые сохранённые значения только в поля без правок.
    const before = baseline.value
    const latest = goalDraft(original.value)
    if (!formulaChanged.value) formulaDocument.value = result.document
    initialDocument.value = result.document
    Object.assign(draft, Object.fromEntries(
      Object.entries(latest).filter(([key]) => draft[key as keyof GoalDraft] === before[key as keyof GoalDraft]),
    ))
    baseline.value = latest
    ready.value = true
  })
  watch([draft, formulaDocument], () => {
    if (!stale.value && !pending.value) submitError.value = ''
  })
  watch(previewConflict, (value) => { if (value) stale.value = true })
  watch([() => props.revision, () => props.catalog.schemaVersion], refreshPreview, { flush: 'sync' })
  onScopeDispose(() => versionRequest?.abort())

  async function reloadVersion() {
    if (locked.value) return
    const controller = new AbortController()
    versionRequest = controller
    reloading.value = true
    submitError.value = ''
    try {
      await props.reload()
      if (controller.signal.aborted) return
      if (original.value) {
        const detail = await api<GoalDetail>('/goals/detail', {
          method: 'POST', body: { goalId: original.value.id }, signal: controller.signal,
        })
        if (controller.signal.aborted) return
        ready.value = false
        original.value = detail.goal
      }
      stale.value = false
      refreshPreview()
    }
    catch (error) {
      if (!controller.signal.aborted) submitError.value = error instanceof RequestError && error.code
        ? error.message
        : 'Не удалось загрузить актуальную версию цели.'
    }
    finally { reloading.value = false }
  }

  async function submit() {
    if (saving.value || reloading.value) return false
    const action = command.value
    const submission = pending.value ?? (action && { command: action, schemaVersion: props.catalog.schemaVersion })
    if (!submission || !draft.name.trim()) return false
    pending.value = submission
    saving.value = true
    submitError.value = ''
    try {
      await save([submission.command], submission.schemaVersion)
      pending.value = undefined
      return true
    }
    catch (error) {
      if (error instanceof RequestError && error.code && error.status < 500) {
        pending.value = undefined
        stale.value = error.code === 'CONFLICT'
        if (!stale.value) submitError.value = error.message
      }
      else submitError.value = 'Ответ о сохранении не получен. Повторите отправку.'
      return false
    }
    finally { saving.value = false }
  }

  const initializationError = computed(() => !ready.value && response.value && !response.value.document
    ? 'Не удалось открыть формулу цели.' : '')

  return {
    draft, formulaDocument: document, normalize, ready, dirty, scope, response, loading, dateProblem, goalCurrency, previewError, initializationError,
    saving, locked, pending, submitError, conflict, command, refreshPreview, reloadVersion, submit,
  }
}
