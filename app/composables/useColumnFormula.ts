import type { DraftColumn, FormulaPreview, FormulaPreviewRequest } from '#shared/formula-preview'
import { withDraftColumns } from '#shared/draft-columns'
import type { ColumnExpression, FormulaDocument, FormulaRecord, FormulaScope } from '#shared/formula-text/types'
import type { Catalog, FieldMeta } from '#shared/model'
import { sameFormulaRefs } from '~/utils/editor-formula-refs'

export type ColumnFormulaContext = {
  catalog: Catalog
  sectionId: string
  collectionId: string
  field?: FieldMeta
  draft?: DraftColumn[]
  disabled?: boolean
}

export function useColumnFormula(
  props: ColumnFormulaContext, expression: Ref<ColumnExpression | undefined>, changed: Ref<boolean>,
) {
  const session = useSession()
  const empty: FormulaDocument = { text: '', refs: [] }
  const input = shallowRef<FormulaDocument>()
  const initial = shallowRef<FormulaPreview>()
  const records = shallowRef<FormulaRecord[]>([])
  const request = computed<FormulaPreviewRequest | undefined>(() => {
    const document = input.value
    if (document ? !document.text.trim() : !props.field) return
    return {
      sectionId: props.sectionId,
      document,
      column: {
        collectionId: props.collectionId, fieldId: props.field?.id,
        expectedVersion: props.field?.version, draft: props.draft,
      },
    }
  })
  const paused = computed(() => !!props.disabled)
  const { response, loading, error, refresh } = useFormulaPreview(request, paused)

  watch(response, (result) => {
    if (!result) return
    if (result.records.length || !result.problem) records.value = result.records
    if (!input.value) initial.value = result
  })

  function sameDocument(left?: FormulaDocument, right?: FormulaDocument) {
    return !!left && !!right && left.text === right.text && sameFormulaRefs(left.refs, right.refs)
  }

  const source = computed<FormulaDocument>({
    get: () => input.value ?? initial.value?.document ?? empty,
    set: (value) => {
      input.value = sameDocument(initial.value?.document, value) ? undefined : value
    },
  })
  const catalog = computed(() => props.draft ? withDraftColumns(props.catalog, props.sectionId, props.draft) : props.catalog)
  const scope = computed<FormulaScope>(() => ({
    catalog: catalog.value, sectionId: props.sectionId, collectionId: props.collectionId,
    fieldId: props.field?.id, records: records.value, currency: response.value?.currency ?? session.value?.currency ?? '',
    originalColumn: initial.value?.column,
  }))

  watchEffect(() => {
    const result = response.value
    expression.value = result?.problem ? undefined : result?.column
    const saved = initial.value
    const equivalent = result?.column && saved?.column
      && (sameDocument(result.document, saved.document) || JSON.stringify(result.column) === JSON.stringify(saved.column))
    changed.value = !!input.value && !equivalent
  }, { flush: 'sync' })

  const { document, normalize } = useFormulaDisplay(source, response)
  return { document, scope, response, loading, error, refresh, normalize, initial }
}
