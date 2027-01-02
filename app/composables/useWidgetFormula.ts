import type { FormulaPreviewRequest } from '#shared/formula-preview'
import { printFormula } from '#shared/formula-text/print'
import type { FormulaDocument, FormulaRecord, FormulaScope } from '#shared/formula-text/types'
import type { Catalog } from '#shared/model'
import { asFormula } from '#shared/widget-formula'
import { formulaInputIssue, widgetCell, type ConfigureWidget, type WidgetView } from '#shared/widgets'
import { widgetValueParts } from '~/utils/widget-render'

type WidgetRequest = NonNullable<FormulaPreviewRequest['widget']>
export type WidgetNumberChanges = NonNullable<WidgetRequest['number']>
type Draft = {
  document?: FormulaDocument
  limit?: string
  baseNumber?: WidgetNumberChanges
  number?: WidgetNumberChanges
  rewrite?: boolean
  blockEdit?: { display: FormulaDocument, problem?: { from: number, to: number, message: string } }
}
const emptyDocument: FormulaDocument = { text: '', refs: [] }

export function numberChanges(command?: ConfigureWidget): WidgetNumberChanges | undefined {
  if (!command) return
  const { fieldId, method, period, view, comparison } = command
  if (fieldId !== undefined || method || period || view || comparison !== undefined) {
    return { fieldId, method, period, view, comparison }
  }
}

function changesQuery(changes?: WidgetNumberChanges) {
  return changes && (changes.fieldId !== undefined || !!changes.method || !!changes.period)
}

export function useWidgetFormula(props: {
  sectionId: () => string
  catalog: () => Catalog
  currency: () => string
  timeZone: () => string
  title: Ref<string>
  background?: Ref<WidgetView['style']['background']>
  original?: Ref<WidgetView>
  legacyPreview?: Ref<WidgetView>
  legacyNumber?: Ref<WidgetNumberChanges | undefined>
  legacyReady?: Ref<boolean>
  paused: Ref<boolean>
}) {
  const draft = shallowRef<Draft>()
  const original = computed(() => props.original?.value)
  const formula = computed(() => original.value?.settings?.formula)
  const creating = !props.original
  const active = computed(() => creating || !!draft.value)
  const supported = computed(() => creating || !!formula.value)
  const request = computed<FormulaPreviewRequest | undefined>(() => {
    if (!supported.value || draft.value?.blockEdit?.problem) return
    const saved = original.value
    const input = draft.value
    const document = input?.document ?? (creating ? emptyDocument : undefined)
    if (creating && !document?.text.trim()) return
    const { limit, baseNumber, number } = input ?? {}
    return {
      sectionId: props.sectionId(),
      document,
      widget: {
        widgetId: saved?.id, expectedVersion: saved?.version,
        title: active.value ? props.title.value.trim() || 'Без названия' : saved!.title,
        background: active.value ? props.background?.value : undefined,
        limit: limit?.replace(/\s/gu, '').replace(',', '.'), baseNumber, number,
      },
    }
  })
  const { response, loading, error, conflict, refresh } = useFormulaPreview(request, props.paused)
  const initialDocument = shallowRef<FormulaDocument>()
  const records = shallowRef<FormulaRecord[]>([])
  const lastCard = shallowRef<WidgetView>()
  watch(original, (widget, before) => {
    if (widget?.version === before?.version) return
    initialDocument.value = undefined
    records.value = []
  })
  watch(response, (result) => {
    if (!result) return
    if (result.records.length || !result.problem) records.value = result.records
    if (!active.value) {
      const binding = legacyBinding.value
      initialDocument.value = result.document ?? (binding && printFormula(binding, scope.value))
    }
    else if (result.widget) lastCard.value = result.widget
  })

  const legacyCard = computed(() => props.legacyPreview?.value ?? original.value)
  const legacyBinding = computed(() => {
    const slot = formula.value?.slot
    const binding = slot ? legacyCard.value?.bindings[slot] : undefined
    return binding && asFormula(binding)
  })
  const scope = computed<FormulaScope>(() => ({
    catalog: props.catalog(), sectionId: props.sectionId(), currency: response.value?.currency ?? props.currency(),
    records: records.value, original: active.value ? response.value?.binding ?? legacyBinding.value : legacyBinding.value,
  }))
  const legacyDocument = computed(() => {
    const binding = legacyBinding.value
    return initialDocument.value && binding && changesQuery(props.legacyNumber?.value)
      ? printFormula(binding, { ...scope.value, original: binding })
      : initialDocument.value
  })
  const source = computed<FormulaDocument>({
    get: () => draft.value?.blockEdit?.display ?? draft.value?.document ?? legacyDocument.value ?? emptyDocument,
    set: (value) => {
      const current = draft.value
      // «Последнее» — запрос с группировкой. Его цельный блок содержит ID
      // слота, но исходная сумма в этом слоте могла быть совсем другой.
      const block = value.refs.find(ref => ref.kind === 'block')
      const binding = formula.value && lastCard.value?.bindings[formula.value.slot]
      if (current && block && binding?.kind === 'query' && changesQuery(current.number)) {
        const message = formulaInputIssue(binding)
        if (message) {
          const alone = value.text.trim() === value.text.slice(block.from, block.to)
          const blockEdit = { display: value, problem: alone ? undefined : { ...block, message } }
          draft.value = { ...current, rewrite: false, blockEdit }
          return
        }
      }
      const base = current?.baseNumber ?? props.legacyNumber?.value
      const baseNumber = block && changesQuery(current?.number) ? { ...base, ...current?.number } : base
      // Приведённая строка уже содержит выбранные поле, метод и период.
      const number = current?.number && { view: current.number.view, comparison: current.number.comparison }
      draft.value = { document: value, limit: current?.limit, baseNumber, number }
    },
  })
  const limit = computed({
    get: () => draft.value?.limit ?? formula.value?.limit ?? '',
    set: (value: string) => {
      const current = draft.value
      draft.value = current
        ? { ...current, limit: value }
        : { limit: value, baseNumber: props.legacyNumber?.value }
    },
  })
  const problem = computed(() => draft.value?.blockEdit?.problem ?? response.value?.problem)
  const command = computed(() => active.value && !problem.value ? response.value?.command : undefined)
  const ready = computed(() => supported.value && (creating || !!initialDocument.value)
    && (active.value ? !draft.value?.rewrite || !loading.value : props.legacyReady?.value === true))
  const card = computed(() => active.value ? lastCard.value : undefined)
  const result = computed(() => {
    if (active.value) return response.value?.result
    const widget = legacyCard.value
    const slot = formula.value?.slot
    return widget && slot ? widgetValueParts(widgetCell(widget, slot), props.timeZone()).join(' · ') : undefined
  })

  const { document, normalize } = useFormulaDisplay(
    source, computed(() => draft.value && response.value), () => draft.value?.rewrite,
  )

  function updateNumber(changes: WidgetNumberChanges) {
    if (!draft.value) return
    draft.value = {
      ...draft.value, blockEdit: undefined, number: { ...draft.value.number, ...changes }, rewrite: !!changesQuery(changes) || draft.value.rewrite,
    }
  }

  return { active, supported, document, scope, limit, ready, result, problem, command, card, response, loading, error, conflict, normalize, updateNumber, refresh }
}
