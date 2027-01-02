import type { Command } from '#shared/commands'
import type { FieldConversionPreview, FieldConversionRequest } from '#shared/field-conversion'
import type { FieldType } from '#shared/fields'
import type { FieldMeta } from '#shared/model'
import { RequestError } from './useNoteApi'
import type { useTableColumns } from './useTableColumns'

type Submission = {
  command: Extract<Command, { op: 'convertField' }>
  schemaVersion: number
}

export function useColumnConversion(props: {
  columns: ReturnType<typeof useTableColumns>
  field: FieldMeta
  type: FieldType
}) {
  const api = useNoteApi()
  const currency = ref(useSession().value!.currency)
  const targetCollectionId = ref<string | null>(null)
  const pending = shallowRef<Submission>()
  const preview = shallowRef<FieldConversionPreview>()
  const loading = ref(false)
  const error = ref('')
  const changed = ref(false)
  const { busy, collection, catalog, convert } = props.columns
  const { sectionId } = collection.value
  const locked = computed(() => busy.value || !!pending.value)
  const targets = computed(() => catalog.value.collections.filter(table =>
    !table.archived && table.sectionId === collection.value.sectionId && table.id !== collection.value.id))
  const request = computed<FieldConversionRequest>(() => ({
    sectionId, collectionId: props.field.collectionId, fieldId: props.field.id, type: props.type,
    ...(props.type === 'money' && { currency: currency.value }),
    ...(props.type === 'link' && { targetCollectionId: targetCollectionId.value }),
  }))
  const ready = computed(() => !!pending.value || (!!preview.value && !preview.value.reason))
  let running: AbortController | undefined

  async function load() {
    running?.abort()
    const controller = new AbortController()
    running = controller
    loading.value = true
    preview.value = undefined
    error.value = ''
    try {
      const result = await api<FieldConversionPreview>('/columns/preview', {
        method: 'POST', body: request.value, signal: controller.signal,
      })
      if (!controller.signal.aborted) preview.value = result
    }
    catch (failure) {
      if (!controller.signal.aborted) error.value = failure instanceof RequestError && failure.code
        ? failure.message
        : 'Не удалось загрузить просмотр. Проверьте подключение.'
    }
    finally {
      if (!controller.signal.aborted) loading.value = false
    }
  }

  watch(request, () => {
    changed.value = false
    void load()
  }, { immediate: true, flush: 'sync' })
  onScopeDispose(() => running?.abort())

  async function submit() {
    if (busy.value || !ready.value) return false
    const plan: Submission = pending.value ?? {
      command: {
        ...request.value, op: 'convertField',
        expectedVersion: preview.value!.expectedVersion, revision: preview.value!.revision,
      },
      schemaVersion: preview.value!.schemaVersion,
    }
    pending.value = plan
    error.value = ''
    try {
      const saved = await convert(plan.command, plan.schemaVersion)
      pending.value = undefined
      return !!saved
    }
    catch (failure) {
      if (failure instanceof RequestError && failure.code && failure.status < 500) {
        pending.value = undefined
        if (failure.code === 'CONFLICT') {
          changed.value = true
          await load()
        }
        else {
          preview.value = undefined
          error.value = failure.message
        }
      }
      else error.value = 'Ответ о смене вида не получен. Повторите отправку.'
      return false
    }
  }

  return { busy, locked, loading, ready, preview, error, changed, pending, targets, currency, targetCollectionId, load, submit }
}
