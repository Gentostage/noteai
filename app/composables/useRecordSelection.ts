import type { CollectionMeta, RecordRow } from '#shared/model'
import type { TableSource } from '~/utils/widget-render'
import { recordErrorText, type useCollectionRows } from './useCollectionRows'

export function useRecordSelection(
  props: { collection: CollectionMeta, widgetSource?: TableSource },
  page: ReturnType<typeof useCollectionRows>,
  finishEdit: () => boolean | Promise<boolean>,
) {
  const selecting = ref(false)
  const selected = shallowRef(new Map<string, RecordRow>())
  const checking = ref(false)
  const error = ref('')
  const toast = useToast()
  let check: AbortController | undefined

  function clear() {
    check?.abort()
    selecting.value = false
    selected.value = new Map()
    checking.value = false
    error.value = ''
  }

  async function toggle(row?: RecordRow) {
    const id = props.collection.id
    if (!await finishEdit() || props.collection.id !== id) return
    if (!row) {
      selecting.value = true
      return
    }
    const current = page.rows.value.find(item => item.id === row.id)
    if (!current) return
    const next = new Map(selected.value)
    if (!next.delete(row.id)) {
      if (next.size >= 500) {
        toast.add({ title: 'Можно выбрать до 500 записей.' })
        return
      }
      next.set(current.id, current)
    }
    if (!next.size) return clear()
    selected.value = next
    selecting.value = true
  }

  // Новая версия на экране не даёт разрешения изменить её. При сохранении
  // сверяем версию на момент выбора, при обновлении убираем только пропавшие ID.
  async function reconcile() {
    check?.abort()
    checking.value = false
    error.value = ''
    if (!page.hasLoaded.value || !selected.value.size) return
    const visible = new Set(page.rows.value.map(row => row.id))
    const missing = [...selected.value.keys()].filter(id => !visible.has(id))
    if (!missing.length) return
    const controller = new AbortController()
    check = controller
    checking.value = true
    try {
      const remaining = page.hasMore.value || page.visibleCollapsed.value.size
        ? await page.matchingIds(missing, controller.signal) : new Set<string>()
      if (controller.signal.aborted) return
      const next = new Map(selected.value)
      for (const id of missing) if (!remaining.has(id)) next.delete(id)
      if (!next.size) clear()
      else if (next.size !== selected.value.size) selected.value = next
    }
    catch (failure) {
      if (!controller.signal.aborted) error.value = recordErrorText(failure)
    }
    finally {
      if (!controller.signal.aborted) checking.value = false
    }
  }

  // Сравниваем сами условия. Прямой shallowRef в наборе источников заставляет
  // watch сбросить выбор даже при замене объекта таблицы с тем же ID.
  watch([
    () => props.collection.id, () => props.widgetSource, page.search, () => page.conditions.value, page.groupBy, page.filterError,
  ], clear, { flush: 'sync' })
  watch(page.rows, reconcile)
  onScopeDispose(() => check?.abort())

  return { selecting, selected, checking, error, toggle, clear, reconcile }
}
