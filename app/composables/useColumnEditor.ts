import type { InsideField, Plan } from '#shared/commands'
import type { ColumnExpression } from '#shared/formula-text/types'
import type { FieldMeta } from '#shared/model'
import { tableColumnMaxWidth, tableColumnMinWidth } from '#shared/table-columns'
import type { ColumnKind } from '~/utils/columnKinds'
import { columnOptionCommands, columnOptions } from '~/utils/columnOptions'
import { columnRoleCommands, columnRoleControls, columnRoles } from '~/utils/columnRoles'
import type { useTableColumns } from './useTableColumns'

const newFieldRef = 'column'
const newFieldId = '$' + newFieldRef

export function useColumnEditor(
  columns: ReturnType<typeof useTableColumns>, desktop: () => boolean, done: (id?: string) => void, field?: FieldMeta,
) {
  const initial = columns.snapshot()
  const collection = columns.collection.value
  const siblings = columns.catalog.value.fields.filter(other => other.collectionId === collection.id && !other.archived)
  const editable = !field || field.collectionId === collection.id
  const initialWidth = initial.columns.find(column => column.fieldId === field?.id)?.width
  const kind = ref<ColumnKind>(field?.computed ? 'formula' : field?.type ?? 'text')
  const name = ref(field?.name ?? '')
  const unit = ref('')
  const target = ref('')
  const required = ref(field?.required ?? false)
  const width = ref(initialWidth === undefined ? '' : String(initialWidth))
  const options = ref(columnOptions(columns.catalog.value.options, field?.id))
  const initialRoles = columnRoles(collection, initial.titleId, field)
  const roles = ref({ ...initialRoles })
  const controls = computed(() => columnRoleControls(collection, initial.titleId, siblings, kind.value, field))
  const inside = ref<InsideField | null>(field?.inside ?? null)
  const insideGroups = siblings.filter(other => other.id !== field?.id && !other.computed && (other.type === 'link' || other.type === 'choice'))
  const insideOrders = siblings.filter(other => !other.computed && other.type === 'integer')
  const insideBlockedBy = siblings.find(other => other.id !== field?.id && other.inside)?.name
  const formula = shallowRef<ColumnExpression>()
  const formulaChanged = ref(false)

  const targets = computed(() => columns.catalog.value.collections
    .filter(table => !table.archived && table.sectionId === collection.sectionId))
  const canInside = computed(() => {
    const targetId = field?.targetCollectionId ?? target.value
    return editable && kind.value === 'link' && targetId !== collection.id && targets.value.some(table => table.id === targetId)
  })
  const nextWidth = computed(() => desktop() && width.value ? Number(width.value) : undefined)
  const canSubmit = computed(() => {
    if (editable && !name.value.trim()) return false
    if (kind.value === 'choice' && options.value.some(option => !option.name.trim())) return false
    if (!field && kind.value === 'link' && !targets.value.some(table => table.id === target.value)) return false
    if (kind.value === 'formula' && (!field || formulaChanged.value) && !formula.value) return false
    const px = nextWidth.value
    if (px === undefined) return !desktop() || initialWidth === undefined
    return Number.isInteger(px) && px >= tableColumnMinWidth && px <= tableColumnMaxWidth
  })

  function rolesPlan(id: string) {
    return columnRoleCommands(collection, id, initialRoles, roles.value, controls.value)
  }

  const insideChanged = computed(() => {
    const previous = field?.inside ?? null
    return canInside.value && (!!previous !== !!inside.value || previous?.groupFieldId !== inside.value?.groupFieldId
      || previous?.orderFieldId !== inside.value?.orderFieldId)
  })

  const dirty = computed(() => !!field && (
    (desktop() && nextWidth.value !== initialWidth)
    || (editable && (name.value.trim() !== field.name || required.value !== !!field.required || insideChanged.value
      || formulaChanged.value || !!rolesPlan(field.id).length
      || (field.type === 'choice' && !!columnOptionCommands(field.id, options.value).length)))
  ))

  async function create() {
    const collectionId = collection.id
    const type = kind.value
    const common = { collectionId, ref: newFieldRef, name: name.value.trim() }
    const plan: Plan = []
    const withInside = canInside.value && inside.value
    if (type === 'formula') {
      if (!formula.value) return
      plan.push({ op: 'setFormula', ...common, ...formula.value })
    }
    else {
      const numeric = type === 'integer' || type === 'decimal'
      plan.push({
        op: 'addField', ...common, type, required: required.value,
        ...(type === 'link' && { targetCollectionId: target.value }),
        ...(numeric && unit.value.trim() && { unit: unit.value.trim() }),
      })
    }
    if (nextWidth.value !== undefined || (!initial.columns.length && !initial.configured)) {
      plan.push({
        op: 'setColumns', collectionId, expectedVersion: initial.collectionVersion,
        columns: [...initial.columns, { fieldId: newFieldId, width: nextWidth.value }],
      })
    }
    if (type === 'choice') plan.push(...columnOptionCommands(newFieldId, options.value))
    if (withInside) plan.push({ op: 'setInside', fieldId: newFieldId, inside: withInside })
    plan.push(...rolesPlan(newFieldId))
    const result = await columns.submit(plan, initial)
    if (result) done(result.refs[newFieldRef])
  }

  async function update(field: FieldMeta) {
    const plan: Plan = []
    const assignments = editable ? rolesPlan(field.id) : []
    if (editable) {
      let version = field.version
      if (!field.computed && required.value !== !!field.required) {
        plan.push({ op: 'setFieldRequired', fieldId: field.id, required: required.value, expectedVersion: version++ })
      }
      if (insideChanged.value) {
        plan.push({ op: 'setInside', fieldId: field.id, inside: inside.value, expectedVersion: version++ })
      }
      if (name.value.trim() !== field.name) {
        plan.push({ op: 'renameField', fieldId: field.id, name: name.value.trim(), expectedVersion: version++ })
      }
      if (field.type === 'choice') plan.push(...columnOptionCommands(field.id, options.value))
      if (field.computed && formulaChanged.value && formula.value) {
        plan.push({ op: 'setFormula', fieldId: field.id, expectedVersion: version, ...formula.value })
      }
      plan.push(...assignments)
    }
    const px = nextWidth.value
    const next = px !== undefined && px !== initialWidth
      ? initial.columns.map(column => column.fieldId === field.id ? { ...column, width: px } : column)
      : initial.columns
    if ((!plan.length && next === initial.columns) || await columns.submit(plan, initial, next)) done(field.id)
  }

  function submit() {
    if (columns.busy.value || !canSubmit.value) return
    return field ? update(field) : create()
  }

  const api = useNoteApi()
  const archiveCheck = shallowRef<{ reason?: string }>()
  const checkFailed = ref(false)
  const controller = new AbortController()

  async function checkArchive() {
    if (!field || !editable) return
    checkFailed.value = false
    try {
      archiveCheck.value = await api<{ reason?: string }>('/fields/archive-check', {
        method: 'POST', body: { fieldId: field.id }, signal: controller.signal,
      })
    }
    catch {
      if (!controller.signal.aborted) checkFailed.value = true
    }
  }

  onMounted(checkArchive)
  onScopeDispose(() => controller.abort())

  async function archive() {
    if (!field || !editable || !archiveCheck.value || archiveCheck.value.reason) return
    const index = initial.columns.findIndex(column => column.fieldId === field.id)
    const neighbor = initial.columns[index + 1] ?? initial.columns[index - 1]
    const saved = await columns.submit(
      [{ op: 'archiveField', fieldId: field.id, expectedVersion: field.version }],
      initial, undefined, 'Столбец убран в архив',
    )
    if (saved) done(neighbor?.fieldId)
  }

  return {
    initial, collection, editable, kind, name, unit, target, required, width, initialWidth, targets, options,
    roles, controls, inside, canInside, insideGroups, insideOrders, insideBlockedBy, formula, formulaChanged,
    canSubmit, dirty, submit, archiveCheck, checkFailed, checkArchive, archive,
  }
}
