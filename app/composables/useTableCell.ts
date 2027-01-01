import type { Plan } from '#shared/commands'
import type { Catalog, CollectionMeta, FieldMeta, RecordRow } from '#shared/model'
import { beforeLeavingRecord } from './usePlannerPages'
import { RequestError } from './useNoteApi'
import { recordChanged, recordChanges, recordEdit, type RecordEdit } from '~/utils/recordForm'

type Position = { row: RecordRow, field: FieldMeta }
type Step = 'next' | 'previous' | 'down'
type Ahead = { text?: string, step?: Step | 'cancel' }
export type TableCell = Position & {
  fields: FieldMeta[]
  schemaVersion: number
  timeZone: string
  edit: RecordEdit
  error: string
  saving: boolean
  ahead?: Ahead[]
  buffered?: Ahead
}

export function useTableCell(props: {
  collection: CollectionMeta
  catalog: Catalog
  page: ReturnType<typeof useCollectionRows>
  columns: ReturnType<typeof useTableColumns>
  timeZone: string
  currency: string
  refreshCatalog: () => Promise<void>
}, changed: () => void) {
  const api = useNoteApi()
  const guard = inject(beforeLeavingRecord)!
  const { rows, beginEdit, endEdit } = props.page
  const active = shallowRef<TableCell>()
  const fields = computed(() => active.value?.fields ?? props.columns.visible.value)
  const title = computed(() => fields.value.find(field => field.id === props.columns.titleId.value)
    ?? fields.value.find(field => !field.computed && field.collectionId === props.collection.id))
  const lifetime = new AbortController()
  let retry: { key: string, clientId: string } | undefined

  function editable(row: RecordRow, field: FieldMeta) {
    return field.id !== title.value?.id && !field.computed && field.collectionId === props.collection.id
      && !(field.type === 'text' && /[\r\n]/.test(String(row[field.id] ?? '')))
  }

  function neighbor({ row, field }: Position, step: Step) {
    const index = rows.value.findIndex(item => item.id === row.id)
    if (step === 'down') {
      const below = rows.value[index + 1]
      return below && editable(below, field) ? { row: below, field } : undefined
    }
    const direction = step === 'next' ? 1 : -1
    const list = fields.value
    for (let i = list.findIndex(item => item.id === field.id) + direction; list[i]; i += direction) {
      if (editable(row, list[i]!)) return { row, field: list[i]! }
    }
  }

  function start(row: RecordRow, field: FieldMeta, toggle = false, buffered?: Ahead) {
    beginEdit()
    const timeZone = active.value?.timeZone ?? props.timeZone
    const schemaVersion = active.value?.schemaVersion ?? props.catalog.schemaVersion
    const edit = reactive(recordEdit([field], row, timeZone, props.currency))
    active.value = shallowReactive({
      row, field, fields: fields.value, schemaVersion, timeZone, buffered, edit, error: '', saving: false,
    })
    retry = undefined
    if (buffered?.text !== undefined && ['text', 'integer', 'decimal', 'money'].includes(field.type)) {
      edit.draft[field.id]!.value = buffered.text
    }
    if (toggle && field.type === 'boolean') {
      edit.draft[field.id]!.value = String(!row[field.id])
    }
  }

  async function commit(cell: TableCell, continuing: boolean) {
    const { row, field, edit, schemaVersion } = cell
    if (!recordChanged(edit)) return true
    const input = edit.draft[field.id]!
    const newOption = field.type === 'choice' && input.value === '$option' ? input.label : undefined
    const { values, errors } = recordChanges([field], edit, cell.timeZone)
    const commands: Plan = []
    if (newOption) {
      commands.push({ op: 'addOption', fieldId: field.id, name: newOption, ref: 'option' })
      values[field.id] = '$option'
    }
    else if (errors[0]) {
      cell.error = errors[0].message
      return false
    }
    if (!Object.keys(values).length) return true
    commands.push({
      op: 'updateRecord', collectionId: props.collection.id, recordId: row.id, values, expectedVersion: row.version,
    })
    const key = JSON.stringify([commands, schemaVersion])
    if (retry?.key !== key) retry = { key, clientId: newClientId() }
    cell.saving = true
    cell.error = ''
    try {
      const result = await api<{ schemaVersion: number, refs: Record<string, string> }>('/plan', {
        method: 'POST', body: { clientId: retry.clientId, commands, expectedSchemaVersion: schemaVersion },
      })
      if (lifetime.signal.aborted) return false
      if (continuing) {
        // В плане ровно один updateRecord. Он проверяет исходную версию и повышает её на один.
        // Перечитывание здесь могло бы незаметно принять и следующую, чужую правку.
        const value = values[field.id]!
        const saved = value && (field.type === 'choice' || field.type === 'link')
          ? { id: newOption ? result.refs.option! : input.value, label: input.label! }
          : value
        rows.value = rows.value.map(item => item.id === row.id ? { ...item, version: row.version + 1, [field.id]: saved } : item)
        cell.schemaVersion = result.schemaVersion
      }
      changed()
      if (newOption) void props.refreshCatalog()
      return true
    }
    catch (error) {
      cell.error = error instanceof RequestError ? error.message : 'Нет ответа сервера. Повторите сохранение.'
      if (error instanceof RequestError && error.code === 'CONFLICT') props.page.refresh()
      return false
    }
    finally { cell.saving = false }
  }

  function button({ row, field }: Position) {
    return document.querySelector<HTMLElement>(`[data-record-id="${row.id}"] [data-cell="${field.id}"]`)
  }

  async function close(cell: TableCell, focus: boolean) {
    active.value = undefined
    await endEdit()
    if (focus && !lifetime.signal.aborted && !active.value) {
      await nextTick()
      button(cell)?.focus({ preventScroll: true })
    }
  }

  let pending: Promise<boolean> | undefined
  function finish(step?: Step | Position, focus = false) {
    if (!pending) pending = move(step, focus, active.value?.ahead).finally(() => { pending = undefined })
    return pending
  }

  async function move(step: Step | Position | undefined, focus: boolean, ahead: Ahead[] = []): Promise<boolean> {
    const cell = active.value
    if (!cell) return true
    if (cell.saving) return false
    const target = typeof step === 'string' ? neighbor(cell, step) : step
    if (target && typeof step === 'string') cell.ahead = ahead
    const saved = await commit(cell, !!target)
    cell.ahead = undefined
    if (!saved || lifetime.signal.aborted || cell !== active.value) return false
    if (!target) {
      await close(cell, focus || !!step)
      return true
    }
    // Между ячейками, в том числе в разных строках, сохраняем снимок всей страницы.
    const row = rows.value.find(item => item.id === target.row.id)!
    const next = ahead.shift()
    start(row, target.field, typeof step === 'object', next)
    if (next?.text && next.step === 'down' && (target.field.type === 'choice' || target.field.type === 'link')) {
      // Enter сначала обрабатывает список. Например, у связи могут оказаться два совпадения.
      active.value!.ahead = ahead
    }
    else if (next?.step === 'cancel') await close(active.value!, true)
    else if (next?.step) return move(next.step, true, ahead)
    return true
  }

  async function activate(row: RecordRow, field: FieldMeta) {
    if (active.value) {
      if (!await finish({ row, field })) return
    }
    else start(row, field, true)
    if (field.type === 'boolean' && active.value?.row.id === row.id && active.value.field.id === field.id) {
      await finish(undefined, true)
    }
  }

  function cancel() {
    const cell = active.value
    if (cell && !cell.saving) void close(cell, true)
  }

  function canLeave() {
    const cell = active.value
    if (!cell || (!cell.saving && !recordChanged(cell.edit))) return true
    if (!cell.saving) void finish()
    return false
  }

  function warn(event: BeforeUnloadEvent) {
    if (!active.value || !recordChanged(active.value.edit)) return
    event.preventDefault()
    event.returnValue = true
  }

  watch(() => !!active.value, (open, _, cleanup) => {
    if (!open) return
    const previous = guard.value
    guard.value = canLeave
    window.addEventListener('beforeunload', warn)
    cleanup(() => {
      if (guard.value === canLeave) guard.value = previous
      window.removeEventListener('beforeunload', warn)
    })
  }, { flush: 'sync' })
  onScopeDispose(() => lifetime.abort())

  return { active, fields, title, editable, activate, finish, cancel }
}
