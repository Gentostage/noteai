import type { Plan } from '#shared/commands'
import type { CollectionMeta, FieldMeta } from '#shared/model'
import type { ColumnKind } from './columnKinds'

const labels = {
  title: 'Название записи',
  date: 'Главная дата',
  value: 'Главная сумма',
  exclude: 'Не учитывать в итогах',
}

export type ColumnRole = keyof typeof labels
export type ColumnRoles = Record<ColumnRole, boolean>
export type ColumnRoleControl = { role: ColumnRole, label: string, previous?: string, locked?: string }

export function columnRoles(collection: CollectionMeta, titleId: string | undefined, field?: FieldMeta): ColumnRoles {
  const id = field?.id
  return {
    title: !!id && titleId === id,
    date: !!id && collection.event?.dateFieldId === id,
    value: !!id && collection.event?.valueFieldId === id,
    exclude: !!id && collection.excludeFromTotalsFieldId === id,
  }
}

export function columnRoleControls(
  collection: CollectionMeta, titleId: string | undefined, siblings: FieldMeta[], kind: ColumnKind, field?: FieldMeta,
): ColumnRoleControl[] {
  if (kind === 'formula') return []
  const { dateFieldId, valueFieldId, labelFieldId, obligation, transfer, parts } = collection.event ?? {}
  const candidates: { role: ColumnRole, assigned?: string | null, locked?: string }[] = []
  if (kind !== 'link') {
    candidates.push({ role: 'title', assigned: titleId, locked: 'Чтобы сменить название записи, назначьте другой столбец.' })
  }
  if (kind === 'date' || kind === 'datetime') {
    candidates.push({
      role: 'date', assigned: dateFieldId,
      locked: obligation || (labelFieldId && !valueFieldId) ? 'Сначала перенесите назначение даты на другой столбец.' : undefined,
    })
  }
  if (kind === 'integer' || kind === 'decimal' || kind === 'money') {
    candidates.push({
      role: 'value', assigned: valueFieldId,
      locked: obligation || transfer || parts || (labelFieldId && !dateFieldId)
        ? 'Сначала перенесите назначение суммы на другой столбец.' : undefined,
    })
  }
  if (kind === 'boolean') candidates.push({ role: 'exclude', assigned: collection.excludeFromTotalsFieldId })
  return candidates.map(({ role, assigned, locked }) => ({
    role, label: labels[role],
    locked: assigned && assigned === field?.id ? locked : undefined,
    previous: siblings.find(sibling => sibling.id === assigned && sibling.id !== field?.id)?.name,
  }))
}

export function columnRoleCommands(
  collection: CollectionMeta, fieldId: string, previous: ColumnRoles, current: ColumnRoles, controls: ColumnRoleControl[],
): Plan {
  const changes = controls.filter(({ role, locked }) => !locked && previous[role] !== current[role])
  const plan: Plan = []
  const collectionId = collection.id
  const { dateFieldId, valueFieldId, labelFieldId, obligation, transfer, parts } = collection.event ?? {}
  const event = { dateFieldId, valueFieldId, labelFieldId, obligation, transfer, parts }
  let eventChanged = false
  for (const { role } of changes) {
    const next = current[role] ? fieldId : null
    if (role === 'title') plan.push({ op: 'setTitleField', collectionId, fieldId: next })
    else if (role === 'exclude') plan.push({ op: 'setExclusionField', collectionId, fieldId: next })
    else {
      event[role === 'date' ? 'dateFieldId' : 'valueFieldId'] = next ?? undefined
      eventChanged = true
    }
  }
  if (eventChanged) {
    plan.push({ op: 'setEvent', collectionId, inferRoles: false, event: event.dateFieldId || event.valueFieldId ? event : null })
  }
  return plan
}
