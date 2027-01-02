import type { FormulaPreview, FormulaPreviewRequest } from '#shared/formula-preview'
import type { FormulaDocument } from '#shared/formula-text/types'
import { RequestError } from './useNoteApi'

// Привязка живёт столько же, сколько точный снимок ввода. Хранилище
// не реактивно, поэтому печать строки сама не запускает просмотр.
const acceptedDocuments = new WeakMap<FormulaDocument, FormulaDocument>()
const previewSources = new WeakMap<FormulaPreview, FormulaDocument>()

function rewritesDocument({ widget }: FormulaPreviewRequest) {
  const number = widget?.number
  return !!number && (number.fieldId !== undefined || !!number.method || !!number.period)
}

export function useFormulaPreview(request: Ref<FormulaPreviewRequest | undefined>, paused?: Ref<boolean>) {
  const api = useNoteApi()
  const revision = ref(0)
  const settled = shallowRef<{ request: FormulaPreviewRequest, revision: number, result?: FormulaPreview, error?: string, conflict?: boolean }>()
  const current = computed(() => {
    const snapshot = settled.value
    return snapshot?.request === request.value && snapshot?.revision === revision.value ? snapshot : undefined
  })
  const response = computed(() => current.value?.result)
  const error = computed(() => current.value?.error ?? '')
  const conflict = computed(() => !!current.value?.conflict)
  const loading = computed(() => !!request.value && !paused?.value && !current.value)

  watch([request, revision, () => paused?.value], ([body, version, stopped], _, cleanup) => {
    if (!body || stopped || (settled.value?.request === body && settled.value.revision === version)) return
    const controller = new AbortController()
    const { signal } = controller
    const relevant = () => !signal.aborted && body === request.value && version === revision.value && !paused?.value
    const timer = setTimeout(async () => {
      try {
        const rewriting = rewritesDocument(body)
        const document = !rewriting && body.document && acceptedDocuments.get(body.document)
        const result = await api<FormulaPreview>('/formulas/preview', {
          method: 'POST', body: document ? { ...body, document } : body, signal,
        })
        if (relevant()) {
          if (!rewriting && body.document) previewSources.set(result, body.document)
          settled.value = { request: body, revision: version, result }
        }
      }
      catch (e) {
        if (relevant()) settled.value = {
          request: body, revision: version,
          error: e instanceof RequestError && e.code ? e.message : 'Не удалось обновить просмотр.',
          conflict: e instanceof RequestError && e.code === 'CONFLICT',
        }
      }
    }, 140)
    cleanup(() => {
      clearTimeout(timer)
      controller.abort()
    })
  }, { immediate: true })

  return { response, loading, error, conflict, refresh: () => { revision.value++ } }
}

// После выхода из поля показываем печатную строку именно этого просмотра.
// Отображение единиц, кавычек и уточнённых имён не запускает повторный запрос.
export function useFormulaDisplay(
  input: Ref<FormulaDocument>, response: Ref<FormulaPreview | undefined>, rewrite?: () => boolean | undefined,
) {
  const printed = shallowRef<{ source: FormulaDocument, document: FormulaDocument, reusable: boolean }>()
  let resolved: typeof printed.value
  let normalizeOnResponse = false
  function show() {
    if (!resolved || resolved.source !== input.value) return
    // Настройки числа могут менять сам расчёт. Его исходная строка
    // остаётся входом для следующей настройки.
    if (resolved.reusable) acceptedDocuments.set(resolved.source, resolved.document)
    printed.value = resolved
  }
  function update() {
    const result = response.value
    if (!result?.document || result.problem) return
    const source = input.value
    resolved = { source, document: result.document, reusable: previewSources.get(result) === source }
    if (normalizeOnResponse || rewrite?.()) show()
  }
  watch(response, update)
  function normalize() {
    normalizeOnResponse = true
    if (response.value?.document && !response.value.problem) update()
    else show()
  }
  const document = computed<FormulaDocument>({
    get: () => printed.value?.source === input.value ? printed.value.document : input.value,
    set: (value) => {
      normalizeOnResponse = false
      resolved = undefined
      printed.value = undefined
      input.value = value
    },
  })
  return { document, normalize }
}
