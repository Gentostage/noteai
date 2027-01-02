import type { Plan } from '#shared/commands'
import type { DraftColumn } from '#shared/formula-preview'
import type { ColumnExpression } from '#shared/formula-text/types'
import type { Catalog } from '#shared/model'
import { RequestError } from './useNoteApi'
import { beforeLeavingRecord } from './usePlannerPages'
import { useTablePlan } from './useTablePlan'
import type { ColumnKind } from '~/utils/columnKinds'

type NewColumn = {
  ref: string
  name: string
  kind: ColumnKind
  targetCollectionId?: string
  expression?: ColumnExpression
}

const newTableId = '$table'
const isTitleKind = (kind: ColumnKind) => kind !== 'link' && kind !== 'formula'

export function useTableCreate(catalog: () => Catalog, sectionId: string, refresh: () => Promise<void>) {
  const targets = computed(() => catalog().collections.filter(table => table.sectionId === sectionId && !table.archived))
  const name = ref('')
  let nextColumn = 0
  function newColumn(name = ''): NewColumn {
    return { ref: 'column' + ++nextColumn, name, kind: 'text' }
  }
  const columns = ref([newColumn('Название')])
  const draft = computed<DraftColumn[]>(() => columns.value.flatMap(({ ref, name, kind, targetCollectionId }) => {
    if (kind === 'formula' || !name.trim()) return []
    if (kind === 'link' && !targets.value.some(table => table.id === targetCollectionId)) return []
    return [{ ref, name: name.trim(), type: kind, ...(kind === 'link' && { targetCollectionId }) }]
  }))

  function canRemove(index: number) {
    return columns.value.length > 1 && (index !== 0 || isTitleKind(columns.value[1]!.kind))
  }

  function removeColumn(index: number) {
    if (canRemove(index)) columns.value.splice(index, 1)
  }

  function addColumn() {
    const column = newColumn()
    columns.value.push(column)
    return column.ref
  }

  const plan = computed<Plan | undefined>(() => {
    const title = columns.value[0]!
    if (!name.value.trim() || !isTitleKind(title.kind)) return
    const inputs: Plan = []
    const formulas: Plan = []
    for (const column of columns.value) {
      const { kind, ref, expression, targetCollectionId } = column
      const name = column.name.trim()
      if (!name) return
      if (kind === 'formula') {
        if (!expression) return
        formulas.push({ op: 'setFormula', collectionId: newTableId, ref, name, ...expression })
      }
      else {
        if (kind === 'link' && !targets.value.some(table => table.id === targetCollectionId)) return
        inputs.push({
          op: 'addField', collectionId: newTableId, ref, name, type: kind,
          ...(kind === 'link' && { targetCollectionId }),
        })
      }
    }
    return [
      { op: 'createCollection', sectionId, ref: 'table', name: name.value.trim() }, ...inputs, ...formulas,
      // Формулы создаются последними, видимые столбцы сохраняют порядок формы.
      { op: 'setColumns', collectionId: newTableId, expectedVersion: 1, columns: columns.value.map(column => ({ fieldId: '$' + column.ref })) },
      { op: 'setTitleField', collectionId: newTableId, fieldId: '$' + title.ref },
    ]
  })
  const creation = useSchemaCreate(refresh, () => catalog().schemaVersion, id => targets.value.some(table => table.id === id))
  return { name, columns, draft, targets, plan, newTableId, addColumn, canRemove, removeColumn, ...creation }
}

export function useSchemaCreate(refresh: () => Promise<void>, schemaVersion: () => number, visible: (id: string) => boolean) {
  const save = useTablePlan(refresh)
  const guard = inject(beforeLeavingRecord)!
  const open = ref(true)
  const busy = ref(false)
  const error = ref('')
  const created = ref<string>()
  const ready = computed(() => !!created.value && visible(created.value))
  let version = schemaVersion()
  let previousGuard: typeof guard.value

  function close() {
    if (!busy.value) open.value = false
  }

  function canLeave() {
    if (!open.value) return previousGuard?.() ?? true
    close()
    return false
  }

  onMounted(() => {
    previousGuard = guard.value
    guard.value = canLeave
  })
  onBeforeUnmount(() => {
    if (guard.value === canLeave) guard.value = previousGuard
  })
  watch(ready, (present) => {
    if (present) open.value = false
  })

  async function submit(plan: Plan | undefined, ref: string) {
    if (busy.value || (!created.value && !plan)) return
    busy.value = true
    error.value = ''
    try {
      if (created.value) await refresh()
      else created.value = (await save(plan!, version)).refs[ref]!
      if (!ready.value) error.value = 'Изменения сохранены. Повторите обновление списка.'
    }
    catch (failure) {
      if (failure instanceof RequestError && failure.code === 'CONFLICT' && version !== schemaVersion()) {
        version = schemaVersion()
        error.value = 'Данные изменились. Проверьте форму и повторите.'
      }
      else error.value = failure instanceof Error ? failure.message : 'Не удалось сохранить. Проверьте подключение.'
    }
    finally { busy.value = false }
  }

  return { open, busy, error, created, close, submit }
}
