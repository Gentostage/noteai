import type { ComputedRef } from 'vue'
import type { Command, Plan } from '#shared/commands'
import type { Catalog, CollectionMeta, FieldMeta } from '#shared/model'
import { tableTitleFieldId, type TableColumn } from '#shared/table-columns'
import { moveTableColumn, tableColumnLayout } from '~/utils/collectionColumns'
import { RequestError } from './useNoteApi'
import type { TableSave } from './useTablePlan'

type SettingsPage = 'list' | 'new' | FieldMeta
type LayoutSnapshot = {
  collectionId: string
  schemaVersion: number
  collectionVersion: number
  columns: TableColumn[]
  configured: boolean
  titleId: string | undefined
}

export function useTableColumns(
  props: { collection: CollectionMeta, catalog: Catalog },
  fields: ComputedRef<FieldMeta[]>,
  automatic: ComputedRef<FieldMeta[]>,
  save: TableSave,
) {
  const toast = useToast()
  const page = shallowRef<SettingsPage>()
  const error = ref('')
  const busy = ref(false)
  const preview = shallowRef<{ fieldId: string, width: number }>()
  const titleId = computed(() => tableTitleFieldId(props.collection, fields.value.filter(field => field.collectionId === props.collection.id)))
  const saved = computed(() => props.collection.columns)
  const configured = computed(() => !!saved.value || !!preview.value)
  const byId = computed(() => new Map(fields.value.map(field => [field.id, field])))
  const layout = computed(() => tableColumnLayout(fields.value, automatic.value, saved.value, titleId.value))
  const catalog = computed(() => props.catalog)
  const collection = computed(() => props.collection)
  const list = computed(() => layout.value.flatMap((column) => {
    const field = byId.value.get(column.fieldId)
    return field ? [{ ...column, field }] : []
  }))
  const visible = computed(() => configured.value ? list.value.filter(column => !column.hidden).map(column => column.field) : automatic.value)
  const ordered = computed(() => saved.value ? list.value.map(column => column.field) : fields.value)
  let opener: HTMLElement | null = null

  function snapshot(): LayoutSnapshot {
    return {
      collectionId: collection.value.id,
      schemaVersion: catalog.value.schemaVersion,
      collectionVersion: collection.value.version,
      columns: layout.value,
      configured: !!saved.value,
      titleId: titleId.value,
    }
  }

  function width(fieldId: string) {
    if (preview.value?.fieldId === fieldId) return preview.value.width
    return layout.value.find(column => column.fieldId === fieldId)?.width
  }

  function setPreviewWidth(value?: { fieldId: string, width: number }) {
    preview.value = value
  }

  function settings(value: SettingsPage | undefined) {
    if (busy.value) return
    page.value = value
    clearError()
  }

  function clearError() { error.value = '' }

  function open(field?: FieldMeta, anchor?: HTMLElement) {
    if (!page.value) opener = anchor ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null)
    settings(field ?? 'list')
  }

  function restoreFocus(event: Event) {
    if (opener?.isConnected) {
      event.preventDefault()
      opener.focus()
    }
    opener = null
  }

  async function apply(commands: Plan, schemaVersion: number, undoLabel?: string) {
    if (busy.value) return
    busy.value = true
    clearError()
    try { return await save(commands, schemaVersion, undoLabel) }
    finally { busy.value = false }
  }

  function convert(command: Extract<Command, { op: 'convertField' }>, schemaVersion: number) {
    return apply([command], schemaVersion, 'Вид столбца изменён')
  }

  async function submit(
    commands: Plan, initial: LayoutSnapshot, next: TableColumn[] = initial.columns, undoLabel?: string,
  ) {
    if (busy.value) return
    const changed = next !== initial.columns
    if (!changed && !commands.length) return
    const needsLayout = !commands.some(command => command.op === 'setColumns')
      && (changed || (!initial.configured && next.length))
    const plan: Plan = needsLayout
      ? [{ op: 'setColumns', collectionId: initial.collectionId, columns: next, expectedVersion: initial.collectionVersion }, ...commands]
      : commands
    try {
      return await apply(plan, initial.schemaVersion, undoLabel)
    }
    catch (failure) {
      const message = failure instanceof RequestError ? failure.message : 'Не удалось сохранить изменения. Проверьте подключение.'
      if (page.value) error.value = message
      else toast.add({ title: message, color: 'error' })
    }
  }

  function setHidden(fieldId: string, hidden: boolean) {
    const initial = snapshot()
    const column = initial.columns.find(column => column.fieldId === fieldId)
    if (!column || initial.titleId === fieldId || !!column.hidden === hidden) return
    return submit([], initial, initial.columns.map(column => column.fieldId === fieldId ? { ...column, hidden } : column))
  }

  function move(fieldId: string, targetId: string, after: boolean, initial = snapshot()) {
    return submit([], initial, moveTableColumn(initial.columns, fieldId, targetId, after, initial.titleId))
  }

  function resize(fieldId: string, width: number, initial = snapshot()) {
    return submit([], initial, initial.columns.map(column => column.fieldId === fieldId ? { ...column, width } : column))
  }

  return {
    catalog, collection, page, error, busy, configured, titleId, list, visible, ordered,
    snapshot, width, setPreviewWidth, open, settings, restoreFocus, clearError, submit, convert, setHidden, move, resize,
  }
}
